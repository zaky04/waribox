import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { gridLabel } from "../../domain/variantGrid";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { findOrCreateCustomerByNameAndPhone } from "../../services/CustomersService";
import { nextDocumentNumber } from "../../services/documentNumber";
import { getStockExemptVariants } from "../../services/saleExtensions";
import { createSale } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore, getStockLevels } from "../../services/StockService";
import { AUBERGE_DEPOSIT_KIND, AUBERGE_DEPOSIT_REFUND_KIND, AUBERGE_MODULE_ID, getLodgingVariantIds, getOpenNoteQuantities, type AubergeSaleData } from "./AubergeExtensions";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../../domain/localDay";
import { localDateTime } from "../../services/AccountantExportService";
import { assertRoomFree, formatDay } from "./availability";
import { shiftDay, elapsedUnits, isLateDeparture, stayTotal, touristTaxTotal, type StayKind } from "./billing";

// Auberge / petit hôtel : chambres, séjours à la nuit ou au passage, consommations portées sur la note. La note est
// encaissée au départ par une vente ordinaire (`createSale`) : c'est là que les consommations sortent du stock.
// L'avance n'est pas une vente. Écritures réservées au Maître.

export type Room = typeof schema.aubergeRooms.$inferSelect;
export type Stay = typeof schema.aubergeStays.$inferSelect;
export type StayItem = typeof schema.aubergeStayItems.$inferSelect;
export type StayWithItems = Stay & { items: StayItem[]; roomName: string; passageHours: number };
export type RoomState = Room & {
  stay: StayWithItems | null;
  /** Prochaine réservation en attente dont les dates ne sont pas passées. */
  nextBooking: typeof schema.aubergeBookings.$inferSelect | null;
};
export type AubergePaymentMethod = "cash" | "card" | "mobile_money";

const METHODS: AubergePaymentMethod[] = ["cash", "card", "mobile_money"];

export function assertMethod(method: AubergePaymentMethod) {
  if (!METHODS.includes(method)) throw new Error(t("auberge.errors.methodInvalid"));
}

export function assertCount(value: number, key: string) {
  if (!Number.isInteger(value) || value < 1 || value > 999) throw new Error(t(key));
}

// ------------------------------------------------------------------------------------------------------------ Chambres

export interface SaveRoomInput {
  id?: number;
  storeId: number;
  name: string;
  roomType?: string;
  nightPrice: number;
  /** 0 = pas de passage pour cette chambre. */
  passagePrice: number;
  passageHours: number;
  isActive?: boolean;
  userId: number;
}

export async function saveRoom(db: Database, input: SaveRoomInput, actingPermissions: PermissionSet): Promise<Room> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_products");
  const name = input.name.trim();
  if (!name) throw new Error(t("auberge.errors.roomName"));
  assertValidAmount(input.nightPrice, { allowZero: true });
  assertValidAmount(input.passagePrice, { allowZero: true });
  if (input.nightPrice === 0 && input.passagePrice === 0) throw new Error(t("auberge.errors.priceRequired"));
  assertCount(input.passageHours, "auberge.errors.passageHours");
  return withTransaction(async () => {
    const existing = input.id ? await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.id, input.id)).get() : undefined;
    if (input.id && existing?.storeId !== input.storeId) throw new Error(t("auberge.errors.roomMissing"));
    const nightPrice = roundMoney(input.nightPrice);
    const passagePrice = roundMoney(input.passagePrice);
    const priceChanged = !existing || existing.nightPrice !== nightPrice || existing.passagePrice !== passagePrice;
    if (priceChanged) requirePermission(actingPermissions, "edit_product_prices");
    const same = (await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.storeId, input.storeId))).find(
      (r) => r.name.toLocaleLowerCase() === name.toLocaleLowerCase() && r.id !== input.id,
    );
    if (same) throw new Error(t("auberge.errors.roomExists"));
    const isActive = input.isActive ?? true;
    if (!isActive && input.id) {
      if (await openStayOfRoom(db, input.id)) throw new Error(t("auberge.errors.roomOccupied"));
      await assertRoomFree(db, input.id, todayISO(), "9999-12-31");
    }
    const values = { name, roomType: input.roomType?.trim() || null, nightPrice, passagePrice, passageHours: input.passageHours, isActive };
    const room = input.id
      ? await db.update(schema.aubergeRooms).set(values).where(eq(schema.aubergeRooms.id, input.id)).returning().get()
      : await db.insert(schema.aubergeRooms).values({ ...values, storeId: input.storeId }).returning().get();
    await logAction(db, { userId: input.userId, action: "save_auberge_room", entity: "auberge_room", entityId: room.id, metadata: values });
    return room;
  });
}

export async function setRoomCleaned(db: Database, input: { roomId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await db.update(schema.aubergeRooms).set({ needsCleaning: false }).where(eq(schema.aubergeRooms.id, input.roomId)).run();
}

// --------------------------------------------------------------------------------------------------------------- Lecture

async function withItems(db: Database, stays: Stay[]): Promise<StayWithItems[]> {
  const [items, rooms] = await Promise.all([
    inChunks(
      stays.map((s) => s.id),
      (ids) => db.select().from(schema.aubergeStayItems).where(inArray(schema.aubergeStayItems.stayId, ids)),
    ),
    inChunks([...new Set(stays.map((s) => s.roomId))], (ids) => db.select().from(schema.aubergeRooms).where(inArray(schema.aubergeRooms.id, ids))),
  ]);
  items.sort((a, b) => a.id - b.id);
  return stays.map((stay) => {
    const room = rooms.find((r) => r.id === stay.roomId);
    return { ...stay, items: items.filter((i) => i.stayId === stay.id), roomName: room?.name ?? "", passageHours: room?.passageHours ?? 1 };
  });
}

export async function getStay(db: Database, stayId: number): Promise<StayWithItems | null> {
  const stay = await db.select().from(schema.aubergeStays).where(eq(schema.aubergeStays.id, stayId)).get();
  return stay ? (await withItems(db, [stay]))[0]! : null;
}

export async function openStayOfRoom(db: Database, roomId: number) {
  return db
    .select()
    .from(schema.aubergeStays)
    .where(and(eq(schema.aubergeStays.roomId, roomId), eq(schema.aubergeStays.status, "open")))
    .get();
}

/** Toutes les chambres de la boutique avec la note en cours, par nom (ordre naturel : 2 avant 10). */
export async function listRooms(db: Database, storeId: number): Promise<RoomState[]> {
  const rooms = await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.storeId, storeId));
  const open = await withItems(
    db,
    await db
      .select()
      .from(schema.aubergeStays)
      .where(and(eq(schema.aubergeStays.storeId, storeId), eq(schema.aubergeStays.status, "open"))),
  );
  const today = todayISO();
  const bookings = (
    await db
      .select()
      .from(schema.aubergeBookings)
      .where(and(eq(schema.aubergeBookings.storeId, storeId), eq(schema.aubergeBookings.status, "booked")))
      .orderBy(schema.aubergeBookings.arrivalDay)
  ).filter((b) => shiftDay(b.arrivalDay, b.nights) > today);
  return rooms
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    .map((room) => ({
      ...room,
      stay: open.find((s) => s.roomId === room.id) ?? null,
      nextBooking: bookings.find((b) => b.roomId === room.id) ?? null,
    }));
}

export type RegisterStay = StayWithItems & {
  /** Montant réellement facturé (remise comprise) ; null tant que la note n'est pas encaissée. */
  saleTotal: number | null;
};

/**
 * Registre des clients : les séjours, les plus récents d'abord, au plus `limit`. La recherche (numéro, chambre, nom,
 * téléphone, pièce) porte sur TOUS les séjours, pas seulement sur ceux affichés sans elle.
 */
export async function listStays(db: Database, storeId: number, options: { search?: string; limit?: number } = {}): Promise<RegisterStay[]> {
  const limit = options.limit ?? 200;
  const wanted = options.search?.trim().toLocaleLowerCase() ?? "";
  const query = db
    .select()
    .from(schema.aubergeStays)
    .where(eq(schema.aubergeStays.storeId, storeId))
    .orderBy(desc(schema.aubergeStays.checkInAt), desc(schema.aubergeStays.id));
  let stays: Stay[];
  if (wanted) {
    const rooms = await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.storeId, storeId));
    const names = new Map(rooms.map((r) => [r.id, r.name] as const));
    // Filtré ici : le `lower` de SQLite ignore les majuscules accentuées.
    stays = (await query)
      .filter((s) => [s.number, names.get(s.roomId), s.guestName, s.guestPhone, s.guestIdNumber].some((v) => v?.toLocaleLowerCase().includes(wanted)))
      .slice(0, limit);
  } else {
    stays = await query.limit(limit);
  }
  const sales = await inChunks(
    stays.flatMap((s) => (s.saleId == null ? [] : [s.saleId])),
    (ids) => db.select({ id: schema.sales.id, total: schema.sales.total }).from(schema.sales).where(inArray(schema.sales.id, ids)),
  );
  const totals = new Map(sales.map((s) => [s.id, s.total] as const));
  return (await withItems(db, stays)).map((s) => ({ ...s, saleTotal: s.saleId == null ? null : (totals.get(s.saleId) ?? null) }));
}

// ---------------------------------------------------------------------------------------------------------------- Séjour

async function getOpenStay(db: Database, stayId: number): Promise<StayWithItems> {
  const stay = await getStay(db, stayId);
  if (!stay || stay.status !== "open") throw new Error(t("auberge.errors.stayClosed"));
  return stay;
}

export interface GuestInput {
  guestName?: string;
  guestPhone?: string;
  guestIdNumber?: string;
  guests?: number;
  note?: string;
}

export function guestValues(input: GuestInput, kind: StayKind) {
  const guestName = input.guestName?.trim() || null;
  if (kind === "night" && !guestName) throw new Error(t("auberge.errors.guestRequired"));
  const guests = input.guests ?? 1;
  assertCount(guests, "auberge.errors.guests");
  return {
    guestName,
    guestPhone: input.guestPhone?.trim() || null,
    guestIdNumber: input.guestIdNumber?.trim() || null,
    guests,
    note: input.note?.trim() || null,
  };
}

export interface CheckInInput extends GuestInput {
  storeId: number;
  roomId: number;
  kind: StayKind;
  /** Nuits ou passages prévus. */
  units: number;
  userId: number;
}

export async function checkIn(db: Database, input: CheckInInput, actingPermissions: PermissionSet): Promise<StayWithItems> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.kind !== "night" && input.kind !== "passage") throw new Error(t("auberge.errors.kind"));
  assertCount(input.units, "auberge.errors.units");
  const guest = guestValues(input, input.kind);
  const id = await withTransaction(async () => {
    const room = await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.id, input.roomId)).get();
    if (!room || room.storeId !== input.storeId || !room.isActive) throw new Error(t("auberge.errors.roomMissing"));
    if (await openStayOfRoom(db, room.id)) throw new Error(t("auberge.errors.roomOccupied"));
    const unitPrice = input.kind === "night" ? room.nightPrice : room.passagePrice;
    if (!(unitPrice > 0)) throw new Error(t("auberge.errors.notOffered"));
    // Une nuitée ne prend pas des nuits déjà réservées.
    if (input.kind === "night") await assertRoomFree(db, room.id, todayISO(), shiftDay(todayISO(), input.units));
    const touristTax = input.kind === "night" ? (await getSettings(db)).aubergeTouristTax : 0;
    const stay = await db
      .insert(schema.aubergeStays)
      .values({
        ...guest,
        number: await nextDocumentNumber(db, schema.aubergeStays, "SEJ"),
        storeId: input.storeId,
        roomId: room.id,
        kind: input.kind,
        plannedUnits: input.units,
        unitPrice,
        touristTax,
        createdBy: input.userId,
      })
      .returning()
      .get();
    // Une chambre qu'on loue est considérée prête.
    await db.update(schema.aubergeRooms).set({ needsCleaning: false }).where(eq(schema.aubergeRooms.id, room.id)).run();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_check_in",
      entity: "auberge_stay",
      entityId: stay.id,
      metadata: { number: stay.number, room: room.name, kind: input.kind, units: input.units },
    });
    return stay.id;
  });
  return (await getStay(db, id))!;
}

export interface UpdateStayInput extends GuestInput {
  stayId: number;
  units: number;
  /** Changement de chambre (le prix convenu reste). */
  roomId?: number;
  userId: number;
}

export async function updateStay(db: Database, input: UpdateStayInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertCount(input.units, "auberge.errors.units");
  await withTransaction(async () => {
    const stay = await getOpenStay(db, input.stayId);
    const roomId = input.roomId ?? stay.roomId;
    if (roomId !== stay.roomId) {
      const room = await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.id, roomId)).get();
      if (!room || room.storeId !== stay.storeId || !room.isActive) throw new Error(t("auberge.errors.roomMissing"));
      if (await openStayOfRoom(db, room.id)) throw new Error(t("auberge.errors.roomOccupied"));
      await db.update(schema.aubergeRooms).set({ needsCleaning: true }).where(eq(schema.aubergeRooms.id, stay.roomId)).run();
      await db.update(schema.aubergeRooms).set({ needsCleaning: false }).where(eq(schema.aubergeRooms.id, room.id)).run();
    }
    // Prolonger ou changer de chambre ne doit pas prendre une nuit déjà réservée.
    if (stay.kind === "night" && (roomId !== stay.roomId || input.units > stay.plannedUnits)) {
      await assertRoomFree(db, roomId, todayISO(), shiftDay(utcToLocalDay(stay.checkInAt), input.units), { stayId: stay.id });
    }
    await db
      .update(schema.aubergeStays)
      .set({ ...guestValues(input, stay.kind as StayKind), plannedUnits: input.units, roomId })
      .where(eq(schema.aubergeStays.id, stay.id))
      .run();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_update_stay",
      entity: "auberge_stay",
      entityId: stay.id,
      metadata: { number: stay.number, units: { from: stay.plannedUnits, to: input.units }, roomId: { from: stay.roomId, to: roomId } },
    });
  });
}

export interface ConvertToNightInput {
  stayId: number;
  /** Nuits prévues. */
  units: number;
  /** Obligatoire si le passage a été pris sans nom. */
  guestName?: string;
  guestIdNumber?: string;
  userId: number;
}

/**
 * Le client d'un passage reste la nuit : la note devient une note de nuitée, au prix de la nuit du jour. La nuitée
 * REMPLACE le ou les passages ; si elle coûte moins que les passages déjà écoulés, un responsable.
 */
export async function convertToNight(db: Database, input: ConvertToNightInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertCount(input.units, "auberge.errors.units");
  await withTransaction(async () => {
    const stay = await getOpenStay(db, input.stayId);
    if (stay.kind !== "passage") throw new Error(t("auberge.errors.notPassage"));
    const room = (await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.id, stay.roomId)).get())!;
    if (!(room.nightPrice > 0)) throw new Error(t("auberge.errors.notOffered"));
    const guestName = input.guestName?.trim() || stay.guestName;
    if (!guestName) throw new Error(t("auberge.errors.guestRequired"));
    const spent = elapsedUnits("passage", stay.checkInAt, stay.passageHours) * stay.unitPrice;
    if (input.units * room.nightPrice < spent) requirePermission(actingPermissions, "approve_actions");
    await assertRoomFree(db, room.id, todayISO(), shiftDay(utcToLocalDay(stay.checkInAt), input.units), { stayId: stay.id });
    const touristTax = (await getSettings(db)).aubergeTouristTax;
    const total = stayTotal(input.units, room.nightPrice, stay.items) + touristTaxTotal("night", touristTax, stay.guests, input.units);
    if (stay.deposit > total) throw new Error(t("auberge.errors.depositTooHigh"));
    await db
      .update(schema.aubergeStays)
      .set({
        kind: "night",
        plannedUnits: input.units,
        unitPrice: room.nightPrice,
        touristTax,
        guestName,
        guestIdNumber: input.guestIdNumber?.trim() || stay.guestIdNumber,
      })
      .where(eq(schema.aubergeStays.id, stay.id))
      .run();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_convert_stay",
      entity: "auberge_stay",
      entityId: stay.id,
      metadata: { number: stay.number, units: input.units, unitPrice: room.nightPrice },
    });
  });
}

// ------------------------------------------------------------------------------------------------------------- Réglages

export interface AubergeSettingsInput {
  /** « HH:MM » locale, vide = pas d'heure de départ. */
  checkoutTime: string;
  /** Supplément de départ tardif, TTC (0 = aucun). */
  lateFee: number;
  /** Taxe de séjour par personne et par nuit (0 = aucune). */
  touristTax: number;
  userId: number;
}

export async function saveAubergeSettings(db: Database, input: AubergeSettingsInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_settings");
  const checkoutTime = input.checkoutTime.trim();
  if (checkoutTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(checkoutTime)) throw new Error(t("auberge.errors.checkoutTime"));
  assertValidAmount(input.lateFee, { allowZero: true });
  assertValidAmount(input.touristTax, { allowZero: true });
  const values = {
    aubergeCheckoutTime: checkoutTime || null,
    aubergeLateFee: roundMoney(input.lateFee),
    aubergeTouristTax: roundMoney(input.touristTax),
  };
  await withTransaction(async () => {
    const settings = await getSettings(db);
    await db.update(schema.businessSettings).set(values).where(eq(schema.businessSettings.id, settings.id)).run();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_settings",
      entity: "business_settings",
      entityId: settings.id,
      metadata: { checkoutTime, lateFee: values.aubergeLateFee, touristTax: values.aubergeTouristTax },
    });
  });
}

// ------------------------------------------------------------------------------------------------------------- Registre

/**
 * Registre des clients présents sur la période, à exporter (séjours annulés compris, avec leur état). Ce n'est PAS un
 * formulaire officiel : les champs sont ceux que l'application relève.
 */
export async function exportGuestRegister(
  db: Database,
  input: { storeId: number; from: string; to: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<{ name: string; rows: Record<string, string | number>[] }> {
  requirePermission(actingPermissions, "export_reports");
  const utcFrom = localDayStartUtc(input.from);
  const utcTo = localDayEndUtc(input.to);
  const stays = (
    await db
      .select()
      .from(schema.aubergeStays)
      .where(eq(schema.aubergeStays.storeId, input.storeId))
      .orderBy(schema.aubergeStays.checkInAt, schema.aubergeStays.id)
  ).filter((s) => s.checkInAt <= utcTo && (s.closedAt == null || s.closedAt >= utcFrom));
  const rooms = await db.select().from(schema.aubergeRooms).where(eq(schema.aubergeRooms.storeId, input.storeId));
  const col = (key: string) => t(`auberge.registerExport.${key}`);
  const rows = stays.map((s) => ({
    [col("number")]: s.number,
    [col("room")]: rooms.find((r) => r.id === s.roomId)?.name ?? "",
    [col("name")]: s.guestName ?? "",
    [col("phone")]: s.guestPhone ?? "",
    [col("identity")]: s.guestIdNumber ?? "",
    [col("guests")]: s.guests,
    [col("kind")]: t(`auberge.lodgingProduct.${s.kind}`),
    [col("arrival")]: localDateTime(s.checkInAt),
    [col("departure")]: s.closedAt ? localDateTime(s.closedAt) : "",
    [col("status")]: t(`auberge.register.${s.status}`),
  }));
  await logAction(db, {
    userId: input.userId,
    action: "auberge_export_register",
    entity: "auberge_stay",
    metadata: { from: formatDay(input.from), to: formatDay(input.to), count: rows.length },
  });
  return { name: col("sheet"), rows };
}

// ------------------------------------------------------------------------------------------------------- Consommations

export async function addStayItem(
  db: Database,
  input: { stayId: number; variantId: number; quantity: number; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) throw new Error(t("auberge.errors.quantity"));
  await withTransaction(async () => {
    const stay = await getOpenStay(db, input.stayId);
    const product = await db
      .select({
        name: schema.products.name,
        salePrice: schema.products.salePrice,
        isActive: schema.products.isActive,
        attributes: schema.productVariants.attributes,
        override: schema.productVariants.priceOverride,
      })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.productVariants.id, input.variantId))
      .get();
    const price = product ? (product.override ?? product.salePrice) : 0;
    if (!product?.isActive || !(price > 0) || (await getLodgingVariantIds(db)).includes(input.variantId)) throw new Error(t("auberge.errors.product"));
    // Ce qui est déjà porté sur les notes ouvertes de la boutique n'est plus disponible.
    if (!(await getStockExemptVariants(db, [input.variantId])).has(input.variantId)) {
      const surface = (await ensureLocationsForStore(db, stay.storeId)).surface_vente;
      const inStock = (await getStockLevels(db, stay.storeId))
        .filter((l) => l.variantId === input.variantId && l.locationId === surface)
        .reduce((sum, l) => sum + l.quantity, 0);
      const available = inStock - ((await getOpenNoteQuantities(db, stay.storeId)).get(input.variantId) ?? 0);
      if (input.quantity > available + 1e-9) throw new Error(t("auberge.errors.stock", { name: product.name, available: Math.max(0, available) }));
    }
    const grid = gridLabel(product.attributes);
    await db.insert(schema.aubergeStayItems).values({
      stayId: stay.id,
      variantId: input.variantId,
      label: grid ? `${product.name} (${grid})` : product.name,
      quantity: input.quantity,
      unitPrice: roundMoney(price),
      createdBy: input.userId,
    });
  });
}

/** Retirer une consommation efface de l'argent à encaisser : réservé à un responsable, et tracé. */
export async function removeStayItem(db: Database, input: { itemId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "approve_actions");
  await withTransaction(async () => {
    const item = await db.select().from(schema.aubergeStayItems).where(eq(schema.aubergeStayItems.id, input.itemId)).get();
    if (!item) return;
    const stay = await getOpenStay(db, item.stayId);
    await db.delete(schema.aubergeStayItems).where(eq(schema.aubergeStayItems.id, item.id)).run();
    await logAction(db, {
      userId: input.userId,
      action: "auberge_remove_item",
      entity: "auberge_stay",
      entityId: stay.id,
      metadata: { number: stay.number, label: item.label, quantity: item.quantity, unitPrice: item.unitPrice },
    });
  });
}

// --------------------------------------------------------------------------------------------------------------- Avances

export async function addStayDeposit(
  db: Database,
  input: { stayId: number; amount: number; method: AubergePaymentMethod; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.method);
  assertValidAmount(input.amount);
  const amount = roundMoney(input.amount);
  await withTransaction(async () => {
    const stay = await getOpenStay(db, input.stayId);
    const deposit = roundMoney(stay.deposit + amount);
    const units = Math.max(stay.plannedUnits, elapsedUnits(stay.kind as StayKind, stay.checkInAt, stay.passageHours));
    const tax = touristTaxTotal(stay.kind as StayKind, stay.touristTax, stay.guests, units);
    if (deposit > roundMoney(stayTotal(units, stay.unitPrice, stay.items) + tax)) throw new Error(t("auberge.errors.depositTooHigh"));
    await db.update(schema.aubergeStays).set({ deposit }).where(eq(schema.aubergeStays.id, stay.id)).run();
    await db.insert(schema.payments).values({
      referenceType: AUBERGE_DEPOSIT_KIND,
      referenceId: stay.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: stay.storeId,
    });
    await logAction(db, { userId: input.userId, action: "auberge_add_deposit", entity: "auberge_stay", entityId: stay.id, metadata: { number: stay.number, amount } });
  });
}

/** Rend tout ou partie de l'avance (client parti plus tôt, note plus petite que prévu). */
export async function refundStayDeposit(
  db: Database,
  input: { stayId: number; amount: number; method: AubergePaymentMethod; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_refunds");
  assertMethod(input.method);
  assertValidAmount(input.amount);
  const amount = roundMoney(input.amount);
  // Responsable vérifié hors transaction (son compteur d'essais doit survivre à un refus).
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);
  await withTransaction(async () => {
    const stay = await getOpenStay(db, input.stayId);
    if (amount > stay.deposit) throw new Error(t("auberge.errors.refundTooHigh"));
    await checkApproval(db, { kind: "refund", amount, userId: input.userId, actingPermissions, verifiedApproverId });
    await db.update(schema.aubergeStays).set({ deposit: roundMoney(stay.deposit - amount) }).where(eq(schema.aubergeStays.id, stay.id)).run();
    await db.insert(schema.payments).values({
      referenceType: AUBERGE_DEPOSIT_REFUND_KIND,
      referenceId: stay.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: stay.storeId,
    });
    await logAction(db, { userId: input.userId, action: "auberge_refund_deposit", entity: "auberge_stay", entityId: stay.id, metadata: { number: stay.number, amount } });
  });
}

// --------------------------------------------------------------------------------------------- Encaissement et annulation

// Les articles sous lesquels nuitées, passages, départ tardif et taxe de séjour sont vendus : créés au premier besoin,
// sans stock ni prix catalogue.
const INTERNAL_ARTICLES = {
  night: "aubergeNightVariantId",
  passage: "aubergePassageVariantId",
  late: "aubergeLateVariantId",
  tax: "aubergeTaxVariantId",
} as const;

export async function ensureLodgingVariant(db: Database, kind: keyof typeof INTERNAL_ARTICLES): Promise<number> {
  return withTransaction(async () => {
    const settings = await getSettings(db);
    const column = INTERNAL_ARTICLES[kind];
    const current = settings[column];
    if (current != null) return current;
    const product = await db
      .insert(schema.products)
      .values({ name: t(`auberge.lodgingProduct.${kind}`), unit: "unite", purchasePrice: 0, salePrice: 0, lowStockThreshold: 0, isActive: false })
      .returning()
      .get();
    const variant = await db.insert(schema.productVariants).values({ productId: product.id, attributes: "{}" }).returning().get();
    await db
      .update(schema.businessSettings)
      .set({ [column]: variant.id })
      .where(eq(schema.businessSettings.id, settings.id))
      .run();
    return variant.id;
  });
}

async function taxRates(db: Database, variantIds: number[]): Promise<Map<number, number>> {
  const settings = await getSettings(db);
  const rows = await db
    .select({ variantId: schema.productVariants.id, taxRate: schema.products.taxRate })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, variantIds));
  return new Map(rows.map((r) => [r.variantId, settings.taxEnabled ? (r.taxRate ?? settings.defaultTaxRate ?? 0) : 0] as const));
}

export interface CheckoutStayInput {
  stayId: number;
  /** Nuits ou passages facturés. */
  units: number;
  /** « credit » : le reste devient une créance du client. */
  paymentMethod: AubergePaymentMethod | "credit";
  userId: number;
  discount?: number;
  approval?: ApprovalInput;
  /** Ne pas facturer le supplément de départ tardif : un responsable. */
  waiveLateFee?: boolean;
}

/** Départ : la vente de l'hébergement et des consommations (sorties du stock à ce moment-là), avance déduite. */
export async function checkoutStay(db: Database, input: CheckoutStayInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.paymentMethod !== "credit") assertMethod(input.paymentMethod);
  assertCount(input.units, "auberge.errors.units");
  const stay = await getOpenStay(db, input.stayId);
  // Compter moins que ce qui est écoulé, c'est offrir des nuits : un responsable.
  if (input.units < elapsedUnits(stay.kind as StayKind, stay.checkInAt, stay.passageHours)) requirePermission(actingPermissions, "approve_actions");
  const discount = roundMoney(input.discount ?? 0);
  if (!Number.isFinite(discount) || discount < 0) throw new Error(t("auberge.errors.discountInvalid"));
  const settings = await getSettings(db);
  const late = settings.aubergeLateFee > 0 && isLateDeparture(stay.kind as StayKind, stay.checkInAt, settings.aubergeCheckoutTime);
  if (late && input.waiveLateFee) requirePermission(actingPermissions, "approve_actions");
  const lateFee = late && !input.waiveLateFee ? settings.aubergeLateFee : 0;
  const tax = touristTaxTotal(stay.kind as StayKind, stay.touristTax, stay.guests, input.units);
  const beforeTax = roundMoney(stayTotal(input.units, stay.unitPrice, stay.items) + lateFee);
  // La taxe est due pour le compte d'un tiers : la remise ne porte pas dessus.
  if (discount > beforeTax) throw new Error(t("auberge.errors.discountInvalid"));
  if (roundMoney(beforeTax + tax - discount) < stay.deposit) throw new Error(t("auberge.errors.totalBelowDeposit"));
  // Un crédit a un débiteur : la fiche client se retrouve par téléphone ou par nom, sinon elle est créée.
  let customerId: number | null = null;
  if (input.paymentMethod === "credit") {
    if (!stay.guestName) throw new Error(t("auberge.errors.creditNeedsName"));
    customerId = (await withTransaction(() => findOrCreateCustomerByNameAndPhone(db, stay.guestName!, stay.guestPhone ?? undefined))).id;
  }
  const lodgingId = await ensureLodgingVariant(db, stay.kind as StayKind);
  const locations = await ensureLocationsForStore(db, stay.storeId);
  const items = [{ variantId: lodgingId, quantity: input.units, unitPrice: stay.unitPrice }, ...stay.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity, unitPrice: i.unitPrice }))];
  if (lateFee > 0) items.push({ variantId: await ensureLodgingVariant(db, "late"), quantity: 1, unitPrice: lateFee });
  // La taxe de séjour ne porte pas de TVA.
  const taxId = tax > 0 ? await ensureLodgingVariant(db, "tax") : null;
  if (taxId != null) items.push({ variantId: taxId, quantity: stay.guests * input.units, unitPrice: stay.touristTax });
  const rates = await taxRates(db, items.map((i) => i.variantId));
  if (taxId != null) rates.set(taxId, 0);
  // `createSale` ouvre sa propre transaction ; l'extension « auberge » y relit la note, vérifie la vente et la clôt.
  return createSale(
    db,
    {
      userId: input.userId,
      customerId,
      saleMode: "form",
      items: items.map((i) => ({ ...i, taxRate: rates.get(i.variantId) ?? 0 })),
      paymentMethod: input.paymentMethod,
      amountPaid: input.paymentMethod === "credit" ? 0 : undefined,
      surfaceLocationId: locations.surface_vente,
      storeId: stay.storeId,
      discount: discount || undefined,
      approval: input.approval,
      extensions: { [AUBERGE_MODULE_ID]: { stayId: stay.id, outcome: "invoiced", units: input.units, discount, lateFee } satisfies AubergeSaleData },
    },
    actingPermissions,
  );
}

export interface CancelStayInput {
  stayId: number;
  /** Obligatoire si une avance a été versée. */
  deposit?: "refund" | "keep";
  refundMethod?: AubergePaymentMethod;
  reason: string;
  userId: number;
  approval?: ApprovalInput;
}

/** Annule un séjour sans consommation (erreur de chambre, client reparti). Réservé à un responsable. */
export async function cancelStay(db: Database, input: CancelStayInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "approve_actions");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("auberge.errors.reasonRequired"));
  const stay = await getOpenStay(db, input.stayId);
  if (stay.items.length > 0) throw new Error(t("auberge.errors.cancelWithItems"));
  if (stay.deposit > 0 && input.deposit !== "refund" && input.deposit !== "keep") throw new Error(t("auberge.errors.depositChoiceRequired"));

  if (stay.deposit > 0 && input.deposit === "keep") {
    // L'avance conservée est une indemnité : vendue sans TVA ni client.
    const lodgingId = await ensureLodgingVariant(db, stay.kind as StayKind);
    const locations = await ensureLocationsForStore(db, stay.storeId);
    await createSale(
      db,
      {
        userId: input.userId,
        customerId: null,
        saleMode: "form",
        items: [{ variantId: lodgingId, quantity: 1, unitPrice: stay.deposit, taxRate: 0 }],
        paymentMethod: "cash",
        surfaceLocationId: locations.surface_vente,
        storeId: stay.storeId,
        extensions: { [AUBERGE_MODULE_ID]: { stayId: stay.id, outcome: "kept" } satisfies AubergeSaleData },
      },
      actingPermissions,
    );
  } else {
    const refund = stay.deposit > 0;
    const method = input.refundMethod ?? "cash";
    if (refund) {
      requirePermission(actingPermissions, "manage_refunds");
      assertMethod(method);
    }
    const verifiedApproverId = refund ? await verifyApprovalInput(db, input.userId, input.approval) : null;
    await withTransaction(async () => {
      const current = await getOpenStay(db, stay.id);
      if (current.items.length > 0) throw new Error(t("auberge.errors.cancelWithItems"));
      if (current.deposit > 0) {
        if (!refund) throw new Error(t("auberge.errors.depositChoiceRequired"));
        await checkApproval(db, { kind: "refund", amount: current.deposit, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: AUBERGE_DEPOSIT_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.deposit,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await db
        .update(schema.aubergeStays)
        .set({ status: "cancelled", depositOutcome: refund ? "refunded" : null, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.aubergeStays.id, current.id))
        .run();
    });
  }
  await logAction(db, {
    userId: input.userId,
    action: "auberge_cancel_stay",
    entity: "auberge_stay",
    entityId: stay.id,
    metadata: { number: stay.number, reason, deposit: stay.deposit, outcome: stay.deposit > 0 ? input.deposit : null },
  });
}

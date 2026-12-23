import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { verifyPin } from "../../auth/AuthService";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { getReservedByProduct, settleDriverCashInTx, type DeliveryItem } from "./GasDeliveryService";
import { listGasStock } from "./GasService";

// Tournées de livreur. Les bouteilles chargées RESTENT dans le stock de la surface de vente tant qu'elles ne sont pas
// vendues (la livraison validée les sort par la vente normale) : elles sont seulement « à bord », donc réservées. Le
// chargement et le retour sont validés par le PIN du livreur ; la clôture compare, par modèle, ce qui devait revenir
// (chargé - livré) à ce qui est revenu, et l'écart est tracé (sans retenue : c'est le lot Paie).

export interface TourLoad {
  productId: number;
  variantId: number;
  quantity: number;
}
export interface TourClosingLine {
  productId: number;
  expectedFull: number;
  /** null = tournée abandonnée par un responsable (rien n'a été compté). */
  fullReturned: number | null;
  expectedEmpty: number;
  emptiesReturned: number | null;
}
export type GasTour = Omit<typeof schema.gasTours.$inferSelect, "loaded" | "closing"> & { loaded: TourLoad[]; closing: TourClosingLine[] | null };

function parse(row: typeof schema.gasTours.$inferSelect): GasTour {
  return { ...row, loaded: JSON.parse(row.loaded) as TourLoad[], closing: row.closing ? (JSON.parse(row.closing) as TourClosingLine[]) : null };
}

const nowStamp = () => new Date().toISOString();

function add(map: Map<number, number>, productId: number, delta: number) {
  map.set(productId, (map.get(productId) ?? 0) + delta);
}

/**
 * Bouteilles pleines d'une tournée, par produit : `onBoard` = chargées - livrées ; `free` = à bord et pas encore
 * promises à une commande de la tournée en attente ou en cours de validation.
 */
export async function getTourFree(db: Database, tourId: number): Promise<{ onBoard: Map<number, number>; free: Map<number, number> }> {
  const tour = await db.select().from(schema.gasTours).where(eq(schema.gasTours.id, tourId)).get();
  const onBoard = new Map<number, number>();
  const free = new Map<number, number>();
  if (!tour) return { onBoard, free };
  for (const l of parse(tour).loaded) add(onBoard, l.productId, l.quantity);
  const deliveries = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.tourId, tourId));
  for (const d of deliveries) {
    if (d.status === "delivered") for (const i of JSON.parse(d.items) as DeliveryItem[]) add(onBoard, i.productId, -i.quantity);
  }
  for (const [productId, qty] of onBoard) free.set(productId, qty);
  for (const d of deliveries) {
    if (d.status === "pending" || d.status === "delivering") for (const i of JSON.parse(d.items) as DeliveryItem[]) add(free, i.productId, -i.quantity);
  }
  return { onBoard, free };
}

async function assertDriverPin(db: Database, driverId: number, pin: string): Promise<void> {
  const driver = await db.select({ isActive: schema.users.isActive }).from(schema.users).where(eq(schema.users.id, driverId)).get();
  if (!driver || !driver.isActive) throw new Error(t("gas.errors.driverNotFound"));
  if (!pin || !(await verifyPin(db, driverId, pin))) throw new Error(t("gas.errors.driverPinWrong"));
}

export interface StartTourInput {
  storeId: number;
  driverId: number;
  /** Commandes en attente à emmener (elles passent à ce livreur). */
  deliveryIds: number[];
  /** Bouteilles chargées en plus des commandes (vente en route). */
  extra?: { productId: number; quantity: number }[];
  /** PIN du livreur : il valide ce qu'il emporte. */
  pin: string;
  note?: string;
  userId: number;
}

export async function startTour(db: Database, input: StartTourInput, actingPermissions: PermissionSet): Promise<GasTour> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const extra = input.extra ?? [];
  if (extra.some((e) => !Number.isInteger(e.quantity) || e.quantity <= 0)) throw new Error(t("gas.errors.quantityPositive"));
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  await assertDriverPin(db, input.driverId, input.pin);
  const created = await withTransaction(async () => {
    // Un livreur n'a qu'une tournée ouverte : le suivant attend la clôture (retour des pleines, des vides et du cash).
    const open = await db.select({ id: schema.gasTours.id }).from(schema.gasTours).where(and(eq(schema.gasTours.driverId, input.driverId), eq(schema.gasTours.status, "open"))).get();
    if (open) throw new Error(t("gas.errors.tourAlreadyOpen"));
    const deliveries = input.deliveryIds.length
      ? await db.select().from(schema.gasDeliveries).where(inArray(schema.gasDeliveries.id, input.deliveryIds))
      : [];
    if (deliveries.length !== new Set(input.deliveryIds).size || deliveries.some((d) => d.status !== "pending" || d.tourId != null || d.storeId !== input.storeId)) {
      throw new Error(t("gas.errors.deliveryNotPending"));
    }
    const loaded = new Map<number, number>();
    const ordered = new Map<number, number>();
    for (const d of deliveries) for (const i of JSON.parse(d.items) as DeliveryItem[]) { add(loaded, i.productId, i.quantity); add(ordered, i.productId, i.quantity); }
    for (const e of extra) add(loaded, e.productId, e.quantity);
    if (loaded.size === 0) throw new Error(t("gas.errors.tourEmpty"));
    // Ce qui reste à charger = stock - ce qui est déjà promis ailleurs (ces commandes sont comprises dans le chargement).
    const stock = await listGasStock(db, input.storeId);
    const reserved = await getReservedByProduct(db, input.storeId);
    const lines: TourLoad[] = [];
    for (const [productId, quantity] of loaded) {
      const row = stock.find((r) => r.productId === productId);
      if (!row || row.variantId == null) throw new Error(t("gas.errors.notGasProduct"));
      const available = row.full - ((reserved.get(productId) ?? 0) - (ordered.get(productId) ?? 0));
      if (quantity > available) throw new Error(t("gas.errors.deliveryStock", { available: Math.max(0, available) }));
      lines.push({ productId, variantId: row.variantId, quantity });
    }
    const tour = await db
      .insert(schema.gasTours)
      .values({ storeId: input.storeId, driverId: input.driverId, loaded: JSON.stringify(lines), departPinAt: nowStamp(), note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    if (deliveries.length) {
      await db.update(schema.gasDeliveries).set({ tourId: tour.id, driverId: input.driverId }).where(inArray(schema.gasDeliveries.id, deliveries.map((d) => d.id))).run();
    }
    return tour;
  });
  await logAction(db, { userId: input.userId, action: "gas_start_tour", entity: "gas_tour", entityId: created.id, metadata: { driverId: input.driverId, loaded: JSON.parse(created.loaded), deliveries: input.deliveryIds } });
  return parse(created);
}

/** Ajoute à une tournée ouverte une commande en attente, si ses bouteilles sont déjà à bord et pas promises. */
export async function addDeliveryToTour(db: Database, input: { deliveryId: number; tourId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    const tour = await db.select().from(schema.gasTours).where(eq(schema.gasTours.id, input.tourId)).get();
    if (!tour || tour.status !== "open") throw new Error(t("gas.errors.tourNotOpen"));
    const delivery = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, input.deliveryId)).get();
    if (!delivery || delivery.status !== "pending" || delivery.tourId != null || delivery.storeId !== tour.storeId) throw new Error(t("gas.errors.deliveryNotPending"));
    const { free } = await getTourFree(db, tour.id);
    for (const i of JSON.parse(delivery.items) as DeliveryItem[]) {
      if (i.quantity > (free.get(i.productId) ?? 0)) throw new Error(t("gas.errors.deliveryStock", { available: Math.max(0, free.get(i.productId) ?? 0) }));
    }
    await db.update(schema.gasDeliveries).set({ tourId: tour.id, driverId: tour.driverId }).where(eq(schema.gasDeliveries.id, delivery.id)).run();
  });
  await logAction(db, { userId: input.userId, action: "gas_tour_add_delivery", entity: "gas_tour", entityId: input.tourId, metadata: { deliveryId: input.deliveryId } });
}

export interface TourExpectation {
  tour: GasTour;
  lines: { productId: number; expectedFull: number; expectedEmpty: number }[];
  /** Commandes de la tournée pas encore validées ni écartées : elles bloquent la clôture. */
  openDeliveries: number;
  /** Espèces que le livreur doit remettre (toutes ses livraisons validées non remises). */
  cashDue: number;
}

async function expectation(db: Database, tourRow: typeof schema.gasTours.$inferSelect): Promise<TourExpectation> {
  const { onBoard } = await getTourFree(db, tourRow.id);
  const deliveries = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.tourId, tourRow.id));
  const saleIds = deliveries.filter((d) => d.status === "delivered" && d.saleId != null).map((d) => d.saleId!);
  const empties = new Map<number, number>();
  if (saleIds.length) {
    const rows = await db
      .select()
      .from(schema.gasEmptyMovements)
      .where(and(eq(schema.gasEmptyMovements.referenceType, "sale"), inArray(schema.gasEmptyMovements.referenceId, saleIds), inArray(schema.gasEmptyMovements.movementType, ["exchange", "troc"])));
    for (const m of rows) add(empties, m.productId, m.quantityDelta);
  }
  const products = new Set([...onBoard.keys(), ...empties.keys()]);
  const due = await db
    .select({ cash: sql<number>`COALESCE(SUM(${schema.gasDeliveries.collectedCash}), 0)`, n: sql<number>`COUNT(*)` })
    .from(schema.gasDeliveries)
    .where(and(eq(schema.gasDeliveries.storeId, tourRow.storeId), eq(schema.gasDeliveries.driverId, tourRow.driverId), eq(schema.gasDeliveries.status, "delivered"), sql`${schema.gasDeliveries.settlementId} IS NULL`))
    .get();
  return {
    tour: parse(tourRow),
    lines: [...products].sort((a, b) => a - b).map((productId) => ({ productId, expectedFull: onBoard.get(productId) ?? 0, expectedEmpty: empties.get(productId) ?? 0 })),
    openDeliveries: deliveries.filter((d) => d.status === "pending" || d.status === "delivering").length,
    cashDue: Number(due?.cash ?? 0),
  };
}

/** Ce que la tournée doit rapporter : à afficher avant la clôture. */
export async function getTourExpectation(db: Database, tourId: number): Promise<TourExpectation | null> {
  const row = await db.select().from(schema.gasTours).where(eq(schema.gasTours.id, tourId)).get();
  return row ? expectation(db, row) : null;
}

export type TourListRow = GasTour & { driverName: string; deliveries: number; delivered: number };

export async function listTours(db: Database, storeId: number, limit = 30): Promise<TourListRow[]> {
  const rows = await db.select().from(schema.gasTours).where(eq(schema.gasTours.storeId, storeId)).orderBy(desc(schema.gasTours.id)).limit(limit);
  if (rows.length === 0) return [];
  const [users, deliveries] = await Promise.all([
    db.select({ id: schema.users.id, name: schema.users.fullName }).from(schema.users),
    db.select({ tourId: schema.gasDeliveries.tourId, status: schema.gasDeliveries.status }).from(schema.gasDeliveries).where(inArray(schema.gasDeliveries.tourId, rows.map((r) => r.id))),
  ]);
  return rows.map((r) => ({
    ...parse(r),
    driverName: users.find((u) => u.id === r.driverId)?.name ?? "",
    deliveries: deliveries.filter((d) => d.tourId === r.id).length,
    delivered: deliveries.filter((d) => d.tourId === r.id && d.status === "delivered").length,
  }));
}

export interface CloseTourInput {
  tourId: number;
  /** Ce qui est revenu, par modèle (un modèle absent compte pour zéro). */
  lines: { productId: number; fullReturned: number; emptiesReturned: number }[];
  /** PIN du livreur au retour. */
  pin: string;
  /** Espèces comptées, obligatoires si le livreur détient de l'argent à remettre. */
  counted?: number;
  note?: string;
  userId: number;
}

export async function closeTour(db: Database, input: CloseTourInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.counted !== undefined) requirePermission(actingPermissions, "open_close_cash");
  if (input.lines.some((l) => !Number.isInteger(l.fullReturned) || l.fullReturned < 0 || !Number.isInteger(l.emptiesReturned) || l.emptiesReturned < 0)) {
    throw new Error(t("gas.errors.quantityPositive"));
  }
  const before = await db.select().from(schema.gasTours).where(eq(schema.gasTours.id, input.tourId)).get();
  if (!before || before.status !== "open") throw new Error(t("gas.errors.tourNotOpen"));
  await assertDriverPin(db, before.driverId, input.pin);
  const result = await withTransaction(async () => {
    const row = await db.select().from(schema.gasTours).where(eq(schema.gasTours.id, input.tourId)).get();
    if (!row || row.status !== "open") throw new Error(t("gas.errors.tourNotOpen"));
    const expected = await expectation(db, row);
    if (expected.openDeliveries > 0) throw new Error(t("gas.errors.tourOpenOrders", { count: expected.openDeliveries }));
    const returned = new Map(input.lines.map((l) => [l.productId, l]));
    for (const id of returned.keys()) {
      if (!(await db.select({ id: schema.gasProfiles.id }).from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, id)).get())) throw new Error(t("gas.errors.notGasProduct"));
    }
    const ids = new Set([...expected.lines.map((l) => l.productId), ...returned.keys()]);
    const closing: TourClosingLine[] = [...ids].sort((a, b) => a - b).map((productId) => {
      const exp = expected.lines.find((l) => l.productId === productId);
      const got = returned.get(productId);
      return { productId, expectedFull: exp?.expectedFull ?? 0, fullReturned: got?.fullReturned ?? 0, expectedEmpty: exp?.expectedEmpty ?? 0, emptiesReturned: got?.emptiesReturned ?? 0 };
    });
    // Seuls les MANQUES comptent dans l'écart ; un surplus reste visible ligne par ligne.
    const gapFull = closing.reduce((n, l) => n + Math.max(0, l.expectedFull - (l.fullReturned ?? 0)), 0);
    const gapEmpty = closing.reduce((n, l) => n + Math.max(0, l.expectedEmpty - (l.emptiesReturned ?? 0)), 0);
    let settlementId: number | null = null;
    if (expected.cashDue > 0 || (await hasUnsettled(db, row))) {
      if (input.counted === undefined) throw new Error(t("gas.errors.tourCashRequired", { amount: expected.cashDue }));
      settlementId = (await settleDriverCashInTx(db, { driverId: row.driverId, storeId: row.storeId, counted: input.counted, note: input.note, userId: input.userId })).id;
    } else if (input.counted !== undefined && input.counted > 0) {
      throw new Error(t("gas.errors.nothingToSettle"));
    }
    const closed = await db
      .update(schema.gasTours)
      .set({ status: "closed", closing: JSON.stringify(closing), gapFull, gapEmpty, settlementId, returnPinAt: nowStamp(), closedBy: input.userId, closedAt: nowStamp(), note: input.note?.trim() || row.note })
      .where(eq(schema.gasTours.id, row.id))
      .returning()
      .get();
    return { tour: parse(closed), settlementId };
  });
  await logAction(db, { userId: input.userId, action: "gas_close_tour", entity: "gas_tour", entityId: input.tourId, metadata: { gapFull: result.tour.gapFull, gapEmpty: result.tour.gapEmpty, settlementId: result.settlementId } });
  if (result.tour.gapFull > 0 || result.tour.gapEmpty > 0) {
    // Alerte : des bouteilles ne sont pas revenues (pleines ou vides). Rien n'est ajusté, le comptage du soir les relèvera.
    await logAction(db, { userId: input.userId, action: "gas_tour_gap", entity: "gas_tour", entityId: input.tourId, metadata: { driverId: result.tour.driverId, gapFull: result.tour.gapFull, gapEmpty: result.tour.gapEmpty } });
  }
  return result;
}

async function hasUnsettled(db: Database, tour: typeof schema.gasTours.$inferSelect): Promise<boolean> {
  const row = await db
    .select({ id: schema.gasDeliveries.id })
    .from(schema.gasDeliveries)
    .where(and(eq(schema.gasDeliveries.storeId, tour.storeId), eq(schema.gasDeliveries.driverId, tour.driverId), eq(schema.gasDeliveries.status, "delivered"), sql`${schema.gasDeliveries.settlementId} IS NULL`))
    .get();
  return !!row;
}

/**
 * Clôture forcée par un responsable quand le livreur ne revient pas ou refuse de valider : motif obligatoire. Tout ce
 * qui devait revenir est compté comme manquant ; les commandes en attente sont libérées. Les espèces restent dues.
 */
export async function abandonTour(db: Database, input: { tourId: number; reason: string; userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "approve_actions");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.reasonRequired"));
  const closed = await withTransaction(async () => {
    const row = await db.select().from(schema.gasTours).where(eq(schema.gasTours.id, input.tourId)).get();
    if (!row || row.status !== "open") throw new Error(t("gas.errors.tourNotOpen"));
    const deliveries = await db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.tourId, row.id));
    if (deliveries.some((d) => d.status === "delivering")) throw new Error(t("gas.errors.tourOpenOrders", { count: deliveries.filter((d) => d.status === "delivering").length }));
    const pending = deliveries.filter((d) => d.status === "pending").map((d) => d.id);
    if (pending.length) await db.update(schema.gasDeliveries).set({ tourId: null }).where(inArray(schema.gasDeliveries.id, pending)).run();
    // Les bouteilles des commandes libérées sont toujours à bord : elles restent dans ce qui devait revenir.
    const expected = await expectation(db, row);
    const closing: TourClosingLine[] = expected.lines.map((l) => ({ ...l, fullReturned: null, emptiesReturned: null }));
    return db
      .update(schema.gasTours)
      .set({
        status: "closed",
        closing: JSON.stringify(closing),
        gapFull: closing.reduce((n, l) => n + l.expectedFull, 0),
        gapEmpty: closing.reduce((n, l) => n + l.expectedEmpty, 0),
        note: reason,
        closedBy: input.userId,
        closedAt: nowStamp(),
      })
      .where(eq(schema.gasTours.id, row.id))
      .returning()
      .get();
  });
  await logAction(db, { userId: input.userId, action: "gas_abandon_tour", entity: "gas_tour", entityId: input.tourId, metadata: { reason, driverId: closed.driverId, gapFull: closed.gapFull, gapEmpty: closed.gapEmpty } });
  return parse(closed);
}

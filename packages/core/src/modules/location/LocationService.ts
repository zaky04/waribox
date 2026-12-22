import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { variantDisplayName } from "../../domain/variantGrid";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { findOrCreateCustomerByNameAndPhone } from "../../services/CustomersService";
import { nextDocumentNumber } from "../../services/documentNumber";
import { createSale } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { consumeStockFefo, ensureLocationsForStore } from "../../services/StockService";
import { billedDays, daysBetween, isDay, peakCommitted, type Commitment } from "./availability";
import {
  getOutQuantities,
  getOwnedQuantities,
  LOCATION_ADVANCE_KIND,
  LOCATION_ADVANCE_REFUND_KIND,
  LOCATION_CAUTION_REFUND_KIND,
  LOCATION_MODULE_ID,
  type LocationPaymentMethod,
  type LocationSaleData,
} from "./LocationExtensions";

// Location de matériel (chaises, bâches, sono, vaisselle). Le matériel reste dans le stock : il est seulement engagé
// sur des dates, puis dehors. Ce qui revient cassé ou ne revient pas sort du stock en perte et se facture au client.
// Écritures réservées au Maître.

export type LocationBooking = typeof schema.locationBookings.$inferSelect;
export type LocationItem = typeof schema.locationItems.$inferSelect;

const EPSILON = 1e-9;
const METHODS: LocationPaymentMethod[] = ["cash", "card", "mobile_money"];

function assertMethod(method: LocationPaymentMethod) {
  if (!METHODS.includes(method)) throw new Error(t("location.errors.method"));
}

async function variantNames(db: Database, variantIds: number[]): Promise<Map<number, string>> {
  const rows = await inChunks([...new Set(variantIds)], (ids) =>
    db
      .select({ id: schema.productVariants.id, attributes: schema.productVariants.attributes, name: schema.products.name })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  return new Map(rows.map((r) => [r.id, variantDisplayName(r, r.name)]));
}

// --- Fiches ---------------------------------------------------------------

export interface SaveLocationItemInput {
  variantId: number;
  dailyRate: number;
  cautionPerUnit: number;
  replacementPrice: number;
  active?: boolean;
  userId: number;
}

export async function saveLocationItem(db: Database, input: SaveLocationItemInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_products");
  requirePermission(actingPermissions, "edit_product_prices");
  assertValidAmount(input.dailyRate);
  assertValidAmount(input.cautionPerUnit, { allowZero: true });
  assertValidAmount(input.replacementPrice, { allowZero: true });
  const values = {
    dailyRate: roundMoney(input.dailyRate),
    cautionPerUnit: roundMoney(input.cautionPerUnit),
    replacementPrice: roundMoney(input.replacementPrice),
    active: input.active ?? true,
  };
  await withTransaction(async () => {
    await db
      .insert(schema.locationItems)
      .values({ variantId: input.variantId, ...values })
      .onConflictDoUpdate({ target: schema.locationItems.variantId, set: values });
    await logAction(db, { userId: input.userId, action: "location_item", entity: "location_item", entityId: input.variantId, metadata: values });
  });
}

export async function listLocationItems(db: Database): Promise<(LocationItem & { label: string })[]> {
  const items = await db.select().from(schema.locationItems);
  const names = await variantNames(db, items.map((i) => i.variantId));
  return items.map((i) => ({ ...i, label: names.get(i.variantId) ?? "" })).sort((a, b) => a.label.localeCompare(b.label));
}

// --- Disponibilité --------------------------------------------------------

interface LineState {
  line: typeof schema.locationBookingLines.$inferSelect;
  booking: LocationBooking;
  returns: (typeof schema.locationReturns.$inferSelect)[];
  outstanding: number;
}

async function lineStates(db: Database, bookings: LocationBooking[]): Promise<LineState[]> {
  const ids = bookings.map((b) => b.id);
  const lines = await inChunks(ids, (chunk) =>
    db.select().from(schema.locationBookingLines).where(inArray(schema.locationBookingLines.bookingId, chunk)).orderBy(asc(schema.locationBookingLines.id)),
  );
  const returns = await inChunks(ids, (chunk) => db.select().from(schema.locationReturns).where(inArray(schema.locationReturns.bookingId, chunk)));
  const byId = new Map(bookings.map((b) => [b.id, b] as const));
  return lines.map((line) => {
    const own = returns.filter((r) => r.lineId === line.id);
    const back = own.reduce((n, r) => n + r.good + r.broken + r.missing, 0);
    return { line, booking: byId.get(line.bookingId)!, returns: own, outstanding: Math.max(0, line.quantity - back) };
  });
}

// Ce qui est pris : les réservations sur leurs dates ; ce qui est dehors jusqu'au retour prévu, et jusqu'à
// aujourd'hui s'il est en retard (on ne sait pas quand il reviendra).
async function commitments(db: Database, storeId: number, today: string, exceptBookingId?: number): Promise<Commitment[]> {
  const table = schema.locationBookings;
  const open = await db.select().from(table).where(and(eq(table.storeId, storeId), inArray(table.status, ["reserved", "out"])));
  const states = await lineStates(db, open.filter((b) => b.id !== exceptBookingId));
  return states.flatMap(({ line, booking, outstanding }) => {
    const out = booking.status === "out";
    const to = out && booking.endDate < today ? today : booking.endDate;
    const from = out && booking.startDate > today ? today : booking.startDate;
    return outstanding > EPSILON ? [{ variantId: line.variantId, from, to, quantity: outstanding }] : [];
  });
}

export interface Availability {
  variantId: number;
  /** Possédé par la boutique (stock). */
  owned: number;
  /** Plus grand engagement sur un jour de la période. */
  committed: number;
  available: number;
}

export async function getAvailability(
  db: Database,
  input: { storeId: number; from: string; to: string; variantIds: number[]; today?: string; exceptBookingId?: number },
): Promise<Map<number, Availability>> {
  const taken = await commitments(db, input.storeId, input.today ?? todayISO(), input.exceptBookingId);
  const owned = await getOwnedQuantities(db, input.storeId, input.variantIds);
  return new Map(
    input.variantIds.map((variantId) => {
      const have = owned.get(variantId) ?? 0;
      const committed = peakCommitted(taken, variantId, input.from, input.to);
      return [variantId, { variantId, owned: have, committed, available: Math.max(0, have - committed) }];
    }),
  );
}

// --- Réservation ----------------------------------------------------------

export interface CreateBookingInput {
  storeId: number;
  customerId?: number;
  customerName?: string;
  customerPhone?: string;
  startDate: string;
  endDate: string;
  /** Jours facturés (défaut : d'après les dates). */
  days?: number;
  /** `dailyRate` absent = tarif de la fiche ; un autre tarif exige un responsable. */
  lines: { variantId: number; quantity: number; dailyRate?: number }[];
  advance?: number;
  advanceMethod?: LocationPaymentMethod;
  note?: string;
  userId: number;
  today?: string;
}

export async function createBooking(db: Database, input: CreateBookingInput, actingPermissions: PermissionSet): Promise<LocationBooking> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const today = input.today ?? todayISO();
  if (!isDay(input.startDate) || !isDay(input.endDate) || input.endDate < input.startDate) throw new Error(t("location.errors.dates"));
  if (input.startDate < today) throw new Error(t("location.errors.datePast"));
  const days = input.days ?? billedDays(input.startDate, input.endDate);
  if (!Number.isInteger(days) || days < 1) throw new Error(t("location.errors.dates"));
  const lines = input.lines.filter((l) => l.quantity !== 0);
  if (lines.length === 0) throw new Error(t("location.errors.noLines"));
  if (new Set(lines.map((l) => l.variantId)).size !== lines.length || lines.some((l) => !(l.quantity > 0))) throw new Error(t("location.errors.quantity"));
  const advance = roundMoney(input.advance ?? 0);
  assertValidAmount(advance, { allowZero: true });
  const method = input.advanceMethod ?? "cash";
  if (advance > 0) assertMethod(method);
  const phone = input.customerPhone?.trim() || null;

  return withTransaction(async () => {
    const customer = input.customerId
      ? await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get()
      : input.customerName?.trim()
        ? await findOrCreateCustomerByNameAndPhone(db, input.customerName.trim(), phone ?? undefined)
        : undefined;
    if (!customer) throw new Error(t("location.errors.customerRequired"));

    const variantIds = lines.map((l) => l.variantId);
    const items = await db.select().from(schema.locationItems).where(inArray(schema.locationItems.variantId, variantIds));
    const availability = await getAvailability(db, { storeId: input.storeId, from: input.startDate, to: input.endDate, variantIds, today });
    const names = await variantNames(db, variantIds);
    const prepared = lines.map((l) => {
      const item = items.find((i) => i.variantId === l.variantId && i.active);
      if (!item) throw new Error(t("location.errors.notRentable"));
      const dailyRate = roundMoney(l.dailyRate ?? item.dailyRate);
      assertValidAmount(dailyRate, { allowZero: true });
      if (dailyRate < item.dailyRate) requirePermission(actingPermissions, "approve_actions");
      const free = availability.get(l.variantId)!.available;
      if (l.quantity > free + EPSILON) throw new Error(t("location.errors.unavailable", { name: names.get(l.variantId), available: free }));
      return { variantId: l.variantId, quantity: l.quantity, dailyRate, replacementPrice: item.replacementPrice };
    });
    const rentalTotal = roundMoney(prepared.reduce((n, l) => n + l.quantity * l.dailyRate * days, 0));
    if (!(rentalTotal > 0)) throw new Error(t("location.errors.totalZero"));
    if (advance > rentalTotal) throw new Error(t("location.errors.advanceTooHigh"));

    const booking = await db
      .insert(schema.locationBookings)
      .values({
        number: await nextDocumentNumber(db, schema.locationBookings, "LOC"),
        storeId: input.storeId,
        customerId: customer.id,
        customerName: customer.fullName,
        customerPhone: phone ?? customer.phone,
        startDate: input.startDate,
        endDate: input.endDate,
        days,
        rentalTotal,
        advance,
        advanceMethod: advance > 0 ? method : null,
        note: input.note?.trim() || null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    for (const line of prepared) await db.insert(schema.locationBookingLines).values({ bookingId: booking.id, ...line });
    if (advance > 0) {
      await db.insert(schema.payments).values({
        referenceType: LOCATION_ADVANCE_KIND,
        referenceId: booking.id,
        method,
        amount: advance,
        receivedBy: input.userId,
        storeId: input.storeId,
      });
    }
    await logAction(db, { userId: input.userId, action: "location_booking", entity: "location_booking", entityId: booking.id, metadata: { number: booking.number, rentalTotal, advance } });
    return booking;
  });
}

async function requireBooking(db: Database, id: number, status: LocationBooking["status"]): Promise<LocationBooking> {
  const booking = await db.select().from(schema.locationBookings).where(eq(schema.locationBookings.id, id)).get();
  if (!booking || booking.status !== status) throw new Error(t("location.errors.wrongStatus"));
  return booking;
}

// --- Vente interne (location, pénalité, casse) ----------------------------

type ServiceKind = "rental" | "penalty" | "damage";

const SERVICE_COLUMNS = {
  rental: "locationRentalVariantId",
  penalty: "locationPenaltyVariantId",
  damage: "locationDamageVariantId",
} as const;

// Articles sans stock sous lesquels l'argent de la location est vendu : créés à la première utilisation.
async function ensureServiceVariant(db: Database, kind: ServiceKind): Promise<number> {
  return withTransaction(async () => {
    const settings = await getSettings(db);
    const existing = settings[SERVICE_COLUMNS[kind]];
    if (existing != null) return existing;
    const product = await db
      .insert(schema.products)
      .values({ name: t(`location.products.${kind}`), unit: "unite", purchasePrice: 0, salePrice: 0, lowStockThreshold: 0, isActive: false })
      .returning()
      .get();
    const variant = await db.insert(schema.productVariants).values({ productId: product.id, attributes: "{}" }).returning().get();
    await db.update(schema.businessSettings).set({ [SERVICE_COLUMNS[kind]]: variant.id }).where(eq(schema.businessSettings.id, settings.id)).run();
    return variant.id;
  });
}

async function sellService(
  db: Database,
  booking: LocationBooking,
  lines: { kind: ServiceKind; amount: number }[],
  data: LocationSaleData,
  payment: { method: LocationPaymentMethod; amountPaid?: number },
  userId: number,
  actingPermissions: PermissionSet,
) {
  const settings = await getSettings(db);
  const items = [];
  for (const line of lines.filter((l) => l.amount > 0)) {
    // Pénalité, casse et avance conservée sont des indemnités : sans TVA.
    const taxRate = data.kind === "rental" && settings.taxEnabled ? (settings.defaultTaxRate ?? 0) : 0;
    items.push({ variantId: await ensureServiceVariant(db, line.kind), quantity: 1, unitPrice: line.amount, taxRate });
  }
  const locations = await ensureLocationsForStore(db, booking.storeId);
  return createSale(
    db,
    {
      userId,
      // Avance conservée : pas de client, donc pas de points pour une réservation annulée.
      customerId: data.kind === "kept" ? null : booking.customerId,
      saleMode: "form",
      items,
      paymentMethod: payment.method,
      amountPaid: payment.amountPaid,
      surfaceLocationId: locations.surface_vente,
      storeId: booking.storeId,
      extensions: { [LOCATION_MODULE_ID]: data },
    },
    actingPermissions,
  );
}

export interface DepartBookingInput {
  bookingId: number;
  caution: number;
  cautionMethod?: LocationPaymentMethod;
  paymentMethod: LocationPaymentMethod;
  /** Encaissé maintenant sur le solde de la location (défaut : tout ; moins = crédit au client). */
  amountPaid?: number;
  userId: number;
  today?: string;
}

/** Sortie du matériel : la location est vendue (avance déduite) et la caution encaissée. */
export async function departBooking(db: Database, input: DepartBookingInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.paymentMethod);
  const caution = roundMoney(input.caution);
  assertValidAmount(caution, { allowZero: true });
  const cautionMethod = input.cautionMethod ?? "cash";
  if (caution > 0) assertMethod(cautionMethod);
  const booking = await requireBooking(db, input.bookingId, "reserved");
  const today = input.today ?? todayISO();

  // Le matériel doit être là aujourd'hui : un retour en retard d'un autre client peut manquer.
  const lines = await db.select().from(schema.locationBookingLines).where(eq(schema.locationBookingLines.bookingId, booking.id));
  const variantIds = lines.map((l) => l.variantId);
  const owned = await getOwnedQuantities(db, booking.storeId, variantIds);
  const out = await getOutQuantities(db, booking.storeId);
  const names = await variantNames(db, variantIds);
  for (const line of lines) {
    const here = (owned.get(line.variantId) ?? 0) - (out.get(line.variantId) ?? 0);
    if (line.quantity > here + EPSILON) throw new Error(t("location.errors.notHere", { name: names.get(line.variantId), available: Math.max(0, here) }));
  }
  // Partir avant la date réservée ne doit pas prendre le matériel promis à un autre.
  if (today < booking.startDate) {
    const free = await getAvailability(db, { storeId: booking.storeId, from: today, to: booking.endDate, variantIds, today, exceptBookingId: booking.id });
    for (const line of lines) {
      if (line.quantity > free.get(line.variantId)!.available + EPSILON) {
        throw new Error(t("location.errors.unavailable", { name: names.get(line.variantId), available: free.get(line.variantId)!.available }));
      }
    }
  }
  const sale = await sellService(
    db,
    booking,
    [{ kind: "rental", amount: booking.rentalTotal }],
    { bookingId: booking.id, kind: "rental", caution, cautionMethod },
    { method: input.paymentMethod, amountPaid: input.amountPaid },
    input.userId,
    actingPermissions,
  );
  await logAction(db, { userId: input.userId, action: "location_departure", entity: "location_booking", entityId: booking.id, metadata: { number: booking.number, caution } });
  return sale;
}

// --- Retour ---------------------------------------------------------------

export interface RecordReturnInput {
  bookingId: number;
  lines: { lineId: number; good: number; broken: number; missing: number }[];
  userId: number;
  today?: string;
}

/**
 * Pointe un retour (partiel ou complet). Le cassé et le manquant sortent du stock en perte, au coût des lots. Ce qui
 * n'est pas déclaré reste dehors. La facturation se fait à la clôture.
 */
export async function recordReturn(db: Database, input: RecordReturnInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const today = input.today ?? todayISO();
  const lines = input.lines.filter((l) => l.good !== 0 || l.broken !== 0 || l.missing !== 0);
  if (lines.length === 0) throw new Error(t("location.errors.nothingToReturn"));
  if (new Set(lines.map((l) => l.lineId)).size !== lines.length) throw new Error(t("location.errors.quantity"));

  await withTransaction(async () => {
    const booking = await requireBooking(db, input.bookingId, "out");
    const states = await lineStates(db, [booking]);
    const locations = await ensureLocationsForStore(db, booking.storeId);
    for (const line of lines) {
      const state = states.find((s) => s.line.id === line.lineId);
      const total = line.good + line.broken + line.missing;
      if (!state || line.good < 0 || line.broken < 0 || line.missing < 0 || !(total > 0) || total > state.outstanding + EPSILON) {
        throw new Error(t("location.errors.tooMuch"));
      }
      await db.insert(schema.locationReturns).values({
        bookingId: booking.id,
        lineId: line.lineId,
        good: line.good,
        broken: line.broken,
        missing: line.missing,
        lateDays: Math.max(0, daysBetween(booking.endDate, today)),
        createdBy: input.userId,
      });
      await writeOff(db, state.line.variantId, line.broken + line.missing, [locations.surface_vente, locations.reserve], booking, input.userId);
    }
    await logAction(db, { userId: input.userId, action: "location_return", entity: "location_booking", entityId: booking.id, metadata: { number: booking.number, lines } });
  });
}

// Une perte déclarée au retour : une seule « perte » dans les compteurs, même à cheval sur plusieurs lots.
async function writeOff(db: Database, variantId: number, quantity: number, locationIds: number[], booking: LocationBooking, userId: number) {
  let left = quantity;
  let firstId: number | undefined;
  for (const locationId of locationIds) {
    if (left <= EPSILON) break;
    const row = await db
      .select({ quantity: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.variantId, variantId), eq(schema.stockMovements.locationId, locationId)))
      .get();
    const take = Math.min(left, Number(row?.quantity ?? 0));
    if (take <= EPSILON) continue;
    const movements = await consumeStockFefo(db, {
      variantId,
      locationId,
      quantity: take,
      movementType: "loss",
      referenceType: "rental_damage",
      referenceId: firstId,
      userId,
      note: booking.number,
    });
    const extra = firstId === undefined ? movements.slice(1) : [];
    firstId ??= movements[0]?.id;
    for (const movement of extra) {
      await db.update(schema.stockMovements).set({ referenceId: firstId }).where(eq(schema.stockMovements.id, movement.id)).run();
    }
    left -= take;
  }
  if (left > EPSILON) throw new Error(t("location.errors.stockMissing"));
}

export interface ReturnCharges {
  /** Pénalité calculée : tarif du jour × quantité rendue en retard × jours × pourcentage réglé. */
  penalty: number;
  /** Casse et manquants au prix de remplacement. */
  damages: number;
}

function computeCharges(states: LineState[], latePercent: number): ReturnCharges {
  let penalty = 0;
  let damages = 0;
  for (const { line, returns } of states) {
    for (const r of returns) {
      // Le manquant est payé au prix de remplacement, pas en plus en retard.
      penalty += (r.good + r.broken) * line.dailyRate * r.lateDays * (latePercent / 100);
      damages += (r.broken + r.missing) * line.replacementPrice;
    }
  }
  return { penalty: roundMoney(penalty), damages: roundMoney(damages) };
}

export interface CloseBookingInput {
  bookingId: number;
  /** Montants retenus (défaut : calculés). En dessous du calcul : réservé à un responsable. */
  penalty?: number;
  damages?: number;
  /** Pour encaisser ce que la caution ne couvre pas, ou rendre son reste. */
  paymentMethod: LocationPaymentMethod;
  /** Encaissé en plus de la caution (défaut : tout ; moins = crédit au client). */
  amountPaid?: number;
  userId: number;
}

/** Tout est pointé : pénalité et casse sont facturées sur la caution, le reste de caution est rendu. */
export async function closeBooking(db: Database, input: CloseBookingInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.paymentMethod);
  const booking = await requireBooking(db, input.bookingId, "out");
  const states = await lineStates(db, [booking]);
  if (states.some((s) => s.outstanding > EPSILON)) throw new Error(t("location.errors.stillOut"));
  const computed = computeCharges(states, (await getSettings(db)).locationLatePercent);
  const penalty = roundMoney(input.penalty ?? computed.penalty);
  const damages = roundMoney(input.damages ?? computed.damages);
  assertValidAmount(penalty, { allowZero: true });
  assertValidAmount(damages, { allowZero: true });
  if (penalty < computed.penalty || damages < computed.damages) requirePermission(actingPermissions, "approve_actions");

  let sale: Awaited<ReturnType<typeof createSale>> | null = null;
  if (penalty + damages > 0) {
    sale = await sellService(
      db,
      booking,
      [
        { kind: "penalty", amount: penalty },
        { kind: "damage", amount: damages },
      ],
      { bookingId: booking.id, kind: "charges", penalty, damages, refundMethod: input.paymentMethod },
      { method: input.paymentMethod, amountPaid: input.amountPaid },
      input.userId,
      actingPermissions,
    );
  } else {
    await withTransaction(async () => {
      const current = await requireBooking(db, booking.id, "out");
      if (current.caution > 0) {
        await db.insert(schema.payments).values({
          referenceType: LOCATION_CAUTION_REFUND_KIND,
          referenceId: current.id,
          method: input.paymentMethod,
          amount: current.caution,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await db
        .update(schema.locationBookings)
        .set({ status: "closed", closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.locationBookings.id, current.id))
        .run();
    });
  }
  await logAction(db, {
    userId: input.userId,
    action: "location_close",
    entity: "location_booking",
    entityId: booking.id,
    metadata: { number: booking.number, penalty, damages, computed },
  });
  return sale;
}

// --- Annulation -----------------------------------------------------------

export interface CancelBookingInput {
  bookingId: number;
  /** Obligatoire si une avance a été versée. */
  advance?: "refund" | "keep";
  refundMethod?: LocationPaymentMethod;
  userId: number;
  approval?: ApprovalInput;
}

export async function cancelBooking(db: Database, input: CancelBookingInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const booking = await requireBooking(db, input.bookingId, "reserved");
  if (booking.advance > 0 && input.advance !== "refund" && input.advance !== "keep") throw new Error(t("location.errors.advanceChoice"));

  if (booking.advance > 0 && input.advance === "keep") {
    await sellService(
      db,
      booking,
      [{ kind: "rental", amount: booking.advance }],
      { bookingId: booking.id, kind: "kept" },
      { method: (booking.advanceMethod as LocationPaymentMethod | null) ?? "cash" },
      input.userId,
      actingPermissions,
    );
  } else {
    const refund = booking.advance > 0;
    const method = input.refundMethod ?? "cash";
    if (refund) {
      requirePermission(actingPermissions, "manage_refunds");
      assertMethod(method);
    }
    // Responsable vérifié hors transaction (son compteur d'essais doit survivre à un refus).
    const verifiedApproverId = refund ? await verifyApprovalInput(db, input.userId, input.approval) : null;
    await withTransaction(async () => {
      const current = await requireBooking(db, booking.id, "reserved");
      if (refund) {
        await checkApproval(db, { kind: "refund", amount: current.advance, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: LOCATION_ADVANCE_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.advance,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await db
        .update(schema.locationBookings)
        .set({ status: "cancelled", advanceOutcome: refund ? "refunded" : null, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.locationBookings.id, current.id))
        .run();
    });
  }
  await logAction(db, { userId: input.userId, action: "location_cancel", entity: "location_booking", entityId: booking.id, metadata: { number: booking.number, advance: booking.advance } });
}

// --- Lecture --------------------------------------------------------------

export interface BookingLineView {
  lineId: number;
  variantId: number;
  label: string;
  quantity: number;
  dailyRate: number;
  replacementPrice: number;
  cautionPerUnit: number;
  good: number;
  broken: number;
  missing: number;
  outstanding: number;
}

export interface BookingView extends LocationBooking {
  lines: BookingLineView[];
  /** Jours de retard si du matériel est encore dehors. */
  lateDays: number;
  /** Charges calculées d'après les retours déjà pointés. */
  charges: ReturnCharges;
}

async function views(db: Database, bookings: LocationBooking[], today: string): Promise<BookingView[]> {
  const states = await lineStates(db, bookings);
  const names = await variantNames(db, states.map((s) => s.line.variantId));
  const items = await db.select().from(schema.locationItems);
  const latePercent = (await getSettings(db)).locationLatePercent;
  return bookings.map((booking) => {
    const own = states.filter((s) => s.line.bookingId === booking.id);
    const sum = (s: LineState, key: "good" | "broken" | "missing") => s.returns.reduce((n, r) => n + r[key], 0);
    const stillOut = booking.status === "out" && own.some((s) => s.outstanding > EPSILON);
    return {
      ...booking,
      lines: own.map((s) => ({
        lineId: s.line.id,
        variantId: s.line.variantId,
        label: names.get(s.line.variantId) ?? "",
        quantity: s.line.quantity,
        dailyRate: s.line.dailyRate,
        replacementPrice: s.line.replacementPrice,
        cautionPerUnit: items.find((i) => i.variantId === s.line.variantId)?.cautionPerUnit ?? 0,
        good: sum(s, "good"),
        broken: sum(s, "broken"),
        missing: sum(s, "missing"),
        outstanding: s.outstanding,
      })),
      lateDays: stillOut ? Math.max(0, daysBetween(booking.endDate, today)) : 0,
      charges: computeCharges(own, latePercent),
    };
  });
}

export interface BookingList {
  /** Dehors, retour le plus ancien d'abord. */
  out: BookingView[];
  reserved: BookingView[];
  /** Les 30 dernières clôturées ou annulées. */
  done: BookingView[];
}

export async function listBookings(db: Database, storeId: number, today: string = todayISO()): Promise<BookingList> {
  const table = schema.locationBookings;
  const open = await db
    .select()
    .from(table)
    .where(and(eq(table.storeId, storeId), inArray(table.status, ["reserved", "out"])))
    .orderBy(asc(table.startDate), asc(table.id));
  const done = await db
    .select()
    .from(table)
    .where(and(eq(table.storeId, storeId), inArray(table.status, ["closed", "cancelled"])))
    .orderBy(desc(table.id))
    .limit(30);
  const all = await views(db, [...open, ...done], today);
  return {
    out: all.filter((b) => b.status === "out").sort((a, b) => a.endDate.localeCompare(b.endDate)),
    reserved: all.filter((b) => b.status === "reserved"),
    done: all.filter((b) => b.status === "closed" || b.status === "cancelled"),
  };
}

/** Jour local de sortie réelle (bon de location). */
export function departureDay(booking: LocationBooking): string | null {
  return booking.departedAt ? utcToLocalDay(booking.departedAt) : null;
}

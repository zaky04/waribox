import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, isNotNull, lte, notInArray, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { hasPermission, requirePermission, type PermissionSet } from "../../domain/permissions";
import { todayISO } from "../../domain/expiry";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount, assertValidLines } from "../../domain/validation";
import { gridLabel } from "../../domain/variantGrid";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { findOrCreateCustomerByNameAndPhone } from "../../services/CustomersService";
import { nextDocumentNumber } from "../../services/documentNumber";
import { createSale, getSalePayment } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore } from "../../services/StockService";
import { getStaffOfStore } from "../salon/SalonCommissions";
import { GARAGE_DEPOSIT_KIND, GARAGE_DEPOSIT_REFUND_KIND, GARAGE_MODULE_ID, writeOffUsedParts, type GarageSaleData, type UsedPart } from "./GarageExtensions";

// Garage : véhicules par client et ordres de réparation (pièces du stock + main-d'œuvre). Un ordre est d'abord un devis ;
// rien ne sort du stock avant la facturation, qui est une vente ordinaire (`createSale`). L'acompte n'est pas une vente.
// Écritures réservées au Maître.

export type Vehicle = typeof schema.garageVehicles.$inferSelect;
export type RepairOrder = typeof schema.garageOrders.$inferSelect;
export type RepairLine = typeof schema.garageOrderLines.$inferSelect;
export type RepairOrderWithLines = RepairOrder & { lines: RepairLine[]; total: number };
export type OpenGarageStatus = "quote" | "accepted" | "in_progress" | "done";
export const OPEN_GARAGE_STATUSES: OpenGarageStatus[] = ["quote", "accepted", "in_progress", "done"];
export type GaragePaymentMethod = "cash" | "card" | "mobile_money";

const METHODS: GaragePaymentMethod[] = ["cash", "card", "mobile_money"];
const CLOSED = ["invoiced", "cancelled"];

export interface RepairLineInput {
  kind: "part" | "labor";
  /** Obligatoire pour une pièce. */
  variantId?: number;
  /** Obligatoire pour la main-d'œuvre ; une pièce porte le nom de son article. */
  label?: string;
  quantity: number;
  /** TTC. */
  unitPrice: number;
  /** Pièce à prendre en réserve plutôt qu'en surface de vente. */
  fromReserve?: boolean;
}

/** Total TTC d'un ordre : le même arrondi par ligne que la vente. */
export function repairTotal(lines: { quantity: number; unitPrice: number }[]): number {
  return roundMoney(lines.reduce((sum, l) => sum + roundMoney(l.quantity * l.unitPrice), 0));
}

export function plateKey(plate: string): string {
  return plate.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function assertMethod(method: GaragePaymentMethod) {
  if (!METHODS.includes(method)) throw new Error(t("garage.errors.methodInvalid"));
}

function cleanMileage(mileage: number | null | undefined): number | null {
  if (mileage == null) return null;
  if (!Number.isInteger(mileage) || mileage < 0) throw new Error(t("garage.errors.mileageInvalid"));
  return mileage;
}

// ---------------------------------------------------------------------------------------------------------- Véhicules

export interface SaveVehicleInput {
  /** Absent = nouveau véhicule. */
  vehicleId?: number;
  customerId?: number;
  /** Client absent de la liste : retrouvé par téléphone ou par nom, sinon créé. */
  customerName?: string;
  customerPhone?: string;
  plate: string;
  model: string;
  mileage?: number | null;
  notes?: string;
  userId: number;
}

export async function saveVehicle(db: Database, input: SaveVehicleInput, actingPermissions: PermissionSet): Promise<Vehicle> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const plate = input.plate.trim().toUpperCase();
  const key = plateKey(plate);
  if (!key) throw new Error(t("garage.errors.plateRequired"));
  const model = input.model.trim();
  if (!model) throw new Error(t("garage.errors.modelRequired"));
  const mileage = cleanMileage(input.mileage);
  const phone = input.customerPhone?.trim() || null;

  return withTransaction(async () => {
    const duplicate = await db.select().from(schema.garageVehicles).where(eq(schema.garageVehicles.plateKey, key)).get();
    if (duplicate && duplicate.id !== input.vehicleId) {
      throw new Error(t("garage.errors.plateTaken", { plate: duplicate.plate, customer: duplicate.customerName }));
    }
    const customer = input.customerId
      ? await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get()
      : input.customerName?.trim()
        ? await findOrCreateCustomerByNameAndPhone(db, input.customerName.trim(), phone ?? undefined)
        : undefined;
    if (!customer) throw new Error(t("garage.errors.customerRequired"));
    const values = {
      customerId: customer.id,
      customerName: customer.fullName,
      customerPhone: phone ?? customer.phone,
      plate,
      plateKey: key,
      model,
      mileage,
      notes: input.notes?.trim() || null,
    };
    const vehicle = input.vehicleId
      ? await db.update(schema.garageVehicles).set(values).where(eq(schema.garageVehicles.id, input.vehicleId)).returning().get()
      : await db.insert(schema.garageVehicles).values({ ...values, createdBy: input.userId }).returning().get();
    if (!vehicle) throw new Error(t("garage.errors.vehicleMissing"));
    await logAction(db, {
      userId: input.userId,
      action: input.vehicleId ? "update_vehicle" : "create_vehicle",
      entity: "garage_vehicle",
      entityId: vehicle.id,
      metadata: { plate, customer: customer.fullName },
    });
    return vehicle;
  });
}

export async function listVehicles(db: Database): Promise<Vehicle[]> {
  return db.select().from(schema.garageVehicles).orderBy(asc(schema.garageVehicles.plate));
}

// ------------------------------------------------------------------------------------------------- Ordres de réparation

async function withLines(db: Database, orders: RepairOrder[]): Promise<RepairOrderWithLines[]> {
  const lines = await inChunks(
    orders.map((o) => o.id),
    (ids) => db.select().from(schema.garageOrderLines).where(inArray(schema.garageOrderLines.orderId, ids)),
  );
  lines.sort((a, b) => a.id - b.id);
  return orders.map((o) => {
    const own = lines.filter((l) => l.orderId === o.id);
    return { ...o, lines: own, total: repairTotal(own) };
  });
}

export async function getRepairOrder(db: Database, orderId: number): Promise<RepairOrderWithLines | null> {
  const order = await db.select().from(schema.garageOrders).where(eq(schema.garageOrders.id, orderId)).get();
  return order ? (await withLines(db, [order]))[0]! : null;
}

/** Ordres ouverts de la boutique (les plus anciens d'abord) et les 50 derniers facturés ou annulés. */
export async function listRepairOrders(db: Database, storeId: number): Promise<{ open: RepairOrderWithLines[]; closed: RepairOrderWithLines[] }> {
  const open = await db
    .select()
    .from(schema.garageOrders)
    .where(and(eq(schema.garageOrders.storeId, storeId), notInArray(schema.garageOrders.status, CLOSED)))
    .orderBy(asc(schema.garageOrders.createdAt), asc(schema.garageOrders.id));
  const closed = await db
    .select()
    .from(schema.garageOrders)
    .where(and(eq(schema.garageOrders.storeId, storeId), inArray(schema.garageOrders.status, CLOSED)))
    .orderBy(desc(schema.garageOrders.closedAt), desc(schema.garageOrders.id))
    .limit(50);
  return { open: await withLines(db, open), closed: await withLines(db, closed) };
}

/** Tout ce qui a été fait (ou chiffré) sur un véhicule, le plus récent d'abord. */
export async function getVehicleHistory(db: Database, vehicleId: number): Promise<RepairOrderWithLines[]> {
  const orders = await db
    .select()
    .from(schema.garageOrders)
    .where(eq(schema.garageOrders.vehicleId, vehicleId))
    .orderBy(desc(schema.garageOrders.createdAt), desc(schema.garageOrders.id));
  return withLines(db, orders);
}

async function getOpenOrder(db: Database, orderId: number): Promise<RepairOrderWithLines> {
  const order = await getRepairOrder(db, orderId);
  if (!order || CLOSED.includes(order.status)) throw new Error(t("garage.errors.orderClosed"));
  return order;
}

// Remplace les lignes d'un ordre (dans la transaction de l'appelant). Le total ne descend jamais sous l'acompte encaissé.
async function writeLines(db: Database, orderId: number, lines: RepairLineInput[], deposit: number): Promise<number> {
  assertValidLines(lines);
  const settings = await getSettings(db);
  const rows: (typeof schema.garageOrderLines.$inferInsert)[] = [];
  for (const line of lines) {
    const base = { orderId, quantity: line.quantity, unitPrice: roundMoney(line.unitPrice) };
    if (line.kind === "labor") {
      const label = line.label?.trim();
      if (!label) throw new Error(t("garage.errors.laborLabelRequired"));
      rows.push({ ...base, kind: "labor", variantId: null, label });
      continue;
    }
    const part = line.variantId
      ? await db
          .select({ name: schema.products.name, attributes: schema.productVariants.attributes })
          .from(schema.productVariants)
          .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
          .where(eq(schema.productVariants.id, line.variantId))
          .get()
      : undefined;
    if (!part || line.variantId === settings.garageLaborVariantId) throw new Error(t("garage.errors.partRequired"));
    const grid = gridLabel(part.attributes);
    rows.push({ ...base, kind: "part", variantId: line.variantId, label: grid ? `${part.name} (${grid})` : part.name, fromReserve: line.fromReserve ?? false });
  }
  const total = repairTotal(rows);
  if (total < deposit) throw new Error(t("garage.errors.totalBelowDeposit"));
  await db.delete(schema.garageOrderLines).where(eq(schema.garageOrderLines.orderId, orderId)).run();
  for (const row of rows) await db.insert(schema.garageOrderLines).values(row).run();
  return total;
}

// Le kilométrage du véhicule suit le plus grand relevé (une correction à la baisse se fait sur sa fiche).
async function raiseMileage(db: Database, vehicleId: number, mileage: number | null) {
  if (mileage == null) return;
  await db
    .update(schema.garageVehicles)
    .set({ mileage: sql`MAX(COALESCE(${schema.garageVehicles.mileage}, 0), ${mileage})` })
    .where(eq(schema.garageVehicles.id, vehicleId))
    .run();
}

export interface SaveRepairOrderInput {
  /** Absent = nouvel ordre (devis) : `storeId` et `vehicleId` obligatoires. */
  orderId?: number;
  storeId?: number;
  vehicleId?: number;
  description: string;
  mileage?: number | null;
  lines: RepairLineInput[];
  /** Mécanicien (employé actif de la boutique) ; `undefined` = inchangé. */
  mechanicId?: number | null;
  /** Motif, obligatoire pour retirer ou baisser une ligne une fois les travaux commencés. */
  reason?: string;
  userId: number;
}

// Montant et quantité de chaque pièce, et montant total de la main-d'œuvre (ses libellés sont libres).
function weigh(lines: { kind: string; variantId?: number | null; quantity: number; unitPrice: number }[]) {
  const parts = new Map<number, { quantity: number; amount: number }>();
  let labor = 0;
  for (const l of lines) {
    const amount = roundMoney(l.quantity * l.unitPrice);
    if (l.kind === "labor") labor += amount;
    else {
      const current = parts.get(l.variantId!) ?? { quantity: 0, amount: 0 };
      parts.set(l.variantId!, { quantity: current.quantity + l.quantity, amount: current.amount + amount });
    }
  }
  return { parts, labor };
}

/** La correction retire des pièces ou fait payer moins qu'avant. */
export function reducesRepair(before: Parameters<typeof weigh>[0], after: Parameters<typeof weigh>[0]): boolean {
  const a = weigh(before);
  const b = weigh(after);
  if (b.labor < a.labor - 1e-6) return true;
  return [...a.parts].some(([variantId, was]) => {
    const now = b.parts.get(variantId);
    return !now || now.quantity < was.quantity - 1e-9 || now.amount < was.amount - 1e-6;
  });
}

async function activeMechanic(db: Database, staffId: number, storeId: number) {
  const staff = await getStaffOfStore(db, staffId, storeId);
  if (!staff.isActive) throw new Error(t("salon.errors.staffNotFound"));
}

export async function saveRepairOrder(db: Database, input: SaveRepairOrderInput, actingPermissions: PermissionSet): Promise<RepairOrderWithLines> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const description = input.description.trim();
  if (!description) throw new Error(t("garage.errors.descriptionRequired"));
  const mileage = cleanMileage(input.mileage);

  const reason = input.reason?.trim() || null;

  const id = await withTransaction(async () => {
    let order: RepairOrder;
    let reduction: { totalBefore: number; totalAfter: number; reason: string } | null = null;
    if (input.orderId) {
      const open = await getOpenOrder(db, input.orderId);
      order = open;
      if (open.startedAt != null && reducesRepair(open.lines, input.lines)) {
        if (!hasPermission(actingPermissions, "approve_actions")) throw new Error(t("garage.errors.reduceNeedsManager"));
        if (!reason) throw new Error(t("garage.errors.reasonRequired"));
        reduction = { totalBefore: open.total, totalAfter: repairTotal(input.lines), reason };
      }
      const mechanicId = input.mechanicId === undefined ? open.mechanicId : input.mechanicId;
      if (mechanicId != null && mechanicId !== open.mechanicId) await activeMechanic(db, mechanicId, open.storeId);
      await db.update(schema.garageOrders).set({ description, mileage, mechanicId }).where(eq(schema.garageOrders.id, order.id)).run();
    } else {
      const vehicle = input.vehicleId
        ? await db.select().from(schema.garageVehicles).where(eq(schema.garageVehicles.id, input.vehicleId)).get()
        : undefined;
      if (!vehicle || !input.storeId) throw new Error(t("garage.errors.vehicleMissing"));
      if (input.mechanicId != null) await activeMechanic(db, input.mechanicId, input.storeId);
      order = await db
        .insert(schema.garageOrders)
        .values({
          number: await nextDocumentNumber(db, schema.garageOrders, "OR"),
          storeId: input.storeId,
          vehicleId: vehicle.id,
          customerId: vehicle.customerId,
          customerName: vehicle.customerName,
          customerPhone: vehicle.customerPhone,
          description,
          mileage,
          mechanicId: input.mechanicId ?? null,
          createdBy: input.userId,
        })
        .returning()
        .get();
    }
    const total = await writeLines(db, order.id, input.lines, order.deposit);
    await raiseMileage(db, order.vehicleId, mileage);
    await logAction(db, {
      userId: input.userId,
      action: input.orderId ? "update_repair_order" : "create_repair_order",
      entity: "garage_order",
      entityId: order.id,
      metadata: { number: order.number, total },
    });
    if (reduction) {
      await logAction(db, {
        userId: input.userId,
        action: "reduce_repair_order",
        entity: "garage_order",
        entityId: order.id,
        metadata: { number: order.number, ...reduction },
      });
    }
    return order.id;
  });
  return (await getRepairOrder(db, id))!;
}

export async function setGarageStatus(
  db: Database,
  input: { orderId: number; status: OpenGarageStatus; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!OPEN_GARAGE_STATUSES.includes(input.status)) throw new Error(t("garage.errors.statusInvalid"));
  await withTransaction(async () => {
    const order = await getOpenOrder(db, input.orderId);
    const starts = input.status === "in_progress" || input.status === "done";
    await db
      .update(schema.garageOrders)
      .set({ status: input.status, ...(starts && order.startedAt == null ? { startedAt: sql`CURRENT_TIMESTAMP` } : {}) })
      .where(eq(schema.garageOrders.id, order.id))
      .run();
    await logAction(db, {
      userId: input.userId,
      action: "set_repair_status",
      entity: "garage_order",
      entityId: order.id,
      metadata: { number: order.number, from: order.status, to: input.status },
    });
  });
}

export async function addGarageDeposit(
  db: Database,
  input: { orderId: number; amount: number; method: GaragePaymentMethod; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.method);
  assertValidAmount(input.amount);
  const amount = roundMoney(input.amount);
  await withTransaction(async () => {
    const order = await getOpenOrder(db, input.orderId);
    const deposit = roundMoney(order.deposit + amount);
    if (deposit > order.total) throw new Error(t("garage.errors.depositTooHigh"));
    await db.update(schema.garageOrders).set({ deposit }).where(eq(schema.garageOrders.id, order.id)).run();
    await db.insert(schema.payments).values({
      referenceType: GARAGE_DEPOSIT_KIND,
      referenceId: order.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: order.storeId,
    });
    await logAction(db, { userId: input.userId, action: "add_repair_deposit", entity: "garage_order", entityId: order.id, metadata: { number: order.number, amount } });
  });
}

// L'article sous lequel la main-d'œuvre est vendue : créé à la première facture, sans stock ni prix catalogue.
async function ensureLaborVariant(db: Database): Promise<number> {
  return withTransaction(async () => {
    const settings = await getSettings(db);
    if (settings.garageLaborVariantId != null) return settings.garageLaborVariantId;
    const product = await db
      .insert(schema.products)
      .values({ name: t("garage.laborProductName"), unit: "unite", purchasePrice: 0, salePrice: 0, lowStockThreshold: 0, isActive: false })
      .returning()
      .get();
    const variant = await db.insert(schema.productVariants).values({ productId: product.id, attributes: "{}" }).returning().get();
    await db.update(schema.businessSettings).set({ garageLaborVariantId: variant.id }).where(eq(schema.businessSettings.id, settings.id)).run();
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

export interface InvoiceRepairInput {
  orderId: number;
  /** « credit » : rien n'est encaissé maintenant, le reste devient une créance du client. */
  paymentMethod: GaragePaymentMethod | "credit";
  userId: number;
  /** Remise sur la facture (montant TTC) : soumise aux mêmes approbations qu'à la caisse. */
  discount?: number;
  /** Prix d'une pièce sous le catalogue, remise, crédit hors plafond. */
  approval?: ApprovalInput;
  /** Mécanicien commissionné sur la main-d'œuvre ; `undefined` = celui de l'ordre. */
  mechanicId?: number | null;
  /** Garantie sur la réparation, en mois (0 = aucune), et limite facultative en kilomètres. */
  warrantyMonths?: number;
  warrantyKm?: number | null;
  /** Prochain entretien du véhicule (rappel) ; absent = rappel inchangé. */
  nextServiceDate?: string;
  nextServiceNote?: string;
}

/** Facturation : la vente des pièces (sorties du stock à ce moment-là) et de la main-d'œuvre, acompte déduit. */
export async function invoiceRepairOrder(db: Database, input: InvoiceRepairInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.paymentMethod !== "credit") assertMethod(input.paymentMethod);
  const order = await getOpenOrder(db, input.orderId);
  if (order.status === "quote") throw new Error(t("garage.errors.quoteNotAccepted"));
  if (order.lines.length === 0) throw new Error(t("garage.errors.noLines"));
  const discount = roundMoney(input.discount ?? 0);
  if (!Number.isFinite(discount) || discount < 0) throw new Error(t("garage.errors.discountInvalid"));
  if (roundMoney(order.total - discount) < order.deposit) throw new Error(t("garage.errors.discountBelowDeposit"));
  const warrantyMonths = input.warrantyMonths ?? 0;
  const warrantyKm = input.warrantyKm ?? null;
  if (!Number.isInteger(warrantyMonths) || warrantyMonths < 0 || warrantyMonths > 60 || (warrantyKm != null && (!Number.isInteger(warrantyKm) || warrantyKm <= 0))) {
    throw new Error(t("garage.errors.warrantyInvalid"));
  }
  const nextService = input.nextServiceDate ? cleanServiceDate(input.nextServiceDate) : null;
  const mechanicId = input.mechanicId === undefined ? order.mechanicId : input.mechanicId;
  if (mechanicId != null && mechanicId !== order.mechanicId) await activeMechanic(db, mechanicId, order.storeId);
  const laborId = await ensureLaborVariant(db);
  const locations = await ensureLocationsForStore(db, order.storeId);
  const items = order.lines.map((l) => ({
    variantId: l.variantId ?? laborId,
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    ...(l.fromReserve ? { locationId: locations.reserve } : {}),
  }));
  const rates = await taxRates(db, items.map((i) => i.variantId));
  // `createSale` ouvre sa propre transaction ; l'extension « garage » y relit l'ordre, vérifie la vente et le clôt.
  const sale = await createSale(
    db,
    {
      userId: input.userId,
      customerId: order.customerId,
      saleMode: "form",
      items: items.map((i) => ({ ...i, taxRate: rates.get(i.variantId) ?? 0 })),
      paymentMethod: input.paymentMethod,
      amountPaid: input.paymentMethod === "credit" ? 0 : undefined,
      surfaceLocationId: locations.surface_vente,
      storeId: order.storeId,
      discount: discount || undefined,
      approval: input.approval,
      extensions: { [GARAGE_MODULE_ID]: { orderId: order.id, outcome: "invoiced", discount, mechanicId, warrantyMonths, warrantyKm } satisfies GarageSaleData },
    },
    actingPermissions,
  );
  if (nextService) await writeServiceReminder(db, order.vehicleId, nextService, input.nextServiceNote);
  return sale;
}

/** La vente d'un ordre facturé, pour (ré)imprimer son ticket : `amountPaid` compte l'acompte. */
export async function getRepairInvoice(db: Database, orderId: number) {
  const order = await getRepairOrder(db, orderId);
  if (!order || order.status !== "invoiced" || order.saleId == null) return null;
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, order.saleId)).get();
  if (!sale) return null;
  const payment = await getSalePayment(db, sale.id);
  return {
    order,
    sale,
    paymentMethod: payment?.method ?? (sale.paymentStatus === "paid" ? "cash" : "credit"),
    amountPaid: roundMoney(order.deposit + (payment?.amount ?? 0)),
  };
}

// ------------------------------------------------------------------------------------------ Garantie et entretien

/** Ordres facturés d'un véhicule dont la garantie court encore à la date `day` et au kilométrage relevé. */
export async function getActiveWarranties(db: Database, vehicleId: number, day = todayISO(), mileage?: number | null): Promise<RepairOrderWithLines[]> {
  const orders = await getVehicleHistory(db, vehicleId);
  return orders.filter(
    (o) =>
      o.status === "invoiced" &&
      o.warrantyUntil != null &&
      o.warrantyUntil >= day &&
      !(o.warrantyKm != null && o.mileage != null && mileage != null && mileage > o.mileage + o.warrantyKm),
  );
}

function cleanServiceDate(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new Error(t("garage.errors.serviceDateInvalid"));
  return date;
}

// Une nouvelle date efface le « message préparé » de la précédente.
async function writeServiceReminder(db: Database, vehicleId: number, date: string | null, note: string | undefined) {
  await db
    .update(schema.garageVehicles)
    .set({ nextServiceDate: date, nextServiceNote: date ? note?.trim() || null : null, remindedAt: null })
    .where(eq(schema.garageVehicles.id, vehicleId))
    .run();
}

/** Fixe, corrige ou efface (`date` null = fait) le rappel d'entretien d'un véhicule. */
export async function setServiceReminder(
  db: Database,
  input: { vehicleId: number; date: string | null; note?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const date = input.date ? cleanServiceDate(input.date) : null;
  await withTransaction(async () => {
    const vehicle = await db.select().from(schema.garageVehicles).where(eq(schema.garageVehicles.id, input.vehicleId)).get();
    if (!vehicle) throw new Error(t("garage.errors.vehicleMissing"));
    await writeServiceReminder(db, vehicle.id, date, input.note);
    await logAction(db, { userId: input.userId, action: "set_service_reminder", entity: "garage_vehicle", entityId: vehicle.id, metadata: { plate: vehicle.plate, date } });
  });
}

/** Note qu'un message a été préparé pour ce rappel (rien n'est envoyé par l'application). */
export async function markServiceReminded(db: Database, vehicleId: number, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await db.update(schema.garageVehicles).set({ remindedAt: sql`CURRENT_TIMESTAMP` }).where(eq(schema.garageVehicles.id, vehicleId)).run();
}

export const SERVICE_REMINDER_DAYS = 14;

/** Véhicules dont l'entretien est dépassé ou prévu dans les `days` jours, le plus ancien d'abord. */
export async function listServiceReminders(db: Database, day = todayISO(), days = SERVICE_REMINDER_DAYS): Promise<Vehicle[]> {
  const limit = new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
  return db
    .select()
    .from(schema.garageVehicles)
    .where(and(isNotNull(schema.garageVehicles.nextServiceDate), lte(schema.garageVehicles.nextServiceDate, limit)))
    .orderBy(asc(schema.garageVehicles.nextServiceDate), asc(schema.garageVehicles.id));
}

export interface CancelGarageOrderInput {
  orderId: number;
  /** Obligatoire. */
  reason: string;
  /** Pièces déjà posées (perte) : obligatoire pour un ordre commencé qui en porte, quantité 0 comprise. */
  usedParts?: UsedPart[];
  /** Obligatoire si un acompte a été versé. */
  deposit?: "refund" | "keep";
  refundMethod?: GaragePaymentMethod;
  userId: number;
  approval?: ApprovalInput;
}

export async function cancelRepairOrder(db: Database, input: CancelGarageOrderInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const order = await getOpenOrder(db, input.orderId);
  const reason = input.reason?.trim();
  if (!reason) throw new Error(t("garage.errors.reasonRequired"));
  const usedParts = input.usedParts ?? [];
  const used = usedParts.some((p) => p.quantity > 0);
  if ((order.startedAt != null || used) && !hasPermission(actingPermissions, "approve_actions")) throw new Error(t("garage.errors.cancelNeedsManager"));
  if (used) requirePermission(actingPermissions, "record_stock_losses");
  const partLines = order.lines.filter((l) => l.kind === "part");
  if (order.startedAt != null && partLines.some((l) => !usedParts.some((p) => p.lineId === l.id))) throw new Error(t("garage.errors.usedPartsRequired"));
  if (order.deposit > 0 && input.deposit !== "refund" && input.deposit !== "keep") {
    throw new Error(t("garage.errors.depositChoiceRequired"));
  }

  if (order.deposit > 0 && input.deposit === "keep") {
    // L'acompte conservé est une indemnité : vendu sans TVA et sans client (pas de points de fidélité).
    const laborId = await ensureLaborVariant(db);
    const locations = await ensureLocationsForStore(db, order.storeId);
    await createSale(
      db,
      {
        userId: input.userId,
        customerId: null,
        saleMode: "form",
        items: [{ variantId: laborId, quantity: 1, unitPrice: order.deposit, taxRate: 0 }],
        paymentMethod: "cash",
        surfaceLocationId: locations.surface_vente,
        storeId: order.storeId,
        extensions: { [GARAGE_MODULE_ID]: { orderId: order.id, outcome: "kept", cancellation: { reason, usedParts } } satisfies GarageSaleData },
      },
      actingPermissions,
    );
  } else {
    const refund = order.deposit > 0;
    const method = input.refundMethod ?? "cash";
    if (refund) {
      requirePermission(actingPermissions, "manage_refunds");
      assertMethod(method);
    }
    // Responsable vérifié hors transaction (son compteur d'essais doit survivre à un refus).
    const verifiedApproverId = refund ? await verifyApprovalInput(db, input.userId, input.approval) : null;
    await withTransaction(async () => {
      const current = await getOpenOrder(db, order.id);
      if (current.deposit > 0) {
        // Un acompte ajouté entre-temps : le choix se refait en connaissant le montant.
        if (!refund) throw new Error(t("garage.errors.depositChoiceRequired"));
        await checkApproval(db, { kind: "refund", amount: current.deposit, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: GARAGE_DEPOSIT_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.deposit,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await writeOffUsedParts(db, current, usedParts, input.userId);
      await db
        .update(schema.garageOrders)
        .set({ status: "cancelled", cancelReason: reason, depositOutcome: refund ? "refunded" : null, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.garageOrders.id, current.id))
        .run();
    });
  }
  const lost = order.lines.flatMap((l) => {
    const quantity = usedParts.find((p) => p.lineId === l.id)?.quantity ?? 0;
    return quantity > 0 ? [[l.variantId!, quantity] as const] : [];
  });
  await logAction(db, {
    userId: input.userId,
    action: "cancel_repair_order",
    entity: "garage_order",
    entityId: order.id,
    metadata: { number: order.number, reason, deposit: order.deposit, outcome: order.deposit > 0 ? input.deposit : null, parts: lost },
  });
}

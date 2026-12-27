import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { findOrCreateCustomerByNameAndPhone } from "../../services/CustomersService";
import { nextDocumentNumber } from "../../services/documentNumber";
import { createSale } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore } from "../../services/StockService";
import {
  BAKERY_DEPOSIT_KIND,
  BAKERY_DEPOSIT_REFUND_KIND,
  BAKERY_MODULE_ID,
  type BakeryOrderSaleData,
} from "./BakeryOrderExtensions";

// Commandes spéciales (gâteaux). Une commande réserve une date de retrait et encaisse un acompte, qui n'est PAS une
// vente : la vente est créée à la remise (le solde seul est alors encaissé), ou quand l'acompte est conservé après une
// annulation. Écritures réservées au Maître.

export type BakeryOrder = typeof schema.bakeryOrders.$inferSelect;
export type BakeryPaymentMethod = "cash" | "card" | "mobile_money";
export type PickupUrgency = "late" | "today" | "upcoming";

const METHODS: BakeryPaymentMethod[] = ["cash", "card", "mobile_money"];

/** Où en est le retrait d'une commande en attente, en jours locaux. */
export function pickupUrgency(pickupDate: string, today: string = todayISO()): PickupUrgency {
  return pickupDate < today ? "late" : pickupDate === today ? "today" : "upcoming";
}

function assertMethod(method: BakeryPaymentMethod) {
  if (!METHODS.includes(method)) throw new Error(t("bakery.orders.errors.methodInvalid"));
}

function assertPickup(date: string, time: string) {
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T12:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new Error(t("bakery.orders.errors.dateInvalid"));
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error(t("bakery.orders.errors.timeInvalid"));
}

async function getPendingOrder(db: Database, orderId: number): Promise<BakeryOrder> {
  const order = await db.select().from(schema.bakeryOrders).where(eq(schema.bakeryOrders.id, orderId)).get();
  if (!order || order.status !== "pending") throw new Error(t("bakery.orders.errors.notPending"));
  return order;
}

// L'article sous lequel les commandes sont vendues : créé à la première commande, sans stock ni prix catalogue (le prix
// est convenu commande par commande).
async function ensureOrderVariant(db: Database): Promise<number> {
  const settings = await getSettings(db);
  if (settings.bakeryOrderVariantId != null) return settings.bakeryOrderVariantId;
  const product = await db
    .insert(schema.products)
    .values({ name: t("bakery.orders.productName"), unit: "unite", purchasePrice: 0, salePrice: 0, lowStockThreshold: 0, isActive: false })
    .returning()
    .get();
  const variant = await db.insert(schema.productVariants).values({ productId: product.id, attributes: "{}" }).returning().get();
  await db.update(schema.businessSettings).set({ bakeryOrderVariantId: variant.id }).where(eq(schema.businessSettings.id, settings.id)).run();
  return variant.id;
}

export interface BakeryOrderIngredient {
  variantId: number;
  quantity: number;
}

// Remplace la liste des ingrédients d'une commande en attente. SANS transaction.
async function writeIngredients(db: Database, orderId: number, items: BakeryOrderIngredient[]) {
  const seen = new Set<number>();
  const orderVariant = (await getSettings(db)).bakeryOrderVariantId;
  for (const item of items) {
    if (!(Number.isFinite(item.quantity) && item.quantity > 0)) throw new Error(t("bakery.errors.quantityInvalid"));
    if (seen.has(item.variantId)) throw new Error(t("bakery.errors.duplicateIngredient"));
    seen.add(item.variantId);
    const variant = await db.select({ id: schema.productVariants.id }).from(schema.productVariants).where(eq(schema.productVariants.id, item.variantId)).get();
    if (!variant || item.variantId === orderVariant) throw new Error(t("bakery.errors.productNotFound"));
  }
  await db.delete(schema.bakeryOrderItems).where(eq(schema.bakeryOrderItems.orderId, orderId));
  for (const item of items) await db.insert(schema.bakeryOrderItems).values({ orderId, variantId: item.variantId, quantity: item.quantity });
}

/** Ingrédients saisis, par commande. */
export async function listBakeryOrderIngredients(db: Database, orderIds: number[]): Promise<Map<number, BakeryOrderIngredient[]>> {
  const rows = await inChunks(orderIds, (ids) => db.select().from(schema.bakeryOrderItems).where(inArray(schema.bakeryOrderItems.orderId, ids)).orderBy(asc(schema.bakeryOrderItems.id)));
  const byOrder = new Map<number, BakeryOrderIngredient[]>();
  for (const row of rows) byOrder.set(row.orderId, [...(byOrder.get(row.orderId) ?? []), { variantId: row.variantId, quantity: row.quantity }]);
  return byOrder;
}

export interface CreateBakeryOrderInput {
  storeId: number;
  customerId?: number;
  /** Client absent de la liste : retrouvé par téléphone ou par nom, sinon créé. */
  customerName?: string;
  customerPhone?: string;
  description: string;
  pickupDate: string;
  pickupTime: string;
  price: number;
  deposit: number;
  depositMethod?: BakeryPaymentMethod;
  /** Ingrédients consommés, sortis du stock à la remise. */
  ingredients?: BakeryOrderIngredient[];
  userId: number;
}

export async function createBakeryOrder(db: Database, input: CreateBakeryOrderInput, actingPermissions: PermissionSet): Promise<BakeryOrder> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const description = input.description.trim();
  if (!description) throw new Error(t("bakery.orders.errors.descriptionRequired"));
  assertPickup(input.pickupDate, input.pickupTime);
  if (input.pickupDate < todayISO()) throw new Error(t("bakery.orders.errors.datePast"));
  assertValidAmount(input.price);
  assertValidAmount(input.deposit, { allowZero: true });
  const price = roundMoney(input.price);
  const deposit = roundMoney(input.deposit);
  if (deposit > price) throw new Error(t("bakery.orders.errors.depositTooHigh"));
  const depositMethod = input.depositMethod ?? "cash";
  if (deposit > 0) assertMethod(depositMethod);
  const phone = input.customerPhone?.trim() || null;

  return withTransaction(async () => {
    const customer = input.customerId
      ? await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get()
      : input.customerName?.trim()
        ? await findOrCreateCustomerByNameAndPhone(db, input.customerName.trim(), phone ?? undefined)
        : undefined;
    if (!customer) throw new Error(t("bakery.orders.errors.customerRequired"));
    await ensureOrderVariant(db);

    const order = await db
      .insert(schema.bakeryOrders)
      .values({
        number: await nextDocumentNumber(db, schema.bakeryOrders, "CMD"),
        storeId: input.storeId,
        customerId: customer.id,
        customerName: customer.fullName,
        customerPhone: phone ?? customer.phone,
        description,
        pickupDate: input.pickupDate,
        pickupTime: input.pickupTime,
        price,
        deposit,
        depositMethod: deposit > 0 ? depositMethod : null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    await writeIngredients(db, order.id, input.ingredients ?? []);
    if (deposit > 0) {
      await db.insert(schema.payments).values({
        referenceType: BAKERY_DEPOSIT_KIND,
        referenceId: order.id,
        method: depositMethod,
        amount: deposit,
        receivedBy: input.userId,
        storeId: input.storeId,
      });
    }
    await logAction(db, { userId: input.userId, action: "create_bakery_order", entity: "bakery_order", entityId: order.id, metadata: { number: order.number, price, deposit } });
    return order;
  });
}

export interface UpdateBakeryOrderInput {
  orderId: number;
  description: string;
  pickupDate: string;
  pickupTime: string;
  price: number;
  /** Absent = ingrédients inchangés. */
  ingredients?: BakeryOrderIngredient[];
  userId: number;
  approval?: ApprovalInput;
}

/** Corrige une commande en attente. L'acompte déjà encaissé ne change pas ; baisser le prix demande un responsable. */
export async function updateBakeryOrder(db: Database, input: UpdateBakeryOrderInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const description = input.description.trim();
  if (!description) throw new Error(t("bakery.orders.errors.descriptionRequired"));
  assertPickup(input.pickupDate, input.pickupTime);
  assertValidAmount(input.price);
  const price = roundMoney(input.price);
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);
  await withTransaction(async () => {
    const order = await getPendingOrder(db, input.orderId);
    // Une commande en retard garde sa date ; on ne la déplace pas vers un autre jour passé.
    if (input.pickupDate !== order.pickupDate && input.pickupDate < todayISO()) throw new Error(t("bakery.orders.errors.datePast"));
    if (price < order.deposit) throw new Error(t("bakery.orders.errors.priceBelowDeposit"));
    // Toute baisse du prix convenu, quel que soit le réglage des approbations.
    const approvedBy = price < order.price
      ? await checkApproval(db, { kind: "price", amount: roundMoney(order.price - price), userId: input.userId, actingPermissions, verifiedApproverId, thresholdOverride: 0 })
      : null;
    if (input.ingredients) await writeIngredients(db, order.id, input.ingredients);
    await db
      .update(schema.bakeryOrders)
      .set({ description, pickupDate: input.pickupDate, pickupTime: input.pickupTime, price })
      .where(eq(schema.bakeryOrders.id, order.id))
      .run();
    await logAction(db, {
      userId: input.userId,
      action: "update_bakery_order",
      entity: "bakery_order",
      entityId: order.id,
      metadata: { number: order.number, priceBefore: order.price, price, pickupDate: input.pickupDate, ...(approvedBy != null ? { approvedBy } : {}) },
    });
  });
}

/** Acompte supplémentaire sur une commande en attente (jamais au-delà du prix). */
export async function addBakeryOrderDeposit(
  db: Database,
  input: { orderId: number; amount: number; method: BakeryPaymentMethod; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertValidAmount(input.amount);
  assertMethod(input.method);
  const amount = roundMoney(input.amount);
  await withTransaction(async () => {
    const order = await getPendingOrder(db, input.orderId);
    const deposit = roundMoney(order.deposit + amount);
    if (deposit > order.price) throw new Error(t("bakery.orders.errors.depositTooHigh"));
    await db.insert(schema.payments).values({ referenceType: BAKERY_DEPOSIT_KIND, referenceId: order.id, method: input.method, amount, receivedBy: input.userId, storeId: order.storeId });
    await db.update(schema.bakeryOrders).set({ deposit, depositMethod: input.method }).where(eq(schema.bakeryOrders.id, order.id)).run();
    await logAction(db, { userId: input.userId, action: "add_bakery_order_deposit", entity: "bakery_order", entityId: order.id, metadata: { number: order.number, amount, deposit } });
  });
}

// La vente d'une commande (remise, ou acompte conservé). `createSale` ouvre sa propre transaction ; l'extension
// « boulangerie » y relit la commande, vérifie la vente et la clôt.
async function sellOrder(
  db: Database,
  order: BakeryOrder,
  outcome: BakeryOrderSaleData["outcome"],
  paymentMethod: BakeryPaymentMethod,
  userId: number,
  actingPermissions: PermissionSet,
  reason?: string,
) {
  const settings = await getSettings(db);
  const variantId = settings.bakeryOrderVariantId!;
  const product = await db
    .select({ taxRate: schema.products.taxRate })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  // Un acompte conservé est une indemnité, pas une vente de marchandise : sans TVA.
  const taxRate = outcome === "delivered" && settings.taxEnabled ? (product?.taxRate ?? settings.defaultTaxRate ?? 0) : 0;
  const locations = await ensureLocationsForStore(db, order.storeId);
  return createSale(
    db,
    {
      userId,
      // Acompte conservé : pas de client sur la vente, donc pas de points de fidélité pour une commande annulée.
      customerId: outcome === "delivered" ? order.customerId : null,
      saleMode: "form",
      items: [{ variantId, quantity: 1, unitPrice: outcome === "delivered" ? order.price : order.deposit, taxRate }],
      paymentMethod,
      surfaceLocationId: locations.surface_vente,
      storeId: order.storeId,
      extensions: { [BAKERY_MODULE_ID]: { orderId: order.id, outcome, reason } satisfies BakeryOrderSaleData },
    },
    actingPermissions,
  );
}

/** Remise de la commande : encaisse le solde et crée la vente du prix convenu. */
export async function completeBakeryOrder(
  db: Database,
  input: { orderId: number; paymentMethod: BakeryPaymentMethod; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  assertMethod(input.paymentMethod);
  const order = await getPendingOrder(db, input.orderId);
  return sellOrder(db, order, "delivered", input.paymentMethod, input.userId, actingPermissions);
}

export interface CancelBakeryOrderInput {
  orderId: number;
  /** Motif, toujours obligatoire. */
  reason: string;
  /** Obligatoire si un acompte a été versé. */
  deposit?: "refund" | "keep";
  refundMethod?: BakeryPaymentMethod;
  userId: number;
  approval?: ApprovalInput;
}

export async function cancelBakeryOrder(db: Database, input: CancelBakeryOrderInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = input.reason?.trim();
  if (!reason) throw new Error(t("bakery.errors.reasonRequired"));
  const order = await getPendingOrder(db, input.orderId);
  if (order.deposit > 0 && input.deposit !== "refund" && input.deposit !== "keep") {
    throw new Error(t("bakery.orders.errors.depositChoiceRequired"));
  }

  if (order.deposit > 0 && input.deposit === "keep") {
    await sellOrder(db, order, "kept", (order.depositMethod as BakeryPaymentMethod | null) ?? "cash", input.userId, actingPermissions, reason);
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
      const current = await getPendingOrder(db, order.id);
      if (refund) {
        await checkApproval(db, { kind: "refund", amount: current.deposit, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: BAKERY_DEPOSIT_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.deposit,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await db
        .update(schema.bakeryOrders)
        .set({ status: "cancelled", depositOutcome: refund ? "refunded" : null, cancelReason: reason, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.bakeryOrders.id, current.id))
        .run();
    });
  }
  await logAction(db, {
    userId: input.userId,
    action: "cancel_bakery_order",
    entity: "bakery_order",
    entityId: order.id,
    metadata: { number: order.number, deposit: order.deposit, outcome: order.deposit > 0 ? input.deposit : null, reason },
  });
}

export interface BakeryOrderList {
  /** Toutes les commandes en attente, de la plus proche à la plus lointaine. */
  pending: BakeryOrder[];
  /** Les dernières commandes remises ou annulées. */
  closed: BakeryOrder[];
}

export async function listBakeryOrders(db: Database, storeId: number): Promise<BakeryOrderList> {
  const pending = await db
    .select()
    .from(schema.bakeryOrders)
    .where(and(eq(schema.bakeryOrders.storeId, storeId), eq(schema.bakeryOrders.status, "pending")))
    .orderBy(asc(schema.bakeryOrders.pickupDate), asc(schema.bakeryOrders.pickupTime), asc(schema.bakeryOrders.id));
  const closed = await db
    .select()
    .from(schema.bakeryOrders)
    .where(and(eq(schema.bakeryOrders.storeId, storeId), ne(schema.bakeryOrders.status, "pending")))
    .orderBy(desc(schema.bakeryOrders.pickupDate), desc(schema.bakeryOrders.id))
    .limit(50);
  return { pending, closed };
}

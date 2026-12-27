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
import { getStockExemptVariants } from "../../services/saleExtensions";
import { createSale, type SaleItemInput } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore, getSellableQuantity } from "../../services/StockService";
import { ensureInternalVariant, internalSaleTaxRate } from "./internalArticles";
import {
  MATERIAUX_ORDER_DEPOSIT_KIND,
  MATERIAUX_ORDER_ID,
  MATERIAUX_ORDER_REFUND_KIND,
  type MateriauxOrderSaleData,
} from "./MateriauxOrderExtensions";
import { MATERIAUX_MODULE_ID, variantLabels, type MateriauxSaleData } from "./MateriauxService";

// Commandes avant arrivage : le client commande une marchandise qui n'est pas (toute) là et peut verser une avance.
// Le stock n'est pas touché : la commande n'est qu'une promesse. Quand la marchandise est reçue (achat fournisseur
// normal), « Servir » crée la vente ordinaire, avance déduite ; le stock sort à ce moment-là. Maître seulement.

export type MateriauxOrder = typeof schema.materiauxOrders.$inferSelect;
export type MateriauxPaymentMethod = "cash" | "card" | "mobile_money";

const METHODS: MateriauxPaymentMethod[] = ["cash", "card", "mobile_money"];
const EPSILON = 1e-9;
const round = (n: number) => Math.round(n * 1e6) / 1e6;

function assertMethod(method: MateriauxPaymentMethod) {
  if (!METHODS.includes(method)) throw new Error(t("materiaux.orders.errors.method"));
}

async function getPendingOrder(db: Database, orderId: number): Promise<MateriauxOrder> {
  const order = await db.select().from(schema.materiauxOrders).where(eq(schema.materiauxOrders.id, orderId)).get();
  if (!order || order.status !== "pending") throw new Error(t("materiaux.orders.errors.notPending"));
  return order;
}

export interface CreateMateriauxOrderInput {
  storeId: number;
  customerId?: number;
  /** Client absent de la liste : retrouvé par téléphone ou par nom, sinon créé. */
  customerName?: string;
  customerPhone?: string;
  lines: { variantId: number; quantity: number; unitPrice: number }[];
  deposit: number;
  depositMethod?: MateriauxPaymentMethod;
  /** Arrivage attendu (AAAA-MM-JJ), facultatif. */
  expectedDate?: string;
  note?: string;
  userId: number;
}

export async function createMateriauxOrder(db: Database, input: CreateMateriauxOrderInput, actingPermissions: PermissionSet): Promise<MateriauxOrder> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.lines.length === 0) throw new Error(t("materiaux.orders.errors.linesRequired"));
  if (new Set(input.lines.map((l) => l.variantId)).size !== input.lines.length) throw new Error(t("materiaux.orders.errors.duplicateLine"));
  for (const line of input.lines) {
    if (!(line.quantity > 0) || !Number.isFinite(line.quantity)) throw new Error(t("materiaux.errors.quantity"));
    assertValidAmount(line.unitPrice);
  }
  assertValidAmount(input.deposit, { allowZero: true });
  const total = roundMoney(input.lines.reduce((n, l) => n + roundMoney(l.quantity * l.unitPrice), 0));
  const deposit = roundMoney(input.deposit);
  if (deposit > total) throw new Error(t("materiaux.orders.errors.depositTooHigh"));
  const depositMethod = input.depositMethod ?? "cash";
  if (deposit > 0) assertMethod(depositMethod);
  const expectedDate = input.expectedDate?.trim() || null;
  if (expectedDate && !/^\d{4}-\d{2}-\d{2}$/.test(expectedDate)) throw new Error(t("materiaux.orders.errors.date"));
  if (expectedDate && expectedDate < todayISO()) throw new Error(t("materiaux.orders.errors.date"));
  const phone = input.customerPhone?.trim() || null;

  return withTransaction(async () => {
    const customer = input.customerId
      ? await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get()
      : input.customerName?.trim()
        ? await findOrCreateCustomerByNameAndPhone(db, input.customerName.trim(), phone ?? undefined)
        : undefined;
    if (!customer) throw new Error(t("materiaux.orders.errors.customerRequired"));
    const exempt = await getStockExemptVariants(db, input.lines.map((l) => l.variantId));
    if (exempt.size > 0) throw new Error(t("materiaux.orders.errors.noStockArticle"));

    const order = await db
      .insert(schema.materiauxOrders)
      .values({
        number: await nextDocumentNumber(db, schema.materiauxOrders, "CMA"),
        storeId: input.storeId,
        customerId: customer.id,
        customerName: customer.fullName,
        customerPhone: phone ?? customer.phone,
        expectedDate,
        note: input.note?.trim() || null,
        total,
        deposit,
        depositMethod: deposit > 0 ? depositMethod : null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    for (const line of input.lines) await db.insert(schema.materiauxOrderLines).values({ orderId: order.id, ...line });
    if (deposit > 0) {
      await db.insert(schema.payments).values({
        referenceType: MATERIAUX_ORDER_DEPOSIT_KIND,
        referenceId: order.id,
        method: depositMethod,
        amount: deposit,
        receivedBy: input.userId,
        storeId: input.storeId,
      });
    }
    await logAction(db, { userId: input.userId, action: "materiaux_order_create", entity: "materiaux_order", entityId: order.id, metadata: { number: order.number, total, deposit } });
    return order;
  });
}

export interface ServeMateriauxOrderInput {
  orderId: number;
  /** « credit » : le solde reste dû par le client (mêmes droits et plafonds qu'à la caisse). */
  paymentMethod: MateriauxPaymentMethod | "credit";
  /** Vrai : la marchandise reste sur le parc, à enlever en plusieurs fois (frais de camion possibles). */
  later: boolean;
  userId: number;
  approval?: ApprovalInput;
}

/** La marchandise est là : la vente du prix convenu, avance déduite. Sort de la surface de vente puis de la réserve. */
export async function serveMateriauxOrder(db: Database, input: ServeMateriauxOrderInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.paymentMethod !== "credit") assertMethod(input.paymentMethod);
  const order = await getPendingOrder(db, input.orderId);
  const lines = await db.select().from(schema.materiauxOrderLines).where(eq(schema.materiauxOrderLines.orderId, order.id)).orderBy(asc(schema.materiauxOrderLines.id));
  const locations = await ensureLocationsForStore(db, order.storeId);
  const settings = await getSettings(db);
  const taxes = await inChunks([...new Set(lines.map((l) => l.variantId))], (ids) =>
    db
      .select({ variantId: schema.productVariants.id, taxRate: schema.products.taxRate })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  const items: SaleItemInput[] = [];
  for (const line of lines) {
    const taxRate = settings.taxEnabled ? (taxes.find((x) => x.variantId === line.variantId)?.taxRate ?? settings.defaultTaxRate ?? 0) : 0;
    const surface = (await getSellableQuantity(db, line.variantId, locations.surface_vente)).sellable;
    const reserve = (await getSellableQuantity(db, line.variantId, locations.reserve)).sellable;
    if (line.quantity > surface + reserve + EPSILON) throw new Error(t("materiaux.orders.errors.notArrived"));
    const fromSurface = round(Math.max(0, Math.min(surface, line.quantity)));
    const fromReserve = round(line.quantity - fromSurface);
    const base = { variantId: line.variantId, unitPrice: line.unitPrice, taxRate };
    if (fromSurface > EPSILON) items.push({ ...base, quantity: fromSurface });
    if (fromReserve > EPSILON) items.push({ ...base, quantity: fromReserve, locationId: locations.reserve });
  }
  const sale = await createSale(
    db,
    {
      userId: input.userId,
      customerId: order.customerId,
      saleMode: "form",
      items,
      paymentMethod: input.paymentMethod,
      ...(input.paymentMethod === "credit" ? { amountPaid: 0 } : {}),
      surfaceLocationId: locations.surface_vente,
      storeId: order.storeId,
      approval: input.approval,
      extensions: {
        [MATERIAUX_ORDER_ID]: { orderId: order.id, outcome: "served" } satisfies MateriauxOrderSaleData,
        ...(input.later ? { [MATERIAUX_MODULE_ID]: { lines: lines.map((l) => ({ variantId: l.variantId, later: l.quantity })) } satisfies MateriauxSaleData } : {}),
      },
    },
    actingPermissions,
  );
  await logAction(db, { userId: input.userId, action: "materiaux_order_serve", entity: "materiaux_order", entityId: order.id, metadata: { number: order.number, saleId: sale.id } });
  return sale;
}

export interface CancelMateriauxOrderInput {
  orderId: number;
  /** Obligatoire si une avance a été versée. */
  deposit?: "refund" | "keep";
  refundMethod?: MateriauxPaymentMethod;
  userId: number;
  approval?: ApprovalInput;
}

export async function cancelMateriauxOrder(db: Database, input: CancelMateriauxOrderInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const order = await getPendingOrder(db, input.orderId);
  if (order.deposit > 0 && input.deposit !== "refund" && input.deposit !== "keep") throw new Error(t("materiaux.orders.errors.depositChoiceRequired"));

  if (order.deposit > 0 && input.deposit === "keep") {
    // Avance gardée : une indemnité, sans TVA ni client (pas de points pour une commande annulée).
    const variantId = await withTransaction(() => ensureInternalVariant(db, "materiauxDepositVariantId", t("materiaux.orders.keptProductName")));
    const locations = await ensureLocationsForStore(db, order.storeId);
    await createSale(
      db,
      {
        userId: input.userId,
        customerId: null,
        saleMode: "form",
        items: [{ variantId, quantity: 1, unitPrice: order.deposit, taxRate: 0 }],
        paymentMethod: (order.depositMethod as MateriauxPaymentMethod | null) ?? "cash",
        surfaceLocationId: locations.surface_vente,
        storeId: order.storeId,
        extensions: { [MATERIAUX_ORDER_ID]: { orderId: order.id, outcome: "kept" } satisfies MateriauxOrderSaleData },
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
      const current = await getPendingOrder(db, order.id);
      if (refund) {
        await checkApproval(db, { kind: "refund", amount: current.deposit, userId: input.userId, actingPermissions, verifiedApproverId });
        await db.insert(schema.payments).values({
          referenceType: MATERIAUX_ORDER_REFUND_KIND,
          referenceId: current.id,
          method,
          amount: current.deposit,
          receivedBy: input.userId,
          storeId: current.storeId,
        });
      }
      await db
        .update(schema.materiauxOrders)
        .set({ status: "cancelled", depositOutcome: refund ? "refunded" : null, closedBy: input.userId, closedAt: sql`CURRENT_TIMESTAMP` })
        .where(eq(schema.materiauxOrders.id, current.id))
        .run();
    });
  }
  await logAction(db, {
    userId: input.userId,
    action: "materiaux_order_cancel",
    entity: "materiaux_order",
    entityId: order.id,
    metadata: { number: order.number, deposit: order.deposit },
  });
}

export interface MateriauxOrderLineView {
  variantId: number;
  label: string;
  quantity: number;
  unitPrice: number;
  /** Stock vendable (surface + réserve) qui revient à cette ligne, les commandes les plus anciennes servies d'abord. */
  available: number;
}

export interface MateriauxOrderView extends MateriauxOrder {
  lines: MateriauxOrderLineView[];
  /** Tout est là : la commande peut être servie. */
  ready: boolean;
}

export async function listMateriauxOrders(db: Database, storeId: number): Promise<{ pending: MateriauxOrderView[]; closed: MateriauxOrderView[] }> {
  const table = schema.materiauxOrders;
  const pending = await db.select().from(table).where(and(eq(table.storeId, storeId), eq(table.status, "pending"))).orderBy(asc(table.id));
  const closed = await db.select().from(table).where(and(eq(table.storeId, storeId), ne(table.status, "pending"))).orderBy(desc(table.id)).limit(50);
  const ids = [...pending, ...closed].map((o) => o.id);
  const lines = await inChunks(ids, (chunk) =>
    db.select().from(schema.materiauxOrderLines).where(inArray(schema.materiauxOrderLines.orderId, chunk)),
  );
  lines.sort((a, b) => a.id - b.id);
  const labels = await variantLabels(db, lines.map((l) => l.variantId));
  const locations = await ensureLocationsForStore(db, storeId);
  const pool = new Map<number, number>();
  for (const variantId of new Set(lines.map((l) => l.variantId))) {
    const surface = (await getSellableQuantity(db, variantId, locations.surface_vente)).sellable;
    const reserve = (await getSellableQuantity(db, variantId, locations.reserve)).sellable;
    pool.set(variantId, round(Math.max(0, surface + reserve)));
  }
  const view = (order: MateriauxOrder, allocate: boolean): MateriauxOrderView => {
    const own = lines
      .filter((l) => l.orderId === order.id)
      .map((l) => {
        const available = allocate ? Math.min(l.quantity, pool.get(l.variantId) ?? 0) : 0;
        if (allocate) pool.set(l.variantId, round((pool.get(l.variantId) ?? 0) - available));
        return { variantId: l.variantId, label: labels.get(l.variantId) ?? "", quantity: l.quantity, unitPrice: l.unitPrice, available };
      });
    return { ...order, lines: own, ready: allocate && own.every((l) => l.available >= l.quantity - EPSILON) };
  };
  return { pending: pending.map((o) => view(o, true)), closed: closed.map((o) => view(o, false)) };
}

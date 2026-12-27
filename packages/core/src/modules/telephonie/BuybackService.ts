import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatAmount, t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import type { ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { nextDocumentNumber } from "../../services/documentNumber";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { createPurchase } from "../../services/PurchasesService";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { registerPurchaseExtension, registerSaleExtension, registerSalePrepayment } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";
import { MIN_SERIAL_LENGTH, normalizeSerial, splitDualSerial } from "./serials";
import { getVariantProfiles, registerUnitsInTx } from "./TelephonieService";

// Rachat d'un appareil d'occasion à un particulier. La marchandise entre par un achat ordinaire (stock, coût du lot,
// caisse, comptabilité : rien de propre à écrire), et cette table garde qui l'a vendue. Reprise en troc : la valeur
// n'est pas donnée au client, elle reste due jusqu'à être déduite d'une vente. Écritures réservées au Maître.

export type Buyback = typeof schema.telephonieBuybacks.$inferSelect;
export type BuybackMethod = "cash" | "card" | "mobile_money" | "trade_in";

export const BUYBACK_EXTENSION_ID = "telephonie-buyback";
export const TRADE_IN_EXTENSION_ID = "telephonie-tradein";
const TRADE_IN_KIND = "phone_trade_in";
const TRADE_IN_PAYOUT_KIND = "phone_trade_in_payout";
const METHODS: BuybackMethod[] = ["cash", "card", "mobile_money", "trade_in"];

/** Vente : `extensions["telephonie-tradein"]`. */
export interface TradeInSaleData {
  buybackId: number;
}

export interface BuybackInput {
  storeId: number;
  variantId: number;
  /** IMEI ou numéro de série ; « IMEI1 + IMEI2 » pour un double SIM. */
  serial: string;
  sellerName: string;
  sellerPhone?: string;
  sellerIdType?: string;
  sellerIdNumber: string;
  conditionNotes?: string;
  price: number;
  method: BuybackMethod;
  userId: number;
  approval?: ApprovalInput;
}

type PurchaseData = Omit<BuybackInput, "approval">;

// Le fournisseur sous lequel les rachats sont enregistrés dans les achats : créé au premier rachat.
async function ensureBuybackSupplier(db: Database, userId: number): Promise<number> {
  return withTransaction(async () => {
    const settings = await getSettings(db);
    const known = settings.telephonieBuybackSupplierId;
    if (known != null) {
      const supplier = await db.select({ id: schema.suppliers.id }).from(schema.suppliers).where(eq(schema.suppliers.id, known)).get();
      if (supplier) return supplier.id;
    }
    const supplier = await db.insert(schema.suppliers).values({ name: t("telephonie.buybacks.supplierName") }).returning().get();
    await db.update(schema.businessSettings).set({ telephonieBuybackSupplierId: supplier.id }).where(eq(schema.businessSettings.id, settings.id)).run();
    await logAction(db, { userId, action: "create_supplier", entity: "supplier", entityId: supplier.id, metadata: { name: supplier.name } });
    return supplier.id;
  });
}

export async function createBuyback(db: Database, input: BuybackInput, actingPermissions: PermissionSet): Promise<Buyback> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_purchases");
  // En achats à deux temps, l'entrée en stock reste le droit de la personne qui réceptionne.
  if ((await getSettings(db)).requirePurchaseReceipt) requirePermission(actingPermissions, "receive_purchases");

  const sellerName = input.sellerName.trim();
  const sellerIdNumber = input.sellerIdNumber.trim();
  if (!sellerName) throw new Error(t("telephonie.errors.sellerNameRequired"));
  if (!sellerIdNumber) throw new Error(t("telephonie.errors.sellerIdRequired"));
  const serial = normalizeSerial(input.serial);
  const numbers = splitDualSerial(serial);
  if (numbers.length === 0 || numbers.some((n) => n.length < MIN_SERIAL_LENGTH)) throw new Error(t("telephonie.errors.serialTooShort", { serial }));
  assertValidAmount(input.price);
  if (!METHODS.includes(input.method)) throw new Error(t("telephonie.errors.methodInvalid"));
  const profile = (await getVariantProfiles(db, [input.variantId])).get(input.variantId);
  if (!profile?.trackSerial) throw new Error(t("telephonie.errors.notTracked"));

  const price = roundMoney(input.price);
  const { approval, ...rest } = input;
  const data: PurchaseData = { ...rest, serial, sellerName, sellerIdNumber, price };
  const supplierId = await ensureBuybackSupplier(db, input.userId);
  const purchase = await createPurchase(
    db,
    {
      userId: input.userId,
      supplierId,
      storeId: input.storeId,
      items: [{ variantId: input.variantId, quantity: 1, unitCost: price }],
      // En troc, l'achat est réglé par une compensation en espèces : aussitôt reçue comme avoir, le tiroir ne bouge pas.
      paymentMethod: input.method === "trade_in" ? "cash" : input.method,
      immediate: true,
      approval,
      extensions: { [BUYBACK_EXTENSION_ID]: data },
    },
    actingPermissions,
  );
  return (await db.select().from(schema.telephonieBuybacks).where(eq(schema.telephonieBuybacks.purchaseId, purchase.id)).get())!;
}

// Dans la transaction de l'achat : le registre du vendeur, le numéro de l'appareil et l'avoir de reprise.
registerPurchaseExtension(BUYBACK_EXTENSION_ID, async (ctx) => {
  const data = ctx.data as PurchaseData;
  await registerUnitsInTx(ctx.db, { variantId: data.variantId, serials: [data.serial], userId: ctx.userId, purchaseId: ctx.purchaseId, buyback: true });
  const [serial, serial2 = null] = splitDualSerial(data.serial) as [string, string?];
  const buyback = await ctx.db
    .insert(schema.telephonieBuybacks)
    .values({
      number: await nextDocumentNumber(ctx.db, schema.telephonieBuybacks, "RAC"),
      storeId: ctx.storeId,
      variantId: data.variantId,
      serial,
      serial2,
      sellerName: data.sellerName,
      sellerPhone: data.sellerPhone?.trim() || null,
      sellerIdType: data.sellerIdType?.trim() || null,
      sellerIdNumber: data.sellerIdNumber,
      conditionNotes: data.conditionNotes?.trim() || null,
      price: data.price,
      method: data.method,
      purchaseId: ctx.purchaseId,
      createdBy: ctx.userId,
    })
    .returning()
    .get();
  if (data.method === "trade_in") {
    await ctx.db.insert(schema.payments).values({ referenceType: TRADE_IN_KIND, referenceId: buyback.id, method: "cash", amount: data.price, receivedBy: ctx.userId, storeId: ctx.storeId });
  }
  // Ni nom ni pièce d'identité au journal.
  await logAction(ctx.db, { userId: ctx.userId, action: "create_buyback", entity: "telephonie_buyback", entityId: buyback.id, metadata: { number: buyback.number, variantId: data.variantId, price: data.price, method: data.method } });
});

async function openTradeIn(db: Database, buybackId: number): Promise<Buyback> {
  const buyback = await db.select().from(schema.telephonieBuybacks).where(eq(schema.telephonieBuybacks.id, buybackId)).get();
  if (!buyback || buyback.method !== "trade_in" || buyback.closedAt) throw new Error(t("telephonie.errors.tradeInClosed"));
  return buyback;
}

registerPaymentKind({ referenceType: TRADE_IN_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: TRADE_IN_PAYOUT_KIND, drawer: -1, cashFlow: "out" });

registerSalePrepayment(TRADE_IN_EXTENSION_ID, {
  collect: async (db, data) => (await openTradeIn(db, (data as TradeInSaleData).buybackId)).price,
  paidFor: async (db, saleId) => {
    const rows = await db.select({ price: schema.telephonieBuybacks.price }).from(schema.telephonieBuybacks).where(eq(schema.telephonieBuybacks.saleId, saleId));
    return rows.reduce((sum, r) => sum + r.price, 0);
  },
});

registerSaleExtension(TRADE_IN_EXTENSION_ID, async (ctx) => {
  assertMasterOnly("operation");
  const buyback = await openTradeIn(ctx.db, (ctx.data as TradeInSaleData).buybackId);
  if (buyback.storeId !== ctx.storeId) throw new Error(t("telephonie.errors.tradeInClosed"));
  const sale = (await ctx.db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get())!;
  const paid = await ctx.db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.payments.amount}), 0)` })
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "sale"), eq(schema.payments.referenceId, ctx.saleId)))
    .get();
  // La reprise ne rend pas de monnaie : elle ne dépasse pas la vente, et le client ne paie que le reste.
  if (buyback.price + Number(paid?.amount ?? 0) > sale.total + 0.005) throw new Error(t("telephonie.errors.tradeInTooHigh"));
  await ctx.db.update(schema.telephonieBuybacks).set({ saleId: ctx.saleId, closedAt: sql`CURRENT_TIMESTAMP` }).where(eq(schema.telephonieBuybacks.id, buyback.id)).run();
});

/** Le client n'achète finalement rien : la valeur de la reprise lui est payée. */
export async function payOutTradeIn(
  db: Database,
  input: { buybackId: number; method: Exclude<BuybackMethod, "trade_in">; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_purchases");
  if (!METHODS.includes(input.method) || (input.method as BuybackMethod) === "trade_in") throw new Error(t("telephonie.errors.methodInvalid"));
  await withTransaction(async () => {
    const buyback = await openTradeIn(db, input.buybackId);
    await db.insert(schema.payments).values({ referenceType: TRADE_IN_PAYOUT_KIND, referenceId: buyback.id, method: input.method, amount: buyback.price, receivedBy: input.userId, storeId: buyback.storeId });
    await db.update(schema.telephonieBuybacks).set({ closedAt: sql`CURRENT_TIMESTAMP` }).where(eq(schema.telephonieBuybacks.id, buyback.id)).run();
    await logAction(db, { userId: input.userId, action: "pay_out_trade_in", entity: "telephonie_buyback", entityId: buyback.id, metadata: { number: buyback.number, amount: buyback.price, method: input.method } });
  });
}

export async function listBuybacks(db: Database, storeId: number): Promise<Buyback[]> {
  return db.select().from(schema.telephonieBuybacks).where(eq(schema.telephonieBuybacks.storeId, storeId)).orderBy(desc(schema.telephonieBuybacks.id)).limit(100);
}

/** Reprises en attente d'être déduites d'une vente. */
export async function listOpenTradeIns(db: Database, storeId: number): Promise<Buyback[]> {
  const table = schema.telephonieBuybacks;
  return db
    .select()
    .from(table)
    .where(and(eq(table.storeId, storeId), eq(table.method, "trade_in"), isNull(table.closedAt)))
    .orderBy(asc(table.id));
}

registerBalanceLiability(TRADE_IN_EXTENSION_ID, async ({ db, utcTo }) => {
  const table = schema.telephonieBuybacks;
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${table.price}), 0)` })
    .from(table)
    .where(and(eq(table.method, "trade_in"), lte(table.createdAt, utcTo), or(isNull(table.closedAt), gt(table.closedAt, utcTo))))
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("telephonie.buybacks.balanceLiability"), amount };
});

registerTreasuryEntries(TRADE_IN_EXTENSION_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const conditions = [
    inArray(schema.payments.referenceType, [TRADE_IN_KIND, TRADE_IN_PAYOUT_KIND]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const buybacks = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.telephonieBuybacks).where(inArray(schema.telephonieBuybacks.id, ids)),
  );
  const numbers = new Map(buybacks.map((b) => [b.id, b.number]));
  return payments.map((p) => {
    const payout = p.referenceType === TRADE_IN_PAYOUT_KIND;
    const number = numbers.get(p.referenceId) ?? String(p.referenceId);
    return {
      at: p.createdAt,
      piece: number,
      label: t(payout ? "telephonie.buybacks.journal.payout" : "telephonie.buybacks.journal.tradeIn", { number }),
      method: p.method,
      amount: payout ? -p.amount : p.amount,
    };
  });
});

registerReceiptExtras(TRADE_IN_EXTENSION_ID, async (db, saleId) => {
  const rows = await db.select().from(schema.telephonieBuybacks).where(eq(schema.telephonieBuybacks.saleId, saleId));
  return { notes: rows.map((b) => t("telephonie.buybacks.receiptNote", { number: b.number, amount: formatAmount(b.price) })) };
});

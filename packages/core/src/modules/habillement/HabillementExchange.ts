import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { formatAmountPlain, t } from "@gestion-boutique/i18n";
import { and, eq, inArray } from "drizzle-orm";
import { invoiceDiscountFactor, roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import type { ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { getActivePromotionsWithProducts } from "../../services/PromotionsService";
import { createRefund, getRefundedQuantities, type RefundItemInput, type RefundMethod } from "../../services/RefundsService";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { createSale, type CreateSaleInput, type SaleItemInput } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { registerSaleExtension } from "../../services/saleExtensions";
import {
  applyVoucherInSale,
  getLateReturn,
  getVoucherRestitution,
  listRefundVouchers,
  VOUCHER_EXTENSION,
} from "./HabillementVouchers";

// Échange d'article : un remboursement de ce qui revient + une vente de ce qui part, par les deux services du cœur
// (chacun dans SA transaction : elles ne sont pas réentrantes). Pour ne pas rembourser un échange dont la vente serait
// refusée (stock, approbation…), la vente est d'abord ESSAYÉE : une extension la fait échouer en fin de transaction, donc
// rien n'est écrit. Le client paie (ou reçoit) la différence : l'argent rendu et l'argent encaissé passent tous deux par le
// tiroir, du même mode de paiement.

const EXTENSION = VOUCHER_EXTENSION;

class DryRunDone extends Error {}

registerSaleExtension(EXTENSION, async (ctx) => {
  const data = ctx.data as { dryRun?: boolean; refundId?: number; originalSaleId?: number; voucher?: string };
  if (data.dryRun) throw new DryRunDone();
  if (data.voucher) await applyVoucherInSale(ctx.db, { saleId: ctx.saleId, number: data.voucher, amountPaid: ctx.amountPaid, userId: ctx.userId });
  if (data.refundId == null) return;
  await logAction(ctx.db, {
    userId: ctx.userId,
    action: "clothing_exchange",
    entity: "sale",
    entityId: ctx.saleId,
    metadata: { refundId: data.refundId, originalSaleId: data.originalSaleId },
  });
});

// Ticket de la vente de remplacement (à l'échange ou réimprimé) : ce qui a été repris et la différence réglée, relus
// dans le journal d'audit de la vente et dans le remboursement.
registerReceiptExtras(EXTENSION, async (db, saleId) => {
  const log = await db
    .select({ metadata: schema.auditLog.metadata })
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, "clothing_exchange"), eq(schema.auditLog.entity, "sale"), eq(schema.auditLog.entityId, saleId)))
    .get();
  if (!log?.metadata) return {};
  const { refundId, originalSaleId } = JSON.parse(log.metadata) as { refundId: number; originalSaleId: number };
  const [refund, original, sale, payment] = await Promise.all([
    db.select({ total: schema.refunds.total }).from(schema.refunds).where(eq(schema.refunds.id, refundId)).get(),
    db.select({ number: schema.sales.number }).from(schema.sales).where(eq(schema.sales.id, originalSaleId)).get(),
    db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, saleId)).get(),
    db
      .select({ amount: schema.payments.amount })
      .from(schema.payments)
      .where(and(eq(schema.payments.referenceType, "refund"), eq(schema.payments.referenceId, refundId)))
      .get(),
  ]);
  if (!refund || !original || !sale) return {};
  const cashBack = payment?.amount ?? 0;
  const issued = await listRefundVouchers(db, refundId);
  const inVoucher = issued.reduce((sum, v) => sum + v.amount, 0);
  const uses = await db.select().from(schema.clothingVoucherUses).where(eq(schema.clothingVoucherUses.saleId, saleId));
  const paidByVoucher = uses.reduce((sum, u) => sum + u.amount, 0);
  const difference = roundMoney(sale.total - paidByVoucher - cashBack);
  const debtReduced = roundMoney(refund.total - cashBack - inVoucher);
  const notes = [t("habillement.receipt.exchangeOf", { number: original.number }), t("habillement.receipt.returnValue", { amount: formatAmountPlain(refund.total) })];
  if (debtReduced > 0.001) notes.push(t("habillement.receipt.debtReduced", { amount: formatAmountPlain(debtReduced) }));
  for (const v of issued) notes.push(t("habillement.receipt.voucherIssued", { number: v.number, amount: formatAmountPlain(v.amount), balance: formatAmountPlain(v.balance) }));
  notes.push(
    difference > 0
      ? t("habillement.receipt.paidMore", { amount: formatAmountPlain(difference) })
      : difference < 0
        ? t("habillement.receipt.givenBack", { amount: formatAmountPlain(-difference) })
        : t("habillement.receipt.even"),
  );
  return { notes };
});

/** Le retour est enregistré mais la vente de remplacement a échoué : il reste à rendre l'argent au client. */
export class ExchangeIncompleteError extends Error {
  constructor(
    message: string,
    readonly refundId: number,
    readonly cashRefunded: number,
  ) {
    super(message);
    this.name = "ExchangeIncompleteError";
  }
}

export interface ExchangeRequest {
  saleId: number;
  returns: RefundItemInput[];
  newItems: { variantId: number; quantity: number }[];
  /**
   * Même article (autre taille ou couleur) au prix déjà payé quand le catalogue est plus cher aujourd'hui. C'est une remise
   * manuelle : la vente la soumet à l'approbation habituelle des remises.
   */
  samePrice: boolean;
  /** Rendre en avoir ce qui reviendrait au client, au lieu d'argent. */
  asVoucher?: boolean;
}

export interface ExchangeQuote {
  items: SaleItemInput[];
  /** Valeur des articles rendus (ce qui a réellement été payé pour eux). */
  returnValue: number;
  /** Part de cette valeur qui efface d'abord la dette de la vente d'origine. */
  debtReduced: number;
  /** Argent que le remboursement rend (rien pour la part payée avec un avoir, ni si tout est rendu en avoir). */
  cashRefund: number;
  newTotal: number;
  /** Partie de l'article de remplacement réglée par l'avoir créé par ce retour. */
  voucherUsed: number;
  /** Ce qui restera sur cet avoir après l'échange. */
  voucherLeft: number;
  /** Positif : à encaisser ; négatif : à rendre. */
  difference: number;
  /** Délai de retour dépassé : un responsable devra approuver. */
  late: { days: number; delay: number } | null;
}

/** Chiffrage affiché à la caisse ; l'exécution repasse par les services, qui revérifient tout. */
export async function quoteClothingExchange(db: Database, request: ExchangeRequest): Promise<ExchangeQuote> {
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, request.saleId)).get();
  if (!sale) throw new Error(t("coreErrors.refunds.saleNotFound"));
  const soldItems = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
  const refunded = await getRefundedQuantities(db, sale.id);
  const paidFactor = invoiceDiscountFactor(sale.discount, soldItems.reduce((s, i) => s + i.total, 0));

  const variantIds = [...new Set([...soldItems.map((i) => i.variantId), ...request.newItems.map((i) => i.variantId)])];
  const catalog = await db
    .select({
      variantId: schema.productVariants.id,
      productId: schema.productVariants.productId,
      priceOverride: schema.productVariants.priceOverride,
      salePrice: schema.products.salePrice,
      taxRate: schema.products.taxRate,
    })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, variantIds));
  const byVariant = new Map(catalog.map((c) => [c.variantId, c] as const));

  // Quantités rendues par produit, au prix réellement payé à l'unité.
  let returnValue = 0;
  const returned = new Map<number, { quantity: number; unitPaid: number }[]>();
  for (const line of request.returns) {
    if (line.quantity <= 0) continue;
    const item = soldItems.find((i) => i.id === line.saleItemId);
    if (!item) throw new Error(t("coreErrors.refunds.saleItemNotFound"));
    const remaining = item.quantity - (refunded[item.id] ?? 0);
    if (line.quantity > remaining) throw new Error(t("coreErrors.refunds.quantityExceeded", { remaining, requested: line.quantity }));
    returnValue = roundMoney(returnValue + roundMoney(item.total * (line.quantity / item.quantity) * paidFactor));
    const productId = byVariant.get(item.variantId)!.productId;
    returned.set(productId, [...(returned.get(productId) ?? []), { quantity: line.quantity, unitPaid: (item.total * paidFactor) / item.quantity }]);
  }
  if (returned.size === 0) throw new Error(t("habillement.errors.returnRequired"));

  const settings = await getSettings(db);
  const promos = settings.enablePromotions ? await getActivePromotionsWithProducts(db) : [];
  const items: SaleItemInput[] = [];
  for (const wanted of request.newItems) {
    if (wanted.quantity <= 0) continue;
    const row = byVariant.get(wanted.variantId);
    if (!row) throw new Error(t("coreErrors.products.variantNotFound"));
    const price = row.priceOverride ?? row.salePrice;
    const percent = promos
      .filter((p) => p.scope === "product" && p.productIds.includes(row.productId))
      .reduce((best, p) => Math.max(best, p.discountPercent), 0);
    let discount = roundMoney(wanted.quantity * price * (percent / 100));
    if (request.samePrice) {
      let left = wanted.quantity;
      const unitNow = price * (1 - percent / 100);
      for (const slot of returned.get(row.productId) ?? []) {
        const take = Math.min(left, slot.quantity);
        if (take <= 0) continue;
        if (unitNow > slot.unitPaid) discount = roundMoney(discount + take * (unitNow - slot.unitPaid));
        slot.quantity -= take;
        left -= take;
      }
    }
    items.push({
      variantId: wanted.variantId,
      quantity: wanted.quantity,
      unitPrice: price,
      discount: discount || undefined,
      taxRate: settings.taxEnabled ? (row.taxRate ?? settings.defaultTaxRate ?? 0) : 0,
    });
  }
  if (items.length === 0) throw new Error(t("habillement.errors.newItemRequired"));

  const credits = await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, sale.id));
  const debt = credits.reduce((s, c) => s + Math.max(0, c.remainingBalance), 0);
  const debtReduced = roundMoney(Math.min(returnValue, debt));
  const restitution = await getVoucherRestitution(db, sale.id, returnValue);
  const inVoucher = request.asVoucher ? restitution.available : restitution.fromVoucher;
  const cashRefund = roundMoney(returnValue - debtReduced - inVoucher);
  const newTotal = roundMoney(items.reduce((s, i) => s + i.quantity * i.unitPrice - (i.discount ?? 0), 0));
  const voucherUsed = roundMoney(Math.min(inVoucher, newTotal));
  return {
    items,
    returnValue,
    debtReduced,
    cashRefund,
    newTotal,
    voucherUsed,
    voucherLeft: roundMoney(inVoucher - voucherUsed),
    difference: roundMoney(newTotal - voucherUsed - cashRefund),
    late: await getLateReturn(db, sale),
  };
}

export interface ExchangeInput extends ExchangeRequest {
  reason: string;
  method: RefundMethod;
  userId: number;
  storeId: number;
  surfaceLocationId: number;
  approval?: ApprovalInput;
}

export async function exchangeClothing(db: Database, input: ExchangeInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_refunds");
  requirePermission(actingPermissions, "manage_sales");
  if (!input.reason.trim()) throw new Error(t("coreErrors.refunds.reasonRequired"));
  const original = await db
    .select()
    .from(schema.sales)
    .where(and(eq(schema.sales.id, input.saleId), eq(schema.sales.storeId, input.storeId)))
    .get();
  if (!original) throw new Error(t("habillement.errors.otherStore"));
  const quote = await quoteClothingExchange(db, input);

  const saleInput: CreateSaleInput = {
    userId: input.userId,
    customerId: original.customerId,
    saleMode: "pos",
    items: quote.items,
    paymentMethod: input.method,
    surfaceLocationId: input.surfaceLocationId,
    storeId: input.storeId,
    approval: input.approval,
  };

  // Essai : toutes les règles de la vente, aucune écriture.
  try {
    await createSale(db, { ...saleInput, extensions: { [EXTENSION]: { dryRun: true } } }, actingPermissions);
  } catch (err) {
    if (!(err instanceof DryRunDone)) throw err;
  }

  const refund = await createRefund(
    db,
    {
      saleId: input.saleId,
      items: input.returns.filter((r) => r.quantity > 0),
      reason: t("habillement.exchange.refundReason", { reason: input.reason.trim() }),
      method: input.method,
      userId: input.userId,
      approval: input.approval,
      ...(input.asVoucher ? { extensions: { [EXTENSION]: { asVoucher: true } } } : {}),
    },
    actingPermissions,
  );
  const [voucher] = await listRefundVouchers(db, refund.id);
  const payment = await db
    .select({ amount: schema.payments.amount })
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "refund"), eq(schema.payments.referenceId, refund.id)))
    .get();
  const cashRefunded = payment?.amount ?? 0;

  try {
    const sale = await createSale(
      db,
      { ...saleInput, extensions: { [EXTENSION]: { refundId: refund.id, originalSaleId: input.saleId, voucher: voucher?.number } } },
      actingPermissions,
    );
    const [after] = voucher ? await listRefundVouchers(db, refund.id) : [];
    const voucherUsed = after ? roundMoney(after.amount - after.balance) : 0;
    return {
      refund,
      sale,
      cashRefunded,
      newTotal: sale.total,
      voucher: after ?? null,
      difference: roundMoney(sale.total - voucherUsed - cashRefunded),
    };
  } catch (err) {
    // Volontairement une autre erreur : surtout pas de nouvelle tentative de tout l'échange (le retour est déjà fait).
    throw new ExchangeIncompleteError(
      t("habillement.errors.incomplete", { reason: err instanceof Error ? err.message : String(err), amount: cashRefunded }) +
        (voucher ? ` ${t("habillement.errors.incompleteVoucher", { number: voucher.number, amount: voucher.amount })}` : ""),
      refund.id,
      cashRefunded,
    );
  }
}

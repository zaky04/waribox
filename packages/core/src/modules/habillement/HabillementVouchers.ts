import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { formatAmountPlain, t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { assertMasterOnly } from "../../domain/relayGuard";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { logAction } from "../../services/AuditService";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { nextDocumentNumber } from "../../services/documentNumber";
import { registerThirdPartyShares } from "../../services/journalExtensions";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { registerRefundDeadline, registerRefundPayer, registerSalePrepayment } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";

// Avoirs (bons d'achat) et délai de retour.
//
// Un avoir n'est ni de l'argent ni du chiffre d'affaires : au retour, la marchandise reprise diminue les ventes et le
// commerçant DOIT sa valeur au client (dette au bilan, compte 4198) ; la vente réglée avec l'avoir est la recette, sans
// paiement. Le solde n'est jamais stocké. Ce qu'une vente a payé par avoir ne redevient jamais de l'argent : au retour,
// cette part revient en avoir. Écritures réservées au Maître.

export const VOUCHER_EXTENSION = "habillement";

/** Données de l'écran (`extensions.habillement`) : l'avoir qui paie, ou la demande de rendre en avoir. */
export interface VoucherExtensionData {
  voucher?: string;
  asVoucher?: boolean;
}

type Voucher = typeof schema.clothingVouchers.$inferSelect;

export interface VoucherSummary extends Voucher {
  balance: number;
  customerName: string | null;
}

async function usedByVoucher(db: Database, ids: number[]): Promise<Map<number, number>> {
  const used = new Map<number, number>();
  if (ids.length === 0) return used;
  const rows = await db.select().from(schema.clothingVoucherUses).where(inArray(schema.clothingVoucherUses.voucherId, ids));
  for (const row of rows) used.set(row.voucherId, roundMoney((used.get(row.voucherId) ?? 0) + row.amount));
  return used;
}

async function summarize(db: Database, vouchers: Voucher[]): Promise<VoucherSummary[]> {
  const used = await usedByVoucher(db, vouchers.map((v) => v.id));
  const customerIds = [...new Set(vouchers.flatMap((v) => (v.customerId == null ? [] : [v.customerId])))];
  const customers = customerIds.length
    ? await db.select({ id: schema.customers.id, name: schema.customers.fullName }).from(schema.customers).where(inArray(schema.customers.id, customerIds))
    : [];
  const names = new Map(customers.map((c) => [c.id, c.name] as const));
  return vouchers.map((v) => ({
    ...v,
    balance: roundMoney(v.amount - (used.get(v.id) ?? 0)),
    customerName: v.customerId == null ? null : (names.get(v.customerId) ?? null),
  }));
}

/** Avoirs qu'il reste à utiliser, les plus récents d'abord. */
export async function listOpenVouchers(db: Database): Promise<VoucherSummary[]> {
  const vouchers = await db.select().from(schema.clothingVouchers).orderBy(desc(schema.clothingVouchers.id));
  return (await summarize(db, vouchers)).filter((v) => v.balance > 0.001);
}

export async function getVoucher(db: Database, number: string): Promise<VoucherSummary | null> {
  const row = await db
    .select()
    .from(schema.clothingVouchers)
    .where(eq(schema.clothingVouchers.number, number.trim().toUpperCase()))
    .get();
  return row ? (await summarize(db, [row]))[0]! : null;
}

export async function listRefundVouchers(db: Database, refundId: number): Promise<VoucherSummary[]> {
  return summarize(db, await db.select().from(schema.clothingVouchers).where(eq(schema.clothingVouchers.refundId, refundId)));
}

/**
 * Sur un retour d'une valeur `total`, ce qui ne peut pas être rendu en argent parce que la vente l'avait payé avec un
 * avoir (ce qui reste dû sur la vente est effacé d'abord), et ce qui resterait à donner au client.
 */
export async function getVoucherRestitution(db: Database, saleId: number, total: number): Promise<{ available: number; fromVoucher: number }> {
  const credits = await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, saleId));
  const due = credits.reduce((sum, c) => sum + Math.max(0, c.remainingBalance), 0);
  const uses = await db.select().from(schema.clothingVoucherUses).where(eq(schema.clothingVoucherUses.saleId, saleId));
  const given = await db.select().from(schema.clothingVouchers).where(eq(schema.clothingVouchers.saleId, saleId));
  const paidByVoucher = uses.reduce((sum, u) => sum + u.amount, 0) - given.reduce((sum, v) => sum + v.fromVoucher, 0);
  const available = roundMoney(Math.max(0, total - due));
  return { available, fromVoucher: roundMoney(Math.min(available, Math.max(0, paidByVoucher))) };
}

registerRefundPayer(
  VOUCHER_EXTENSION,
  async (ctx) => {
    const asVoucher = !!(ctx.data as VoucherExtensionData | undefined)?.asVoucher;
    if (asVoucher) assertMasterOnly("operation");
    const { available, fromVoucher } = await getVoucherRestitution(ctx.db, ctx.saleId, ctx.total);
    const amount = asVoucher ? available : fromVoucher;
    if (amount <= 0 || ctx.refundId == null) return amount;
    const sale = (await ctx.db.select().from(schema.sales).where(eq(schema.sales.id, ctx.saleId)).get())!;
    const refund = (await ctx.db.select().from(schema.refunds).where(eq(schema.refunds.id, ctx.refundId)).get())!;
    const number = await nextDocumentNumber(ctx.db, schema.clothingVouchers, "BA");
    const voucher = await ctx.db
      .insert(schema.clothingVouchers)
      .values({
        number,
        storeId: sale.storeId ?? 1,
        customerId: sale.customerId,
        refundId: ctx.refundId,
        saleId: ctx.saleId,
        amount,
        fromVoucher,
        createdBy: refund.userId,
      })
      .returning()
      .get();
    await logAction(ctx.db, {
      userId: refund.userId,
      action: "clothing_voucher_issued",
      entity: "clothing_voucher",
      entityId: voucher.id,
      metadata: { number, amount, refundId: ctx.refundId },
    });
    return amount;
  },
  { masterOnlySector: "habillement" },
);

registerSalePrepayment(VOUCHER_EXTENSION, {
  collect: async (db, data, sale) => {
    const number = (data as VoucherExtensionData | undefined)?.voucher;
    if (!number) return 0;
    assertMasterOnly("operation");
    const voucher = await getVoucher(db, number);
    if (!voucher) throw new Error(t("habillement.errors.voucherNotFound", { number }));
    if (voucher.balance <= 0.001) throw new Error(t("habillement.errors.voucherEmpty", { number: voucher.number }));
    const toPay = roundMoney(sale.lines.reduce((sum, l) => sum + l.total, 0) - sale.discount);
    return roundMoney(Math.min(voucher.balance, Math.max(0, toPay)));
  },
  paidFor: async (db, saleId) => {
    const uses = await db.select().from(schema.clothingVoucherUses).where(eq(schema.clothingVoucherUses.saleId, saleId));
    return roundMoney(uses.reduce((sum, u) => sum + u.amount, 0));
  },
});

/** Dans la transaction de la vente : l'avoir est consommé du montant que la vente n'a pas encaissé. */
export async function applyVoucherInSale(
  db: Database,
  input: { saleId: number; number: string; amountPaid: number; userId: number },
): Promise<void> {
  const voucher = (await getVoucher(db, input.number))!;
  const sale = (await db.select().from(schema.sales).where(eq(schema.sales.id, input.saleId)).get())!;
  const amount = roundMoney(Math.min(voucher.balance, sale.total));
  // Jamais d'argent encaissé en plus de ce que l'avoir laisse à payer.
  if (input.amountPaid + amount > sale.total + 0.001) throw new Error(t("habillement.errors.voucherOverpaid"));
  await db.insert(schema.clothingVoucherUses).values({ voucherId: voucher.id, saleId: input.saleId, amount });
  await logAction(db, {
    userId: input.userId,
    action: "clothing_voucher_used",
    entity: "sale",
    entityId: input.saleId,
    metadata: { number: voucher.number, amount },
  });
}

// Ticket de la vente réglée en partie avec un avoir : lequel, combien, et ce qu'il en reste.
registerReceiptExtras("habillement-vouchers", async (db, saleId) => {
  const uses = await db.select().from(schema.clothingVoucherUses).where(eq(schema.clothingVoucherUses.saleId, saleId));
  if (uses.length === 0) return {};
  const vouchers = await summarize(
    db,
    await db.select().from(schema.clothingVouchers).where(inArray(schema.clothingVouchers.id, uses.map((u) => u.voucherId))),
  );
  const byId = new Map(vouchers.map((v) => [v.id, v] as const));
  return {
    notes: uses.map((u) =>
      t("habillement.receipt.voucherUsed", {
        number: byId.get(u.voucherId)!.number,
        amount: formatAmountPlain(u.amount),
        balance: formatAmountPlain(byId.get(u.voucherId)!.balance),
      }),
    ),
  };
});

registerBalanceLiability("habillement-avoirs", async ({ db, utcTo }) => {
  const issued = await db.select().from(schema.clothingVouchers).where(lte(schema.clothingVouchers.createdAt, utcTo));
  const uses = await db.select().from(schema.clothingVoucherUses).where(lte(schema.clothingVoucherUses.createdAt, utcTo));
  const amount = roundMoney(issued.reduce((s, v) => s + v.amount, 0) - uses.reduce((s, u) => s + u.amount, 0));
  return amount > 0.001 ? { label: t("habillement.balance.vouchers"), amount } : null;
});

// Journal des ventes : la part réglée par avoir et la part rendue en avoir vont au compte des avoirs, ni en trésorerie
// ni sur Clients.
registerThirdPartyShares("habillement-avoirs", async (db, saleIds, refundIds) => {
  const uses = saleIds.length
    ? await db.select().from(schema.clothingVoucherUses).where(inArray(schema.clothingVoucherUses.saleId, saleIds))
    : [];
  const issued = refundIds.length
    ? await db.select().from(schema.clothingVouchers).where(inArray(schema.clothingVouchers.refundId, refundIds))
    : [];
  if (uses.length === 0 && issued.length === 0) return null;
  const sales = new Map<number, number>();
  for (const u of uses) sales.set(u.saleId, roundMoney((sales.get(u.saleId) ?? 0) + u.amount));
  return {
    account: { code: "4198", label: t("habillement.journal.account") },
    sales,
    refunds: new Map(issued.map((v) => [v.refundId, v.amount] as const)),
  };
});

// Dossier comptable : avoirs émis et utilisés sur la période.
registerAccountantSection("habillement-avoirs", async ({ db, utcFrom, utcTo, storeId }) => {
  const issuedConditions = [gte(schema.clothingVouchers.createdAt, utcFrom), lte(schema.clothingVouchers.createdAt, utcTo)];
  if (storeId) issuedConditions.push(eq(schema.clothingVouchers.storeId, storeId));
  const issued = await db.select().from(schema.clothingVouchers).where(and(...issuedConditions));
  const usedConditions = [gte(schema.clothingVoucherUses.createdAt, utcFrom), lte(schema.clothingVoucherUses.createdAt, utcTo)];
  if (storeId) usedConditions.push(eq(schema.sales.storeId, storeId));
  const used = await db
    .select({ at: schema.clothingVoucherUses.createdAt, amount: schema.clothingVoucherUses.amount, number: schema.clothingVouchers.number })
    .from(schema.clothingVoucherUses)
    .innerJoin(schema.clothingVouchers, eq(schema.clothingVouchers.id, schema.clothingVoucherUses.voucherId))
    .innerJoin(schema.sales, eq(schema.sales.id, schema.clothingVoucherUses.saleId))
    .where(and(...usedConditions));
  if (issued.length === 0 && used.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const rows = [
    ...issued.map((v) => ({ at: v.createdAt, number: v.number, operation: t("habillement.export.issued"), amount: v.amount })),
    ...used.map((u) => ({ at: u.at, number: u.number, operation: t("habillement.export.used"), amount: u.amount })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  return {
    summary: [
      { label: t("habillement.export.totalIssued"), amount: roundMoney(issued.reduce((s, v) => s + v.amount, 0)) },
      { label: t("habillement.export.totalUsed"), amount: roundMoney(used.reduce((s, u) => s + u.amount, 0)) },
    ],
    sheets: [
      {
        name: t("habillement.export.sheet"),
        rows: rows.map((r) => ({
          [col("date")]: utcToLocalDay(r.at),
          [col("number")]: r.number,
          [col("status")]: r.operation,
          [col("amount")]: r.amount,
        })),
      },
    ],
  };
});

/** Jours écoulés depuis la vente quand le délai de retour de la boutique est dépassé, sinon null. */
export async function getLateReturn(db: Database, sale: { createdAt: string }): Promise<{ days: number; delay: number } | null> {
  const settings = await getSettings(db);
  const delay = settings.exchangeDelayDays;
  if (settings.sectorType !== "habillement" || delay <= 0) return null;
  const days = Math.round((Date.parse(todayISO()) - Date.parse(utcToLocalDay(sale.createdAt))) / 86_400_000);
  return days > delay ? { days, delay } : null;
}

registerRefundDeadline(VOUCHER_EXTENSION, getLateReturn);

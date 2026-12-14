import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { getCurrency, t } from "@gestion-boutique/i18n";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerAccruedCharges } from "../../services/accruedChargeExtensions";
import { logAction } from "../../services/AuditService";
import { registerBalanceAsset } from "../../services/balanceExtensions";
import { findOrCreateCustomerByName } from "../../services/CustomersService";
import { registerMiscEntries, registerThirdPartyShares, registerTreasuryEntries } from "../../services/journalExtensions";
import { registerRefundPayer, registerSaleExtension, registerSalePrepayment, type PrepaymentSale } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";
import { getSyscohadaAccountSettings } from "../../services/SyscohadaService";
import { computeInsurerShare, planInsuranceRefund } from "./insurance";

// Assurance / tiers payant. Principe : l'organisme est un PAYEUR, pas un client. La vente entière est la recette du jour ;
// le patient règle sa part, le reste devient une créance sur l'organisme, réglée plus tard sur bordereau. Un rejet se
// tranche au cas par cas : réclamé au patient (créance client) ou perte de la pharmacie (charge). Maître seulement.

export const INSURANCE_PAYMENT_KIND = "insurance_payment";
/** Règlement annulé (erreur de saisie) : même argent au flux de trésorerie, plus rien dans le tiroir. */
export const INSURANCE_PAYMENT_VOIDED_KIND = "insurance_payment_voided";
export const INSURANCE_PAYMENT_CANCEL_KIND = "insurance_payment_cancel";

registerPaymentKind({ referenceType: INSURANCE_PAYMENT_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: INSURANCE_PAYMENT_VOIDED_KIND, drawer: 0, cashFlow: "in" });
registerPaymentKind({ referenceType: INSURANCE_PAYMENT_CANCEL_KIND, drawer: 0, cashFlow: "out" });

export type InsurancePaymentMethod = "cash" | "card" | "mobile_money" | "bank_transfer";
export type RejectionMode = "patient" | "loss";
export type ClaimStatus = "toInvoice" | "invoiced" | "partial" | "settled" | "rejected" | "overpaid";

/** Ce que l'écran de vente envoie (`extensions.pharmacie`) : jamais de montant, il est recalculé ici. */
export interface InsuranceSaleData {
  insurerId: number;
  memberNumber: string;
  patientName: string;
  rate: number;
}

const decimals = () => getCurrency().decimals;
const nowSql = () => new Date().toISOString().slice(0, 19).replace("T", " ");
const sum = <T>(rows: T[], value: (row: T) => number) => roundMoney(rows.reduce((total, row) => total + value(row), 0));

// ---------- Organismes et produits pris en charge ----------

export async function listInsurers(db: Database) {
  const rows = await db.select().from(schema.pharmacyInsurers);
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export interface InsurerInput {
  id?: number;
  name: string;
  contact?: string;
  coverageRate: number;
  isActive?: boolean;
}

function assertRate(rate: number) {
  if (!Number.isFinite(rate) || rate <= 0 || rate > 100) throw new Error(t("coreErrors.pharmacy.insurance.rateInvalid"));
}

export async function saveInsurer(db: Database, input: InsurerInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_insurance");
  const name = input.name.trim();
  if (!name) throw new Error(t("coreErrors.pharmacy.insurance.nameRequired"));
  assertRate(input.coverageRate);
  return withTransaction(async () => {
    const homonym = (await db.select().from(schema.pharmacyInsurers)).find((i) => i.name.toLowerCase() === name.toLowerCase() && i.id !== input.id);
    if (homonym) throw new Error(t("coreErrors.pharmacy.insurance.nameTaken"));
    const values = { name, contact: input.contact?.trim() || null, coverageRate: input.coverageRate, isActive: input.isActive ?? true };
    return input.id
      ? db.update(schema.pharmacyInsurers).set(values).where(eq(schema.pharmacyInsurers.id, input.id)).returning().get()
      : db.insert(schema.pharmacyInsurers).values(values).returning().get();
  });
}

export interface InsurableProduct {
  productId: number;
  name: string;
  insurable: boolean;
  /** Valeur sans exception enregistrée : les produits sur ordonnance sont pris en charge. */
  byDefault: boolean;
}

export async function listInsurableProducts(db: Database): Promise<InsurableProduct[]> {
  const [products, rules] = await Promise.all([
    db
      .select({ id: schema.products.id, name: schema.products.name, rx: schema.products.requiresPrescription, active: schema.products.isActive })
      .from(schema.products),
    db.select().from(schema.pharmacyInsurableProducts),
  ]);
  const ruleOf = new Map(rules.map((r) => [r.productId, r.insurable] as const));
  return products
    .filter((p) => p.active)
    .map((p) => ({ productId: p.id, name: p.name, byDefault: p.rx, insurable: ruleOf.get(p.id) ?? p.rx }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function setProductInsurable(db: Database, productId: number, insurable: boolean, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_insurance");
  await withTransaction(async () => {
    const product = await db.select().from(schema.products).where(eq(schema.products.id, productId)).get();
    if (!product) return;
    await db.delete(schema.pharmacyInsurableProducts).where(eq(schema.pharmacyInsurableProducts.productId, productId)).run();
    // Revenir au défaut n'enregistre pas d'exception.
    if (insurable !== product.requiresPrescription) {
      await db.insert(schema.pharmacyInsurableProducts).values({ productId, insurable }).run();
    }
  });
}

/** Variantes prises en charge parmi celles demandées. */
export async function getInsurableVariants(db: Database, variantIds: number[]): Promise<Set<number>> {
  const rows = await inChunks([...new Set(variantIds)], (ids) =>
    db
      .select({
        variantId: schema.productVariants.id,
        rx: schema.products.requiresPrescription,
        rule: schema.pharmacyInsurableProducts.insurable,
      })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .leftJoin(schema.pharmacyInsurableProducts, eq(schema.pharmacyInsurableProducts.productId, schema.products.id))
      .where(inArray(schema.productVariants.id, ids)),
  );
  return new Set(rows.filter((r) => r.rule ?? r.rx).map((r) => r.variantId));
}

// ---------- Vente ----------

async function shareOf(db: Database, data: InsuranceSaleData, sale: PrepaymentSale) {
  assertRate(data.rate);
  const insurable = await getInsurableVariants(db, sale.lines.map((l) => l.variantId));
  return computeInsurerShare({ lines: sale.lines, insurable, discount: sale.discount, rate: data.rate, decimals: decimals() });
}

// La part de l'assureur couvre la vente comme un acompte : le patient ne doit que le reste (crédit compris).
registerSalePrepayment("pharmacie", {
  collect: async (db, data, sale) => (data ? (await shareOf(db, data as InsuranceSaleData, sale)).share : 0),
  // L'argent n'a pas été versé par le client : le ticket l'indique à part (getSaleInsurance).
  paidFor: async () => 0,
});

registerSaleExtension("pharmacie", async ({ db, saleId, storeId, userId, data }) => {
  const input = data as InsuranceSaleData | undefined;
  if (!input) return;
  assertMasterOnly("operation");
  const settings = await getSettings(db);
  if (settings.sectorType !== "pharmacie") throw new Error(t("coreErrors.pharmacy.insurance.notPharmacy"));
  const insurer = await db.select().from(schema.pharmacyInsurers).where(eq(schema.pharmacyInsurers.id, input.insurerId)).get();
  if (!insurer?.isActive) throw new Error(t("coreErrors.pharmacy.insurance.insurerInactive"));
  const memberNumber = input.memberNumber?.trim();
  const patientName = input.patientName?.trim();
  if (!memberNumber || !patientName) throw new Error(t("coreErrors.pharmacy.insurance.patientRequired"));

  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get();
  const items = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
  const { base, share } = await shareOf(db, input, { lines: items, discount: sale!.discount });
  if (share <= 0) throw new Error(t("coreErrors.pharmacy.insurance.nothingCovered"));
  const paid = await db
    .select({ amount: schema.payments.amount })
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "sale"), eq(schema.payments.referenceId, saleId)));
  if (sum(paid, (p) => p.amount) + share > sale!.total + 0.005) throw new Error(t("coreErrors.pharmacy.insurance.paidTooMuch"));

  const claim = await db
    .insert(schema.insuranceClaims)
    .values({ saleId, insurerId: insurer.id, storeId, userId, memberNumber, patientName, rate: input.rate, baseAmount: base, amount: share })
    .returning()
    .get();
  // Ni le nom du patient ni son matricule dans le journal d'audit.
  await logAction(db, { userId, action: "insurance_claim", entity: "insurance_claim", entityId: claim.id, metadata: { number: sale!.number, insurer: insurer.name, rate: input.rate, amount: share } });
});

/** Prise en charge d'une vente (ticket, réimpression), ou null. */
export async function getSaleInsurance(db: Database, saleId: number) {
  const claim = await db.select().from(schema.insuranceClaims).where(eq(schema.insuranceClaims.saleId, saleId)).get();
  if (!claim) return null;
  const insurer = await db.select().from(schema.pharmacyInsurers).where(eq(schema.pharmacyInsurers.id, claim.insurerId)).get();
  return { insurerName: insurer?.name ?? "", rate: claim.rate, amount: claim.amount, memberNumber: claim.memberNumber };
}

// ---------- Créances ----------

interface ClaimMovements {
  rejections: (typeof schema.insuranceRejections.$inferSelect)[];
  refunds: (typeof schema.insuranceClaimRefunds.$inferSelect)[];
  paid: { claimId: number; amount: number; paidAt: string; cancelledAt: string | null }[];
}

async function movementsOf(db: Database, claimIds: number[]): Promise<ClaimMovements> {
  const [rejections, refunds, paid] = await Promise.all([
    inChunks(claimIds, (ids) => db.select().from(schema.insuranceRejections).where(inArray(schema.insuranceRejections.claimId, ids))),
    inChunks(claimIds, (ids) => db.select().from(schema.insuranceClaimRefunds).where(inArray(schema.insuranceClaimRefunds.claimId, ids))),
    inChunks(claimIds, (ids) =>
      db
        .select({
          claimId: schema.insurancePaymentLines.claimId,
          amount: schema.insurancePaymentLines.amount,
          paidAt: schema.insurancePayments.paidAt,
          cancelledAt: schema.insurancePayments.cancelledAt,
        })
        .from(schema.insurancePaymentLines)
        .innerJoin(schema.insurancePayments, eq(schema.insurancePayments.id, schema.insurancePaymentLines.paymentId))
        .where(inArray(schema.insurancePaymentLines.claimId, ids)),
    ),
  ]);
  return { rejections, refunds, paid };
}

export interface ClaimView {
  id: number;
  saleId: number;
  saleNumber: string;
  insurerId: number;
  insurerName: string;
  storeId: number | null;
  createdAt: string;
  memberNumber: string;
  patientName: string;
  rate: number;
  amount: number;
  paid: number;
  rejected: number;
  returned: number;
  /** Ce que l'organisme doit encore ; négatif : il a payé des articles rendus depuis (à déduire). */
  outstanding: number;
  invoicedAt: string | null;
  status: ClaimStatus;
}

/** Solde d'une créance ; `until` (horodatage UTC) le donne tel qu'il était à cette date. */
function balanceOf(claim: { id: number; amount: number }, moves: ClaimMovements, until?: string) {
  const before = (at: string) => !until || at <= until;
  const paid = sum(
    moves.paid.filter((p) => p.claimId === claim.id && before(p.paidAt) && !(p.cancelledAt && before(p.cancelledAt))),
    (p) => p.amount,
  );
  const rejected = sum(moves.rejections.filter((r) => r.claimId === claim.id && before(r.createdAt)), (r) => r.amount);
  const refunds = moves.refunds.filter((r) => r.claimId === claim.id && before(r.createdAt));
  const returned = sum(refunds, (r) => r.amount);
  const lost = sum(refunds, (r) => r.lostAmount);
  return { paid, rejected, returned, outstanding: roundMoney(claim.amount - rejected - (returned - lost) - paid) };
}

function statusOf(b: ReturnType<typeof balanceOf>, invoicedAt: string | null): ClaimStatus {
  if (b.outstanding < -0.005) return "overpaid";
  if (b.outstanding <= 0.005) return b.rejected > 0 && b.paid === 0 ? "rejected" : "settled";
  if (b.paid > 0 || b.rejected > 0) return "partial";
  return invoicedAt ? "invoiced" : "toInvoice";
}

async function viewClaims(db: Database, claims: (typeof schema.insuranceClaims.$inferSelect)[]): Promise<ClaimView[]> {
  const [moves, insurers, sales] = await Promise.all([
    movementsOf(db, claims.map((c) => c.id)),
    db.select().from(schema.pharmacyInsurers),
    inChunks(claims.map((c) => c.saleId), (ids) =>
      db.select({ id: schema.sales.id, number: schema.sales.number }).from(schema.sales).where(inArray(schema.sales.id, ids)),
    ),
  ]);
  const insurerName = new Map(insurers.map((i) => [i.id, i.name] as const));
  const saleNumber = new Map(sales.map((s) => [s.id, s.number] as const));
  return claims
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
    .map((c) => {
      const balance = balanceOf(c, moves);
      return {
        id: c.id,
        saleId: c.saleId,
        saleNumber: saleNumber.get(c.saleId) ?? "",
        insurerId: c.insurerId,
        insurerName: insurerName.get(c.insurerId) ?? "",
        storeId: c.storeId,
        createdAt: c.createdAt,
        memberNumber: c.memberNumber,
        patientName: c.patientName,
        rate: c.rate,
        amount: c.amount,
        ...balance,
        invoicedAt: c.invoicedAt,
        status: statusOf(balance, c.invoicedAt),
      };
    });
}

export interface ClaimFilter {
  insurerId?: number;
  /** Jours locaux « AAAA-MM-JJ » de la vente. */
  from?: string;
  to?: string;
  storeId?: number;
  /** Seulement ce qui reste à régler (ou à déduire). */
  openOnly?: boolean;
}

/** Données de patients : réservé à qui gère le tiers payant. */
export async function listClaims(db: Database, filter: ClaimFilter, actingPermissions: PermissionSet): Promise<ClaimView[]> {
  requirePermission(actingPermissions, "manage_insurance");
  const c = schema.insuranceClaims;
  const rows = await db
    .select()
    .from(c)
    .where(
      and(
        filter.insurerId ? eq(c.insurerId, filter.insurerId) : undefined,
        filter.from ? gte(c.createdAt, localDayStartUtc(filter.from)) : undefined,
        filter.to ? lte(c.createdAt, localDayEndUtc(filter.to)) : undefined,
        filter.storeId ? eq(c.storeId, filter.storeId) : undefined,
      ),
    );
  const views = await viewClaims(db, rows);
  return filter.openOnly ? views.filter((v) => Math.abs(v.outstanding) > 0.005) : views;
}

/** Marque les créances comme portées sur un bordereau envoyé à l'organisme. */
export async function markClaimsInvoiced(db: Database, claimIds: number[], userId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_insurance");
  await withTransaction(async () => {
    const rows = await inChunks(claimIds, (ids) => db.select().from(schema.insuranceClaims).where(inArray(schema.insuranceClaims.id, ids)));
    const at = nowSql();
    for (const claim of rows.filter((r) => !r.invoicedAt)) {
      await db.update(schema.insuranceClaims).set({ invoicedAt: at }).where(eq(schema.insuranceClaims.id, claim.id)).run();
    }
    await logAction(db, { userId, action: "insurance_invoice", entity: "insurance_claim", metadata: { count: rows.length } });
  });
}

// ---------- Règlements ----------

export interface InsurancePaymentInput {
  insurerId: number;
  amount: number;
  method: InsurancePaymentMethod;
  /** « AAAA-MM-JJ » ; des espèces sont toujours reçues le jour de la saisie (elles entrent dans le tiroir). */
  date: string;
  /** Créances réglées ; absent = toutes celles de l'organisme, les plus anciennes d'abord. */
  claimIds?: number[];
  note?: string;
  userId: number;
  storeId: number;
}

export async function recordInsurancePayment(db: Database, input: InsurancePaymentInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_insurance");
  assertValidAmount(input.amount);
  if (!["cash", "card", "mobile_money", "bank_transfer"].includes(input.method)) throw new Error(t("coreErrors.pharmacy.insurance.methodInvalid"));
  const today = utcToLocalDay(nowSql());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || input.date > today) throw new Error(t("coreErrors.pharmacy.insurance.dateInvalid"));
  if (input.method === "cash" && input.date !== today) throw new Error(t("coreErrors.pharmacy.insurance.cashToday"));
  const amount = roundMoney(input.amount);

  return withTransaction(async () => {
    const c = schema.insuranceClaims;
    const wanted = input.claimIds ? new Set(input.claimIds) : null;
    const claims = (await viewClaims(db, await db.select().from(c).where(eq(c.insurerId, input.insurerId)))).filter(
      (v) => Math.abs(v.outstanding) > 0.005 && (!wanted || wanted.has(v.id)),
    );
    // Ce qu'il a payé en trop se déduit d'abord ; puis on solde les plus anciennes.
    const credits = claims.filter((v) => v.outstanding < 0);
    let left = roundMoney(amount - sum(credits, (v) => v.outstanding));
    const lines = credits.map((v) => ({ claimId: v.id, amount: v.outstanding }));
    for (const claim of claims.filter((v) => v.outstanding > 0)) {
      if (left <= 0.005) break;
      const part = roundMoney(Math.min(left, claim.outstanding));
      lines.push({ claimId: claim.id, amount: part });
      left = roundMoney(left - part);
    }
    const due = sum(claims, (v) => v.outstanding);
    if (amount > due + 0.005) throw new Error(t("coreErrors.pharmacy.insurance.tooMuch", { due: Math.max(0, due) }));

    const paidAt = input.date === today ? nowSql() : `${input.date} 12:00:00`;
    const payment = await db
      .insert(schema.insurancePayments)
      .values({ insurerId: input.insurerId, storeId: input.storeId, method: input.method, amount, paidAt, note: input.note?.trim() || null, userId: input.userId })
      .returning()
      .get();
    for (const line of lines) await db.insert(schema.insurancePaymentLines).values({ paymentId: payment.id, ...line }).run();
    await db
      .insert(schema.payments)
      .values({ referenceType: INSURANCE_PAYMENT_KIND, referenceId: payment.id, method: input.method, amount, receivedBy: input.userId, storeId: input.storeId, createdAt: paidAt })
      .run();
    await logAction(db, { userId: input.userId, action: "insurance_payment", entity: "insurance_payment", entityId: payment.id, metadata: { amount, method: input.method, date: input.date } });
    return payment;
  });
}

export async function listInsurancePayments(db: Database, filter: { insurerId?: number; storeId?: number }, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_insurance");
  const p = schema.insurancePayments;
  const rows = await db
    .select()
    .from(p)
    .where(and(filter.insurerId ? eq(p.insurerId, filter.insurerId) : undefined, filter.storeId ? eq(p.storeId, filter.storeId) : undefined));
  const insurers = new Map((await db.select().from(schema.pharmacyInsurers)).map((i) => [i.id, i.name] as const));
  return rows
    .sort((a, b) => b.paidAt.localeCompare(a.paidAt) || b.id - a.id)
    .map((r) => ({ ...r, insurerName: insurers.get(r.insurerId) ?? "" }));
}

/** Saisie erronée : rien n'est supprimé, le règlement est annulé avec son motif et l'argent ressort des comptes. */
export async function cancelInsurancePayment(
  db: Database,
  input: { paymentId: number; reason: string; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_insurance");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("coreErrors.pharmacy.insurance.reasonRequired"));
  await withTransaction(async () => {
    const p = schema.insurancePayments;
    const payment = await db.select().from(p).where(eq(p.id, input.paymentId)).get();
    if (!payment || payment.cancelledAt) throw new Error(t("coreErrors.pharmacy.insurance.alreadyCancelled"));
    const at = nowSql();
    await db.update(p).set({ cancelledAt: at, cancelledBy: input.userId, cancelReason: reason }).where(eq(p.id, payment.id)).run();
    await db
      .update(schema.payments)
      .set({ referenceType: INSURANCE_PAYMENT_VOIDED_KIND })
      .where(and(eq(schema.payments.referenceType, INSURANCE_PAYMENT_KIND), eq(schema.payments.referenceId, payment.id)))
      .run();
    await db
      .insert(schema.payments)
      .values({ referenceType: INSURANCE_PAYMENT_CANCEL_KIND, referenceId: payment.id, method: payment.method, amount: payment.amount, receivedBy: input.userId, storeId: payment.storeId, createdAt: at })
      .run();
    await logAction(db, { userId: input.userId, action: "insurance_payment_cancel", entity: "insurance_payment", entityId: payment.id, metadata: { amount: payment.amount, reason } });
  });
}

// ---------- Rejets ----------

export async function rejectClaim(
  db: Database,
  input: { claimId: number; amount: number; mode: RejectionMode; reason: string; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_insurance");
  assertValidAmount(input.amount);
  if (input.mode !== "patient" && input.mode !== "loss") throw new Error(t("coreErrors.pharmacy.insurance.modeInvalid"));
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("coreErrors.pharmacy.insurance.reasonRequired"));
  const amount = roundMoney(input.amount);

  await withTransaction(async () => {
    const claim = await db.select().from(schema.insuranceClaims).where(eq(schema.insuranceClaims.id, input.claimId)).get();
    if (!claim) throw new Error(t("coreErrors.pharmacy.insurance.claimNotFound"));
    const { outstanding } = balanceOf(claim, await movementsOf(db, [claim.id]));
    if (amount > outstanding + 0.005) throw new Error(t("coreErrors.pharmacy.insurance.tooMuch", { due: Math.max(0, outstanding) }));

    let creditId: number | null = null;
    if (input.mode === "patient") {
      const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, claim.saleId)).get();
      const customerId = sale?.customerId ?? (await findOrCreateCustomerByName(db, claim.patientName, crypto.randomUUID())).id;
      const credit = await db
        .insert(schema.customerCredits)
        .values({ syncId: crypto.randomUUID(), customerId, saleId: claim.saleId, storeId: claim.storeId ?? undefined, originalAmount: amount, remainingBalance: amount, status: "open" })
        .returning()
        .get();
      creditId = credit.id;
    }
    await db.insert(schema.insuranceRejections).values({ claimId: claim.id, amount, mode: input.mode, reason, creditId, userId: input.userId }).run();
    await logAction(db, { userId: input.userId, action: "insurance_rejection", entity: "insurance_claim", entityId: claim.id, metadata: { amount, mode: input.mode, reason } });
  });
}

// ---------- Remboursement d'une vente assurée ----------

registerRefundPayer("pharmacie", async ({ db, saleId, refundId, total, saleTotal, everythingReturned }) => {
  const claim = await db.select().from(schema.insuranceClaims).where(eq(schema.insuranceClaims.saleId, saleId)).get();
  if (!claim) return 0;
  const moves = await movementsOf(db, [claim.id]);
  const rejected = (mode: RejectionMode) => sum(moves.rejections.filter((r) => r.mode === mode), (r) => r.amount);
  const plan = planInsuranceRefund({
    refundTotal: total,
    saleTotal,
    share: claim.amount,
    rejectedToPatient: rejected("patient"),
    rejectedToLoss: rejected("loss"),
    alreadyReturned: sum(moves.refunds, (r) => r.amount),
    alreadyLost: sum(moves.refunds, (r) => r.lostAmount),
    everythingReturned,
    decimals: decimals(),
  });
  if (plan.amount <= 0) return 0;
  if (refundId !== null) await db.insert(schema.insuranceClaimRefunds).values({ claimId: claim.id, refundId, amount: plan.amount, lostAmount: plan.lost }).run();
  return plan.amount;
}, { masterOnlySector: "pharmacie" });

// ---------- Bilan, résultat, journaux, dossier comptable ----------

async function claimsUntil(db: Database, utcTo: string) {
  const claims = await db.select().from(schema.insuranceClaims).where(lte(schema.insuranceClaims.createdAt, utcTo));
  return { claims, moves: await movementsOf(db, claims.map((c) => c.id)) };
}

registerBalanceAsset("pharmacie", async ({ db, utcTo }) => {
  const { claims, moves } = await claimsUntil(db, utcTo);
  const amount = sum(claims, (c) => balanceOf(c, moves, utcTo).outstanding);
  return Math.abs(amount) > 0.005 ? { label: t("pharmacy.insurance.balanceAsset"), amount } : null;
});

/** Rejets passés en perte (et reprises au retour des articles), datés du jour où ils sont décidés. */
async function lossMovements(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const [rejections, returns] = await Promise.all([
    db
      .select()
      .from(schema.insuranceRejections)
      .where(and(eq(schema.insuranceRejections.mode, "loss"), gte(schema.insuranceRejections.createdAt, utcFrom), lte(schema.insuranceRejections.createdAt, utcTo))),
    db
      .select()
      .from(schema.insuranceClaimRefunds)
      .where(and(gte(schema.insuranceClaimRefunds.createdAt, utcFrom), lte(schema.insuranceClaimRefunds.createdAt, utcTo))),
  ]);
  const rows = [
    ...rejections.map((r) => ({ claimId: r.claimId, at: r.createdAt, amount: r.amount, piece: `REJ-${r.id}` })),
    ...returns.filter((r) => r.lostAmount > 0).map((r) => ({ claimId: r.claimId, at: r.createdAt, amount: -r.lostAmount, piece: `REJ-R${r.id}` })),
  ];
  const claims = await inChunks([...new Set(rows.map((r) => r.claimId))], (ids) =>
    db.select().from(schema.insuranceClaims).where(inArray(schema.insuranceClaims.id, ids)),
  );
  const storeOf = new Map(claims.map((c) => [c.id, c.storeId] as const));
  return rows.filter((r) => !storeId || storeOf.get(r.claimId) === storeId);
}

registerAccruedCharges("pharmacie", {
  charges: async ({ db, utcFrom, utcTo, storeId }) => {
    const rows = await lossMovements(db, utcFrom, utcTo, storeId);
    if (rows.length === 0) return [];
    const accounts = await getSyscohadaAccountSettings(db);
    return rows.map((r) => ({
      piece: r.piece,
      at: r.at,
      amount: r.amount,
      label: t("pharmacy.insurance.journal.loss", { piece: r.piece }),
      category: t("pharmacy.insurance.lossCategory"),
      chargeAccount: accounts.pertesCreances,
      account: accounts.assureurs,
    }));
  },
  settlingExpenseIds: async () => [],
  // Remplacé par le compte de chaque charge (lu en base).
  payableAccount: () => ({ code: "4112", label: t("syscohadaRoleLabels.assureurs") }),
});

// Rejet réclamé au patient : la créance change de débiteur (débit Clients / crédit Organismes).
registerMiscEntries("pharmacie", async ({ db, utcFrom, utcTo, storeId }) => {
  const r = schema.insuranceRejections;
  const rows = await db.select().from(r).where(and(eq(r.mode, "patient"), gte(r.createdAt, utcFrom), lte(r.createdAt, utcTo)));
  if (rows.length === 0) return [];
  const claims = await inChunks([...new Set(rows.map((x) => x.claimId))], (ids) =>
    db.select().from(schema.insuranceClaims).where(inArray(schema.insuranceClaims.id, ids)),
  );
  const storeOf = new Map(claims.map((c) => [c.id, c.storeId] as const));
  const accounts = await getSyscohadaAccountSettings(db);
  return rows
    .filter((x) => !storeId || storeOf.get(x.claimId) === storeId)
    .map((x) => ({
      at: x.createdAt,
      piece: `REJ-${x.id}`,
      label: t("pharmacy.insurance.journal.toPatient", { piece: `REJ-${x.id}` }),
      debit: accounts.clients,
      credit: accounts.assureurs,
      amount: x.amount,
    }));
});

registerThirdPartyShares("pharmacie", async (db, saleIds, refundIds) => {
  const [claims, returns] = await Promise.all([
    inChunks(saleIds, (ids) => db.select().from(schema.insuranceClaims).where(inArray(schema.insuranceClaims.saleId, ids))),
    inChunks(refundIds, (ids) => db.select().from(schema.insuranceClaimRefunds).where(inArray(schema.insuranceClaimRefunds.refundId, ids))),
  ]);
  if (claims.length === 0 && returns.length === 0) return null;
  return {
    account: (await getSyscohadaAccountSettings(db)).assureurs,
    sales: new Map(claims.map((c) => [c.saleId, c.amount] as const)),
    refunds: new Map(returns.map((r) => [r.refundId, r.amount] as const)),
  };
});

// Règlements reçus (débit trésorerie / crédit Organismes), et leur annulation à sa date.
registerTreasuryEntries("pharmacie", async ({ db, utcFrom, utcTo, storeId }) => {
  const rows = (await db.select().from(schema.insurancePayments)).filter((p) => !storeId || p.storeId === storeId);
  const inPeriod = (at: string | null): at is string => !!at && at >= utcFrom && at <= utcTo;
  if (!rows.some((p) => inPeriod(p.paidAt) || inPeriod(p.cancelledAt))) return [];
  const counterpart = (await getSyscohadaAccountSettings(db)).assureurs;
  const insurers = new Map((await db.select().from(schema.pharmacyInsurers)).map((i) => [i.id, i.name] as const));
  return rows.flatMap((p) => {
    const label = t("pharmacy.insurance.journal.payment", { insurer: insurers.get(p.insurerId) ?? "" });
    const entry = { piece: `ASS-${p.id}`, method: p.method, counterpart };
    return [
      ...(inPeriod(p.paidAt) ? [{ ...entry, at: p.paidAt, label, amount: p.amount }] : []),
      ...(inPeriod(p.cancelledAt) ? [{ ...entry, at: p.cancelledAt, label: t("pharmacy.insurance.journal.paymentCancel", { insurer: insurers.get(p.insurerId) ?? "" }), amount: -p.amount }] : []),
    ];
  });
});

registerAccountantSection("pharmacie", async ({ db, utcFrom, utcTo, storeId }) => {
  const c = schema.insuranceClaims;
  const claims = await viewClaims(
    db,
    await db.select().from(c).where(and(gte(c.createdAt, utcFrom), lte(c.createdAt, utcTo), storeId ? eq(c.storeId, storeId) : undefined)),
  );
  if (claims.length === 0) return null;
  const column = (key: string) => t(`pharmacy.insurance.columns.${key}`);
  return {
    summary: [
      { label: t("pharmacy.insurance.summaryShare"), amount: sum(claims, (v) => v.amount) },
      { label: t("pharmacy.insurance.summaryDue"), amount: sum(claims, (v) => v.outstanding) },
    ],
    sheets: [
      {
        name: t("pharmacy.insurance.sheet"),
        rows: claims.map((v) => ({
          [column("date")]: utcToLocalDay(v.createdAt),
          [column("sale")]: v.saleNumber,
          [column("insurer")]: v.insurerName,
          [column("share")]: v.amount,
          [column("paid")]: v.paid,
          [column("rejected")]: v.rejected,
          [column("due")]: v.outstanding,
        })),
      },
    ],
  };
});

import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, max } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { getPaymentKind, registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly, isRelayDevice } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { logAction } from "../../services/AuditService";
import { registerPaymentChannelRecorder, type PaymentChannelSource } from "../../services/paymentChannels";
import { MOBILE_OPERATORS, type MobileOperatorId } from "./GasTreasuryService";

// Comptes Wave / Orange Money / MTN MoMo d'un dépôt de gaz. Le solde n'est pas tenu à part : il se CALCULE depuis les
// paiements « mobile money » réellement enregistrés (ventes, consignes, dettes, dépenses, salaires, achats,
// remboursements…), à partir du dernier solde constaté par une personne. Seul le COMPTE de chaque paiement est noté.

// Passages entre un compte mobile et le tiroir : une ligne côté espèces (le tiroir) et une côté mobile (le compte).
// Ni recette ni charge : la trésorerie ne change pas.
registerPaymentKind({ referenceType: "gas_mobile_to_cash", drawer: 1, cashFlow: "none" });
registerPaymentKind({ referenceType: "gas_mobile_from_cash", drawer: -1, cashFlow: "none" });

const isOperator = (value: unknown): value is MobileOperatorId => MOBILE_OPERATORS.includes(value as MobileOperatorId);

registerPaymentChannelRecorder("gaz", async (db, { source, sourceId, channel, userId }) => {
  // Les comptes sont tenus par le Maître (tables hors instantané).
  if (isRelayDevice()) return;
  const settings = await db.select({ sector: schema.businessSettings.sectorType }).from(schema.businessSettings).get();
  if (settings?.sector !== "gaz") return;
  if (!isOperator(channel?.operator)) throw new Error(t("gas.errors.mobileOperator"));
  await saveChannelInTx(db, { source, sourceId, operator: channel.operator, reference: channel.reference, userId });
});

async function saveChannelInTx(db: Database, input: { source: PaymentChannelSource; sourceId: number; operator: MobileOperatorId; reference?: string; userId?: number }) {
  const values = { operator: input.operator, reference: input.reference?.trim().toUpperCase() || null, createdBy: input.userId ?? null };
  await db
    .insert(schema.gasMobileChannels)
    .values({ source: input.source, sourceId: input.sourceId, ...values })
    .onConflictDoUpdate({ target: [schema.gasMobileChannels.source, schema.gasMobileChannels.sourceId], set: values })
    .run();
}

export interface MobileMovement {
  source: PaymentChannelSource;
  sourceId: number;
  storeId: number;
  /** Type de paiement (« sale », « expense »…), ou « credit_repayment » / « debt_payment ». */
  type: string;
  /** Signé : positif = le compte mobile augmente. */
  amount: number;
  createdAt: string;
  operator: MobileOperatorId | null;
  reference: string | null;
  saleId: number | null;
}

// Argent reçu d'un client ou d'un tiers : ce que le gérant lit comme « total reçu » sur le téléphone marchand.
const RECEIVED_TYPES = ["sale", "service_order", "gas_deposit", "gas_supplier_deposit_refund", "credit_repayment"];
export const isReceived = (m: MobileMovement) => m.amount > 0 && RECEIVED_TYPES.includes(m.type);

function paymentSign(type: string): number {
  if (type === "sale" || type === "service_order") return 1;
  if (type === "refund" || type === "purchase" || type === "expense") return -1;
  const kind = getPaymentKind(type);
  if (!kind) return 0;
  if (kind.cashFlow === "in") return 1;
  if (kind.cashFlow === "out") return -1;
  // Passage compte ↔ tiroir : le côté mobile est l'inverse du tiroir.
  return -kind.drawer;
}

/** Tous les mouvements des comptes mobiles, avec leur compte quand il est connu. */
export async function listMobileMovements(db: Database, storeId?: number): Promise<MobileMovement[]> {
  const payments = await db
    .select()
    .from(schema.payments)
    .where(and(eq(schema.payments.method, "mobile_money"), ...(storeId != null ? [eq(schema.payments.storeId, storeId)] : [])))
    .orderBy(asc(schema.payments.id));
  const repayments = await db.select().from(schema.creditRepayments).where(eq(schema.creditRepayments.method, "mobile_money"));
  const debtPayments = await db
    .select({
      id: schema.supplierDebtPayments.id,
      amount: schema.supplierDebtPayments.amount,
      paidAt: schema.supplierDebtPayments.paidAt,
      storeId: schema.supplierDebts.storeId,
    })
    .from(schema.supplierDebtPayments)
    .innerJoin(schema.supplierDebts, eq(schema.supplierDebts.id, schema.supplierDebtPayments.debtId))
    .where(eq(schema.supplierDebtPayments.method, "mobile_money"));

  const channels = new Map((await db.select().from(schema.gasMobileChannels)).map((c) => [`${c.source}:${c.sourceId}`, c]));

  // Consigne encaissée avec une vente : même compte et même référence que la vente.
  const depositIds = payments.filter((p) => p.referenceType === "gas_deposit").map((p) => p.referenceId);
  const deposits = await inChunks(depositIds, (ids) => db.select().from(schema.gasDepositMovements).where(inArray(schema.gasDepositMovements.id, ids)));
  const saleOfDeposit = new Map(deposits.filter((d) => d.referenceType === "sale").map((d) => [d.id, d.referenceId!]));
  const saleOf = (p: (typeof payments)[number]) => (p.referenceType === "sale" ? p.referenceId : p.referenceType === "gas_deposit" ? (saleOfDeposit.get(p.referenceId) ?? null) : null);
  const saleIds = [...new Set(payments.map(saleOf).filter((id): id is number => id != null))];
  const salesMobile = await inChunks(saleIds, (ids) => db.select().from(schema.gasMobilePayments).where(inArray(schema.gasMobilePayments.saleId, ids)));
  const channelOfSale = new Map(salesMobile.map((m) => [m.saleId, m]));

  // Une annulation revient sur le compte d'où l'argent était parti.
  const expenseIds = payments.filter((p) => p.referenceType === "expense").map((p) => p.referenceId);
  const expenses = await inChunks(expenseIds, (ids) =>
    db.select({ id: schema.expenses.id, reverses: schema.expenses.reversesExpenseId }).from(schema.expenses).where(inArray(schema.expenses.id, ids)),
  );
  const reversedExpense = new Map(expenses.filter((e) => e.reverses != null).map((e) => [e.id, e.reverses!]));
  const CANCELS: Record<string, string> = { owner_withdrawal_cancel: "owner_withdrawal", vat_payment_cancel: "vat_payment", gas_delivery_advance_refund: "gas_delivery_advance" };
  const paymentByRef = new Map(payments.map((p) => [`${p.referenceType}:${p.referenceId}`, p.id]));

  const transferIds = payments.filter((p) => p.referenceType.startsWith("gas_mobile_")).map((p) => p.referenceId);
  const transfers = new Map(
    (await inChunks(transferIds, (ids) => db.select().from(schema.gasMobileTransfers).where(inArray(schema.gasMobileTransfers.id, ids)))).map((r) => [r.id, r]),
  );

  const channelOf = (p: (typeof payments)[number]): { operator: string; reference: string | null } | undefined => {
    const own = channels.get(`payment:${p.id}`);
    if (own) return own;
    const saleId = saleOf(p);
    if (saleId != null) return channelOfSale.get(saleId);
    if (p.referenceType.startsWith("gas_mobile_")) {
      const transfer = transfers.get(p.referenceId);
      return transfer && { operator: transfer.operator, reference: null };
    }
    const originalRef = reversedExpense.has(p.referenceId) && p.referenceType === "expense" ? `expense:${reversedExpense.get(p.referenceId)}` : CANCELS[p.referenceType] && `${CANCELS[p.referenceType]}:${p.referenceId}`;
    const originalId = originalRef ? paymentByRef.get(originalRef) : undefined;
    return originalId == null ? undefined : channels.get(`payment:${originalId}`);
  };

  const movement = (
    source: PaymentChannelSource,
    sourceId: number,
    store: number | null,
    type: string,
    amount: number,
    createdAt: string,
    channel: { operator: string; reference: string | null } | undefined,
    saleId: number | null = null,
  ): MobileMovement => ({
    source,
    sourceId,
    storeId: store ?? 1,
    type,
    amount,
    createdAt,
    operator: channel && isOperator(channel.operator) ? channel.operator : null,
    reference: channel?.reference ?? null,
    saleId,
  });

  return [
    ...payments.map((p) => movement("payment", p.id, p.storeId, p.referenceType, paymentSign(p.referenceType) * p.amount, p.createdAt, channelOf(p), saleOf(p))),
    ...repayments
      .filter((r) => storeId == null || (r.storeId ?? 1) === storeId)
      .map((r) => movement("credit_repayment", r.id, r.storeId, "credit_repayment", r.amount, r.paidAt, channels.get(`credit_repayment:${r.id}`))),
    ...debtPayments
      .filter((d) => storeId == null || (d.storeId ?? 1) === storeId)
      .map((d) => movement("debt_payment", d.id, d.storeId, "debt_payment", -d.amount, d.paidAt, channels.get(`debt_payment:${d.id}`))),
  ].filter((m) => m.amount !== 0);
}

export interface MobileAccount {
  operator: MobileOperatorId;
  balance: number;
  /** Dernier solde constaté par une personne : sans lui, le solde part de zéro. */
  declaredAt: string | null;
}

export interface MobileAccounts {
  accounts: MobileAccount[];
  /** Paiements mobiles dont le compte n'est pas connu : ils ne sont dans aucun solde. */
  unassigned: MobileMovement[];
}

type Watermark = Record<PaymentChannelSource, number>;
const isAfter = (m: MobileMovement, mark: Watermark) => m.sourceId > mark[m.source];

async function computeAccounts(db: Database, storeId: number): Promise<MobileAccounts> {
  const movements = await listMobileMovements(db, storeId);
  const declared = await db.select().from(schema.gasMobileBalances).where(eq(schema.gasMobileBalances.storeId, storeId)).orderBy(desc(schema.gasMobileBalances.id));
  return {
    accounts: MOBILE_OPERATORS.map((operator) => {
      const last = declared.find((d) => d.operator === operator);
      const mark: Watermark = {
        payment: last?.afterPaymentId ?? 0,
        credit_repayment: last?.afterRepaymentId ?? 0,
        debt_payment: last?.afterDebtPaymentId ?? 0,
      };
      const since = movements.filter((m) => m.operator === operator && isAfter(m, mark));
      return { operator, balance: roundMoney(since.reduce((n, m) => n + m.amount, last?.amount ?? 0)), declaredAt: last?.createdAt ?? null };
    }),
    unassigned: movements.filter((m) => m.operator == null).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}

export async function getMobileAccounts(db: Database, storeId: number, permissions: PermissionSet): Promise<MobileAccounts> {
  requirePermission(permissions, "approve_actions");
  return computeAccounts(db, storeId);
}

/** Solde lu sur le téléphone marchand : il devient le point de départ du compte. L'écart est gardé et journalisé. */
export async function declareMobileBalance(
  db: Database,
  input: { storeId: number; operator: MobileOperatorId; amount: number; note?: string; userId: number },
  permissions: PermissionSet,
): Promise<{ difference: number }> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  if (!isOperator(input.operator)) throw new Error(t("gas.errors.mobileOperator"));
  assertValidAmount(input.amount, { allowZero: true });
  const note = input.note?.trim() || null;
  const result = await withTransaction(async () => {
    const account = (await computeAccounts(db, input.storeId)).accounts.find((a) => a.operator === input.operator)!;
    const difference = roundMoney(input.amount - account.balance);
    // Le premier relevé est un point de départ ; ensuite un écart s'explique.
    if (account.declaredAt && difference !== 0 && !note) throw new Error(t("gas.errors.mobileNoteRequired"));
    const payment = await db.select({ id: max(schema.payments.id) }).from(schema.payments).get();
    const repayment = await db.select({ id: max(schema.creditRepayments.id) }).from(schema.creditRepayments).get();
    const debtPayment = await db.select({ id: max(schema.supplierDebtPayments.id) }).from(schema.supplierDebtPayments).get();
    await db
      .insert(schema.gasMobileBalances)
      .values({
        storeId: input.storeId,
        operator: input.operator,
        amount: input.amount,
        computed: account.balance,
        afterPaymentId: Number(payment?.id ?? 0),
        afterRepaymentId: Number(repayment?.id ?? 0),
        afterDebtPaymentId: Number(debtPayment?.id ?? 0),
        note,
        createdBy: input.userId,
      })
      .run();
    return { difference };
  });
  await logAction(db, { userId: input.userId, action: "gas_mobile_balance", entity: "store", entityId: input.storeId, metadata: { operator: input.operator, amount: input.amount, difference: result.difference } });
  return result;
}

/** Dit après coup de quel compte vient un paiement mobile (vente d'un appareil relié, ancienne écriture). */
export async function assignMobileOperator(
  db: Database,
  input: { source: PaymentChannelSource; sourceId: number; operator: MobileOperatorId; userId: number },
  permissions: PermissionSet,
): Promise<void> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  if (!isOperator(input.operator)) throw new Error(t("gas.errors.mobileOperator"));
  await withTransaction(async () => {
    const movements = await listMobileMovements(db);
    const target = movements.find((m) => m.source === input.source && m.sourceId === input.sourceId);
    // On complète, on ne déplace pas : un compte déjà noté ne se change pas ici.
    if (!target || target.operator != null) throw new Error(t("gas.errors.mobileAlreadyAssigned"));
    await saveChannelInTx(db, input);
  });
  await logAction(db, { userId: input.userId, action: "gas_mobile_assign", entity: "payment", entityId: input.sourceId, metadata: { operator: input.operator } });
}

export type MobileTransferKind = "to_cash" | "from_cash";
export type MobileTransfer = typeof schema.gasMobileTransfers.$inferSelect;

async function writeTransferLegs(db: Database, transfer: MobileTransfer, amount: number, userId: number) {
  for (const method of ["cash", "mobile_money"] as const) {
    await db
      .insert(schema.payments)
      .values({ referenceType: transfer.kind === "to_cash" ? "gas_mobile_to_cash" : "gas_mobile_from_cash", referenceId: transfer.id, method, amount, receivedBy: userId, storeId: transfer.storeId })
      .run();
  }
}

/** Retrait d'un compte mobile vers le tiroir, ou dépôt d'espèces du tiroir sur le compte. */
export async function recordMobileTransfer(
  db: Database,
  input: { storeId: number; operator: MobileOperatorId; kind: MobileTransferKind; amount: number; note?: string; userId: number },
  permissions: PermissionSet,
): Promise<MobileTransfer> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  if (!isOperator(input.operator)) throw new Error(t("gas.errors.mobileOperator"));
  if (!["to_cash", "from_cash"].includes(input.kind)) throw new Error(t("gas.errors.vaultInvalid"));
  assertValidAmount(input.amount);
  const transfer = await withTransaction(async () => {
    const row = await db
      .insert(schema.gasMobileTransfers)
      .values({ storeId: input.storeId, operator: input.operator, kind: input.kind, amount: input.amount, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    await writeTransferLegs(db, row, row.amount, input.userId);
    return row;
  });
  await logAction(db, { userId: input.userId, action: "gas_mobile_transfer", entity: "gas_mobile_transfer", entityId: transfer.id, metadata: { operator: input.operator, kind: input.kind, amount: input.amount } });
  return transfer;
}

/** Annuler ne supprime rien : motif obligatoire, lignes inverses datées du jour. */
export async function cancelMobileTransfer(db: Database, input: { id: number; reason: string; userId: number }, permissions: PermissionSet): Promise<void> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.vaultReasonRequired"));
  await withTransaction(async () => {
    const row = await db.select().from(schema.gasMobileTransfers).where(eq(schema.gasMobileTransfers.id, input.id)).get();
    if (!row || row.cancelledAt) throw new Error(t("gas.errors.mobileTransferNotFound"));
    await db
      .update(schema.gasMobileTransfers)
      .set({ cancelledAt: new Date().toISOString(), cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.gasMobileTransfers.id, input.id))
      .run();
    await writeTransferLegs(db, row, -row.amount, input.userId);
  });
  await logAction(db, { userId: input.userId, action: "gas_mobile_transfer_cancel", entity: "gas_mobile_transfer", entityId: input.id, metadata: { reason } });
}

export async function listMobileTransfers(db: Database, storeId: number, limit = 50): Promise<MobileTransfer[]> {
  return db.select().from(schema.gasMobileTransfers).where(eq(schema.gasMobileTransfers.storeId, storeId)).orderBy(desc(schema.gasMobileTransfers.id)).limit(limit);
}

export interface MobileTotals {
  operator: MobileOperatorId;
  total: number;
  count: number;
  payments: { key: string; type: string; reference: string | null; amount: number; createdAt: string }[];
}

/**
 * Argent REÇU par opérateur sur une période (jours locaux), à pointer sur le téléphone marchand : ventes (consigne
 * comprise, une ligne par vente), consignes, dettes de clients.
 */
export async function getMobileTotals(db: Database, filter: { storeId: number; from: string; to: string }): Promise<MobileTotals[]> {
  const from = localDayStartUtc(filter.from.slice(0, 10));
  const to = localDayEndUtc(filter.to.slice(0, 10));
  const rows = (await listMobileMovements(db, filter.storeId))
    .filter((m) => isReceived(m) && m.createdAt >= from && m.createdAt <= to)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sourceId - b.sourceId);
  return MOBILE_OPERATORS.map((operator) => {
    const lines = new Map<string, MobileTotals["payments"][number]>();
    for (const m of rows.filter((r) => r.operator === operator)) {
      const key = m.saleId != null ? `sale:${m.saleId}` : `${m.source}:${m.sourceId}`;
      const line = lines.get(key);
      if (line) line.amount = roundMoney(line.amount + m.amount);
      else lines.set(key, { key, type: m.saleId != null ? "sale" : m.type, reference: m.reference, amount: m.amount, createdAt: m.createdAt });
    }
    const payments = [...lines.values()];
    return { operator, total: roundMoney(payments.reduce((n, p) => n + p.amount, 0)), count: payments.length, payments };
  });
}

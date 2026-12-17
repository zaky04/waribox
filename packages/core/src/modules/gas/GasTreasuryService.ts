import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { getIncomeStatement } from "../../services/AccountingService";
import { logAction } from "../../services/AuditService";

// Trésorerie d'un dépôt de gaz : paiements mobiles par opérateur (avec la référence de la transaction), versements du
// tiroir au coffre ou à la banque, et la lecture « deux caisses » (roulement / marge). Rien n'est stocké en double :
// les deux caisses sont CALCULÉES sur une période, aucun argent ne passe de l'une à l'autre.

export const MOBILE_OPERATORS = ["wave", "orange", "mtn"] as const;
export type MobileOperatorId = (typeof MOBILE_OPERATORS)[number];

// Mêmes caractères que les références des SMS : lettres et chiffres, 4 à 6 (les derniers du numéro de transaction).
const REFERENCE = /^[A-Za-z0-9]{4,6}$/;

export interface GasMobileData {
  operator: MobileOperatorId;
  reference: string;
}

export function validateMobileData(data: unknown): GasMobileData {
  const m = data as Partial<GasMobileData> | undefined;
  if (!m || !MOBILE_OPERATORS.includes(m.operator as MobileOperatorId)) throw new Error(t("gas.errors.mobileOperator"));
  const reference = String(m.reference ?? "").trim();
  if (!REFERENCE.test(reference)) throw new Error(t("gas.errors.mobileReference"));
  return { operator: m.operator as MobileOperatorId, reference: reference.toUpperCase() };
}

// Versements : l'argent reste à l'entreprise (la trésorerie ne change pas), seul le tiroir est allégé.
registerPaymentKind({ referenceType: "gas_vault_in", drawer: -1, cashFlow: "none" });
registerPaymentKind({ referenceType: "gas_vault_out", drawer: 1, cashFlow: "none" });

/** Enregistré par le crochet de vente du module (GasSaleExtension), dans la transaction de la vente. */
export async function recordMobilePaymentInTx(
  db: Database,
  input: { storeId: number; saleId: number; amount: number; userId: number; data: unknown },
): Promise<void> {
  const mobile = validateMobileData(input.data);
  await db
    .insert(schema.gasMobilePayments)
    .values({ storeId: input.storeId, saleId: input.saleId, operator: mobile.operator, reference: mobile.reference, amount: input.amount, createdBy: input.userId })
    .run();
}

export interface MobileTotals {
  operator: MobileOperatorId;
  total: number;
  count: number;
  payments: { saleId: number; reference: string; amount: number; createdAt: string }[];
}

/** Total attendu par opérateur sur une période (jours locaux), avec les références à pointer sur le téléphone marchand. */
export async function getMobileTotals(db: Database, filter: { storeId: number; from: string; to: string }): Promise<MobileTotals[]> {
  const rows = await db
    .select()
    .from(schema.gasMobilePayments)
    .where(
      and(
        eq(schema.gasMobilePayments.storeId, filter.storeId),
        gte(schema.gasMobilePayments.createdAt, localDayStartUtc(filter.from.slice(0, 10))),
        lte(schema.gasMobilePayments.createdAt, localDayEndUtc(filter.to.slice(0, 10))),
      ),
    )
    .orderBy(asc(schema.gasMobilePayments.createdAt));
  return MOBILE_OPERATORS.map((operator) => {
    const own = rows.filter((r) => r.operator === operator);
    return {
      operator,
      total: roundMoney(own.reduce((n, r) => n + r.amount, 0)),
      count: own.length,
      payments: own.map((r) => ({ saleId: r.saleId, reference: r.reference, amount: r.amount, createdAt: r.createdAt })),
    };
  });
}

export type VaultDestination = "vault" | "bank";
export type VaultMovement = typeof schema.gasVaultMovements.$inferSelect;

export async function getVaultBalances(db: Database, storeId: number): Promise<Record<VaultDestination, number>> {
  const rows = await db
    .select()
    .from(schema.gasVaultMovements)
    .where(and(eq(schema.gasVaultMovements.storeId, storeId), isNull(schema.gasVaultMovements.cancelledAt)));
  const balance = (destination: VaultDestination) =>
    roundMoney(rows.filter((r) => r.destination === destination).reduce((n, r) => n + (r.kind === "deposit" ? r.amount : -r.amount), 0));
  return { vault: balance("vault"), bank: balance("bank") };
}

export async function listVaultMovements(db: Database, storeId: number, limit = 100): Promise<VaultMovement[]> {
  return db
    .select()
    .from(schema.gasVaultMovements)
    .where(eq(schema.gasVaultMovements.storeId, storeId))
    .orderBy(desc(schema.gasVaultMovements.id))
    .limit(limit);
}

export interface VaultMovementInput {
  storeId: number;
  kind: "deposit" | "withdrawal";
  destination: VaultDestination;
  amount: number;
  note?: string;
  userId: number;
}

// Réservé à un responsable (droit d'approbation) : c'est de l'argent qui quitte le tiroir.
export async function recordVaultMovement(db: Database, input: VaultMovementInput, permissions: PermissionSet): Promise<VaultMovement> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  assertValidAmount(input.amount);
  if (!["deposit", "withdrawal"].includes(input.kind) || !["vault", "bank"].includes(input.destination)) throw new Error(t("gas.errors.vaultInvalid"));
  const movement = await withTransaction(async () => {
    if (input.kind === "withdrawal") {
      const balances = await getVaultBalances(db, input.storeId);
      if (input.amount > balances[input.destination] + 1e-9) throw new Error(t("gas.errors.vaultInsufficient"));
    }
    const row = await db
      .insert(schema.gasVaultMovements)
      .values({ storeId: input.storeId, kind: input.kind, destination: input.destination, amount: input.amount, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    // Ligne miroir dans les paiements : le tiroir de la personne qui verse (ou reprend) en tient compte.
    await db
      .insert(schema.payments)
      .values({ referenceType: input.kind === "deposit" ? "gas_vault_in" : "gas_vault_out", referenceId: row.id, method: "cash", amount: input.amount, receivedBy: input.userId, storeId: input.storeId })
      .run();
    return row;
  });
  await logAction(db, { userId: input.userId, action: "gas_vault_movement", entity: "gas_vault_movement", entityId: movement.id, metadata: { kind: input.kind, destination: input.destination, amount: input.amount } });
  return movement;
}

/** Annuler ne supprime rien : motif obligatoire, ligne inverse datée du jour dans le tiroir de qui annule. */
export async function cancelVaultMovement(db: Database, input: { id: number; reason: string; userId: number }, permissions: PermissionSet): Promise<void> {
  requirePermission(permissions, "approve_actions");
  assertMasterOnly("operation");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("gas.errors.vaultReasonRequired"));
  await withTransaction(async () => {
    const row = await db.select().from(schema.gasVaultMovements).where(eq(schema.gasVaultMovements.id, input.id)).get();
    if (!row || row.cancelledAt) throw new Error(t("gas.errors.vaultNotFound"));
    // Annuler un versement ne doit pas laisser un solde négatif (un retrait en a pris une partie).
    if (row.kind === "deposit") {
      const balances = await getVaultBalances(db, row.storeId);
      if (row.amount > balances[row.destination as VaultDestination] + 1e-9) throw new Error(t("gas.errors.vaultInsufficient"));
    }
    await db
      .update(schema.gasVaultMovements)
      .set({ cancelledAt: new Date().toISOString(), cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.gasVaultMovements.id, input.id))
      .run();
    await db
      .insert(schema.payments)
      .values({ referenceType: row.kind === "deposit" ? "gas_vault_out" : "gas_vault_in", referenceId: row.id, method: "cash", amount: row.amount, receivedBy: input.userId, storeId: row.storeId })
      .run();
  });
  await logAction(db, { userId: input.userId, action: "gas_vault_cancel", entity: "gas_vault_movement", entityId: input.id, metadata: { reason } });
}

export interface TwoCashView {
  from: string;
  to: string;
  /** Caisse Roulement : coût d'achat du gaz vendu + consignes encaissées (nettes des restitutions). Sert à racheter du stock. */
  cogs: number;
  depositsNet: number;
  roulement: number;
  /** Caisse Marge : ventes - coût du gaz vendu (marge brute), puis les charges et le résultat net. */
  revenue: number;
  grossMargin: number;
  expensesTotal: number;
  lossesTotal: number;
  netIncome: number;
}

export async function getTwoCashView(db: Database, filter: { storeId: number; from: string; to: string }): Promise<TwoCashView> {
  const statement = await getIncomeStatement(db, { from: filter.from, to: filter.to });
  const rows = await db
    .select({ type: schema.payments.referenceType, total: sql<number>`COALESCE(SUM(${schema.payments.amount}), 0)` })
    .from(schema.payments)
    .where(
      and(
        inArray(schema.payments.referenceType, ["gas_deposit", "gas_deposit_refund"]),
        eq(schema.payments.storeId, filter.storeId),
        gte(schema.payments.createdAt, localDayStartUtc(filter.from.slice(0, 10))),
        lte(schema.payments.createdAt, localDayEndUtc(filter.to.slice(0, 10))),
      ),
    )
    .groupBy(schema.payments.referenceType);
  const sum = (type: string) => Number(rows.find((r) => r.type === type)?.total ?? 0);
  const depositsNet = roundMoney(sum("gas_deposit") - sum("gas_deposit_refund"));
  return {
    from: filter.from,
    to: filter.to,
    cogs: statement.cogs,
    depositsNet,
    roulement: roundMoney(statement.cogs + depositsNet),
    revenue: statement.revenue,
    grossMargin: roundMoney(statement.revenue - statement.cogs),
    expensesTotal: statement.expensesTotal,
    lossesTotal: statement.lossesTotal,
    netIncome: statement.netIncome,
  };
}

// Seuil au-delà duquel une dépense d'un dépôt de gaz exige la photo du justificatif (0 = jamais).
export async function getExpensePhotoThreshold(db: Database): Promise<number> {
  const row = await db.select({ v: schema.businessSettings.gasExpensePhotoThreshold }).from(schema.businessSettings).get();
  return Number(row?.v ?? 0);
}

export async function setExpensePhotoThreshold(db: Database, value: number, permissions: PermissionSet): Promise<void> {
  requirePermission(permissions, "manage_settings");
  assertMasterOnly("catalog");
  if (!Number.isFinite(value) || value < 0) throw new Error(t("gas.errors.thresholdInvalid"));
  await db.update(schema.businessSettings).set({ gasExpensePhotoThreshold: value }).run();
}


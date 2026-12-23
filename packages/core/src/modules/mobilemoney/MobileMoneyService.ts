import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, gte, isNull, lte, ne, sql, type SQL } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { logAction } from "../../services/AuditService";
import { MOBILE_MONEY_IN, MOBILE_MONEY_OUT } from "./MobileMoneyExtensions";
import { CASH_SIGN, FLOAT_SIGN, type ClientOperationType, type FloatOperationType, type MobileMoneyOperationType } from "./operations";

export type MobileMoneyOperator = typeof schema.mobileMoneyOperators.$inferSelect;
export type MobileMoneyOperation = typeof schema.mobileMoneyOperations.$inferSelect;
export type MobileMoneyMethod = "cash" | "bank_transfer";

export async function getFloatBalance(db: Database, operatorId: number): Promise<number> {
  const row = await db
    .select({ balance: sql<number>`COALESCE(SUM(${schema.mobileMoneyOperations.floatDelta}), 0)` })
    .from(schema.mobileMoneyOperations)
    .where(and(eq(schema.mobileMoneyOperations.operatorId, operatorId), isNull(schema.mobileMoneyOperations.cancelledAt)))
    .get();
  return roundMoney(Number(row?.balance ?? 0));
}

export interface MobileMoneyOperatorWithBalance extends MobileMoneyOperator {
  balance: number;
  low: boolean;
}

export async function listMobileMoneyOperators(db: Database, storeId: number): Promise<MobileMoneyOperatorWithBalance[]> {
  const operators = await db
    .select()
    .from(schema.mobileMoneyOperators)
    .where(eq(schema.mobileMoneyOperators.storeId, storeId))
    .orderBy(asc(schema.mobileMoneyOperators.name));
  const result: MobileMoneyOperatorWithBalance[] = [];
  for (const operator of operators) {
    const balance = await getFloatBalance(db, operator.id);
    result.push({ ...operator, balance, low: operator.isActive && operator.lowBalanceThreshold > 0 && balance <= operator.lowBalanceThreshold });
  }
  return result;
}

export interface OperationFilters {
  storeId: number;
  operatorId?: number;
  /** Jours locaux « AAAA-MM-JJ ». */
  from?: string;
  to?: string;
  limit?: number;
}

export async function listMobileMoneyOperations(db: Database, filters: OperationFilters): Promise<(MobileMoneyOperation & { operatorName: string })[]> {
  const conditions: SQL[] = [eq(schema.mobileMoneyOperations.storeId, filters.storeId)];
  if (filters.operatorId) conditions.push(eq(schema.mobileMoneyOperations.operatorId, filters.operatorId));
  if (filters.from) conditions.push(gte(schema.mobileMoneyOperations.createdAt, localDayStartUtc(filters.from)));
  if (filters.to) conditions.push(lte(schema.mobileMoneyOperations.createdAt, localDayEndUtc(filters.to)));
  const query = db
    .select()
    .from(schema.mobileMoneyOperations)
    .where(and(...conditions))
    .orderBy(desc(schema.mobileMoneyOperations.id));
  const rows = filters.limit ? await query.limit(filters.limit) : await query;
  const operators = await db.select().from(schema.mobileMoneyOperators);
  const names = new Map(operators.map((o) => [o.id, o.name] as const));
  return rows.map((r) => ({ ...r, operatorName: names.get(r.operatorId) ?? "" }));
}

export interface MobileMoneyDaySummary {
  deposits: number;
  withdrawals: number;
  fees: number;
  commissions: number;
  count: number;
}

/** Totaux d'un jour local, opérations annulées exclues. */
export async function getMobileMoneyDaySummary(db: Database, storeId: number, day: string): Promise<MobileMoneyDaySummary> {
  const rows = (await listMobileMoneyOperations(db, { storeId, from: day, to: day })).filter((r) => r.cancelledAt == null);
  const total = (type: MobileMoneyOperationType) => roundMoney(rows.filter((r) => r.type === type).reduce((sum, r) => sum + r.amount, 0));
  return {
    deposits: total("deposit"),
    withdrawals: total("withdrawal"),
    fees: roundMoney(rows.reduce((sum, r) => sum + r.fee, 0)),
    commissions: total("commission"),
    count: rows.filter((r) => r.type === "deposit" || r.type === "withdrawal").length,
  };
}

export interface SaveOperatorInput {
  operatorId?: number;
  storeId: number;
  name: string;
  lowBalanceThreshold?: number;
  isActive?: boolean;
  userId: number;
}

export async function saveMobileMoneyOperator(db: Database, input: SaveOperatorInput, permissions: PermissionSet): Promise<MobileMoneyOperator> {
  assertMasterOnly("operation");
  requirePermission(permissions, "supervise_mobile_money");
  const name = input.name.trim();
  if (!name) throw new Error(t("mobileMoney.errors.nameRequired"));
  const lowBalanceThreshold = roundMoney(input.lowBalanceThreshold ?? 0);
  assertValidAmount(lowBalanceThreshold, { allowZero: true });
  return withTransaction(async () => {
    const same = await db
      .select({ id: schema.mobileMoneyOperators.id })
      .from(schema.mobileMoneyOperators)
      .where(
        and(
          eq(schema.mobileMoneyOperators.storeId, input.storeId),
          sql`lower(${schema.mobileMoneyOperators.name}) = lower(${name})`,
          ne(schema.mobileMoneyOperators.id, input.operatorId ?? 0),
        ),
      )
      .get();
    if (same) throw new Error(t("mobileMoney.errors.nameTaken"));
    const values = { name, lowBalanceThreshold, isActive: input.isActive ?? true };
    const operator = input.operatorId
      ? await db.update(schema.mobileMoneyOperators).set(values).where(eq(schema.mobileMoneyOperators.id, input.operatorId)).returning().get()
      : await db.insert(schema.mobileMoneyOperators).values({ ...values, storeId: input.storeId }).returning().get();
    if (!operator) throw new Error(t("mobileMoney.errors.operatorNotFound"));
    await logAction(db, { userId: input.userId, action: "save_mobile_money_operator", entity: "mobile_money_operator", entityId: operator.id, metadata: values });
    return operator;
  });
}

async function activeOperator(db: Database, operatorId: number): Promise<MobileMoneyOperator> {
  const operator = await db.select().from(schema.mobileMoneyOperators).where(eq(schema.mobileMoneyOperators.id, operatorId)).get();
  if (!operator || !operator.isActive) throw new Error(t("mobileMoney.errors.operatorNotFound"));
  return operator;
}

// Une ligne de paiement par mouvement d'argent : le tiroir-caisse et la trésorerie la lisent (voir paymentKinds).
async function addPayment(db: Database, operation: MobileMoneyOperation, method: string | null, signed: number, userId: number) {
  if (signed === 0 || !method) return;
  await db
    .insert(schema.payments)
    .values({
      referenceType: signed > 0 ? MOBILE_MONEY_IN : MOBILE_MONEY_OUT,
      referenceId: operation.id,
      method,
      amount: Math.abs(signed),
      receivedBy: userId,
      storeId: operation.storeId,
    })
    .run();
}

interface NewOperation {
  operator: MobileMoneyOperator;
  type: MobileMoneyOperationType;
  amount: number;
  fee?: number;
  floatDelta: number;
  method?: MobileMoneyMethod;
  phone?: string;
  reference?: string;
  note?: string;
  userId: number;
}

// À appeler DANS une transaction : le solde et la référence sont relus juste avant d'écrire.
async function insertOperation(db: Database, input: NewOperation): Promise<MobileMoneyOperation> {
  const balance = await getFloatBalance(db, input.operator.id);
  if (roundMoney(balance + input.floatDelta) < 0) throw new Error(t("mobileMoney.errors.insufficientFloat", { operator: input.operator.name }));
  const reference = input.reference?.trim() || null;
  if (reference) {
    const duplicate = await db
      .select({ id: schema.mobileMoneyOperations.id })
      .from(schema.mobileMoneyOperations)
      .where(
        and(
          eq(schema.mobileMoneyOperations.operatorId, input.operator.id),
          eq(schema.mobileMoneyOperations.reference, reference),
          isNull(schema.mobileMoneyOperations.cancelledAt),
        ),
      )
      .get();
    if (duplicate) throw new Error(t("mobileMoney.errors.duplicateReference"));
  }
  const operation = await db
    .insert(schema.mobileMoneyOperations)
    .values({
      operatorId: input.operator.id,
      storeId: input.operator.storeId,
      type: input.type,
      amount: input.amount,
      fee: input.fee ?? 0,
      floatDelta: input.floatDelta,
      method: CASH_SIGN[input.type] === 0 ? null : (input.method ?? "cash"),
      phone: input.phone?.trim() || null,
      reference,
      note: input.note?.trim() || null,
      createdBy: input.userId,
    })
    .returning()
    .get();
  await addPayment(db, operation, operation.method, CASH_SIGN[input.type] * operation.amount, input.userId);
  // Les frais sont toujours payés en espèces par le client, au dépôt comme au retrait.
  await addPayment(db, operation, "cash", operation.fee, input.userId);
  await logAction(db, {
    userId: input.userId,
    action: "record_mobile_money",
    entity: "mobile_money_operation",
    entityId: operation.id,
    metadata: { type: operation.type, operator: input.operator.name, amount: operation.amount, fee: operation.fee },
  });
  return operation;
}

function cleanAmount(value: number): number {
  const amount = roundMoney(value);
  assertValidAmount(amount);
  return amount;
}

export interface ClientOperationInput {
  operatorId: number;
  type: ClientOperationType;
  amount: number;
  /** Frais payés par le client en espèces (0 par défaut). */
  fee?: number;
  phone?: string;
  /** Identifiant de transaction affiché par l'opérateur : refusé s'il est déjà enregistré. */
  reference?: string;
  userId: number;
}

/** Dépôt ou retrait d'un client. */
export async function recordClientOperation(db: Database, input: ClientOperationInput, permissions: PermissionSet): Promise<MobileMoneyOperation> {
  assertMasterOnly("operation");
  requirePermission(permissions, "manage_mobile_money");
  if (input.type !== "deposit" && input.type !== "withdrawal") throw new Error(t("mobileMoney.errors.typeInvalid"));
  const amount = cleanAmount(input.amount);
  const fee = roundMoney(input.fee ?? 0);
  assertValidAmount(fee, { allowZero: true });
  return withTransaction(async () => {
    const operator = await activeOperator(db, input.operatorId);
    return insertOperation(db, {
      operator,
      type: input.type,
      amount,
      fee,
      floatDelta: FLOAT_SIGN[input.type] * amount,
      phone: input.phone,
      reference: input.reference,
      userId: input.userId,
    });
  });
}

export interface FloatOperationInput {
  operatorId: number;
  type: FloatOperationType;
  amount: number;
  /** Approvisionnement et déstockage : d'où vient (ou où va) l'argent. */
  method?: MobileMoneyMethod;
  reference?: string;
  note?: string;
  userId: number;
}

/** Approvisionnement, déstockage, commission reçue ou solde de départ. */
export async function recordFloatOperation(db: Database, input: FloatOperationInput, permissions: PermissionSet): Promise<MobileMoneyOperation> {
  assertMasterOnly("operation");
  requirePermission(permissions, "supervise_mobile_money");
  if (!["supply", "cashout", "commission", "opening"].includes(input.type)) throw new Error(t("mobileMoney.errors.typeInvalid"));
  if (input.method && input.method !== "cash" && input.method !== "bank_transfer") throw new Error(t("mobileMoney.errors.methodInvalid"));
  const amount = cleanAmount(input.amount);
  return withTransaction(async () => {
    const operator = await activeOperator(db, input.operatorId);
    if (input.type === "opening") {
      const existing = await db
        .select({ id: schema.mobileMoneyOperations.id })
        .from(schema.mobileMoneyOperations)
        .where(and(eq(schema.mobileMoneyOperations.operatorId, operator.id), isNull(schema.mobileMoneyOperations.cancelledAt)))
        .get();
      if (existing) throw new Error(t("mobileMoney.errors.openingTooLate"));
    }
    return insertOperation(db, {
      operator,
      type: input.type,
      amount,
      floatDelta: FLOAT_SIGN[input.type] * amount,
      method: input.method,
      reference: input.reference,
      note: input.note,
      userId: input.userId,
    });
  });
}

export interface BalanceCheckInput {
  operatorId: number;
  /** Solde affiché par le téléphone. */
  actualBalance: number;
  /** Obligatoire s'il y a un écart. */
  note?: string;
  userId: number;
}

/** Contrôle du solde : l'écart avec le téléphone est enregistré (perte ou surplus), jamais effacé. */
export async function recordBalanceCheck(db: Database, input: BalanceCheckInput, permissions: PermissionSet): Promise<MobileMoneyOperation> {
  assertMasterOnly("operation");
  requirePermission(permissions, "supervise_mobile_money");
  const actual = roundMoney(input.actualBalance);
  assertValidAmount(actual, { allowZero: true });
  return withTransaction(async () => {
    const operator = await activeOperator(db, input.operatorId);
    const difference = roundMoney(actual - (await getFloatBalance(db, operator.id)));
    if (difference !== 0 && !input.note?.trim()) throw new Error(t("mobileMoney.errors.noteRequired"));
    return insertOperation(db, { operator, type: "count", amount: actual, floatDelta: difference, note: input.note, userId: input.userId });
  });
}

export interface CancelOperationInput {
  operationId: number;
  reason: string;
  userId: number;
}

/**
 * Annulation : rien n'est supprimé. Le solde revient, et les mouvements d'argent inverses sont datés du jour
 * d'annulation, dans la caisse de la personne qui annule.
 */
export async function cancelMobileMoneyOperation(db: Database, input: CancelOperationInput, permissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(permissions, "supervise_mobile_money");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("mobileMoney.errors.reasonRequired"));
  await withTransaction(async () => {
    const operation = await db.select().from(schema.mobileMoneyOperations).where(eq(schema.mobileMoneyOperations.id, input.operationId)).get();
    if (!operation || operation.cancelledAt) throw new Error(t("mobileMoney.errors.alreadyCancelled"));
    if (roundMoney((await getFloatBalance(db, operation.operatorId)) - operation.floatDelta) < 0) {
      throw new Error(t("mobileMoney.errors.cancelInsufficientFloat"));
    }
    await db
      .update(schema.mobileMoneyOperations)
      .set({ cancelledBy: input.userId, cancelledAt: sql`CURRENT_TIMESTAMP`, cancelReason: reason })
      .where(eq(schema.mobileMoneyOperations.id, operation.id))
      .run();
    await addPayment(db, operation, operation.method, -CASH_SIGN[operation.type as MobileMoneyOperationType] * operation.amount, input.userId);
    await addPayment(db, operation, "cash", -operation.fee, input.userId);
    await logAction(db, {
      userId: input.userId,
      action: "cancel_mobile_money",
      entity: "mobile_money_operation",
      entityId: operation.id,
      metadata: { type: operation.type, amount: operation.amount, reason },
    });
  });
}

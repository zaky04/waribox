import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { and, desc, eq, getTableColumns, gte, like, lte, or, sql } from "drizzle-orm";
import { cleanProductImage } from "../domain/productImage";
import { logAction } from "./AuditService";
import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import { ApprovalQueuedError, buildApprovalRequestCreatedEvent, checkApproval, createApprovalRequest, requireApproval, requireApprovalDeferrable, verifyApprovalInput, type ApprovalInput } from "./ApprovalService";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { assertValidAmount } from "../domain/validation";
import { buildSyncEvent, emitSyncEvent, type ExpenseCreatedEventPayload } from "../sync/syncEvents";
import { assertMasterOnly } from "../domain/relayGuard";
import { assertDayOpen } from "./dayLocks";
import { assertExpenseNotLocked } from "./expenseLocks";

// Suggestions pour un datalist en UI — la catégorie reste un champ texte
// libre (pas de table de référence rigide) pour ne pas bloquer un gérant sur
// un cas non prévu, mais ces suggestions maintiennent une cohérence de
// nommage dans la durée (des années de saisie par plusieurs utilisateurs).
export const EXPENSE_CATEGORIES = [
  "Loyer",
  "Salaires",
  "Électricité",
  "Eau",
  "Transport",
  "Fournitures",
  "Entretien",
  "Assurance",
  "Impôts/Taxes",
  "Autre",
] as const;

export interface CreateExpenseInput {
  category: string;
  amount: number;
  expenseDate: string;
  note?: string;
  paymentMethod?: string;
  userId?: number;
  storeId?: number;
  // Photo du justificatif (vignette) : exigée au-delà d'un seuil pour un dépôt de gaz (GasTreasuryService).
  receiptImage?: string;
  // Approbation d'un responsable (dépense au-delà du plafond de l'utilisateur).
  approval?: ApprovalInput;
}

// Insère aussi une ligne dans `payments` (referenceType: "expense") pour que
// getCashFlow n'ait pas besoin d'un chemin de calcul dédié aux dépenses — il
// lui suffit d'ajouter une branche à sa boucle existante sur `payments`. Le
// createdAt de cette ligne miroir est forcé à la date d'effet de la dépense
// (et non l'horodatage de saisie), pour que la dépense se rattache au bon
// mois dans la trésorerie même si elle est saisie en retard.
export async function createExpense(
  db: Database,
  input: CreateExpenseInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "manage_expenses");
  assertValidAmount(input.amount);
  input = { ...input, receiptImage: cleanProductImage(input.receiptImage) ?? undefined };
  await assertReceiptIfRequired(db, input);
  // Avant toute demande d'approbation : inutile de mettre en file une dépense datée d'une journée verrouillée.
  await assertDayOpen(db, input.expenseDate, input.storeId);
  const { approvedBy, deferred } = await requireApprovalDeferrable(db, {
    kind: "expense",
    amount: input.amount,
    userId: input.userId,
    actingPermissions,
    approval: input.approval,
  });
  // Mode « validation ultérieure » : rien n'est enregistré tant que le propriétaire
  // n'a pas approuvé — la demande contient de quoi rejouer la dépense.
  if (deferred) {
    const { approval: _approval, ...replayable } = input;
    const request = await createApprovalRequest(db, {
      kind: "expense",
      amount: input.amount,
      requestedBy: input.userId,
      storeId: input.storeId,
      summary: t("approvalRequests.summary.expense", { category: input.category, amount: formatMoneyPlain(input.amount), note: input.note ?? "" }),
      payload: { input: replayable },
    });
    const createdEvent = buildApprovalRequestCreatedEvent(request);
    if (createdEvent) emitSyncEvent(createdEvent);
    throw new ApprovalQueuedError(request.id);
  }
  return insertExpense(db, input, approvedBy);
}

// Écrit la dépense (et son paiement miroir) : appelée directement, ou au moment où
// un responsable approuve une demande mise en file.
export async function insertExpense(
  db: Database,
  input: CreateExpenseInput,
  approvedBy: number | null,
  syncIds?: { expense: string; payment: string },
) {
  // Enveloppé dans withTransaction (Phase 2, voir CLAUDE.md) — jusqu'ici
  // cette fonction ne l'était pas ; prérequis pour répliquer dépense+
  // paiement miroir comme un tout atomique.
  const { expense, event } = await withTransaction(() => insertExpenseInTransaction(db, input, approvedBy, syncIds));

  emitSyncEvent(event);
  return expense;
}

// À appeler DANS une transaction déjà ouverte (un module qui paie quelque chose par une dépense) ; l'appelant émet
// `event` après la validation de sa transaction.
export async function insertExpenseInTransaction(
  db: Database,
  input: CreateExpenseInput,
  approvedBy: number | null,
  syncIds?: { expense: string; payment: string },
) {
    await assertDayOpen(db, input.expenseDate, input.storeId);
    const expenseSyncId = syncIds?.expense ?? crypto.randomUUID();
    const expense = await db
      .insert(schema.expenses)
      .values({
        syncId: expenseSyncId,
        category: input.category,
        amount: input.amount,
        expenseDate: input.expenseDate,
        note: input.note,
        paymentMethod: input.paymentMethod,
        userId: input.userId,
        storeId: input.storeId,
        receiptImage: input.receiptImage ?? null,
      })
      .returning()
      .get();

    const paymentSyncId = syncIds?.payment ?? crypto.randomUUID();
    const paymentCreatedAt = `${input.expenseDate} 12:00:00`;
    await db.insert(schema.payments).values({
      syncId: paymentSyncId,
      referenceType: "expense",
      referenceId: expense.id,
      method: input.paymentMethod ?? "cash",
      amount: input.amount,
      receivedBy: input.userId,
      storeId: input.storeId,
      createdAt: paymentCreatedAt,
    });

    await logAction(db, {
      userId: input.userId ?? null,
      action: "create_expense",
      entity: "expense",
      entityId: expense.id,
      metadata: { category: expense.category, amount: expense.amount, expenseDate: expense.expenseDate, approvedBy },
    });

    const payload: ExpenseCreatedEventPayload = {
      expense: {
        syncId: expenseSyncId,
        category: expense.category,
        amount: expense.amount,
        expenseDate: expense.expenseDate,
        note: expense.note,
        paymentMethod: expense.paymentMethod,
        userId: expense.userId,
        storeId: expense.storeId,
        createdAt: expense.createdAt,
      },
      payment: {
        syncId: paymentSyncId,
        method: input.paymentMethod ?? "cash",
        amount: input.amount,
        storeId: input.storeId ?? null,
        createdAt: paymentCreatedAt,
      },
    };

    return { expense, event: buildSyncEvent("expense.created", payload, { actorId: input.userId, approverId: approvedBy }) };
}

export interface UpdateExpenseInput {
  category?: string;
  amount?: number;
  expenseDate?: string;
  note?: string;
  paymentMethod?: string;
  userId?: number; // qui effectue la modification (pour l'audit, pas forcément le créateur)
  // Approbation d'un responsable quand la correction augmente la dépense au-delà du plafond.
  approval?: ApprovalInput;
}

export async function updateExpense(
  db: Database,
  id: number,
  input: UpdateExpenseInput,
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "edit_expenses");
  await assertExpenseNotLocked(db, id);
  // Même contrôle qu'à la saisie : un montant négatif ou nul ne passe pas par la correction.
  if (input.amount !== undefined) assertValidAmount(input.amount);
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);
  const before = await db.select().from(schema.expenses).where(eq(schema.expenses.id, id)).get();
  // Ni l'ancienne date ni la nouvelle ne doivent tomber sur une journée verrouillée.
  if (before) await assertDayOpen(db, before.expenseDate, before.storeId);
  if (before && input.expenseDate) await assertDayOpen(db, input.expenseDate, before.storeId);
  // Augmenter une dépense après coup est une sortie d'argent supplémentaire :
  // seule la hausse est soumise au plafond.
  let approvedBy: number | null = null;
  if (before && input.amount != null && input.amount > before.amount) {
    approvedBy = await checkApproval(db, {
      kind: "expense",
      amount: input.amount - before.amount,
      userId: input.userId,
      actingPermissions,
      verifiedApproverId,
    });
  }
  // La dépense et sa ligne de trésorerie changent ensemble ou pas du tout.
  const expense = await withTransaction(async () => {
    const updated = await db
      .update(schema.expenses)
      .set({
        category: input.category,
        amount: input.amount,
        expenseDate: input.expenseDate,
        note: input.note,
        paymentMethod: input.paymentMethod,
      })
      .where(eq(schema.expenses.id, id))
      .returning()
      .get();

    // Garde la ligne payments miroir synchronisée, sinon la trésorerie
    // resterait incohérente avec la dépense corrigée.
    const mirrorPayment = await db
      .select()
      .from(schema.payments)
      .where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, id)))
      .get();
    if (mirrorPayment) {
      await db
        .update(schema.payments)
        .set({
          amount: updated.amount,
          method: updated.paymentMethod ?? "cash",
          createdAt: `${updated.expenseDate} 12:00:00`,
        })
        .where(eq(schema.payments.id, mirrorPayment.id));
    }
    return updated;
  });

  await logAction(db, {
    userId: input.userId ?? null,
    action: "update_expense",
    entity: "expense",
    entityId: expense.id,
    metadata: {
      category: expense.category,
      amount: expense.amount,
      expenseDate: expense.expenseDate,
      // Ancienne valeur conservée : corriger une dépense après coup doit laisser une trace.
      before: before ? { category: before.category, amount: before.amount, expenseDate: before.expenseDate, paymentMethod: before.paymentMethod } : null,
      approvedBy,
    },
  });

  return expense;
}

// Seule suppression physique du codebase (les autres domaines utilisent un
// statut, ex: customerCredits.status/users.isActive) — sûre ici car aucune
// autre table ne référence expenses.id. La traçabilité reste assurée par le
// journal (métadonnées de l'enregistrement supprimé), important pour un usage
// sur plusieurs années.
export async function deleteExpense(
  db: Database,
  id: number,
  actingPermissions: PermissionSet,
  userId?: number,
  approval?: ApprovalInput,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "delete_expenses");
  const existing = await db.select().from(schema.expenses).where(eq(schema.expenses.id, id)).get();
  if (!existing) return;
  await assertExpenseNotLocked(db, id);
  await assertDayOpen(db, existing.expenseDate, existing.storeId);
  // Supprimer une dépense est le moyen classique d'effacer une sortie d'argent :
  // même seuil d'approbation que la saisie d'une dépense de ce montant.
  const approvedBy = await requireApproval(db, { kind: "expense", amount: existing.amount, userId, actingPermissions, approval });

  await db
    .delete(schema.payments)
    .where(and(eq(schema.payments.referenceType, "expense"), eq(schema.payments.referenceId, id)));
  await db.delete(schema.expenses).where(eq(schema.expenses.id, id));

  await logAction(db, {
    userId: userId ?? null,
    action: "delete_expense",
    entity: "expense",
    entityId: id,
    metadata: { category: existing.category, amount: existing.amount, expenseDate: existing.expenseDate, approvedBy },
  });
}

/** Pour un module qui retire lui-même la dépense d'un versement : refuse si sa journée est verrouillée. */
export async function assertExpenseDayOpen(db: Database, expenseId: number): Promise<void> {
  const row = await db.select({ day: schema.expenses.expenseDate, storeId: schema.expenses.storeId }).from(schema.expenses).where(eq(schema.expenses.id, expenseId)).get();
  if (row) await assertDayOpen(db, row.day, row.storeId);
}

export interface ExpenseFilters {
  from?: string; // "YYYY-MM-DD", comparé à expenseDate (date pure)
  to?: string;
  category?: string;
  userId?: number;
  storeId?: number;
  search?: string; // LIKE sur category + note
}

export async function listExpenses(db: Database, filters: ExpenseFilters = {}) {
  const conditions = [];
  if (filters.from) conditions.push(gte(schema.expenses.expenseDate, filters.from.slice(0, 10)));
  if (filters.to) conditions.push(lte(schema.expenses.expenseDate, filters.to.slice(0, 10)));
  if (filters.category) conditions.push(eq(schema.expenses.category, filters.category));
  if (filters.userId) conditions.push(eq(schema.expenses.userId, filters.userId));
  if (filters.storeId) conditions.push(eq(schema.expenses.storeId, filters.storeId));
  if (filters.search) {
    const pattern = `%${filters.search}%`;
    conditions.push(or(like(schema.expenses.category, pattern), like(schema.expenses.note, pattern)));
  }

  // La photo du justificatif ne suit pas la liste (lourde) : `hasReceipt` + getExpenseReceipt.
  const { receiptImage: _receiptImage, ...columns } = getTableColumns(schema.expenses);
  const query = db
    .select({ ...columns, hasReceipt: sql<number>`${schema.expenses.receiptImage} IS NOT NULL` })
    .from(schema.expenses)
    .orderBy(desc(schema.expenses.expenseDate), desc(schema.expenses.id));
  return conditions.length > 0 ? query.where(and(...conditions)) : query;
}

export async function getExpenseReceipt(db: Database, id: number): Promise<string | null> {
  const row = await db.select({ image: schema.expenses.receiptImage }).from(schema.expenses).where(eq(schema.expenses.id, id)).get();
  return row?.image ?? null;
}

// Dépôt de gaz : au-dessus du seuil réglé (0 = jamais), la dépense exige la photo du reçu ou du compteur.
async function assertReceiptIfRequired(db: Database, input: CreateExpenseInput): Promise<void> {
  if (input.receiptImage) return;
  const settings = await db
    .select({ sector: schema.businessSettings.sectorType, threshold: schema.businessSettings.gasExpensePhotoThreshold })
    .from(schema.businessSettings)
    .get();
  if (settings?.sector !== "gaz" || !(Number(settings.threshold) > 0)) return;
  if (input.amount > Number(settings.threshold)) throw new Error(t("gas.errors.receiptRequired", { amount: formatMoneyPlain(Number(settings.threshold)) }));
}

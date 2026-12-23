import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { and, desc, eq, gte, isNull, lte } from "drizzle-orm";
import { t } from "@gestion-boutique/i18n";
import { roundMoney } from "../domain/money";
import { getSettings } from "./SettingsService";
import { logAction } from "./AuditService";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { assertValidAmount } from "../domain/validation";
import { localDayEndUtc, localDayStartUtc } from "../domain/localDay";
import { getDrawerExcludedPayments, getDrawerExcludedRepayments, getPaymentKind } from "../domain/paymentKinds";
import { loadActorPermissions } from "../sync/workerApproval";
import { assertReplayTime } from "../sync/replay";
import { buildSyncEvent, emitSyncEvent, type CashSessionClosedEventPayload, type CashSessionOpenedEventPayload } from "../sync/syncEvents";

// Une session est scopée par (utilisateur, boutique) — un même caissier peut
// avoir une session ouverte par boutique s'il opère sur plusieurs.
export async function getActiveSession(db: Database, userId: number, storeId: number) {
  return db
    .select()
    .from(schema.cashSessions)
    .where(
      and(
        eq(schema.cashSessions.userId, userId),
        eq(schema.cashSessions.storeId, storeId),
        isNull(schema.cashSessions.closedAt),
      ),
    )
    .get();
}

export interface OpenSessionInput {
  userId: number;
  storeId: number;
  openingAmount: number;
}

export async function openSession(
  db: Database,
  input: OpenSessionInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "open_close_cash");
  assertValidAmount(input.openingAmount, { allowZero: true });
  // Vérification et création dans une seule transaction : deux ouvertures
  // simultanées (double clic) créaient deux sessions ouvertes pour la même personne.
  const { session, created } = await withTransaction(async () => {
    const existing = await getActiveSession(db, input.userId, input.storeId);
    if (existing) return { session: existing, created: false };
    return { session: await insertSession(db, input), created: true };
  });
  if (created) {
    emitSyncEvent(
      buildSyncEvent<CashSessionOpenedEventPayload>(
        "cashSession.opened",
        { session: { syncId: session.syncId!, userId: input.userId, storeId: input.storeId, openingAmount: session.openingAmount, openedAt: session.openedAt } },
        { actorId: input.userId },
      ),
    );
  }
  return session;
}

async function insertSession(db: Database, input: OpenSessionInput, replay?: { syncId: string; openedAt: string }) {
  const session = await db
    .insert(schema.cashSessions)
    .values({ userId: input.userId, storeId: input.storeId, openingAmount: input.openingAmount, ...(replay ?? {}) })
    .returning()
    .get();

  await logAction(db, {
    userId: input.userId,
    action: "open_cash_session",
    entity: "cash_session",
    entityId: session.id,
    metadata: { openingAmount: input.openingAmount },
  });

  return session;
}

/**
 * Maître : rejoue une ouverture de caisse faite sur un appareil relié. Une seule caisse ouverte par personne et par
 * boutique sur tout le réseau : s'il y en a déjà une, elle reste la seule (comme une seconde ouverture sur un poste).
 */
export async function replayCashSessionOpened(db: Database, payload: CashSessionOpenedEventPayload): Promise<void> {
  const { session } = payload;
  if (await db.select({ id: schema.cashSessions.id }).from(schema.cashSessions).where(eq(schema.cashSessions.syncId, session.syncId)).get()) return;
  requirePermission(await loadActorPermissions(db, session.userId), "open_close_cash");
  assertValidAmount(session.openingAmount, { allowZero: true });
  if (await getActiveSession(db, session.userId, session.storeId)) return;
  await insertSession(db, session, { syncId: session.syncId, openedAt: assertReplayTime(session.openedAt) });
}

/** Maître : rejoue une clôture. Le montant attendu est recalculé ici, sur ses propres encaissements. */
export async function replayCashSessionClosed(db: Database, payload: CashSessionClosedEventPayload): Promise<void> {
  const { close } = payload;
  let current = await db.select().from(schema.cashSessions).where(eq(schema.cashSessions.syncId, close.sessionSyncId)).get();
  // Ouverture ignorée (une caisse était déjà ouverte) : la clôture porte sur celle-là.
  if (!current) current = await getActiveSession(db, close.userId, close.storeId);
  if (!current) throw new Error(t("coreErrors.cashSession.notFound"));
  if (current.closedAt) {
    // Renvoi après un accusé perdu : déjà enregistrée à l'identique.
    if (current.closedAt === close.closedAt && current.closingAmount === roundMoney(close.closingAmount)) return;
    throw new Error(t("coreErrors.cashSession.alreadyClosed"));
  }
  requirePermission(await loadActorPermissions(db, close.userId), "open_close_cash");
  assertValidAmount(close.closingAmount, { allowZero: true });
  await closeInTransaction(db, current, close.closingAmount, assertReplayTime(close.closedAt));
}

// Montant théoriquement présent dans le tiroir : le fond de caisse d'ouverture
// plus les encaissements espèces de la session (ventes et tickets de service, moins remboursements),
// moins les achats, dépenses, règlements de dettes fournisseurs et versements de TVA payés en espèces, par ce même
// caissier depuis l'ouverture. Ignore les paiements par
// carte/mobile money — seul le liquide passe physiquement par le tiroir.
export async function getExpectedCashAmount(
  db: Database,
  session: typeof schema.cashSessions.$inferSelect,
  // Clôture faite sur un appareil relié et reçue plus tard : ce qui a été encaissé après son heure ne compte pas.
  until = "9999-12-31 23:59:59",
): Promise<number> {
  const conditions = [
    lte(schema.payments.createdAt, until),
    eq(schema.payments.method, "cash"),
    eq(schema.payments.receivedBy, session.userId),
    gte(schema.payments.createdAt, session.openedAt),
  ];
  if (session.storeId != null) conditions.push(eq(schema.payments.storeId, session.storeId));

  const recorded = await db
    .select()
    .from(schema.payments)
    .where(and(...conditions));
  const elsewhere = await getDrawerExcludedPayments(db, recorded);
  const cashPayments = recorded.filter((p) => !elsewhere.has(p.id));

  // Règlements de créances clients encaissés par ce caissier depuis l'ouverture
  // (sans mode de paiement renseigné = espèces, comme au comptoir).
  const repayments = await db
    .select()
    .from(schema.creditRepayments)
    .where(and(eq(schema.creditRepayments.receivedBy, session.userId), gte(schema.creditRepayments.paidAt, session.openedAt), lte(schema.creditRepayments.paidAt, until)));
  const collectedOutside = await getDrawerExcludedRepayments(db, repayments.map((r) => r.id));
  const cashRepayments = repayments.filter(
    (r) => !collectedOutside.has(r.id) && (r.method == null || r.method === "cash") && (session.storeId == null || r.storeId == null || r.storeId === session.storeId),
  );

  let net = cashRepayments.reduce((sum, r) => sum + r.amount, 0);
  for (const payment of cashPayments) {
    // Ventes et acomptes/soldes de tickets de service encaissés en espèces.
    // (Les remboursements de créances clients ne sont pas rattachables à un
    // caissier — credit_repayments n'a ni utilisateur ni boutique — donc exclus.)
    if (payment.referenceType === "sale" || payment.referenceType === "service_order") net += payment.amount;
    else if (payment.referenceType === "refund") net -= payment.amount;
    // Types de paiement déclarés par un module (consigne, remise d'espèces d'un livreur…) : voir domain/paymentKinds.ts.
    else net += (getPaymentKind(payment.referenceType)?.drawer ?? 0) * payment.amount;
  }

  // Espèces SORTIES du tiroir par ce caissier depuis l'ouverture : achats payés comptant et dépenses payées
  // en espèces. Sans cela, une dépense de 5 000 prise dans le tiroir apparaissait comme un « manque » de
  // 5 000 à la clôture (ou, pire, un vrai manque était noyé dans l'écart). Les dépenses portent une date
  // d'effet (modifiable, paiement miroir daté à midi) : c'est leur heure de SAISIE qui compte ici.
  for (const payment of cashPayments) {
    if (payment.referenceType === "purchase") net -= payment.amount;
  }
  const expensePayments = await db
    .select({ amount: schema.payments.amount, enteredAt: schema.expenses.createdAt })
    .from(schema.payments)
    .innerJoin(schema.expenses, eq(schema.expenses.id, schema.payments.referenceId))
    .where(
      and(
        eq(schema.payments.referenceType, "expense"),
        eq(schema.payments.method, "cash"),
        eq(schema.payments.receivedBy, session.userId),
        gte(schema.expenses.createdAt, session.openedAt),
        lte(schema.expenses.createdAt, until),
        ...(session.storeId != null ? [eq(schema.payments.storeId, session.storeId)] : []),
      ),
    );
  for (const e of expensePayments) net -= e.amount;

  // Règlements de dettes fournisseurs en espèces. Ceux sans mode (antérieurs à son enregistrement) restent
  // ignorés : les compter ferait apparaître un écart sur une caisse ouverte avant la mise à jour. La boutique
  // est celle de la dette, comme pour les achats.
  const debtPayments = await db
    .select({ amount: schema.supplierDebtPayments.amount })
    .from(schema.supplierDebtPayments)
    .innerJoin(schema.supplierDebts, eq(schema.supplierDebts.id, schema.supplierDebtPayments.debtId))
    .where(
      and(
        eq(schema.supplierDebtPayments.method, "cash"),
        eq(schema.supplierDebtPayments.paidBy, session.userId),
        gte(schema.supplierDebtPayments.paidAt, session.openedAt),
        lte(schema.supplierDebtPayments.paidAt, until),
        ...(session.storeId != null ? [eq(schema.supplierDebts.storeId, session.storeId)] : []),
      ),
    );
  for (const d of debtPayments) net -= d.amount;

  // Versements de TVA en espèces : comme les dépenses, c'est l'heure de SAISIE qui compte (la date du versement
  // peut être antérieure). Un versement annulé est une erreur de saisie : l'argent n'est jamais sorti du tiroir.
  const vatPayments = await db
    .select({ amount: schema.vatPayments.amount })
    .from(schema.vatPayments)
    .where(
      and(
        eq(schema.vatPayments.method, "cash"),
        eq(schema.vatPayments.createdBy, session.userId),
        isNull(schema.vatPayments.cancelledAt),
        gte(schema.vatPayments.createdAt, session.openedAt),
        lte(schema.vatPayments.createdAt, until),
        ...(session.storeId != null ? [eq(schema.vatPayments.storeId, session.storeId)] : []),
      ),
    );
  for (const v of vatPayments) net -= v.amount;

  // Retraits du propriétaire en espèces : même règle (heure de saisie ; un retrait annulé n'est jamais sorti).
  const withdrawals = await db
    .select({ amount: schema.ownerWithdrawals.amount })
    .from(schema.ownerWithdrawals)
    .where(
      and(
        eq(schema.ownerWithdrawals.method, "cash"),
        eq(schema.ownerWithdrawals.createdBy, session.userId),
        isNull(schema.ownerWithdrawals.cancelledAt),
        gte(schema.ownerWithdrawals.createdAt, session.openedAt),
        lte(schema.ownerWithdrawals.createdAt, until),
        ...(session.storeId != null ? [eq(schema.ownerWithdrawals.storeId, session.storeId)] : []),
      ),
    );
  for (const w of withdrawals) net -= w.amount;

  return session.openingAmount + net;
}

export interface CloseSessionInput {
  sessionId: number;
  closingAmount: number;
  // Ignoré : le montant attendu est TOUJOURS recalculé ici (un appelant ne doit
  // pas pouvoir choisir sa propre référence pour effacer un écart).
  expectedAmount?: number;
  /** Saisies propres à un module, par identifiant (voir registerCashCloseExtension). */
  extensions?: Record<string, unknown>;
}

/** Ligne de comparaison qu'un module ajoute au résultat de la clôture (montant attendu / saisi). */
export interface CloseSummaryLine {
  label: string;
  expected: number;
  counted: number;
}

export interface CashCloseContext {
  db: Database;
  session: typeof schema.cashSessions.$inferSelect;
  data: unknown;
}

// Exécutée DANS la transaction de la clôture : un refus annule tout, la caisse reste ouverte. Pas appelée quand le
// Maître rejoue la clôture d'un appareil relié.
export type CashCloseExtension = (ctx: CashCloseContext) => Promise<CloseSummaryLine[]>;

const closeExtensions = new Map<string, CashCloseExtension>();

export function registerCashCloseExtension(moduleId: string, extension: CashCloseExtension): void {
  closeExtensions.set(moduleId, extension);
}

export interface CloseSessionResult {
  session: typeof schema.cashSessions.$inferSelect;
  expectedAmount: number;
  difference: number;
  // Vrai si |écart| dépasse le seuil des paramètres (tout écart si non défini).
  alert: boolean;
  summary?: CloseSummaryLine[];
}

export async function closeSession(
  db: Database,
  input: CloseSessionInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "open_close_cash");
  const current = await db
    .select()
    .from(schema.cashSessions)
    .where(eq(schema.cashSessions.id, input.sessionId))
    .get();
  if (!current) throw new Error(t("coreErrors.cashSession.notFound"));
  if (current.closedAt) throw new Error(t("coreErrors.cashSession.alreadyClosed"));
  assertValidAmount(input.closingAmount, { allowZero: true });

  const result = await withTransaction(async () => {
    const closed = await closeInTransaction(db, current, input.closingAmount, new Date().toISOString().replace("T", " ").slice(0, 19));
    const summary: CloseSummaryLine[] = [];
    for (const [id, extension] of closeExtensions) summary.push(...(await extension({ db, session: closed.session, data: input.extensions?.[id] })));
    return { ...closed, summary };
  });
  const { session } = result;
  emitSyncEvent(
    buildSyncEvent<CashSessionClosedEventPayload>(
      "cashSession.closed",
      { close: { sessionSyncId: session.syncId!, userId: session.userId, storeId: session.storeId ?? 1, closingAmount: session.closingAmount!, closedAt: session.closedAt! } },
      { actorId: session.userId },
    ),
  );
  return result;
}

// Pas de transaction propre : l'écriture est gardée par sa condition « encore ouverte ».
async function closeInTransaction(db: Database, current: typeof schema.cashSessions.$inferSelect, counted: number, closedAt: string) {
  const expectedAmount = roundMoney(await getExpectedCashAmount(db, current, closedAt));
  const closingAmount = roundMoney(counted);
  const difference = roundMoney(closingAmount - expectedAmount);
  const settings = await getSettings(db);
  const alert = Math.abs(difference) > (settings.cashVarianceThreshold ?? 0);

  const session = await db
    .update(schema.cashSessions)
    .set({
      closingAmount,
      expectedAmount,
      // Même format que `openedAt` (défaut SQL CURRENT_TIMESTAMP : "YYYY-MM-DD
      // HH:MM:SS", UTC, sans millisecondes) — un .toISOString() brut produit
      // un format différent ("...T...Z" + ms) qui s'affichait de façon
      // incohérente à côté d'openedAt dans le rapport Caisse.
      closedAt,
    })
    // Garde atomique : deux clôtures simultanées ne passent pas toutes les deux.
    .where(and(eq(schema.cashSessions.id, current.id), isNull(schema.cashSessions.closedAt)))
    .returning()
    .get();
  if (!session) throw new Error(t("coreErrors.cashSession.alreadyClosed"));

  await logAction(db, {
    userId: session.userId,
    action: "close_cash_session",
    entity: "cash_session",
    entityId: session.id,
    metadata: { closingAmount, expectedAmount, difference, alert },
  });

  return { session, expectedAmount, difference, alert } satisfies CloseSessionResult;
}

export interface CashSessionFilters {
  from?: string; // "YYYY-MM-DD"
  to?: string;
  storeId?: number;
}

// Historique des sessions de caisse pour le rapport de clôture (Rapports →
// Caisse) — inclut les sessions encore ouvertes (closedAt/closingAmount nuls)
// dans la plage, pas seulement les clôturées, pour ne pas donner l'illusion
// qu'une session en cours n'a jamais existé.
export async function listCashSessions(db: Database, filters: CashSessionFilters = {}) {
  const conditions = [];
  if (filters.from) conditions.push(gte(schema.cashSessions.openedAt, localDayStartUtc(filters.from)));
  if (filters.to) conditions.push(lte(schema.cashSessions.openedAt, localDayEndUtc(filters.to)));
  if (filters.storeId) conditions.push(eq(schema.cashSessions.storeId, filters.storeId));

  const query = db.select().from(schema.cashSessions).orderBy(desc(schema.cashSessions.id));
  return conditions.length > 0 ? query.where(and(...conditions)) : query;
}

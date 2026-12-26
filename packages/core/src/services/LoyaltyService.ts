import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { desc, eq } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { ApprovalQueuedError, createApprovalRequest, requireApprovalDeferrable, type ApprovalInput } from "./ApprovalService";
import { logAction } from "./AuditService";
import { getSettings } from "./SettingsService";
import { assertMasterOnly } from "../domain/relayGuard";

// Taux symétrique : `ratio` points gagnés par unité de devise dépensée, et
// la valeur de rachat d'un point est l'inverse exact (1 / ratio en devise).
export function pointsToDiscount(points: number, ratio: number): number {
  return ratio > 0 ? points / ratio : 0;
}

export type LoyaltyTier = "bronze" | "silver" | "gold";

// Fonction plutôt qu'un `Record` statique — un objet figé au chargement du
// module ne suivrait pas un changement de langue en cours de session (même
// piège que les listes d'options traduites côté UI, voir CLAUDE.md).
export function getTierLabel(tier: LoyaltyTier): string {
  return t(`loyaltyTiers.${tier}`);
}

// Bronze = palier de base (aucun seuil requis) — Argent/Or sont atteints sur
// le cumul à VIE des points (lifetimeLoyaltyPoints, jamais décrémenté par un
// rachat), pas sur le solde dépensable, sinon un client perdrait son palier
// en utilisant ses points.
export function computeTier(lifetimePoints: number, silverThreshold: number, goldThreshold: number): LoyaltyTier {
  if (lifetimePoints >= goldThreshold) return "gold";
  if (lifetimePoints >= silverThreshold) return "silver";
  return "bronze";
}

export async function listLoyaltyTransactions(db: Database, customerId: number) {
  return db
    .select()
    .from(schema.loyaltyTransactions)
    .where(eq(schema.loyaltyTransactions.customerId, customerId))
    .orderBy(desc(schema.loyaltyTransactions.id));
}

export interface RedeemPointsInput {
  customerId: number;
  points: number;
  saleId?: number;
  ratio: number;
  // Voir CLAUDE.md, mode réseau Phase 2 : identité universelle de la ligne
  // loyalty_transactions créée ici, pour que SalesService puisse l'inclure
  // dans l'événement de synchronisation "vente" — généré si omis (appel hors
  // contexte de synchronisation, ex. tests).
  syncId?: string;
}

// Renvoie la ligne loyalty_transactions créée (avec son syncId) plutôt que
// le client mis à jour — aucun appelant existant n'utilisait la valeur de
// retour, seul SalesService (Phase 2) en a besoin pour construire son
// événement de synchronisation.
export async function redeemPoints(db: Database, input: RedeemPointsInput) {
  const customer = await db
    .select()
    .from(schema.customers)
    .where(eq(schema.customers.id, input.customerId))
    .get();

  if (!customer) {
    throw new Error(t("coreErrors.loyalty.customerNotFound"));
  }
  if (input.points <= 0) {
    throw new Error(t("coreErrors.loyalty.pointsPositive"));
  }
  if (input.points > customer.loyaltyPoints) {
    throw new Error(t("coreErrors.common.insufficientLoyaltyPoints", { points: customer.loyaltyPoints }));
  }

  const transaction = await db
    .insert(schema.loyaltyTransactions)
    .values({
      syncId: input.syncId ?? crypto.randomUUID(),
      customerId: input.customerId,
      pointsDelta: -input.points,
      reason: "redemption",
      referenceId: input.saleId,
    })
    .returning()
    .get();

  await db
    .update(schema.customers)
    .set({ loyaltyPoints: customer.loyaltyPoints - input.points })
    .where(eq(schema.customers.id, input.customerId))
    .run();

  return transaction;
}

export interface EarnPointsInput {
  customerId: number;
  amount: number;
  saleId?: number;
  // Ticket de service : ses numéros se recouvrent avec ceux des ventes (vente n°1 et ticket n°1), la raison les
  // sépare — sinon rembourser la vente reprenait aussi les points du ticket.
  serviceOrderId?: number;
  ratio: number;
  // Voir le commentaire sur RedeemPointsInput.syncId.
  syncId?: string;
}

// Renvoie la ligne loyalty_transactions créée, ou `undefined` si aucun point
// n'a été attribué (client introuvable ou montant nul) — voir le commentaire
// sur redeemPoints pour pourquoi le retour a changé.
export async function earnPoints(db: Database, input: EarnPointsInput) {
  const customer = await db
    .select()
    .from(schema.customers)
    .where(eq(schema.customers.id, input.customerId))
    .get();
  if (!customer) return undefined;

  // Le palier appliqué est celui déjà acquis AVANT cet achat (sur le cumul à
  // vie existant) — un client doit déjà être Or pour bénéficier du bonus Or
  // sur le nouvel achat qui, éventuellement, le fait grimper de palier.
  const settings = await getSettings(db);
  const tier = computeTier(
    customer.lifetimeLoyaltyPoints,
    settings.loyaltyTierSilverThreshold,
    settings.loyaltyTierGoldThreshold,
  );
  const multiplier =
    tier === "gold"
      ? settings.loyaltyTierGoldMultiplier
      : tier === "silver"
        ? settings.loyaltyTierSilverMultiplier
        : 1;

  const points = input.amount * input.ratio * multiplier;
  if (points <= 0) return undefined;

  const transaction = await db
    .insert(schema.loyaltyTransactions)
    .values({
      syncId: input.syncId ?? crypto.randomUUID(),
      customerId: input.customerId,
      pointsDelta: points,
      reason: input.serviceOrderId != null ? SERVICE_ORDER_EARN : "purchase",
      referenceId: input.serviceOrderId ?? input.saleId,
    })
    .returning()
    .get();

  await db
    .update(schema.customers)
    .set({
      loyaltyPoints: customer.loyaltyPoints + points,
      lifetimeLoyaltyPoints: customer.lifetimeLoyaltyPoints + points,
    })
    .where(eq(schema.customers.id, input.customerId))
    .run();

  return transaction;
}

// Raisons des points d'un ticket de service (`reference_id` = id du ticket) : jamais 'purchase' / 'refund_reversal',
// qui désignent une vente.
export const SERVICE_ORDER_EARN = "service_order";
export const SERVICE_ORDER_CANCEL = "service_order_cancel";

/**
 * Ticket annulé : les points qu'il a fait gagner sont repris. Même règle que le remboursement d'une vente : le solde
 * ne devient jamais négatif (des points déjà dépensés), le cumul à vie diminue de la totalité. Pas de transaction
 * propre. Renvoie les points repris.
 */
export async function reverseServiceOrderPoints(db: Database, serviceOrderId: number): Promise<number> {
  const rows = (
    await db.select().from(schema.loyaltyTransactions).where(eq(schema.loyaltyTransactions.referenceId, serviceOrderId))
  ).filter((r) => r.reason === SERVICE_ORDER_EARN || r.reason === SERVICE_ORDER_CANCEL);
  // Par client crédité : celui du ticket a pu être corrigé depuis.
  const byCustomer = new Map<number, number>();
  for (const r of rows) byCustomer.set(r.customerId, (byCustomer.get(r.customerId) ?? 0) + r.pointsDelta);
  let reversed = 0;
  for (const [customerId, points] of byCustomer) {
    if (points <= 0.005) continue;
    const customer = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId)).get();
    if (!customer) continue;
    await db.insert(schema.loyaltyTransactions).values({
      syncId: crypto.randomUUID(),
      customerId,
      pointsDelta: -points,
      reason: SERVICE_ORDER_CANCEL,
      referenceId: serviceOrderId,
    });
    await db
      .update(schema.customers)
      .set({
        loyaltyPoints: Math.max(0, customer.loyaltyPoints - points),
        lifetimeLoyaltyPoints: Math.max(0, customer.lifetimeLoyaltyPoints - points),
      })
      .where(eq(schema.customers.id, customerId))
      .run();
    reversed += points;
  }
  return reversed;
}

export interface AdjustPointsInput {
  customerId: number;
  pointsDelta: number;
  userId: number;
  reason?: string;
  // Approbation d'un responsable quand l'ajustement dépasse le plafond de l'utilisateur.
  approval?: ApprovalInput;
}

// Ajustement manuel (bonus/correction depuis Clients → Ajuster points) —
// distinct de redeemPoints/earnPoints, qui sont des effets de bord internes
// d'une vente et ne prennent pas de permission propre. Les points sont
// convertibles en vraie remise sur une vente (voir pointsToDiscount) : sans
// cette vérification, n'importe quel compte connecté pouvait appeler cette
// fonction directement (ex. console du navigateur) pour créditer n'importe
// quel client, en contournant la restriction purement visuelle de l'onglet
// Clients (voir audit du 2026-08-18).
export async function adjustPoints(db: Database, input: AdjustPointsInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "adjust_loyalty_points");
  const customer = await db
    .select()
    .from(schema.customers)
    .where(eq(schema.customers.id, input.customerId))
    .get();
  if (!customer) {
    throw new Error(t("coreErrors.loyalty.customerNotFound"));
  }
  if (input.pointsDelta === 0) {
    throw new Error(t("coreErrors.loyalty.deltaNonZero"));
  }
  // Des points se convertissent en remises réelles : au-delà du plafond, un
  // responsable doit approuver (voir ApprovalService).
  const { approvedBy, deferred } = await requireApprovalDeferrable(db, {
    kind: "points",
    amount: Math.abs(input.pointsDelta),
    userId: input.userId,
    actingPermissions,
    approval: input.approval,
  });
  if (deferred) {
    const request = await createApprovalRequest(db, {
      kind: "points",
      amount: Math.abs(input.pointsDelta),
      requestedBy: input.userId,
      summary: t("approvalRequests.summary.points", { customer: customer.fullName, points: input.pointsDelta, reason: input.reason ?? "" }),
      payload: { input: { customerId: input.customerId, pointsDelta: input.pointsDelta, userId: input.userId, reason: input.reason } },
    });
    throw new ApprovalQueuedError(request.id);
  }
  return withTransaction(() => applyPointsAdjustment(db, input, approvedBy));
}

// Applique l'ajustement (revalide le solde à l'instant de l'application) : appelée
// directement, ou quand un responsable approuve une demande mise en file.
export async function applyPointsAdjustment(db: Database, input: AdjustPointsInput, approvedBy: number | null) {
  const customer = await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get();
  if (!customer) {
    throw new Error(t("coreErrors.loyalty.customerNotFound"));
  }
  const newBalance = customer.loyaltyPoints + input.pointsDelta;
  if (newBalance < 0) {
    throw new Error(t("coreErrors.common.insufficientLoyaltyPoints", { points: customer.loyaltyPoints }));
  }
  // Un ajustement positif (bonus manuel) compte pour le palier au même titre
  // qu'un point gagné par achat (voir earnPoints) — sinon un client crédité
  // manuellement resterait injustement bloqué au palier Bronze. Un ajustement
  // négatif (correction d'erreur) ne réduit jamais le cumul à vie, pour la
  // même raison qu'un rachat de points ne fait jamais redescendre de palier
  // (voir le commentaire sur computeTier).
  const newLifetime =
    input.pointsDelta > 0 ? customer.lifetimeLoyaltyPoints + input.pointsDelta : customer.lifetimeLoyaltyPoints;

  await db.insert(schema.loyaltyTransactions).values({
    customerId: input.customerId,
    pointsDelta: input.pointsDelta,
    reason: "manual_adjustment",
  });

  const updated = await db
    .update(schema.customers)
    .set({ loyaltyPoints: newBalance, lifetimeLoyaltyPoints: newLifetime })
    .where(eq(schema.customers.id, input.customerId))
    .returning()
    .get();

  await logAction(db, {
    userId: input.userId,
    action: "adjust_loyalty_points",
    entity: "customer",
    entityId: input.customerId,
    metadata: { pointsDelta: input.pointsDelta, reason: input.reason, newBalance, approvedBy },
  });

  return updated;
}

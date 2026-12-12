import { assertValidAmount, assertValidLines } from "../domain/validation";
import { nextDocumentNumber } from "./documentNumber";
import { roundMoney } from "../domain/money";
import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { formatAmount, t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { withTransaction } from "@gestion-boutique/database";
import { logAction } from "./AuditService";
import { checkApproval, checkCreditApproval, verifyApprovalInput, type ApprovalInput } from "./ApprovalService";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { findOrCreateCustomerByNameAndPhone } from "./CustomersService";
import { earnPoints } from "./LoyaltyService";
import { getSettings } from "./SettingsService";
import { byId, inChunks } from "../domain/periodReads";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../domain/localDay";
import { listLostItemIds, hasLostIncident } from "./ServiceIncidentsService";

// Même algorithme que SalesService.nextSaleNumber/PurchasesService.nextPurchaseNumber
// (COUNT(*)+1, pas MAX(id)) — compteur simple, cohérent avec le reste de l'app.
const nextServiceOrderNumber = (db: Database) => nextDocumentNumber(db, schema.serviceOrders, "TCK");

export interface ServiceOrderItemInput {
  // Saisie manuelle, jamais liée au catalogue Produits — un pressing n'a pas
  // de catalogue produits.
  description: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
  taxRate?: number;
  // Tarif choisi (facultatif) : le prix de référence est relu côté serveur, jamais
  // pris du client. Sans tarif = saisie manuelle.
  tariffId?: number;
  // État constaté à la réception (tache, accroc, couleur…) : preuve en cas de litige.
  conditionNotes?: string;
}

export type ServiceOrderPaymentMethod = "cash" | "card" | "mobile_money" | "credit";

export interface CreateServiceOrderInput {
  userId: number;
  customerId?: number | null;
  newCustomerName?: string;
  newCustomerPhone?: string;
  items: ServiceOrderItemInput[];
  promisedDate?: string;
  notes?: string;
  paymentMethod: ServiceOrderPaymentMethod;
  amountPaid?: number;
  storeId?: number;
  approval?: ApprovalInput;
  // Service express : applique la majoration réglée dans Paramètres (refusé si elle est à 0).
  express?: boolean;
}

// Majoration express d'un ticket : % du total des lignes, arrondi.
export function computeExpressSurcharge(itemsTotal: number, percent: number): number {
  if (!(percent > 0)) return 0;
  return roundMoney((itemsTotal * percent) / 100);
}

// Code de la pièce n° `index` (à partir de 1) d'un ticket : numéro du ticket + rang, ex. TCK-2026-000123-2.
export function buildTagCode(orderNumber: string, index: number): string {
  return `${orderNumber}-${index}`.toUpperCase();
}

// Même modèle que SalesService.computeItemTotal — dupliquée volontairement :
// module distinct (pas de stock à décrémenter), pas de couplage avec le code
// de vente déjà testé. Voir le plan pour la justification. Prix TTC : le
// taux extrait la TVA contenue dans le prix, il ne s'ajoute pas dessus.
export function computeItemTotal(item: ServiceOrderItemInput): number {
  return roundMoney(item.quantity * item.unitPrice - (item.discount ?? 0));
}

function computeTaxAmount(grossTtc: number, taxRate: number): number {
  if (taxRate <= 0) return 0;
  return grossTtc * (taxRate / (100 + taxRate));
}

// Part de réduction d'un ticket qui exige l'approbation du propriétaire : pour une
// ligne issue d'un tarif, la baisse sous le tarif ; pour toute ligne, la remise
// saisie. Une ligne manuelle (sans tarif) n'a pas de prix de référence, seule sa
// remise compte.
export function computeTicketUnauthorizedDiscount(
  items: { quantity: number; unitPrice: number; discount?: number; tariffPrice?: number | null }[],
): number {
  let total = 0;
  for (const item of items) {
    const priceCut = item.tariffPrice != null ? Math.max(0, item.quantity * (item.tariffPrice - item.unitPrice)) : 0;
    total += priceCut + (item.discount ?? 0);
  }
  const rounded = roundMoney(total);
  return rounded <= 0.01 ? 0 : rounded;
}

// Somme réellement encaissée sur un ticket (les remboursements d'annulation sont
// des lignes négatives, donc déjà déduits).
async function getPaidTotal(db: Database, orderId: number): Promise<number> {
  const rows = await db
    .select({ amount: schema.payments.amount })
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "service_order"), eq(schema.payments.referenceId, orderId)));
  return roundMoney(rows.reduce((sum, r) => sum + r.amount, 0));
}

// Solde encore dû sur un ticket (créances non soldées).
export async function getServiceOrderOpenBalance(db: Database, orderId: number): Promise<number> {
  const rows = await db
    .select({ remaining: schema.customerCredits.remainingBalance, status: schema.customerCredits.status })
    .from(schema.customerCredits)
    .where(eq(schema.customerCredits.serviceOrderId, orderId));
  return roundMoney(rows.filter((r) => r.status !== "settled").reduce((sum, r) => sum + r.remaining, 0));
}

// Part d'un ticket ni encaissée ni transformée en créance : « solde à payer ».
// Un service non payé au dépôt n'est PAS un crédit : il ne le devient que si le
// client repart sans avoir payé (voir updateServiceOrderItemStatus).
export function computeUncovered(total: number, paid: number, creditOriginal: number): number {
  const value = roundMoney(total - paid - creditOriginal);
  return value > 0.01 ? value : 0;
}

export async function getServiceOrderBalanceDue(db: Database, orderId: number): Promise<number> {
  const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, orderId)).get();
  if (!order || order.cancelledAt) return 0;
  const credits = await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.serviceOrderId, orderId));
  return computeUncovered(order.total, await getPaidTotal(db, orderId), credits.reduce((sum, c) => sum + c.originalAmount, 0));
}

// Soldes à payer de tous les tickets en cours (clé = id du ticket), pour le suivi.
export async function listServiceOrderBalancesDue(db: Database): Promise<Map<number, number>> {
  const [orders, payments, credits] = await Promise.all([
    db.select().from(schema.serviceOrders),
    db.select().from(schema.payments).where(eq(schema.payments.referenceType, "service_order")),
    db.select().from(schema.customerCredits),
  ]);
  const out = new Map<number, number>();
  for (const o of orders) {
    if (o.cancelledAt) continue;
    const paid = payments.filter((p) => p.referenceId === o.id).reduce((s, p) => s + p.amount, 0);
    const credit = credits.filter((c) => c.serviceOrderId === o.id).reduce((s, c) => s + c.originalAmount, 0);
    const due = computeUncovered(o.total, paid, credit);
    if (due > 0) out.set(o.id, due);
  }
  return out;
}

// Total des soldes à payer de tous les tickets en cours (créances du bilan : les tickets passés à crédit sont
// déjà dans customer_credits). Agrégé en SQL.
export async function getServiceOrdersDueTotal(db: Database): Promise<number> {
  const [orders, payments, credits] = await Promise.all([
    db
      .select({ id: schema.serviceOrders.id, total: schema.serviceOrders.total })
      .from(schema.serviceOrders)
      .where(isNull(schema.serviceOrders.cancelledAt)),
    db
      .select({ id: schema.payments.referenceId, amount: sql<number>`SUM(${schema.payments.amount})` })
      .from(schema.payments)
      .where(eq(schema.payments.referenceType, "service_order"))
      .groupBy(schema.payments.referenceId),
    db
      .select({ id: schema.customerCredits.serviceOrderId, amount: sql<number>`SUM(${schema.customerCredits.originalAmount})` })
      .from(schema.customerCredits)
      .groupBy(schema.customerCredits.serviceOrderId),
  ]);
  const paid = new Map(payments.map((p) => [p.id, Number(p.amount)] as const));
  const credit = new Map(credits.map((c) => [c.id, Number(c.amount)] as const));
  return roundMoney(orders.reduce((sum, o) => sum + computeUncovered(o.total, paid.get(o.id) ?? 0, credit.get(o.id) ?? 0), 0));
}

export interface RecordServiceOrderPaymentInput {
  orderId: number;
  amount: number;
  method: ServiceOrderPaymentMethod;
  userId: number;
}

// Encaisse tout ou partie du solde à payer d'un ticket (avant le retrait).
export async function recordServiceOrderPayment(db: Database, input: RecordServiceOrderPaymentInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_service_orders");
  return withTransaction(async () => {
    const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, input.orderId)).get();
    if (!order) throw new Error(t("coreErrors.serviceOrders.itemNotFound"));
    if (order.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
    const amount = roundMoney(input.amount);
    if (amount <= 0) throw new Error(t("coreErrors.credits.amountPositive"));
    const due = await getServiceOrderBalanceDue(db, input.orderId);
    if (amount > due + 0.01) throw new Error(t("coreErrors.common.amountExceedsBalance", { balance: formatAmount(due) }));
    await db.insert(schema.payments).values({
      referenceType: "service_order",
      referenceId: order.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: order.storeId,
    });
    const remaining = roundMoney(due - amount);
    const paymentStatus = remaining <= 0.01 ? "paid" : "partial";
    if (order.paymentStatus !== "credit") await db.update(schema.serviceOrders).set({ paymentStatus }).where(eq(schema.serviceOrders.id, order.id));
    await logAction(db, {
      userId: input.userId,
      action: "record_service_order_payment",
      entity: "service_order",
      entityId: order.id,
      metadata: { number: order.number, amount, method: input.method, remaining },
    });
    return remaining;
  });
}

export async function createServiceOrder(
  db: Database,
  input: CreateServiceOrderInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "manage_service_orders");
  if (input.items.length === 0) {
    throw new Error(t("coreErrors.serviceOrders.itemRequired"));
  }
  assertValidLines(input.items);
  if (input.amountPaid !== undefined) assertValidAmount(input.amountPaid, { allowZero: true });
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);

  return withTransaction(async () => {
  // Prix de référence des lignes issues d'un tarif (relu ici, jamais du client).
  const tariffRows = await db.select().from(schema.serviceTariffs);
  const tariffById = new Map(tariffRows.map((r) => [r.id, r] as const));
  const tariffPriceOf = (item: ServiceOrderItemInput): number | null => {
    if (item.tariffId == null) return null;
    const tariff = tariffById.get(item.tariffId);
    if (!tariff) throw new Error(t("coreErrors.serviceTariffs.notFound"));
    return tariff.price;
  };
  const unauthorizedDiscount = computeTicketUnauthorizedDiscount(
    input.items.map((item) => ({ quantity: item.quantity, unitPrice: item.unitPrice, discount: item.discount, tariffPrice: tariffPriceOf(item) })),
  );
  // Aucune réduction (remise ou prix sous le tarif) sans approbation du responsable.
  let discountApprovedBy: number | null = null;
  if (unauthorizedDiscount > 0) {
    discountApprovedBy = await checkApproval(db, {
      kind: "discount",
      amount: unauthorizedDiscount,
      userId: input.userId,
      actingPermissions,
      verifiedApproverId,
    });
  }

  const trimmedName = input.newCustomerName?.trim();
  let customerId = input.customerId ?? null;
  if (!customerId && trimmedName) {
    const customer = await findOrCreateCustomerByNameAndPhone(
      db,
      trimmedName,
      input.newCustomerPhone,
    );
    customerId = customer.id;
  }
  // Jamais de dépôt anonyme : le nom du client est la traçabilité du ticket.
  if (!customerId) throw new Error(t("coreErrors.serviceOrders.customerRequired"));

  const subtotal = roundMoney(input.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));
  const taxTotal = input.items.reduce((sum, item) => {
    const gross = item.quantity * item.unitPrice - (item.discount ?? 0);
    return sum + computeTaxAmount(gross, item.taxRate ?? 0);
  }, 0);
  const itemsTotal = roundMoney(input.items.reduce((sum, item) => sum + computeItemTotal(item), 0));
  // Pas de remise ni de rachat de points au niveau de l'ordre dans ce premier
  // jet (voir le plan) — seules les remises par article (déjà incluses dans
  // itemsTotal) existent pour l'instant.
  const discount = 0;
  // Express : majoration sur les lignes, TVA contenue majorée dans la même proportion.
  const settings = await getSettings(db);
  const expressPercent = input.express ? settings.expressSurchargePercent : 0;
  if (input.express && !(expressPercent > 0)) throw new Error(t("coreErrors.serviceOrders.expressUnavailable"));
  const expressSurcharge = computeExpressSurcharge(itemsTotal, expressPercent);
  const total = roundMoney(Math.max(0, itemsTotal + expressSurcharge - discount));
  const taxWithExpress = expressPercent > 0 ? taxTotal * (1 + expressPercent / 100) : taxTotal;

  // Le client n'est pas obligé de payer au dépôt : le solde reste « à payer » et
  // ne devient une créance que s'il n'est pas réglé au retrait.
  const amountPaid = roundMoney(input.paymentMethod === "credit" ? (input.amountPaid ?? 0) : (input.amountPaid ?? total));

  const paymentStatus = amountPaid >= total ? "paid" : amountPaid > 0 ? "partial" : "unpaid";
  const number = await nextServiceOrderNumber(db);

  const order = await db
    .insert(schema.serviceOrders)
    .values({
      number,
      customerId,
      userId: input.userId,
      storeId: input.storeId,
      subtotal,
      discount,
      taxTotal: taxWithExpress,
      total,
      paymentStatus,
      promisedDate: input.promisedDate,
      notes: input.notes,
      expressPercent,
    })
    .returning()
    .get();

  for (const [index, item] of input.items.entries()) {
    await db.insert(schema.serviceOrderItems).values({
      serviceOrderId: order.id,
      tagCode: buildTagCode(number, index + 1),
      conditionNotes: item.conditionNotes?.trim() || null,
      description: item.description,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      discount: item.discount ?? 0,
      taxRate: item.taxRate ?? 0,
      total: computeItemTotal(item),
      tariffPrice: tariffPriceOf(item),
    });
  }

  if (amountPaid > 0) {
    await db.insert(schema.payments).values({
      referenceType: "service_order",
      referenceId: order.id,
      method: input.paymentMethod,
      amount: amountPaid,
      receivedBy: input.userId,
      storeId: input.storeId,
    });
  }

  if (customerId) {
    const ratio = (await getSettings(db)).loyaltyPointsRatio;
    await earnPoints(db, { customerId, amount: total, saleId: order.id, ratio });
  }

  await logAction(db, {
    userId: input.userId,
    action: "create_service_order",
    entity: "service_order",
    entityId: order.id,
    metadata: {
      number: order.number,
      total,
      paymentStatus,
      // Lignes issues d'un tarif / saisies à la main, et réduction approuvée le cas échéant.
      ...(expressPercent > 0 ? { expressPercent, expressSurcharge } : {}),
      tariffLines: input.items.filter((i) => i.tariffId != null).length,
      manualLines: input.items.filter((i) => i.tariffId == null).length,
      ...(unauthorizedDiscount > 0 ? { unauthorizedDiscount, discountApprovedBy } : {}),
    },
  });

  return order;
  });
}

export interface ServiceOrderFilters {
  storeId?: number;
  from?: string; // "YYYY-MM-DD"
  to?: string;
}

export async function listServiceOrders(db: Database, filters: ServiceOrderFilters = {}) {
  const conditions = [];
  if (filters.storeId) conditions.push(eq(schema.serviceOrders.storeId, filters.storeId));
  if (filters.from) conditions.push(gte(schema.serviceOrders.createdAt, localDayStartUtc(filters.from)));
  if (filters.to) conditions.push(lte(schema.serviceOrders.createdAt, localDayEndUtc(filters.to)));

  const query = db.select().from(schema.serviceOrders).orderBy(desc(schema.serviceOrders.id));
  return conditions.length > 0 ? query.where(and(...conditions)) : query;
}

export async function listServiceOrderItems(db: Database, serviceOrderId: number) {
  return db
    .select()
    .from(schema.serviceOrderItems)
    .where(eq(schema.serviceOrderItems.serviceOrderId, serviceOrderId));
}

/** Les pièces de plusieurs tickets d'un coup (le Suivi affiche l'état de chacun sans le déplier). */
export async function listServiceOrderItemsForOrders(db: Database, serviceOrderIds: number[]) {
  const rows = await inChunks(serviceOrderIds, (ids) =>
    db.select().from(schema.serviceOrderItems).where(inArray(schema.serviceOrderItems.serviceOrderId, ids)),
  );
  return byId(rows);
}

// Une seule ligne de paiement par ticket à la création (voir
// createServiceOrder) — même raisonnement que SalesService.getSalePayment.
export async function getServiceOrderPayment(db: Database, serviceOrderId: number) {
  return db
    .select()
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "service_order"), eq(schema.payments.referenceId, serviceOrderId)))
    .get();
}

type ServiceOrderItem = typeof schema.serviceOrderItems.$inferSelect;

export type ServiceOrderAggregateStatus =
  | "received"
  | "in_progress"
  | "ready"
  | "partially_picked_up"
  | "closed";

export interface ServiceOrderStatusSummary {
  status: ServiceOrderAggregateStatus;
  pickedUpCount: number;
  totalCount: number;
}

// Statut résumé calculé à la volée à partir des lignes — pas de colonne
// dénormalisée à maintenir en synchro sur service_orders.
export function deriveOrderStatus(items: ServiceOrderItem[]): ServiceOrderStatusSummary {
  const totalCount = items.length;
  const pickedUpCount = items.filter((i) => i.status === "picked_up").length;

  let status: ServiceOrderAggregateStatus;
  if (totalCount > 0 && pickedUpCount === totalCount) {
    status = "closed";
  } else if (pickedUpCount > 0) {
    status = "partially_picked_up";
  } else if (items.some((i) => i.status === "ready")) {
    status = "ready";
  } else if (items.some((i) => i.status === "in_progress")) {
    status = "in_progress";
  } else {
    status = "received";
  }

  return { status, pickedUpCount, totalCount };
}

export type ServiceOrderItemStatus = "received" | "in_progress" | "ready" | "picked_up";

export interface UpdateServiceOrderItemStatusInput {
  itemId: number;
  status: ServiceOrderItemStatus;
  userId: number;
  // Responsable : retrait avec un solde dû, ou retour arrière d'un retrait.
  approval?: ApprovalInput;
}

export async function updateServiceOrderItemStatus(
  db: Database,
  input: UpdateServiceOrderItemStatusInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "manage_service_orders");
  // Responsable vérifié hors transaction (son compteur d'essais doit survivre à
  // une annulation). Tout le reste — relire le solde dû, créer la créance, changer
  // le statut — est UNE transaction : un double clic sur « Retiré », ou deux
  // articles retirés en même temps, calculaient chacun le même solde et créaient
  // chacun une créance, donc le client était débité deux fois.
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);
  return withTransaction(async () => {
  const now = new Date().toISOString();

  const current = await db.select().from(schema.serviceOrderItems).where(eq(schema.serviceOrderItems.id, input.itemId)).get();
  if (!current) throw new Error(t("coreErrors.serviceOrders.itemNotFound"));
  const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, current.serviceOrderId)).get();
  if (order?.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
  // Une pièce déclarée perdue ne bouge plus : son statut ne se change pas (la déclaration fait foi).
  if (await hasLostIncident(db, current.id)) throw new Error(t("coreErrors.serviceIncidents.itemLost"));
  // Un article ne part pas tant que le ticket n'est pas soldé, et un retrait
  // enregistré ne se défait pas sans un responsable : sinon il suffirait de
  // « reprendre » l'article après avoir gardé l'argent.
  let approvedBy: number | null = null;
  let openBalance = 0;
  // Solde jamais réglé : il devient une créance au retrait (avec approbation).
  let uncovered = 0;
  let creditApprovedBy: number | null = null;
  if (input.status === "picked_up" && current.status !== "picked_up") {
    uncovered = await getServiceOrderBalanceDue(db, current.serviceOrderId);
    openBalance = uncovered;
    if (uncovered > 0.01) {
      if (!order?.customerId) throw new Error(t("coreErrors.serviceOrders.customerRequiredAtPickup"));
      approvedBy = await checkApproval(db, { kind: "ticket", amount: uncovered, userId: input.userId, actingPermissions, verifiedApproverId });
      creditApprovedBy = await checkCreditApproval(db, {
        customerId: order.customerId,
        creditAmount: uncovered,
        userId: input.userId,
        actingPermissions,
        verifiedApproverId,
      });
    }
  } else if (current.status === "picked_up" && input.status !== "picked_up") {
    approvedBy = await checkApproval(db, { kind: "ticket", amount: order?.total ?? current.total, userId: input.userId, actingPermissions, verifiedApproverId });
  }

  if (uncovered > 0.01 && order?.customerId) {
    await db.insert(schema.customerCredits).values({
      customerId: order.customerId,
      serviceOrderId: order.id,
      storeId: order.storeId,
      originalAmount: uncovered,
      remainingBalance: uncovered,
      status: "open",
      approvedBy: creditApprovedBy ?? approvedBy ?? undefined,
    });
    await db.update(schema.serviceOrders).set({ paymentStatus: "credit" }).where(eq(schema.serviceOrders.id, order.id));
  }

  const item = await db
    .update(schema.serviceOrderItems)
    .set({
      status: input.status,
      pickedUpAt: input.status === "picked_up" ? now : null,
      // « Prêt le » : posé au passage à « prêt », conservé au retrait, effacé si la pièce revient en arrière.
      readyAt:
        input.status === "ready"
          ? current.status === "ready" && current.readyAt
            ? current.readyAt
            : now
          : input.status === "picked_up"
            ? current.readyAt
            : null,
    })
    .where(eq(schema.serviceOrderItems.id, input.itemId))
    .returning()
    .get();

  if (!item) {
    throw new Error(t("coreErrors.serviceOrders.itemNotFound"));
  }

  const siblings = await listServiceOrderItems(db, item.serviceOrderId);
  const allPickedUp = siblings.every((i) => i.status === "picked_up");
  await db
    .update(schema.serviceOrders)
    .set({ closedAt: allPickedUp ? now : null })
    .where(eq(schema.serviceOrders.id, item.serviceOrderId));

  await logAction(db, {
    userId: input.userId,
    action: "update_service_order_item_status",
    entity: "service_order_item",
    entityId: input.itemId,
    metadata: { from: current.status, status: input.status, openBalance, approvedBy, ...(uncovered > 0.01 ? { convertedToCredit: uncovered } : {}) },
  });

  return item;
  });
}

// Correction d'un ticket déjà créé (client, date prévue, notes) — réservé à
// Admin/Gérant (permission edit_service_orders), distinct du suivi quotidien
// (statut/encaissement) accessible à tous les rôles qui gèrent les tickets.
export interface UpdateServiceOrderInput {
  customerId?: number | null;
  promisedDate?: string | null;
  notes?: string | null;
}

export async function updateServiceOrder(
  db: Database,
  orderId: number,
  input: UpdateServiceOrderInput,
  userId: number,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "edit_service_orders");
  const before = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, orderId)).get();
  if (before?.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
  const order = await db
    .update(schema.serviceOrders)
    .set(input)
    .where(eq(schema.serviceOrders.id, orderId))
    .returning()
    .get();

  await logAction(db, {
    userId,
    action: "update_service_order",
    entity: "service_order",
    entityId: orderId,
    // Avant / après : corriger un ticket doit laisser une trace.
    metadata: {
      before: before ? { customerId: before.customerId, promisedDate: before.promisedDate, notes: before.notes } : null,
      after: { customerId: order.customerId, promisedDate: order.promisedDate, notes: order.notes },
    },
  });

  return order;
}

export interface UpdateServiceOrderItemInput {
  description?: string;
  quantity?: number;
  unitPrice?: number;
  discount?: number;
  taxRate?: number;
}

// Corrige une ligne (mauvaise description, mauvais prix...) et recalcule les
// totaux de l'ordre à partir de toutes ses lignes sœurs — mais ne rejoue pas
// les paiements/créances déjà enregistrés si le total change après coup (voir
// le plan) : à ajuster manuellement dans Créances si un solde était déjà fixé
// avant la correction.
export async function updateServiceOrderItem(
  db: Database,
  itemId: number,
  input: UpdateServiceOrderItemInput,
  userId: number,
  actingPermissions: PermissionSet,
  approval?: ApprovalInput,
) {
  requirePermission(actingPermissions, "edit_service_orders");
  const verifiedApproverId = await verifyApprovalInput(db, userId, approval);
  const current = await db
    .select()
    .from(schema.serviceOrderItems)
    .where(eq(schema.serviceOrderItems.id, itemId))
    .get();
  if (!current) {
    throw new Error(t("coreErrors.serviceOrders.itemNotFound"));
  }

  const merged: ServiceOrderItemInput = {
    description: input.description ?? current.description,
    quantity: input.quantity ?? current.quantity,
    unitPrice: input.unitPrice ?? current.unitPrice,
    discount: input.discount ?? current.discount,
    taxRate: input.taxRate ?? current.taxRate,
  };
  const total = computeItemTotal(merged);

  const orderBefore = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, current.serviceOrderId)).get();
  if (orderBefore?.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
  // Baisser le total d'un ticket déjà encaissé (ou à crédit) est le moyen
  // classique d'empocher l'écart : la baisse exige l'approbation d'un responsable.
  const allBefore = await listServiceOrderItems(db, current.serviceOrderId);
  const totalBefore = roundMoney(allBefore.reduce((sum, i) => sum + i.total, 0));
  const totalAfter = roundMoney(allBefore.reduce((sum, i) => sum + (i.id === itemId ? total : i.total), 0));
  const decrease = roundMoney(totalBefore - totalAfter);
  let approvedBy: number | null = null;
  if (decrease > 0.01) {
    const hasMoney = (await getPaidTotal(db, current.serviceOrderId)) > 0 || (await getServiceOrderOpenBalance(db, current.serviceOrderId)) > 0;
    if (hasMoney) {
      approvedBy = await checkApproval(db, { kind: "ticket", amount: decrease, userId, actingPermissions, verifiedApproverId });
    }
  }

  await db
    .update(schema.serviceOrderItems)
    .set({ ...merged, total })
    .where(eq(schema.serviceOrderItems.id, itemId));

  const siblings = await listServiceOrderItems(db, current.serviceOrderId);
  const subtotal = siblings.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
  const taxTotal = siblings.reduce((sum, i) => {
    const gross = i.quantity * i.unitPrice - i.discount;
    return sum + computeTaxAmount(gross, i.taxRate);
  }, 0);
  const itemsSum = siblings.reduce((sum, i) => sum + i.total, 0);
  // Majoration express du ticket conservée quand une ligne est corrigée.
  const expressPercent = orderBefore?.expressPercent ?? 0;
  const orderTotal = roundMoney(itemsSum + computeExpressSurcharge(itemsSum, expressPercent));
  const taxWithExpress = expressPercent > 0 ? taxTotal * (1 + expressPercent / 100) : taxTotal;

  await db
    .update(schema.serviceOrders)
    .set({ subtotal, taxTotal: taxWithExpress, total: orderTotal })
    .where(eq(schema.serviceOrders.id, current.serviceOrderId));

  await logAction(db, {
    userId,
    action: "update_service_order_item",
    entity: "service_order_item",
    entityId: itemId,
    // Anciennes et nouvelles valeurs : un prix corrigé après coup doit se voir.
    metadata: {
      before: { description: current.description, quantity: current.quantity, unitPrice: current.unitPrice, discount: current.discount, total: current.total },
      after: { description: merged.description, quantity: merged.quantity, unitPrice: merged.unitPrice, discount: merged.discount ?? 0, total },
      orderTotal: { from: totalBefore, to: totalAfter },
      approvedBy,
    },
  });
}

export interface CancelServiceOrderInput {
  orderId: number;
  userId: number;
  reason: string;
  approval?: ApprovalInput;
}

// Annulation formelle d'un ticket (jamais de suppression) : motif obligatoire,
// approbation d'un responsable, remboursement de ce qui avait été encaissé
// (ligne négative, donc la caisse et la trésorerie se rééquilibrent d'elles-
// mêmes) et clôture des créances liées. Impossible si un article est déjà retiré.
export async function cancelServiceOrder(db: Database, input: CancelServiceOrderInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "edit_service_orders");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("coreErrors.serviceOrders.cancelReasonRequired"));
  const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, input.orderId)).get();
  if (!order) throw new Error(t("coreErrors.serviceOrders.notFound"));
  if (order.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
  const items = await listServiceOrderItems(db, order.id);
  if (items.some((i) => i.status === "picked_up")) throw new Error(t("coreErrors.serviceOrders.cancelPickedUp"));
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);

  const approvedBy = await withTransaction(async () => {
    // État relu ici : deux annulations simultanées (double clic) remboursaient
    // toutes deux l'encaissé, et un article retiré entre-temps passait inaperçu.
    const fresh = await db.select({ cancelledAt: schema.serviceOrders.cancelledAt }).from(schema.serviceOrders).where(eq(schema.serviceOrders.id, order.id)).get();
    if (fresh?.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
    if ((await listServiceOrderItems(db, order.id)).some((i) => i.status === "picked_up")) throw new Error(t("coreErrors.serviceOrders.cancelPickedUp"));
    const approver = await checkApproval(db, { kind: "ticket", amount: order.total, userId: input.userId, actingPermissions, verifiedApproverId });
    const paid = await getPaidTotal(db, order.id);
    if (paid > 0.01) {
      const firstPayment = await db
        .select()
        .from(schema.payments)
        .where(and(eq(schema.payments.referenceType, "service_order"), eq(schema.payments.referenceId, order.id)))
        .get();
      await db.insert(schema.payments).values({
        referenceType: "service_order",
        referenceId: order.id,
        method: firstPayment?.method ?? "cash",
        amount: -paid,
        receivedBy: input.userId,
        storeId: order.storeId,
      });
    }
    await db
      .update(schema.customerCredits)
      .set({ remainingBalance: 0, status: "settled" })
      .where(eq(schema.customerCredits.serviceOrderId, order.id));
    await db
      .update(schema.serviceOrders)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelReason: reason, cancelledBy: input.userId })
      .where(eq(schema.serviceOrders.id, order.id));
    return { approver, paid };
  });

  await logAction(db, {
    userId: input.userId,
    action: "cancel_service_order",
    entity: "service_order",
    entityId: order.id,
    metadata: { number: order.number, total: order.total, refunded: approvedBy.paid, reason, approvedBy: approvedBy.approver },
  });
}

// ---------------------------------------------------------------------------
// Pressing : retrouver une pièce par son code, et relancer les clients.
// ---------------------------------------------------------------------------

/** Retrouve la pièce (et son ticket) à partir du code collé sur le vêtement ou du numéro de ticket. */
export async function findServiceOrderByCode(
  db: Database,
  code: string,
): Promise<{ orderId: number; itemId: number | null } | undefined> {
  const wanted = code.trim().toUpperCase();
  if (!wanted) return undefined;
  const item = await db.select().from(schema.serviceOrderItems).where(eq(schema.serviceOrderItems.tagCode, wanted)).get();
  if (item) return { orderId: item.serviceOrderId, itemId: item.id };
  const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.number, wanted)).get();
  return order ? { orderId: order.id, itemId: null } : undefined;
}

export type ServiceReminderKind = "ready_waiting" | "overdue";

export interface ServiceReminder {
  orderId: number;
  number: string;
  kind: ServiceReminderKind;
  /** Jours depuis que la pièce est prête (ready_waiting) ou depuis la date promise (overdue). */
  days: number;
  itemCount: number;
  customerName: string | null;
  customerPhone: string | null;
  balanceDue: number;
}

function daysBetween(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86_400_000);
}

/**
 * Tickets à relancer, du plus ancien au plus récent :
 * - `ready_waiting` : au moins une pièce « prête » depuis `serviceReminderDays` jours ou plus (client à prévenir) ;
 * - `overdue` : date promise dépassée alors qu'une pièce n'est pas encore prête (c'est NOUS qui sommes en retard).
 * `today` est un jour local « AAAA-MM-JJ ». Un ticket peut produire les deux relances.
 */
export async function listServiceOrderReminders(
  db: Database,
  options: { today: string; storeId?: number },
): Promise<ServiceReminder[]> {
  const settings = await getSettings(db);
  const [orders, items, customers, due, lost] = await Promise.all([
    db.select().from(schema.serviceOrders),
    db.select().from(schema.serviceOrderItems),
    db.select().from(schema.customers),
    listServiceOrderBalancesDue(db),
    listLostItemIds(db),
  ]);
  const customerById = new Map(customers.map((c) => [c.id, c] as const));
  const itemsByOrder = new Map<number, (typeof items)[number][]>();
  // Une pièce perdue ne reçoit plus de relance (ni « prête » ni « en retard »).
  for (const i of items) if (!lost.has(i.id)) itemsByOrder.set(i.serviceOrderId, [...(itemsByOrder.get(i.serviceOrderId) ?? []), i]);

  const out: ServiceReminder[] = [];
  for (const order of orders) {
    if (order.cancelledAt || order.closedAt) continue;
    if (options.storeId != null && order.storeId !== options.storeId) continue;
    const mine = itemsByOrder.get(order.id) ?? [];
    const customer = order.customerId != null ? customerById.get(order.customerId) : undefined;
    const base = {
      orderId: order.id,
      number: order.number,
      customerName: customer?.fullName ?? null,
      customerPhone: customer?.phone ?? null,
      balanceDue: due.get(order.id) ?? 0,
    };

    const ready = mine.filter((i) => i.status === "ready");
    if (ready.length > 0) {
      const readyDays = ready.map((i) => daysBetween(utcToLocalDay(i.readyAt ?? order.createdAt), options.today));
      const oldest = Math.max(...readyDays);
      if (oldest >= settings.serviceReminderDays) out.push({ ...base, kind: "ready_waiting", days: oldest, itemCount: ready.length });
    }
    const pending = mine.filter((i) => i.status === "received" || i.status === "in_progress");
    if (order.promisedDate && order.promisedDate < options.today && pending.length > 0) {
      out.push({ ...base, kind: "overdue", days: daysBetween(order.promisedDate, options.today), itemCount: pending.length });
    }
  }
  return out.sort((a, b) => b.days - a.days);
}

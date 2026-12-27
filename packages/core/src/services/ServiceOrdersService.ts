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
import { earnPoints, reverseServiceOrderPoints } from "./LoyaltyService";
import { getSettings } from "./SettingsService";
import { byId, inChunks } from "../domain/periodReads";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../domain/localDay";
import { listLostItemIds, hasLostIncident } from "./ServiceIncidentsService";
import { uniqueDocumentNumber } from "./documentNumber";
import { isRelayDevice } from "../domain/relayGuard";
import { loadActorPermissions } from "../sync/workerApproval";
import { assertReplayTime } from "../sync/replay";
import {
  buildSyncEvent,
  emitSyncEvent,
  type ServiceOrderCancelledEventPayload,
  type ServiceOrderCreatedEventPayload,
  type ServiceOrderCustomerRef,
  type ServiceOrderItemStatusEventPayload,
  type ServiceOrderItemUpdatedEventPayload,
  type ServiceOrderPaymentEventPayload,
  type ServiceOrderUpdatedEventPayload,
} from "../sync/syncEvents";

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

const serviceName = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").trim().replace(/\s+/g, " ").toLowerCase();

// Prix de référence d'une ligne saisie à la main qui porte le nom d'un tarif actif : sinon il suffisait de taper
// « Chemise » au lieu de choisir le tarif pour fixer son prix sans approbation. Plusieurs tarifs du même nom : le
// moins cher. Aucun tarif de ce nom = saisie libre.
export function findNamedTariffPrice(description: string, tariffs: { name: string; price: number; isActive: boolean }[]): number | null {
  const wanted = serviceName(description);
  const prices = tariffs.filter((r) => r.isActive && serviceName(r.name) === wanted).map((r) => r.price);
  return prices.length > 0 ? Math.min(...prices) : null;
}

// Part de réduction d'un ticket qui exige l'approbation du propriétaire : pour une
// ligne issue d'un tarif (ou qui en porte le nom), la baisse sous le tarif ; pour toute ligne, la remise
// saisie. Une autre ligne manuelle n'a pas de prix de référence, seule sa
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

const sqlNow = () => new Date().toISOString().replace("T", " ").slice(0, 19);

// Heure d'un changement de statut (format ISO) reçu d'un appareil relié : même contrôle que les autres heures.
function assertReplayIso(value: string): string {
  assertReplayTime(String(value).replace("T", " ").slice(0, 19));
  return value;
}

async function customerRef(db: Database, customerId: number | null | undefined): Promise<ServiceOrderCustomerRef | null> {
  if (customerId == null) return null;
  const c = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId)).get();
  return c ? { syncId: c.syncId!, fullName: c.fullName, phone: c.phone } : null;
}

/** Maître : le client d'un ticket venu d'un appareil relié — le même, un homonyme déjà connu, sinon il est créé. */
async function resolveTicketCustomer(db: Database, ref: ServiceOrderCustomerRef): Promise<number> {
  const bySync = await db.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.syncId, ref.syncId)).get();
  if (bySync) return bySync.id;
  return (await findOrCreateCustomerByNameAndPhone(db, ref.fullName, ref.phone ?? undefined, ref.syncId)).id;
}

async function orderBySyncId(db: Database, syncId: string) {
  const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.syncId, syncId)).get();
  if (!order) throw new Error(t("coreErrors.serviceOrders.notFound"));
  return order;
}

async function itemBySyncId(db: Database, syncId: string) {
  const item = await db.select().from(schema.serviceOrderItems).where(eq(schema.serviceOrderItems.syncId, syncId)).get();
  if (!item) throw new Error(t("coreErrors.serviceOrders.itemNotFound"));
  return item;
}

// Encaisse tout ou partie du solde à payer d'un ticket (avant le retrait).
export async function recordServiceOrderPayment(db: Database, input: RecordServiceOrderPaymentInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_service_orders");
  const { remaining, event } = await withTransaction(async () => {
    const done = await payTicketInTransaction(db, input);
    const payload: ServiceOrderPaymentEventPayload = {
      payment: { syncId: done.payment.syncId!, orderSyncId: done.order.syncId!, amount: done.payment.amount, method: input.method, userId: input.userId, createdAt: done.payment.createdAt },
    };
    return { remaining: done.remaining, event: buildSyncEvent("serviceOrder.payment", payload, { actorId: input.userId }) };
  });
  emitSyncEvent(event);
  return remaining;
}

/** Maître : rejoue un encaissement fait sur un appareil relié. */
export async function replayServiceOrderPayment(db: Database, payload: ServiceOrderPaymentEventPayload): Promise<void> {
  const { payment } = payload;
  if (await db.select({ id: schema.payments.id }).from(schema.payments).where(eq(schema.payments.syncId, payment.syncId)).get()) return;
  requirePermission(await loadActorPermissions(db, payment.userId), "manage_service_orders");
  const order = await orderBySyncId(db, payment.orderSyncId);
  await payTicketInTransaction(
    db,
    { orderId: order.id, amount: payment.amount, method: payment.method as ServiceOrderPaymentMethod, userId: payment.userId },
    { syncId: payment.syncId, createdAt: assertReplayTime(payment.createdAt) },
  );
}

// Pas de transaction propre : l'appelant l'a ouverte.
async function payTicketInTransaction(db: Database, input: RecordServiceOrderPaymentInput, replay?: { syncId: string; createdAt: string }) {
    const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, input.orderId)).get();
    if (!order) throw new Error(t("coreErrors.serviceOrders.itemNotFound"));
    if (order.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
    const amount = roundMoney(input.amount);
    if (amount <= 0) throw new Error(t("coreErrors.credits.amountPositive"));
    const due = await getServiceOrderBalanceDue(db, input.orderId);
    if (amount > due + 0.01) throw new Error(t("coreErrors.common.amountExceedsBalance", { balance: formatAmount(due) }));
    const payment = await db
      .insert(schema.payments)
      .values({
        ...(replay ?? {}),
        referenceType: "service_order",
        referenceId: order.id,
        method: input.method,
        amount,
        receivedBy: input.userId,
        storeId: order.storeId,
      })
      .returning()
      .get();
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
    return { remaining, payment, order };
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

  const { order, event } = await withTransaction(async () => {
    const created = await createTicketInTransaction(db, input, actingPermissions, verifiedApproverId);
    return { order: created, event: await buildTicketEvent(db, input, created, verifiedApproverId) };
  });
  emitSyncEvent(event);
  return order;
}

// Identités d'un ticket rejoué sur le Maître.
interface TicketReplay {
  syncId: string;
  number: string;
  createdAt: string;
  itemSyncIds: string[];
  tagCodes: (string | null)[];
  paymentSyncId: string | null;
}

async function createTicketInTransaction(
  db: Database,
  input: CreateServiceOrderInput,
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
  replay?: TicketReplay,
) {
  // Prix de référence des lignes issues d'un tarif (relu ici, jamais du client).
  const tariffRows = await db.select().from(schema.serviceTariffs);
  const tariffById = new Map(tariffRows.map((r) => [r.id, r] as const));
  const tariffPriceOf = (item: ServiceOrderItemInput): number | null => {
    if (item.tariffId == null) return findNamedTariffPrice(item.description, tariffRows);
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
  // Plafonné au total : la monnaie rendue n'est pas encaissée.
  const amountPaid = roundMoney(Math.min(input.paymentMethod === "credit" ? (input.amountPaid ?? 0) : (input.amountPaid ?? total), total));

  const paymentStatus = amountPaid >= total ? "paid" : amountPaid > 0 ? "partial" : "unpaid";
  const syncId = replay?.syncId ?? crypto.randomUUID();
  // Sur un appareil relié, le numéro porte un suffixe : il est imprimé sur les étiquettes et ne doit pas croiser
  // celui d'un ticket fait au même moment sur le Maître.
  let number = replay ? await uniqueDocumentNumber(db, schema.serviceOrders, replay.number, replay.syncId) : await nextServiceOrderNumber(db);
  if (!replay && isRelayDevice()) number = `${number}-${syncId.slice(0, 3).toUpperCase()}`;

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
      syncId,
      ...(replay ? { createdAt: replay.createdAt } : {}),
    })
    .returning()
    .get();

  for (const [index, item] of input.items.entries()) {
    await db.insert(schema.serviceOrderItems).values({
      serviceOrderId: order.id,
      ...(replay ? { syncId: replay.itemSyncIds[index] } : {}),
      // Le code imprimé sur la pièce fait foi, même si le Maître a dû renuméroter le ticket.
      tagCode: replay ? (replay.tagCodes[index] ?? null) : buildTagCode(number, index + 1),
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
      ...(replay ? { createdAt: replay.createdAt } : {}),
      ...(replay?.paymentSyncId ? { syncId: replay.paymentSyncId } : {}),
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
    await earnPoints(db, { customerId, amount: total, serviceOrderId: order.id, ratio });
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
}

async function buildTicketEvent(db: Database, input: CreateServiceOrderInput, order: typeof schema.serviceOrders.$inferSelect, verifiedApproverId: number | null) {
  const items = byId(await listServiceOrderItems(db, order.id));
  const payment = await getServiceOrderPayment(db, order.id);
  const payload: ServiceOrderCreatedEventPayload = {
    order: {
      syncId: order.syncId!,
      number: order.number,
      userId: input.userId,
      storeId: order.storeId,
      promisedDate: input.promisedDate,
      notes: input.notes,
      express: !!input.express,
      createdAt: order.createdAt,
      total: order.total,
    },
    customer: (await customerRef(db, order.customerId))!,
    items: input.items.map((item, index) => ({ ...item, syncId: items[index]!.syncId!, tagCode: items[index]!.tagCode })),
    paymentMethod: input.paymentMethod,
    amountPaid: input.amountPaid,
    paymentSyncId: payment?.syncId ?? null,
  };
  return buildSyncEvent("serviceOrder.created", payload, { actorId: input.userId, approverId: verifiedApproverId });
}

/** Maître : rejoue un dépôt enregistré sur un appareil relié. Refus si le total n'est pas celui du ticket remis. */
export async function replayServiceOrderCreated(db: Database, payload: ServiceOrderCreatedEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { order } = payload;
  if (await db.select({ id: schema.serviceOrders.id }).from(schema.serviceOrders).where(eq(schema.serviceOrders.syncId, order.syncId)).get()) return;
  const actingPermissions = await loadActorPermissions(db, order.userId);
  requirePermission(actingPermissions, "manage_service_orders");
  if (payload.items.length === 0) throw new Error(t("coreErrors.serviceOrders.itemRequired"));
  const input: CreateServiceOrderInput = {
    userId: order.userId,
    customerId: await resolveTicketCustomer(db, payload.customer),
    storeId: order.storeId ?? undefined,
    items: payload.items.map(({ syncId: _syncId, tagCode: _tagCode, ...item }) => item),
    promisedDate: order.promisedDate,
    notes: order.notes,
    express: order.express,
    paymentMethod: payload.paymentMethod as ServiceOrderPaymentMethod,
    amountPaid: payload.amountPaid,
  };
  assertValidLines(input.items);
  if (input.amountPaid !== undefined) assertValidAmount(input.amountPaid, { allowZero: true });
  const created = await createTicketInTransaction(db, input, actingPermissions, verifiedApproverId, {
    syncId: order.syncId,
    number: order.number,
    createdAt: assertReplayTime(order.createdAt),
    itemSyncIds: payload.items.map((i) => i.syncId),
    tagCodes: payload.items.map((i) => i.tagCode),
    paymentSyncId: payload.paymentSyncId,
  });
  if (Math.abs(created.total - order.total) > 0.005) {
    throw new Error(t("coreErrors.network.ticketAmountDiffers", { master: created.total, device: order.total }));
  }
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
  const { item, event } = await withTransaction(async () => {
    const done = await itemStatusInTransaction(db, input, actingPermissions, verifiedApproverId);
    const payload: ServiceOrderItemStatusEventPayload = {
      change: { itemSyncId: done.item.syncId!, status: input.status, userId: input.userId, changedAt: done.now, creditSyncId: done.creditSyncId },
    };
    return { item: done.item, event: buildSyncEvent("serviceOrder.itemStatus", payload, { actorId: input.userId, approverId: verifiedApproverId }) };
  });
  emitSyncEvent(event);
  return item;
}

/** Maître : rejoue un changement de statut (dont un retrait, avec la créance qu'il crée). */
export async function replayServiceOrderItemStatus(db: Database, payload: ServiceOrderItemStatusEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { change } = payload;
  const current = await itemBySyncId(db, change.itemSyncId);
  // Déjà dans cet état (renvoi, ou même geste fait ici) : rien à refaire.
  if (current.status === change.status) return;
  const actingPermissions = await loadActorPermissions(db, change.userId);
  requirePermission(actingPermissions, "manage_service_orders");
  await itemStatusInTransaction(
    db,
    { itemId: current.id, status: change.status as ServiceOrderItemStatus, userId: change.userId },
    actingPermissions,
    verifiedApproverId,
    { changedAt: assertReplayIso(change.changedAt), creditSyncId: change.creditSyncId },
  );
}

async function itemStatusInTransaction(
  db: Database,
  input: UpdateServiceOrderItemStatusInput,
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
  replay?: { changedAt: string; creditSyncId: string | null },
) {
  const now = replay?.changedAt ?? new Date().toISOString();
  let creditSyncId: string | null = null;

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
    creditSyncId = replay?.creditSyncId ?? crypto.randomUUID();
    await db.insert(schema.customerCredits).values({
      syncId: creditSyncId,
      ...(replay ? { createdAt: now.replace("T", " ").slice(0, 19) } : {}),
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

  return { item, now, creditSyncId };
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
  const order = await updateTicket(db, orderId, input, userId);
  const payload: ServiceOrderUpdatedEventPayload = {
    update: {
      orderSyncId: order.syncId!,
      userId,
      ...(input.customerId !== undefined ? { customer: await customerRef(db, input.customerId) } : {}),
      ...(input.promisedDate !== undefined ? { promisedDate: input.promisedDate } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    },
  };
  emitSyncEvent(buildSyncEvent("serviceOrder.updated", payload, { actorId: userId }));
  return order;
}

export async function replayServiceOrderUpdated(db: Database, payload: ServiceOrderUpdatedEventPayload): Promise<void> {
  const { orderSyncId, userId, customer, promisedDate, notes } = payload.update;
  requirePermission(await loadActorPermissions(db, userId), "edit_service_orders");
  const order = await orderBySyncId(db, orderSyncId);
  const input: UpdateServiceOrderInput = {
    ...(customer !== undefined ? { customerId: customer ? await resolveTicketCustomer(db, customer) : null } : {}),
    ...(promisedDate !== undefined ? { promisedDate } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
  await updateTicket(db, order.id, input, userId);
}

async function updateTicket(db: Database, orderId: number, input: UpdateServiceOrderInput, userId: number) {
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
  const event = await withTransaction(async () => {
    const itemSyncId = await updateItemInTransaction(db, itemId, input, userId, actingPermissions, verifiedApproverId);
    const payload: ServiceOrderItemUpdatedEventPayload = { update: { itemSyncId, userId, changes: input } };
    return buildSyncEvent("serviceOrder.itemUpdated", payload, { actorId: userId, approverId: verifiedApproverId });
  });
  emitSyncEvent(event);
}

export async function replayServiceOrderItemUpdated(db: Database, payload: ServiceOrderItemUpdatedEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { itemSyncId, userId, changes } = payload.update;
  const actingPermissions = await loadActorPermissions(db, userId);
  requirePermission(actingPermissions, "edit_service_orders");
  const item = await itemBySyncId(db, itemSyncId);
  await updateItemInTransaction(db, item.id, changes, userId, actingPermissions, verifiedApproverId);
}

async function updateItemInTransaction(
  db: Database,
  itemId: number,
  input: UpdateServiceOrderItemInput,
  userId: number,
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
): Promise<string> {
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
  // Un prix baissé après la saisie est une remise, encaissé ou non : sous le tarif (ligne tarifée ou du même nom),
  // ou sous le prix déjà inscrit (ligne libre) ; une remise ajoutée compte aussi.
  const reference = current.tariffPrice ?? findNamedTariffPrice(merged.description, await db.select().from(schema.serviceTariffs));
  const reductionOf = (line: { quantity: number; unitPrice: number; discount?: number }) =>
    computeTicketUnauthorizedDiscount([{ quantity: line.quantity, unitPrice: line.unitPrice, discount: line.discount, tariffPrice: reference }]);
  let reduction = roundMoney(reductionOf(merged) - reductionOf(current));
  if (reference == null && merged.unitPrice < current.unitPrice) reduction = roundMoney(reduction + merged.quantity * (current.unitPrice - merged.unitPrice));
  if (reduction > 0.01) {
    approvedBy = await checkApproval(db, { kind: "discount", amount: reduction, userId, actingPermissions, verifiedApproverId });
  }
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
  return current.syncId!;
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
  if ((await listServiceOrderItems(db, order.id)).some((i) => i.status === "picked_up")) throw new Error(t("coreErrors.serviceOrders.cancelPickedUp"));
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);

  const event = await withTransaction(async () => {
    const done = await cancelTicketInTransaction(db, order.id, input.userId, reason, actingPermissions, verifiedApproverId);
    const payload: ServiceOrderCancelledEventPayload = {
      cancel: { orderSyncId: done.orderSyncId, userId: input.userId, reason, cancelledAt: done.cancelledAt, refundSyncId: done.refundSyncId },
    };
    return buildSyncEvent("serviceOrder.cancelled", payload, { actorId: input.userId, approverId: verifiedApproverId });
  });
  emitSyncEvent(event);
}

export async function replayServiceOrderCancelled(db: Database, payload: ServiceOrderCancelledEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { cancel } = payload;
  const order = await orderBySyncId(db, cancel.orderSyncId);
  if (order.cancelledAt === cancel.cancelledAt && order.cancelledBy === cancel.userId) return;
  const actingPermissions = await loadActorPermissions(db, cancel.userId);
  requirePermission(actingPermissions, "edit_service_orders");
  const reason = cancel.reason?.trim();
  if (!reason) throw new Error(t("coreErrors.serviceOrders.cancelReasonRequired"));
  await cancelTicketInTransaction(db, order.id, cancel.userId, reason, actingPermissions, verifiedApproverId, {
    cancelledAt: assertReplayTime(cancel.cancelledAt),
    refundSyncId: cancel.refundSyncId,
  });
}

// Pas de transaction propre. L'état est relu ici : deux annulations simultanées (double clic) remboursaient toutes
// deux l'encaissé, et un article retiré entre-temps passait inaperçu.
async function cancelTicketInTransaction(
  db: Database,
  orderId: number,
  userId: number,
  reason: string,
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
  replay?: { cancelledAt: string; refundSyncId: string | null },
) {
  const order = (await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, orderId)).get())!;
  if (order.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
  if ((await listServiceOrderItems(db, order.id)).some((i) => i.status === "picked_up")) throw new Error(t("coreErrors.serviceOrders.cancelPickedUp"));
  const approver = await checkApproval(db, { kind: "ticket", amount: order.total, userId, actingPermissions, verifiedApproverId });
  const cancelledAt = replay?.cancelledAt ?? sqlNow();
  let refundSyncId: string | null = null;
  const paid = await getPaidTotal(db, order.id);
  if (paid > 0.01) {
    const firstPayment = await getServiceOrderPayment(db, order.id);
    refundSyncId = replay?.refundSyncId ?? crypto.randomUUID();
    await db.insert(schema.payments).values({
      syncId: refundSyncId,
      createdAt: cancelledAt,
      referenceType: "service_order",
      referenceId: order.id,
      method: firstPayment?.method ?? "cash",
      amount: -paid,
      receivedBy: userId,
      storeId: order.storeId,
    });
  }
  await db
    .update(schema.customerCredits)
    .set({ remainingBalance: 0, status: "settled" })
    .where(eq(schema.customerCredits.serviceOrderId, order.id));
  const pointsReversed = await reverseServiceOrderPoints(db, order.id);
  await db
    .update(schema.serviceOrders)
    .set({ cancelledAt, cancelReason: reason, cancelledBy: userId })
    .where(eq(schema.serviceOrders.id, order.id));
  await logAction(db, {
    userId,
    action: "cancel_service_order",
    entity: "service_order",
    entityId: order.id,
    metadata: { number: order.number, total: order.total, refunded: paid, reason, approvedBy: approver, ...(pointsReversed > 0 ? { pointsReversed } : {}) },
  });
  return { orderSyncId: order.syncId!, cancelledAt, refundSyncId };
}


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

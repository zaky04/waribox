import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatAmount, t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../domain/localDay";
import { roundMoney } from "../domain/money";
import { registerPaymentKind } from "../domain/paymentKinds";
import { assertMasterOnly } from "../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { logAction } from "./AuditService";
import type { ServiceOrderPaymentMethod } from "./ServiceOrdersService";

// Pièces perdues ou abîmées (pressing). Une déclaration n'efface rien et ne remplace pas le cycle de la pièce :
// `lost` retire la pièce des relances (on ne prévient plus le client de la récupérer) ; `damaged` la laisse suivre
// son cours normal. Le dédommagement facultatif est une SORTIE d'argent : un paiement `service_order_compensation`
// (espèces = sortie du tiroir, trésorerie = sortie), en charge au compte de résultat, jamais une baisse de chiffre
// d'affaires ni une vente.

export const SERVICE_COMPENSATION_KIND = "service_order_compensation";
registerPaymentKind({ referenceType: SERVICE_COMPENSATION_KIND, drawer: -1, cashFlow: "out" });

export const SERVICE_INCIDENT_KINDS = ["lost", "damaged"] as const;
export type ServiceIncidentKind = (typeof SERVICE_INCIDENT_KINDS)[number];

// Modes de versement d'un dédommagement : pas de crédit (on ne « doit » pas au client un dédommagement à crédit).
export const COMPENSATION_METHODS = ["cash", "card", "mobile_money"] as const;

export type ServiceIncident = typeof schema.serviceOrderIncidents.$inferSelect;

export interface ReportServiceIncidentInput {
  itemId: number;
  kind: ServiceIncidentKind;
  description: string;
  // Jour local « AAAA-MM-JJ » où la perte ou la casse a été constatée.
  incidentDate: string;
  // Dédommagement versé au client (facultatif, 0 = aucun), plafonné au prix de la pièce.
  compensation?: number;
  compensationMethod?: ServiceOrderPaymentMethod;
  userId: number;
}

function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function nowSql(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

/** Identifiants des pièces déclarées perdues (une pièce perdue ne reçoit plus de relance). */
export async function listLostItemIds(db: Database): Promise<Set<number>> {
  const rows = await db
    .select({ itemId: schema.serviceOrderIncidents.serviceOrderItemId })
    .from(schema.serviceOrderIncidents)
    .where(eq(schema.serviceOrderIncidents.kind, "lost"));
  return new Set(rows.map((r) => r.itemId));
}

/** Vrai si la pièce a été déclarée perdue (lue dans la transaction appelante quand l'ordre compte). */
export async function hasLostIncident(db: Database, itemId: number): Promise<boolean> {
  const row = await db
    .select({ id: schema.serviceOrderIncidents.id })
    .from(schema.serviceOrderIncidents)
    .where(and(eq(schema.serviceOrderIncidents.serviceOrderItemId, itemId), eq(schema.serviceOrderIncidents.kind, "lost")))
    .get();
  return row != null;
}

export async function reportServiceIncident(db: Database, input: ReportServiceIncidentInput, actingPermissions: PermissionSet): Promise<ServiceIncident> {
  // Dédommagement = argent sorti : écrit sur le Maître seulement (les paiements ne sont pas répliqués).
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_service_incidents");
  if (!(SERVICE_INCIDENT_KINDS as readonly string[]).includes(input.kind)) throw new Error(t("coreErrors.serviceIncidents.invalidKind"));
  const description = input.description.trim();
  if (!description) throw new Error(t("coreErrors.serviceIncidents.descriptionRequired"));
  if (!isDay(input.incidentDate)) throw new Error(t("coreErrors.serviceIncidents.invalidDate"));
  if (input.incidentDate > utcToLocalDay(nowSql())) throw new Error(t("coreErrors.serviceIncidents.futureDate"));
  const compensation = roundMoney(input.compensation ?? 0);
  if (!(compensation >= 0)) throw new Error(t("coreErrors.serviceIncidents.invalidCompensation"));
  if (compensation > 0 && !(COMPENSATION_METHODS as readonly string[]).includes(input.compensationMethod ?? "")) {
    throw new Error(t("coreErrors.serviceIncidents.methodRequired"));
  }

  return withTransaction(async () => {
    // État relu dans la transaction : une pièce retirée ou déjà déclarée perdue entre-temps ne doit pas passer.
    const item = await db.select().from(schema.serviceOrderItems).where(eq(schema.serviceOrderItems.id, input.itemId)).get();
    if (!item) throw new Error(t("coreErrors.serviceOrders.itemNotFound"));
    const order = await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, item.serviceOrderId)).get();
    if (!order) throw new Error(t("coreErrors.serviceOrders.notFound"));
    if (order.cancelledAt) throw new Error(t("coreErrors.serviceOrders.cancelled"));
    if (item.status === "picked_up") throw new Error(t("coreErrors.serviceIncidents.itemPickedUp"));
    const existing = await db
      .select({ kind: schema.serviceOrderIncidents.kind })
      .from(schema.serviceOrderIncidents)
      .where(eq(schema.serviceOrderIncidents.serviceOrderItemId, item.id));
    if (existing.some((i) => i.kind === "lost")) throw new Error(t("coreErrors.serviceIncidents.alreadyLost"));
    if (compensation > item.total + 0.01) throw new Error(t("coreErrors.serviceIncidents.compensationTooHigh", { price: formatAmount(item.total) }));

    const incident = await db
      .insert(schema.serviceOrderIncidents)
      .values({
        serviceOrderId: order.id,
        serviceOrderItemId: item.id,
        kind: input.kind,
        description,
        incidentDate: input.incidentDate,
        compensation,
        compensationMethod: compensation > 0 ? input.compensationMethod! : null,
        storeId: order.storeId,
        createdBy: input.userId,
      })
      .returning()
      .get();
    if (compensation > 0) {
      await db.insert(schema.payments).values({
        referenceType: SERVICE_COMPENSATION_KIND,
        referenceId: incident.id,
        method: input.compensationMethod!,
        amount: compensation,
        receivedBy: input.userId,
        storeId: order.storeId,
      });
    }
    await logAction(db, {
      userId: input.userId,
      action: "report_service_incident",
      entity: "service_order_incident",
      entityId: incident.id,
      metadata: { number: order.number, kind: input.kind, compensation, method: compensation > 0 ? input.compensationMethod : null },
    });
    return incident;
  });
}

export interface ServiceIncidentRow extends ServiceIncident {
  orderNumber: string;
  itemDescription: string;
  customerName: string | null;
  createdByName: string | null;
}

/** Incidents, du plus récent au plus ancien ; `storeId` restreint à une boutique. */
export async function listServiceIncidents(db: Database, options: { storeId?: number; from?: string; to?: string } = {}): Promise<ServiceIncidentRow[]> {
  const conditions = [];
  if (options.storeId != null) conditions.push(eq(schema.serviceOrderIncidents.storeId, options.storeId));
  if (options.from) conditions.push(gte(schema.serviceOrderIncidents.incidentDate, options.from));
  if (options.to) conditions.push(lte(schema.serviceOrderIncidents.incidentDate, options.to));
  const rows = await db
    .select()
    .from(schema.serviceOrderIncidents)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(schema.serviceOrderIncidents.incidentDate), desc(schema.serviceOrderIncidents.id));
  if (rows.length === 0) return [];
  const orderIds = [...new Set(rows.map((r) => r.serviceOrderId))];
  const itemIds = [...new Set(rows.map((r) => r.serviceOrderItemId))];
  const orders = await db.select().from(schema.serviceOrders).where(inArray(schema.serviceOrders.id, orderIds));
  const items = await db.select().from(schema.serviceOrderItems).where(inArray(schema.serviceOrderItems.id, itemIds));
  const customerIds = orders.map((o) => o.customerId).filter((id): id is number => id != null);
  const customers = customerIds.length ? await db.select().from(schema.customers).where(inArray(schema.customers.id, customerIds)) : [];
  const users = await db.select({ id: schema.users.id, fullName: schema.users.fullName }).from(schema.users);
  const orderById = new Map(orders.map((o) => [o.id, o] as const));
  const itemById = new Map(items.map((i) => [i.id, i] as const));
  const customerById = new Map(customers.map((c) => [c.id, c] as const));
  const userName = new Map(users.map((u) => [u.id, u.fullName] as const));
  return rows.map((r) => {
    const order = orderById.get(r.serviceOrderId);
    const customer = order?.customerId != null ? customerById.get(order.customerId) : undefined;
    return {
      ...r,
      orderNumber: order?.number ?? "",
      itemDescription: itemById.get(r.serviceOrderItemId)?.description ?? "",
      customerName: customer?.fullName ?? null,
      createdByName: r.createdBy != null ? (userName.get(r.createdBy) ?? null) : null,
    };
  });
}

/**
 * Dédommagements versés sur une période (jour local, comme les autres bornes du compte de résultat) : une charge.
 * Lu sur les paiements, à la date du versement, pour rester cohérent avec la trésorerie.
 */
export async function getServiceCompensationsTotal(db: Database, range: { from: string; to: string }, storeId?: number): Promise<number> {
  const conditions = [
    eq(schema.payments.referenceType, SERVICE_COMPENSATION_KIND),
    gte(schema.payments.createdAt, localDayStartUtc(range.from)),
    lte(schema.payments.createdAt, localDayEndUtc(range.to)),
  ];
  if (storeId != null) conditions.push(eq(schema.payments.storeId, storeId));
  const rows = await db.select({ amount: schema.payments.amount }).from(schema.payments).where(and(...conditions));
  return roundMoney(rows.reduce((sum, r) => sum + r.amount, 0));
}

import { schema, type Database } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { registerPriceRule } from "../../services/saleExtensions";
import { gasUnitPrice, type GasCustomerPricing } from "./gasPricing";

// Clients du dépôt de gaz : prix négociés, et recouvrement (dettes et consignes anciennes, relances et promesses).
// Rien n'est envoyé au client par l'application ; les tables ne sont pas répliquées (Maître seulement).

/** Au-delà, une bouteille consignée jamais rapportée est signalée. */
export const OLD_DEPOSIT_DAYS = 60;

export const REMINDER_CHANNELS = ["whatsapp", "sms", "call", "visit"] as const;
export type ReminderChannel = (typeof REMINDER_CHANNELS)[number];

export async function getGasCustomerPricing(db: Database, customerId: number | null): Promise<GasCustomerPricing> {
  if (customerId == null) return {};
  const [customer, prices] = await Promise.all([
    db.select({ isProfessional: schema.customers.isProfessional }).from(schema.customers).where(eq(schema.customers.id, customerId)).get(),
    db.select().from(schema.gasCustomerPrices).where(eq(schema.gasCustomerPrices.customerId, customerId)),
  ]);
  return { professional: customer?.isProfessional ?? false, negotiated: new Map(prices.map((p) => [p.productId, p.price])) };
}

// Sans cette règle, `createSale` demanderait l'accord d'un responsable pour tout prix sous le catalogue.
registerPriceRule("gaz", async (db, lines, { customerId }) => {
  const settings = await db.select({ sectorType: schema.businessSettings.sectorType }).from(schema.businessSettings).get();
  if (settings?.sectorType !== "gaz") return lines.map(() => null);
  const pricing = await getGasCustomerPricing(db, customerId);
  const variants = await db.select().from(schema.productVariants).where(inArray(schema.productVariants.id, lines.map((l) => l.variantId)));
  const productIds = variants.map((v) => v.productId);
  const [profiles, products] = await Promise.all([
    db.select().from(schema.gasProfiles).where(inArray(schema.gasProfiles.productId, productIds)),
    db.select().from(schema.products).where(inArray(schema.products.id, productIds)),
  ]);
  return lines.map((line) => {
    const variant = variants.find((v) => v.id === line.variantId);
    const profile = profiles.find((p) => p.productId === variant?.productId);
    const product = products.find((p) => p.id === variant?.productId);
    if (!variant || !profile || !product) return null;
    const bottles = lines.filter((l) => l.variantId === line.variantId).reduce((n, l) => n + l.quantity, 0);
    const salePrice = variant.priceOverride ?? product.salePrice;
    const { price, tier } = gasUnitPrice({ ...profile, salePrice }, bottles, pricing);
    return tier === "retail" ? null : price;
  });
});

export interface GasCustomerPriceRow {
  id: number;
  customerId: number;
  customerName: string;
  productId: number;
  price: number;
}

export async function listGasCustomerPrices(db: Database): Promise<GasCustomerPriceRow[]> {
  const rows = await db
    .select({
      id: schema.gasCustomerPrices.id,
      customerId: schema.gasCustomerPrices.customerId,
      customerName: schema.customers.fullName,
      productId: schema.gasCustomerPrices.productId,
      price: schema.gasCustomerPrices.price,
    })
    .from(schema.gasCustomerPrices)
    .innerJoin(schema.customers, eq(schema.customers.id, schema.gasCustomerPrices.customerId));
  return rows.sort((a, b) => a.customerName.localeCompare(b.customerName) || a.productId - b.productId);
}

// Fixer le prix d'un client, c'est fixer un prix : mêmes droits que sur le catalogue.
function requirePriceRights(permissions: PermissionSet) {
  requirePermission(permissions, "manage_products");
  requirePermission(permissions, "edit_product_prices");
}

export async function setGasCustomerPrice(
  db: Database,
  input: { customerId: number; productId: number; price: number; userId?: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("catalog");
  requirePriceRights(actingPermissions);
  const price = roundMoney(input.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(t("gas.errors.priceInvalid"));
  const profile = await db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, input.productId)).get();
  if (!profile) throw new Error(t("gas.errors.notGasProduct"));
  const values = { customerId: input.customerId, productId: input.productId, price, updatedBy: input.userId ?? null };
  await db
    .insert(schema.gasCustomerPrices)
    .values(values)
    .onConflictDoUpdate({ target: [schema.gasCustomerPrices.customerId, schema.gasCustomerPrices.productId], set: values })
    .run();
  await logAction(db, {
    userId: input.userId,
    action: "gas_customer_price",
    entity: "customer",
    entityId: input.customerId,
    metadata: { customerId: input.customerId, productId: input.productId, price },
  });
}

export async function removeGasCustomerPrice(db: Database, id: number, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePriceRights(actingPermissions);
  const row = await db.select().from(schema.gasCustomerPrices).where(eq(schema.gasCustomerPrices.id, id)).get();
  if (!row) return;
  await db.delete(schema.gasCustomerPrices).where(eq(schema.gasCustomerPrices.id, id)).run();
  await logAction(db, {
    userId,
    action: "gas_customer_price_remove",
    entity: "customer",
    entityId: row.customerId,
    metadata: { customerId: row.customerId, productId: row.productId },
  });
}

const daysBetween = (from: string, to: string) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 86400000));

/** Date de la plus ancienne bouteille encore consignée : les retours soldent d'abord les plus anciennes sorties. */
export function oldestHeldSince(movements: { bottlesDelta: number; createdAt: string }[]): string | null {
  let returned = movements.reduce((n, m) => n + (m.bottlesDelta < 0 ? -m.bottlesDelta : 0), 0);
  for (const m of movements.filter((m) => m.bottlesDelta > 0).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (m.bottlesDelta > returned) return m.createdAt;
    returned -= m.bottlesDelta;
  }
  return null;
}

export interface GasRecoveryRow {
  customerId: number;
  name: string;
  phone: string | null;
  /** Dette en cours. */
  balance: number;
  /** Jours de retard sur la plus ancienne échéance dépassée (0 = rien d'échu). */
  overdueDays: number;
  /** Âge en jours de la plus ancienne dette non soldée. */
  debtDays: number;
  /** Bouteilles consignées depuis plus de OLD_DEPOSIT_DAYS jours. */
  oldBottles: number;
  oldestDepositDays: number;
  lastReminder: { day: string; channel: ReminderChannel; promisedDate: string | null; note: string | null } | null;
  /** La date promise est passée et la dette est toujours là. */
  promiseBroken: boolean;
}

/** Qui relancer : clients qui doivent de l'argent ou gardent une bouteille consignée depuis longtemps. */
export async function listGasRecovery(db: Database, storeId?: number, today: string = todayISO()): Promise<GasRecoveryRow[]> {
  const [credits, deposits, customers, reminders] = await Promise.all([
    db
      .select()
      .from(schema.customerCredits)
      .where(and(ne(schema.customerCredits.status, "settled"), storeId === undefined ? undefined : eq(schema.customerCredits.storeId, storeId))),
    db.select().from(schema.gasDepositMovements),
    db.select({ id: schema.customers.id, name: schema.customers.fullName, phone: schema.customers.phone }).from(schema.customers),
    db.select().from(schema.gasCustomerReminders).orderBy(desc(schema.gasCustomerReminders.id)),
  ]);

  const oldByCustomer = new Map<number, { bottles: number; days: number }>();
  const holdings = new Map<string, typeof deposits>();
  for (const m of deposits) {
    const key = `${m.customerId}:${m.productId}`;
    holdings.set(key, [...(holdings.get(key) ?? []), m]);
  }
  for (const movements of holdings.values()) {
    const held = movements.reduce((n, m) => n + m.bottlesDelta, 0);
    const since = held > 0 ? oldestHeldSince(movements) : null;
    if (!since) continue;
    const days = daysBetween(utcToLocalDay(since), today);
    if (days <= OLD_DEPOSIT_DAYS) continue;
    const customerId = movements[0]!.customerId;
    const previous = oldByCustomer.get(customerId) ?? { bottles: 0, days: 0 };
    oldByCustomer.set(customerId, { bottles: previous.bottles + held, days: Math.max(previous.days, days) });
  }

  const ids = new Set([...credits.filter((c) => c.remainingBalance > 0).map((c) => c.customerId), ...oldByCustomer.keys()]);
  const rows = [...ids].map((customerId): GasRecoveryRow => {
    const customer = customers.find((c) => c.id === customerId);
    const mine = credits.filter((c) => c.customerId === customerId && c.remainingBalance > 0);
    const balance = roundMoney(mine.reduce((n, c) => n + c.remainingBalance, 0));
    const last = reminders.find((r) => r.customerId === customerId);
    return {
      customerId,
      name: customer?.name ?? "",
      phone: customer?.phone ?? null,
      balance,
      overdueDays: Math.max(0, ...mine.filter((c) => c.dueDate && c.dueDate < today).map((c) => daysBetween(c.dueDate!, today))),
      debtDays: Math.max(0, ...mine.map((c) => daysBetween(utcToLocalDay(c.createdAt), today))),
      oldBottles: oldByCustomer.get(customerId)?.bottles ?? 0,
      oldestDepositDays: oldByCustomer.get(customerId)?.days ?? 0,
      lastReminder: last
        ? { day: utcToLocalDay(last.createdAt), channel: last.channel as ReminderChannel, promisedDate: last.promisedDate, note: last.note }
        : null,
      promiseBroken: balance > 0 && !!last?.promisedDate && last.promisedDate < today,
    };
  });
  // Promesses non tenues d'abord, puis le plus grand retard, puis la plus grosse dette.
  return rows.sort(
    (a, b) => Number(b.promiseBroken) - Number(a.promiseBroken) || b.overdueDays - a.overdueDays || b.balance - a.balance || b.oldestDepositDays - a.oldestDepositDays,
  );
}

export async function recordGasReminder(
  db: Database,
  input: { customerId: number; channel: ReminderChannel; promisedDate?: string; note?: string; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_credits");
  if (!REMINDER_CHANNELS.includes(input.channel)) throw new Error(t("gas.errors.channelInvalid"));
  const promisedDate = input.promisedDate || null;
  if (promisedDate && promisedDate < todayISO()) throw new Error(t("gas.errors.promisePast"));
  const customer = await db.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.id, input.customerId)).get();
  if (!customer) throw new Error(t("gas.errors.customerRequired"));
  await db
    .insert(schema.gasCustomerReminders)
    .values({ customerId: input.customerId, channel: input.channel, promisedDate, note: input.note?.trim() || null, createdBy: input.userId })
    .run();
  // Ni le montant ni la note au journal : la relance garde le détail.
  await logAction(db, {
    userId: input.userId,
    action: "gas_customer_reminder",
    entity: "customer",
    entityId: input.customerId,
    metadata: { customerId: input.customerId, channel: input.channel, ...(promisedDate ? { promisedDate } : {}) },
  });
}

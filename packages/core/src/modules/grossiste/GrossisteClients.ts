import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, ne } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { registerCreditBlockRule, registerCreditDueRule } from "../../services/creditRules";
import { getSettings } from "../../services/SettingsService";

export const GROSSISTE_MODULE_ID = "grossiste";

export type CommissionBasis = "collected" | "sale";
export type GrossisteRep = typeof schema.grossisteReps.$inferSelect;

export async function isGrossiste(db: Database): Promise<boolean> {
  return (await getSettings(db)).sectorType === GROSSISTE_MODULE_ID;
}

export async function getGrossisteSettings(db: Database): Promise<{ paymentTermDays: number; commissionBasis: CommissionBasis }> {
  const s = await getSettings(db);
  return { paymentTermDays: s.grossistePaymentTermDays, commissionBasis: s.grossisteCommissionBasis === "sale" ? "sale" : "collected" };
}

export async function saveGrossisteSettings(
  db: Database,
  input: { paymentTermDays: number; commissionBasis: CommissionBasis; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_settings");
  if (!Number.isInteger(input.paymentTermDays) || input.paymentTermDays < 0 || input.paymentTermDays > 365) throw new Error(t("grossiste.errors.termDays"));
  if (input.commissionBasis !== "sale" && input.commissionBasis !== "collected") throw new Error(t("grossiste.errors.basis"));
  await getSettings(db);
  await db.update(schema.businessSettings).set({ grossistePaymentTermDays: input.paymentTermDays, grossisteCommissionBasis: input.commissionBasis });
  await logAction(db, { userId: input.userId, action: "grossiste_settings", entity: "business_settings", metadata: { termDays: input.paymentTermDays, basis: input.commissionBasis } });
}

export async function listReps(db: Database, storeId: number, includeInactive = false): Promise<GrossisteRep[]> {
  const rows = await db.select().from(schema.grossisteReps).where(eq(schema.grossisteReps.storeId, storeId)).orderBy(asc(schema.grossisteReps.name));
  return includeInactive ? rows : rows.filter((r) => r.isActive);
}

export async function saveRep(
  db: Database,
  input: { id?: number; storeId: number; name: string; phone?: string; commissionPercent: number; isActive?: boolean; userId: number },
  actingPermissions: PermissionSet,
): Promise<GrossisteRep> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_expenses");
  const name = input.name.trim();
  if (!name) throw new Error(t("grossiste.errors.repName"));
  if (!(input.commissionPercent >= 0 && input.commissionPercent <= 100)) throw new Error(t("grossiste.errors.percent"));
  const rep = await withTransaction(async () => {
    const homonyms = await db.select().from(schema.grossisteReps).where(and(eq(schema.grossisteReps.storeId, input.storeId), eq(schema.grossisteReps.name, name)));
    if (homonyms.some((r) => r.id !== input.id)) throw new Error(t("grossiste.errors.repExists"));
    const values = { name, phone: input.phone?.trim() || null, commissionPercent: input.commissionPercent, isActive: input.isActive ?? true };
    if (input.id == null) return db.insert(schema.grossisteReps).values({ storeId: input.storeId, ...values }).returning().get();
    const updated = await db
      .update(schema.grossisteReps)
      .set(values)
      .where(and(eq(schema.grossisteReps.id, input.id), eq(schema.grossisteReps.storeId, input.storeId)))
      .returning()
      .get();
    if (!updated) throw new Error(t("grossiste.errors.repNotFound"));
    return updated;
  });
  await logAction(db, { userId: input.userId, action: "grossiste_save_rep", entity: "grossiste_rep", entityId: rep.id, metadata: { percent: rep.commissionPercent, active: rep.isActive } });
  return rep;
}

/** Commercial et délai de paiement d'un client. */
export async function saveClientTerms(
  db: Database,
  input: { customerId: number; repId: number | null; paymentTermDays: number | null; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("catalog");
  // Le délai décide qui peut acheter à crédit sans accord : c'est un réglage de responsable.
  requirePermission(actingPermissions, "approve_actions");
  const term = input.paymentTermDays;
  if (term != null && (!Number.isInteger(term) || term < 0 || term > 365)) throw new Error(t("grossiste.errors.termDays"));
  await withTransaction(async () => {
    if (input.repId != null && !(await db.select({ id: schema.grossisteReps.id }).from(schema.grossisteReps).where(eq(schema.grossisteReps.id, input.repId)).get())) {
      throw new Error(t("grossiste.errors.repNotFound"));
    }
    const existing = await db.select().from(schema.grossisteClients).where(eq(schema.grossisteClients.customerId, input.customerId)).get();
    const values = { repId: input.repId, paymentTermDays: term };
    if (existing) await db.update(schema.grossisteClients).set(values).where(eq(schema.grossisteClients.id, existing.id)).run();
    else await db.insert(schema.grossisteClients).values({ customerId: input.customerId, ...values });
  });
  await logAction(db, { userId: input.userId, action: "grossiste_client_terms", entity: "customer", entityId: input.customerId, metadata: { repId: input.repId, termDays: term } });
}

export interface ClientAccount {
  customerId: number;
  name: string;
  phone: string | null;
  address: string | null;
  repId: number | null;
  paymentTermDays: number | null;
  /** Plafond appliqué (client, sinon réglage par défaut) ; null = illimité. */
  creditLimit: number | null;
  outstanding: number;
  /** Encore disponible sous le plafond ; null = illimité. */
  available: number | null;
  overdue: number;
  /** Retard de la plus ancienne créance échue, en jours. */
  daysLate: number;
}

const DAY = 86_400_000;

const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

function dueDayOf(credit: { dueDate: string | null; createdAt: string }, termDays: number): string {
  if (credit.dueDate) return credit.dueDate.slice(0, 10);
  return addDays(utcToLocalDay(credit.createdAt), termDays);
}

/** Encours, plafond et retard de chaque client (ou d'un seul). */
export async function listClientAccounts(db: Database, customerId?: number): Promise<ClientAccount[]> {
  const settings = await getSettings(db);
  const today = todayISO();
  const customers = await db
    .select()
    .from(schema.customers)
    .where(customerId == null ? undefined : eq(schema.customers.id, customerId))
    .orderBy(asc(schema.customers.fullName));
  const profiles = await db.select().from(schema.grossisteClients);
  const credits = await db.select().from(schema.customerCredits).where(ne(schema.customerCredits.status, "settled"));
  return customers.map((c) => {
    const profile = profiles.find((p) => p.customerId === c.id);
    const term = profile?.paymentTermDays ?? settings.grossistePaymentTermDays;
    const open = credits.filter((r) => r.customerId === c.id && r.remainingBalance > 0.005);
    const outstanding = roundMoney(open.reduce((sum, r) => sum + r.remainingBalance, 0));
    const late = open.map((r) => ({ amount: r.remainingBalance, due: dueDayOf(r, term) })).filter((r) => r.due < today);
    const limit = c.creditLimit ?? settings.defaultCreditLimit ?? null;
    const creditLimit = limit != null && limit > 0 ? limit : null;
    return {
      customerId: c.id,
      name: c.fullName,
      phone: c.phone,
      address: c.address,
      repId: profile?.repId ?? null,
      paymentTermDays: profile?.paymentTermDays ?? null,
      creditLimit,
      outstanding,
      available: creditLimit == null ? null : roundMoney(Math.max(0, creditLimit - outstanding)),
      overdue: roundMoney(late.reduce((sum, r) => sum + r.amount, 0)),
      daysLate: late.reduce((max, r) => Math.max(max, Math.round((Date.parse(today) - Date.parse(r.due)) / DAY)), 0),
    };
  });
}

// Une facture en retard : plus de crédit sans l'accord d'un responsable, même sous le plafond.
registerCreditBlockRule(GROSSISTE_MODULE_ID, async (db, customerId) => {
  if (!(await isGrossiste(db))) return false;
  return ((await listClientAccounts(db, customerId))[0]?.overdue ?? 0) > 0;
});

// L'échéance est posée sur la créance : Créances, relances et encours voient le même retard. Changer ensuite le délai du
// client ne déplace pas les créances déjà ouvertes.
registerCreditDueRule(GROSSISTE_MODULE_ID, async (db, customerId, createdAt) => {
  if (!(await isGrossiste(db))) return null;
  const profile = await db.select().from(schema.grossisteClients).where(eq(schema.grossisteClients.customerId, customerId)).get();
  const term = profile?.paymentTermDays ?? (await getSettings(db)).grossistePaymentTermDays;
  return addDays(createdAt ? utcToLocalDay(createdAt) : todayISO(), term);
});

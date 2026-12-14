import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { logAction } from "./AuditService";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { assertMasterOnly } from "../domain/relayGuard";

export async function listCustomers(db: Database) {
  return db.select().from(schema.customers);
}

export interface CreateCustomerInput {
  fullName: string;
  phone?: string;
  email?: string;
  address?: string;
  ncc?: string;
  /** Voir le schéma. Poser la marque exige les droits de fixation des prix. */
  isProfessional?: boolean;
  createdBy?: number;
}

// La marque « professionnel » baisse des prix : mêmes droits que la fixation des prix.
function requireProfessionalRights(permissions: PermissionSet) {
  requirePermission(permissions, "manage_products");
  requirePermission(permissions, "edit_product_prices");
}

// Primitive interne partagée par createCustomer (action explicite, gardée
// par manage_customers) et findOrCreateCustomerByName*/ (raccourci "client de
// passage" invoqué depuis les ventes/devis/tickets de service, déjà gardés
// par leur propre permission — pas de double-garde ici, sinon un Caissier
// sans manage_customers ne pourrait plus saisir de nouveau client au comptoir).
async function insertCustomer(
  db: Database,
  input: { fullName: string; phone?: string; email?: string; address?: string; ncc?: string; isProfessional?: boolean; syncId?: string },
) {
  return db
    .insert(schema.customers)
    .values({
      // Voir CLAUDE.md, mode réseau Phase 2 : TOUT client reçoit une identité
      // universelle, y compris ceux créés depuis la page Clients — un client
      // créé aujourd'hui peut être référencé demain par une vente répliquée
      // depuis n'importe quel appareil, il faut donc toujours pouvoir le
      // retrouver par sync_id, pas seulement les clients de passage.
      syncId: input.syncId ?? crypto.randomUUID(),
      fullName: input.fullName,
      phone: input.phone,
      email: input.email,
      address: input.address,
      ncc: input.ncc?.trim() || null,
      isProfessional: input.isProfessional,
    })
    .returning()
    .get();
}

export async function createCustomer(
  db: Database,
  input: CreateCustomerInput,
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_customers");
  if (input.isProfessional) requireProfessionalRights(actingPermissions);
  const customer = await insertCustomer(db, input);

  if (input.createdBy) {
    await logAction(db, {
      userId: input.createdBy,
      action: "create_customer",
      entity: "customer",
      entityId: customer.id,
      metadata: { fullName: customer.fullName, ...(customer.isProfessional ? { isProfessional: true } : {}) },
    });
  }

  return customer;
}

export interface UpdateCustomerInput {
  fullName?: string;
  phone?: string;
  email?: string;
  address?: string;
  /** Absent = inchangé ; vide = effacé. */
  ncc?: string;
  // Plafond de crédit du client (null = plafond par défaut des paramètres).
  creditLimit?: number | null;
  /** Absent = inchangé. */
  isProfessional?: boolean;
  createdBy?: number;
}

export async function updateCustomer(
  db: Database,
  id: number,
  input: UpdateCustomerInput,
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "edit_customers");
  const before = await db
    .select({ creditLimit: schema.customers.creditLimit, isProfessional: schema.customers.isProfessional })
    .from(schema.customers)
    .where(eq(schema.customers.id, id))
    .get();
  const professionalChanged = input.isProfessional !== undefined && input.isProfessional !== before?.isProfessional;
  if (professionalChanged) requireProfessionalRights(actingPermissions);
  const customer = await db
    .update(schema.customers)
    .set({
      fullName: input.fullName,
      phone: input.phone,
      email: input.email,
      address: input.address,
      ncc: input.ncc === undefined ? undefined : input.ncc.trim() || null,
      creditLimit: input.creditLimit,
      isProfessional: input.isProfessional,
    })
    .where(eq(schema.customers.id, id))
    .returning()
    .get();

  if (input.createdBy) {
    await logAction(db, {
      userId: input.createdBy,
      action: "update_customer",
      entity: "customer",
      entityId: customer.id,
      metadata: {
        fullName: customer.fullName,
        // Relever un plafond de crédit est une décision de gestion : on garde l'ancien.
        creditLimit: input.creditLimit !== undefined ? { from: before?.creditLimit ?? null, to: customer.creditLimit ?? null } : undefined,
        isProfessional: professionalChanged ? { from: before?.isProfessional ?? false, to: customer.isProfessional } : undefined,
      },
    });
  }

  return customer;
}

// Réutilise un client existant portant exactement ce nom plutôt que d'en
// recréer un — évite les doublons quand un même nom est soumis deux fois
// (ex: nouvelle tentative après une vente refusée pour stock insuffisant).
export async function findOrCreateCustomerByName(db: Database, fullName: string, syncId?: string) {
  const existing = await db
    .select()
    .from(schema.customers)
    .where(eq(schema.customers.fullName, fullName))
    .get();
  if (existing) return existing;
  return insertCustomer(db, { fullName, syncId });
}

// Variante pour les tickets de service : le téléphone identifie plus
// fiablement un client de passage qu'un nom (homonymes fréquents), donc on le
// cherche en priorité avant de retomber sur la correspondance par nom exact.
export async function findOrCreateCustomerByNameAndPhone(
  db: Database,
  fullName: string,
  phone?: string,
  // Identité à reprendre si le client doit être créé (ticket venu d'un appareil relié).
  syncId?: string,
) {
  const trimmedPhone = phone?.trim();
  if (trimmedPhone) {
    const byPhone = await db
      .select()
      .from(schema.customers)
      .where(eq(schema.customers.phone, trimmedPhone))
      .get();
    if (byPhone) return byPhone;
  }

  const existing = await db
    .select()
    .from(schema.customers)
    .where(eq(schema.customers.fullName, fullName))
    .get();
  if (existing) return existing;

  return insertCustomer(db, { fullName, phone: trimmedPhone, ...(syncId ? { syncId } : {}) });
}

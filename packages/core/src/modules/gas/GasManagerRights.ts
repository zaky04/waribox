import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import { DEFAULT_ROLES, type Permission, type PermissionSet } from "../../domain/permissions";
import { updateRolePermissions } from "../../services/RolesService";

// Cahier du dépôt de gaz : le gérant ne change ni les prix ni le stock théorique, et n'efface pas une dépense.
// Appliqué sur demande seulement ; les droits se rendent un par un dans Paramètres → Rôles.
export const GAS_MANAGER_REMOVED: Permission[] = ["edit_product_prices", "manage_inventory", "delete_expenses"];

async function managerRole(db: Database) {
  return db.select().from(schema.roles).where(eq(schema.roles.name, DEFAULT_ROLES.gerant.name)).get();
}

export async function isGasManagerRestricted(db: Database): Promise<boolean> {
  const role = await managerRole(db);
  if (!role) return false;
  const perms = JSON.parse(role.permissions) as PermissionSet;
  return GAS_MANAGER_REMOVED.every((p) => perms[p] !== true);
}

export async function restrictGasManager(db: Database, input: { userId: number }, actingPermissions: PermissionSet): Promise<void> {
  const role = await managerRole(db);
  if (!role) throw new Error(t("coreErrors.roles.notFound"));
  const next = { ...(JSON.parse(role.permissions) as PermissionSet) };
  for (const p of GAS_MANAGER_REMOVED) next[p] = false;
  await updateRolePermissions(db, role.id, { permissions: next, userId: input.userId }, actingPermissions);
}

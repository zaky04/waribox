import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { tableKey } from "./floor";
import { assertOpen, assertTableFree, canonicalTableLabel, getOrderRow } from "./RestaurantService";

// Plan de salle : tables définies, transfert d'une commande et fusion de deux commandes. Écritures réservées au Maître.

const MAX_NAME = 30;

export async function listRestaurantTables(db: Database, storeId: number) {
  return db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.storeId, storeId)).orderBy(asc(schema.restaurantTables.id));
}

async function hasOpenOrder(db: Database, storeId: number, name: string) {
  const open = await db
    .select({ label: schema.restaurantOrders.tableLabel })
    .from(schema.restaurantOrders)
    .where(and(eq(schema.restaurantOrders.storeId, storeId), eq(schema.restaurantOrders.status, "open")));
  return open.some((o) => tableKey(o.label) === tableKey(name));
}

/** Ajoute une table, ou la modifie si `id` est donné. */
export async function saveRestaurantTable(
  db: Database,
  input: { id?: number; storeId: number; name: string; zone?: string; userId?: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const name = input.name.trim();
  const zone = input.zone?.trim() || null;
  if (!name) throw new Error(t("restaurant.errors.tableRequired"));
  if (name.length > MAX_NAME || (zone?.length ?? 0) > MAX_NAME) throw new Error(t("restaurant.errors.tableNameTooLong", { max: MAX_NAME }));
  return withTransaction(async () => {
    const tables = await listRestaurantTables(db, input.storeId);
    if (tables.some((x) => x.id !== input.id && tableKey(x.name) === tableKey(name))) throw new Error(t("restaurant.errors.tableExists", { table: name }));
    let row;
    if (input.id === undefined) {
      row = await db.insert(schema.restaurantTables).values({ storeId: input.storeId, name, zone }).returning().get();
    } else {
      const before = tables.find((x) => x.id === input.id);
      if (!before) throw new Error(t("restaurant.errors.tableNotFound"));
      // La commande en cours désigne la table par son nom : on ne la renomme pas sous ses pieds.
      if (before.name !== name && (await hasOpenOrder(db, input.storeId, before.name))) throw new Error(t("restaurant.errors.tableBusy", { table: before.name }));
      row = await db.update(schema.restaurantTables).set({ name, zone }).where(eq(schema.restaurantTables.id, input.id)).returning().get();
    }
    await logAction(db, { userId: input.userId, action: "save_restaurant_table", entity: "restaurant_table", entityId: row!.id, metadata: { name, zone } });
    return row!;
  });
}

export async function deleteRestaurantTable(db: Database, tableId: number, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await withTransaction(async () => {
    const table = await db.select().from(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableId)).get();
    if (!table) throw new Error(t("restaurant.errors.tableNotFound"));
    if (await hasOpenOrder(db, table.storeId, table.name)) throw new Error(t("restaurant.errors.tableBusy", { table: table.name }));
    await db.delete(schema.restaurantTables).where(eq(schema.restaurantTables.id, tableId));
    await logAction(db, { userId, action: "delete_restaurant_table", entity: "restaurant_table", entityId: tableId, metadata: { name: table.name } });
  });
}

/** Déplace la commande (lignes et état cuisine compris) sur une table libre. */
export async function transferOrder(db: Database, input: { orderId: number; tableLabel: string; userId?: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!input.tableLabel.trim()) throw new Error(t("restaurant.errors.tableRequired"));
  return withTransaction(async () => {
    const order = await getOrderRow(db, input.orderId);
    assertOpen(order);
    const label = await canonicalTableLabel(db, order.storeId, input.tableLabel);
    if (tableKey(label) === tableKey(order.tableLabel)) throw new Error(t("restaurant.errors.sameTable"));
    await assertTableFree(db, order.storeId, label);
    await db.update(schema.restaurantOrders).set({ tableLabel: label }).where(eq(schema.restaurantOrders.id, order.id));
    await logAction(db, { userId: input.userId, action: "transfer_restaurant_order", entity: "restaurant_order", entityId: order.id, metadata: { from: order.tableLabel, to: label } });
    return { ...order, tableLabel: label };
  });
}

/** Passe toutes les lignes de `sourceId` à `targetId` (telles quelles : rien n'est renvoyé en cuisine). */
export async function mergeOrders(db: Database, input: { sourceId: number; targetId: number; userId?: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.sourceId === input.targetId) throw new Error(t("restaurant.errors.sameTable"));
  await withTransaction(async () => {
    const source = await getOrderRow(db, input.sourceId);
    const target = await getOrderRow(db, input.targetId);
    assertOpen(source);
    assertOpen(target);
    if (source.storeId !== target.storeId) throw new Error(t("restaurant.errors.orderNotFound"));
    await db.update(schema.restaurantOrderLines).set({ orderId: target.id }).where(eq(schema.restaurantOrderLines.orderId, source.id));
    await db.update(schema.restaurantOrders).set({ status: "merged", mergedIntoId: target.id, sharesLeft: null, closedAt: new Date().toISOString() }).where(eq(schema.restaurantOrders.id, source.id));
    // Un partage en cours ne vaut plus pour l'addition réunie.
    await db.update(schema.restaurantOrders).set({ sharesLeft: null }).where(eq(schema.restaurantOrders.id, target.id));
    await logAction(db, { userId: input.userId, action: "merge_restaurant_orders", entity: "restaurant_order", entityId: target.id, metadata: { from: source.tableLabel, to: target.tableLabel } });
  });
}

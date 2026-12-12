import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, sql } from "drizzle-orm";
import { assertMasterOnly } from "../../domain/relayGuard";
import { consumeStockFefo, ensureLocationsForStore } from "../../services/StockService";
import { registerSaleExtension, registerStockExemption } from "../../services/saleExtensions";
import { RESTAURANT_MODULE_ID, getDishVariantIds, ingredientNeeds } from "./RestaurantService";

// Un plat avec fiche technique n'a pas de stock : `createSale` ne le contrôle ni ne le décrémente.
registerStockExemption(RESTAURANT_MODULE_ID, (db, variantIds) => getDishVariantIds(db, variantIds));

const balance = async (db: Database, variantId: number, locationId: number) =>
  (
    await db
      .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.variantId, variantId), eq(schema.stockMovements.locationId, locationId)))
      .get()
  )?.total ?? 0;

// Encaissement d'une commande (clé `extensions.restaurant = { orderId }`), DANS la transaction de la vente :
//  - la commande doit être encore ouverte (relue ici : pas de double encaissement) et correspondre à la vente ;
//  - les ingrédients des plats sortent du stock : réserve d'abord, puis surface de vente (FEFO). Un manque ne bloque
//    pas l'encaissement (le client a mangé) : le solde de l'ingrédient devient négatif, visible dans le stock.
registerSaleExtension(RESTAURANT_MODULE_ID, async (ctx) => {
  assertMasterOnly("operation");
  const orderId = (ctx.data as { orderId?: number } | undefined)?.orderId;
  if (!orderId) throw new Error(t("restaurant.errors.orderNotFound"));
  const order = await ctx.db.select().from(schema.restaurantOrders).where(eq(schema.restaurantOrders.id, orderId)).get();
  if (!order) throw new Error(t("restaurant.errors.orderNotFound"));
  if (order.status !== "open") throw new Error(t("restaurant.errors.orderClosed"));
  if (order.storeId !== ctx.storeId) throw new Error(t("restaurant.errors.orderNotFound"));

  const lines = await ctx.db.select().from(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.orderId, orderId));
  const ordered = new Map<number, number>();
  for (const l of lines) ordered.set(l.variantId, (ordered.get(l.variantId) ?? 0) + l.quantity);
  const sold = new Map<number, number>();
  for (const i of ctx.items) sold.set(i.variantId, (sold.get(i.variantId) ?? 0) + i.quantity);
  if (ordered.size !== sold.size || [...ordered].some(([v, q]) => sold.get(v) !== q)) throw new Error(t("restaurant.errors.saleMismatch"));

  const dishIds = new Set(await getDishVariantIds(ctx.db, [...ordered.keys()]));
  const needs = await ingredientNeeds(ctx.db, [...ordered].filter(([v]) => dishIds.has(v)).map(([variantId, quantity]) => ({ variantId, quantity })));
  const locations = await ensureLocationsForStore(ctx.db, ctx.storeId);
  for (const [variantId, needed] of needs) {
    let remaining = needed;
    for (const locationId of [locations.reserve, locations.surface_vente]) {
      const take = Math.min(remaining, Math.max(0, await balance(ctx.db, variantId, locationId)));
      if (take <= 0) continue;
      await consumeStockFefo(ctx.db, { variantId, locationId, quantity: take, movementType: "adjustment", referenceType: "restaurant_order", referenceId: ctx.saleId, userId: ctx.userId, includeExpired: true });
      remaining -= take;
    }
    if (remaining > 1e-9) {
      await consumeStockFefo(ctx.db, { variantId, locationId: locations.reserve, quantity: remaining, movementType: "adjustment", referenceType: "restaurant_order", referenceId: ctx.saleId, userId: ctx.userId, includeExpired: true });
    }
  }

  await ctx.db.update(schema.restaurantOrders).set({ status: "paid", saleId: ctx.saleId, closedAt: new Date().toISOString() }).where(eq(schema.restaurantOrders.id, orderId));
});

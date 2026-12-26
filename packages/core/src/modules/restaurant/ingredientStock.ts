import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, sql } from "drizzle-orm";
import { isExpired, todayISO } from "../../domain/expiry";
import { consumeStockFefo, getEffectiveBatchRemaining, type ConsumeStockInput } from "../../services/StockService";

// Sortie des ingrédients d'un plat : les lots frais d'abord (réserve puis surface), les lots périmés seulement s'il n'y a
// rien d'autre (et c'est signalé), puis le solde négatif. Le service n'est jamais bloqué.

export interface LocationStock {
  locationId: number;
  /** Stock utilisable : lots non périmés et quantité sans lot. */
  fresh: number;
  expired: number;
}

export async function getIngredientStock(db: Database, variantId: number, locationIds: number[]): Promise<LocationStock[]> {
  const batches = await db.select().from(schema.stockBatches).where(eq(schema.stockBatches.variantId, variantId));
  const remaining = await getEffectiveBatchRemaining(db, [variantId]);
  const today = todayISO();
  const result: LocationStock[] = [];
  for (const locationId of locationIds) {
    const row = await db
      .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.variantId, variantId), eq(schema.stockMovements.locationId, locationId)))
      .get();
    const total = Math.max(0, Number(row?.total ?? 0));
    const expired = Math.min(
      total,
      batches.filter((b) => b.locationId === locationId && isExpired(b.expiryDate, today)).reduce((n, b) => n + (remaining.get(b.id) ?? 0), 0),
    );
    result.push({ locationId, fresh: total - expired, expired });
  }
  return result;
}

type Movement = typeof schema.stockMovements.$inferSelect;

/**
 * Sort `needed` d'un ingrédient des emplacements donnés (dans l'ordre ; le premier porte le manque éventuel). À appeler
 * dans une transaction. `expiredUsed` = quantité prise dans des lots périmés.
 */
export async function consumeIngredient(
  db: Database,
  locationIds: number[],
  needed: number,
  input: Omit<ConsumeStockInput, "locationId" | "quantity" | "includeExpired">,
): Promise<{ movements: Movement[]; expiredUsed: number }> {
  const stock = await getIngredientStock(db, input.variantId, locationIds);
  const movements: Movement[] = [];
  let remaining = needed;
  let expiredUsed = 0;
  const take = async (locationId: number, quantity: number, includeExpired: boolean) => {
    movements.push(...(await consumeStockFefo(db, { ...input, locationId, quantity, includeExpired })));
    remaining -= quantity;
  };
  for (const s of stock) {
    const quantity = Math.min(remaining, s.fresh);
    if (quantity > 1e-9) await take(s.locationId, quantity, false);
  }
  for (const s of stock) {
    const quantity = Math.min(remaining, s.expired);
    if (quantity <= 1e-9) continue;
    expiredUsed += quantity;
    await take(s.locationId, quantity, true);
  }
  if (remaining > 1e-9) await take(locationIds[0]!, remaining, false);
  return { movements, expiredUsed };
}

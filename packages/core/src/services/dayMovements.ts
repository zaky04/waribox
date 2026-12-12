import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc } from "../domain/localDay";

/** Total (signé) des mouvements d'un jour local, par variante et par type, dans les emplacements d'une boutique. */
export async function getDayMovementTotals(
  db: Database,
  storeId: number,
  day: string,
  variantIds: number[],
  types: string[],
): Promise<Array<{ variantId: number; type: string; total: number }>> {
  if (variantIds.length === 0) return [];
  const locations = await db.select({ id: schema.stockLocations.id }).from(schema.stockLocations).where(eq(schema.stockLocations.storeId, storeId));
  if (locations.length === 0) return [];
  const rows = await db
    .select({ variantId: schema.stockMovements.variantId, type: schema.stockMovements.movementType, total: sql<number>`SUM(${schema.stockMovements.quantityDelta})` })
    .from(schema.stockMovements)
    .where(
      and(
        inArray(schema.stockMovements.variantId, variantIds),
        inArray(schema.stockMovements.locationId, locations.map((l) => l.id)),
        inArray(schema.stockMovements.movementType, types),
        gte(schema.stockMovements.createdAt, localDayStartUtc(day)),
        lte(schema.stockMovements.createdAt, localDayEndUtc(day)),
      ),
    )
    .groupBy(schema.stockMovements.variantId, schema.stockMovements.movementType);
  return rows.map((r) => ({ variantId: r.variantId, type: r.type, total: Number(r.total) }));
}

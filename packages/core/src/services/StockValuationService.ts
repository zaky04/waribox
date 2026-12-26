import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { sql } from "drizzle-orm";
import { deductUntrackedExits } from "../domain/expiry";
import { roundMoney } from "../domain/money";
import { getNotOwnedBatches } from "./stockOwnershipExtensions";

// Stock évalué au coût réel des lots restants (bilan). Le reste de chaque lot est le même que celui affiché
// ailleurs (les sorties sans lot sont retirées en FEFO, voir getEffectiveBatchRemaining). Repli sur le prix
// d'achat du produit pour un lot sans coût et pour le stock hors lot ; pour un article sans prix d'achat
// (fabriqué), la moyenne des coûts de ses lots, comme les pertes (LossesService). Calcul en une passe : cinq
// lectures, quel que soit le nombre d'articles.
export async function getStockValueAtCost(db: Database): Promise<number> {
  const [notOwned, totals, byBatch, batches, variants] = await Promise.all([
    getNotOwnedBatches(db),
    db
      .select({
        variantId: schema.stockMovements.variantId,
        locationId: schema.stockMovements.locationId,
        quantity: sql<number>`SUM(${schema.stockMovements.quantityDelta})`,
      })
      .from(schema.stockMovements)
      .groupBy(schema.stockMovements.variantId, schema.stockMovements.locationId),
    db
      .select({ batchId: schema.stockMovements.batchId, quantity: sql<number>`SUM(${schema.stockMovements.quantityDelta})` })
      .from(schema.stockMovements)
      .groupBy(schema.stockMovements.batchId),
    db.select().from(schema.stockBatches),
    db
      .select({ id: schema.productVariants.id, price: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, sql`${schema.products.id} = ${schema.productVariants.productId}`),
  ]);

  const remaining = new Map(byBatch.map((b) => [b.batchId, Number(b.quantity)] as const));
  const price = new Map(variants.map((v) => [v.id, v.price] as const));
  const lotsAt = new Map<string, { batch: (typeof batches)[number]; remaining: number }[]>();
  const average = new Map<number, { quantity: number; value: number }>();
  for (const batch of batches) {
    const key = `${batch.variantId}:${batch.locationId}`;
    const list = lotsAt.get(key) ?? [];
    list.push({ batch, remaining: remaining.get(batch.id) ?? 0 });
    lotsAt.set(key, list);
    if (batch.unitCost == null || batch.quantity <= 0) continue;
    const a = average.get(batch.variantId) ?? { quantity: 0, value: 0 };
    a.quantity += batch.quantity;
    a.value += batch.quantity * batch.unitCost;
    average.set(batch.variantId, a);
  }
  const fallback = (variantId: number) => {
    const purchase = price.get(variantId) ?? 0;
    if (purchase > 0) return purchase;
    const a = average.get(variantId);
    return a ? a.value / a.quantity : 0;
  };

  let value = 0;
  for (const total of totals) {
    const quantity = Number(total.quantity);
    const lots = lotsAt.get(`${total.variantId}:${total.locationId}`) ?? [];
    const left = deductUntrackedExits(lots, quantity);
    const unit = fallback(total.variantId);
    let inLots = 0;
    for (const { batch } of lots) {
      const count = left.get(batch.id) ?? 0;
      inLots += count;
      // Marchandise confiée (dépôt-vente) : en magasin, mais pas à nous.
      if (!notOwned.has(batch.id)) value += count * (batch.unitCost ?? unit);
    }
    value += (quantity - inLots) * unit;
  }
  return roundMoney(value);
}

import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, gte, inArray, lte, or } from "drizzle-orm";
import { localDayEndUtc, localDayStartUtc } from "../domain/localDay";
import { byId, inChunks } from "../domain/periodReads";

// Pertes de stock valorisées : ce qui quitte le stock sans être vendu ni transformé. Trois sources, et seulement elles
// (production, détail d'une boîte et ingrédients d'un plat gardent la valeur ou la comptent déjà dans le coût des
// ventes ; une vente remboursée sans remise en stock reste dans le coût des ventes) :
//  - les mouvements « perte » (casse, invendus, vol, périmés rebutés…) ;
//  - les écarts d'inventaire (un manque est une charge, un surplus la diminue) ;
//  - l'annulation d'une perte refusée par un responsable, ou d'une découpe de boucherie (la diminue d'autant).
// Coût : celui du lot sorti, à défaut le prix d'achat du produit ; pour une perte ancienne sans lot d'un article sans
// prix d'achat (produit fabriqué), la moyenne des coûts de ses lots.

export interface StockLossEntry {
  movementId: number;
  createdAt: string;
  // Motif de perte, ou « inventory » pour un écart d'inventaire.
  reason: string;
  variantId: number;
  // Regroupement de la pièce comptable : n° d'inventaire pour un écart, sinon null.
  countId: number | null;
  // Quantité perdue (négative pour un surplus ou une annulation) et son coût.
  quantity: number;
  cost: number;
}

export interface StockLosses {
  total: number;
  byReason: { reason: string; amount: number }[];
  entries: StockLossEntry[];
}

type Movement = typeof schema.stockMovements.$inferSelect;

// Annulations reliées à leur mouvement d'origine par `syncId` « …:rev:<origine> ».
const REVERSALS = ["approval_rejected", "butcher_cutting_cancel"];
const isReversal = (m: Movement) => m.movementType === "adjustment" && m.referenceType != null && REVERSALS.includes(m.referenceType);

const isLossSource = (m: Movement) => m.movementType === "loss" || (m.movementType === "adjustment" && m.referenceType === "inventory");

// Mouvement annulé par un refus : son identifiant de synchro, ou son id, est à la fin de l'identifiant de l'annulation.
function reversedKey(m: Movement): string | null {
  const at = m.syncId?.lastIndexOf(":rev:") ?? -1;
  return at >= 0 ? m.syncId!.slice(at + 5) : null;
}

/**
 * Retire les pertes d'une découpe annulée (saisie erronée) des listes qui comptent des pertes, comme les Contrôles et le
 * résumé du jour : la perte disparaît du jour où elle avait été saisie, même si l'annulation est plus tardive. Le compte
 * de résultat, lui, la reprend à la date de l'annulation (getStockLosses).
 */
export async function withoutCancelledCuttingLosses(db: Database, movements: Movement[]): Promise<Movement[]> {
  if (!movements.some((m) => m.movementType === "loss" && m.referenceType === "cutting")) return movements;
  const reversals = await db
    .select()
    .from(schema.stockMovements)
    .where(and(eq(schema.stockMovements.movementType, "adjustment"), eq(schema.stockMovements.referenceType, "butcher_cutting_cancel")));
  const cancelled = new Set(reversals.map(reversedKey));
  return movements.filter((m) => !(m.movementType === "loss" && cancelled.has(m.syncId ?? String(m.id))));
}

export async function getStockLosses(db: Database, range: { from: string; to: string }, storeId?: number): Promise<StockLosses> {
  const from = range.from.length === 10 ? localDayStartUtc(range.from) : range.from;
  const to = range.to.length === 10 ? localDayEndUtc(range.to) : range.to;
  const movements = await db
    .select()
    .from(schema.stockMovements)
    .where(
      and(
        gte(schema.stockMovements.createdAt, from),
        lte(schema.stockMovements.createdAt, to),
        or(
          eq(schema.stockMovements.movementType, "loss"),
          and(eq(schema.stockMovements.movementType, "adjustment"), inArray(schema.stockMovements.referenceType, ["inventory", ...REVERSALS])),
        ),
      ),
    )
    .then(byId);

  // Originaux des annulations (ils peuvent être antérieurs à la période).
  const keys = [...new Set(movements.map(reversedKey).filter((k): k is string => k != null))];
  const [bySync, byIds] = await Promise.all([
    inChunks(keys, (ids) => db.select().from(schema.stockMovements).where(inArray(schema.stockMovements.syncId, ids))),
    inChunks(keys.map(Number).filter(Number.isInteger), (ids) => db.select().from(schema.stockMovements).where(inArray(schema.stockMovements.id, ids))),
  ]);
  const originals = new Map<string, Movement>();
  for (const m of byIds) originals.set(String(m.id), m);
  for (const m of bySync) originals.set(m.syncId!, m);

  const counted: { movement: Movement; source: Movement }[] = [];
  for (const movement of movements) {
    if (isReversal(movement)) {
      const key = reversedKey(movement);
      const source = key ? originals.get(key) : undefined;
      // Le refus d'une entrée manuelle n'est pas une perte annulée.
      if (source && isLossSource(source)) counted.push({ movement, source });
    } else {
      counted.push({ movement, source: movement });
    }
  }

  let kept = counted;
  if (storeId) {
    const locations = await db.select().from(schema.stockLocations).where(eq(schema.stockLocations.storeId, storeId));
    const inStore = new Set(locations.map((l) => l.id));
    kept = counted.filter((c) => inStore.has(c.movement.locationId));
  }

  const variantIds = [...new Set(kept.map((c) => c.movement.variantId))];
  const batchIds = [...new Set(kept.map((c) => c.movement.batchId).filter((id): id is number => id != null))];
  const [variants, batches, variantBatches] = await Promise.all([
    inChunks(variantIds, (ids) =>
      db
        .select({ id: schema.productVariants.id, price: schema.products.purchasePrice })
        .from(schema.productVariants)
        .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
        .where(inArray(schema.productVariants.id, ids)),
    ),
    inChunks(batchIds, (ids) => db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, ids))),
    inChunks(variantIds, (ids) => db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.variantId, ids))),
  ]);
  const price = new Map(variants.map((v) => [v.id, v.price] as const));
  const batchCost = new Map(batches.map((b) => [b.id, b.unitCost] as const));
  const average = new Map<number, { quantity: number; value: number }>();
  for (const b of variantBatches) {
    if (b.unitCost == null || b.quantity <= 0) continue;
    const a = average.get(b.variantId) ?? { quantity: 0, value: 0 };
    a.quantity += b.quantity;
    a.value += b.quantity * b.unitCost;
    average.set(b.variantId, a);
  }
  const fallback = (variantId: number) => {
    const purchase = price.get(variantId) ?? 0;
    if (purchase > 0) return purchase;
    const a = average.get(variantId);
    return a ? a.value / a.quantity : 0;
  };

  const entries: StockLossEntry[] = kept.map(({ movement, source }) => {
    const unitCost = (movement.batchId != null ? batchCost.get(movement.batchId) : undefined) ?? fallback(movement.variantId);
    const quantity = -movement.quantityDelta;
    const inventory = source.movementType === "adjustment";
    return {
      movementId: movement.id,
      createdAt: movement.createdAt,
      reason: inventory ? "inventory" : (source.referenceType ?? "other"),
      variantId: movement.variantId,
      countId: inventory ? source.referenceId : null,
      quantity,
      cost: quantity * unitCost,
    };
  });

  const byReason = new Map<string, number>();
  for (const e of entries) byReason.set(e.reason, (byReason.get(e.reason) ?? 0) + e.cost);
  return {
    total: entries.reduce((sum, e) => sum + e.cost, 0),
    byReason: Array.from(byReason.entries()).map(([reason, amount]) => ({ reason, amount })),
    entries,
  };
}

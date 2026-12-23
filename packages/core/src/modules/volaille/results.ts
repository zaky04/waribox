import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, inArray } from "drizzle-orm";
import { invoiceDiscountFactor } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { apportionTax } from "../../domain/tax";
import { getEffectiveBatchRemaining } from "../../services/StockService";

// Ce qu'une bande a rapporté : on suit ses lots (`VL-<saisie>`, recopiés par les transferts) jusqu'aux ventes.

export interface FlockResult {
  /** Ventes de ses œufs et volailles, hors taxe, remises et remboursements déduits (crédit compris). */
  revenue: number;
  /** Coût de revient de ce qui a été vendu. */
  soldCost: number;
  /** Coût de ce qui est encore en stock. */
  unsoldCost: number;
}

export const EMPTY_RESULT: FlockResult = { revenue: 0, soldCost: 0, unsoldCost: 0 };

type Output = { id: number; flockId: number; type: string; stockBatchId: number | null };

export async function getFlockResults(db: Database, operations: Output[]): Promise<Map<number, FlockResult>> {
  const results = new Map<number, FlockResult>();
  const resultOf = (flockId: number) => {
    let result = results.get(flockId);
    if (!result) results.set(flockId, (result = { ...EMPTY_RESULT }));
    return result;
  };
  const flockOfLot = new Map<string, number>(operations.filter((o) => o.stockBatchId != null).map((o) => [`VL-${o.id}`, o.flockId] as const));
  const batches = await inChunks([...flockOfLot.keys()], (lots) => db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.lotNumber, lots)));
  if (batches.length === 0) return results;
  const batchById = new Map(batches.map((b) => [b.id, b] as const));
  const flockOfBatch = (batchId: number) => flockOfLot.get(batchById.get(batchId)!.lotNumber!)!;

  const remaining = await getEffectiveBatchRemaining(db, [...new Set(batches.map((b) => b.variantId))]);
  for (const b of batches) resultOf(flockOfBatch(b.id)).unsoldCost += Math.max(0, remaining.get(b.id) ?? 0) * (b.unitCost ?? 0);

  const movements = await inChunks([...batchById.keys()], (ids) => db.select().from(schema.stockMovements).where(inArray(schema.stockMovements.batchId, ids)));
  const sold = movements.filter((m) => m.movementType === "sale" && m.referenceType === "sale" && m.referenceId != null);
  const returned = movements.filter((m) => m.movementType === "return" && m.referenceType === "refund");
  for (const m of [...sold, ...returned]) resultOf(flockOfBatch(m.batchId!)).soldCost -= m.quantityDelta * (batchById.get(m.batchId!)!.unitCost ?? 0);

  const saleIds = [...new Set(sold.map((m) => m.referenceId!))];
  if (saleIds.length === 0) return results;
  const [sales, items, refunds] = await Promise.all([
    inChunks(saleIds, (ids) => db.select().from(schema.sales).where(inArray(schema.sales.id, ids))),
    inChunks(saleIds, (ids) => db.select().from(schema.saleItems).where(inArray(schema.saleItems.saleId, ids))),
    inChunks(saleIds, (ids) => db.select().from(schema.refunds).where(and(inArray(schema.refunds.saleId, ids)))),
  ]);
  const refundItems = await inChunks(refunds.map((r) => r.id), (ids) => db.select().from(schema.refundItems).where(inArray(schema.refundItems.refundId, ids)));

  // Hors taxe encaissé et quantité, par (vente, article).
  const net = new Map<string, number>();
  const quantities = new Map<string, number>();
  const add = (map: Map<string, number>, key: string, value: number) => map.set(key, (map.get(key) ?? 0) + value);
  for (const sale of sales) {
    const lines = items.filter((i) => i.saleId === sale.id);
    const factor = invoiceDiscountFactor(sale.discount, lines.reduce((n, i) => n + i.total, 0));
    const taxes = apportionTax(sale.taxTotal, lines);
    lines.forEach((i, index) => {
      add(net, `${sale.id}:${i.variantId}`, (i.quantity * i.unitPrice - i.discount) * factor - taxes[index]!);
      add(quantities, `${sale.id}:${i.variantId}`, i.quantity);
    });
  }
  const itemById = new Map(items.map((i) => [i.id, i] as const));
  for (const refund of refunds) {
    const lines = refundItems.filter((r) => r.refundId === refund.id);
    const taxes = apportionTax(refund.taxTotal, lines);
    lines.forEach((line, index) => {
      const item = itemById.get(line.saleItemId);
      if (item) add(net, `${refund.saleId}:${item.variantId}`, -(line.total - taxes[index]!));
    });
  }

  // Une ligne peut sortir de plusieurs lots : chaque bande en reçoit sa part, à la quantité sortie de ses lots.
  for (const m of sold) {
    const key = `${m.referenceId}:${m.variantId}`;
    const total = quantities.get(key);
    if (total) resultOf(flockOfBatch(m.batchId!)).revenue += ((net.get(key) ?? 0) * -m.quantityDelta) / total;
  }
  return results;
}

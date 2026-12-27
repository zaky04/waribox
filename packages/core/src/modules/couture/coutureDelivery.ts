import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { consumeStockFefo, ensureLocationsForStore, getLocationBalance } from "../../services/StockService";

// Partagé entre le service, l'extension de vente et l'écran : ce qui part avec une livraison, et le tissu coupé perdu.

export interface CoutureDeliveryLine {
  itemId: number;
  quantity: number;
}

export interface DeliverableItem {
  id: number;
  kind: string;
  quantity: number;
  unitPrice: number;
  deliveredQuantity: number;
  stage: string | null;
}

export const remainingQuantity = (item: { quantity: number; deliveredQuantity: number }) =>
  Math.round((item.quantity - item.deliveredQuantity) * 1e6) / 1e6;

/** Valeur TTC de ce qui n'est pas encore livré. */
export const remainingValue = (items: DeliverableItem[]) =>
  roundMoney(items.reduce((sum, i) => sum + roundMoney(remainingQuantity(i) * i.unitPrice), 0));

/**
 * Contrôle une livraison et répartit l'acompte : il suit la valeur livrée (au prorata du reste), la dernière livraison
 * prend tout ce qui en reste.
 */
export function planDelivery<T extends DeliverableItem>(
  order: { deposit: number; depositApplied: number },
  items: T[],
  lines: CoutureDeliveryLine[],
  discount: number,
) {
  const picked = lines.filter((l) => l.quantity !== 0);
  if (picked.length === 0) throw new Error(t("couture.errors.nothingToDeliver"));
  if (new Set(picked.map((l) => l.itemId)).size !== picked.length) throw new Error(t("couture.errors.itemMissing"));
  const planned = picked.map((l) => {
    const item = items.find((i) => i.id === l.itemId);
    if (!item) throw new Error(t("couture.errors.itemMissing"));
    if (!Number.isFinite(l.quantity) || l.quantity < 0 || l.quantity > remainingQuantity(item) + 1e-9) {
      throw new Error(t("couture.errors.quantityTooHigh"));
    }
    if (item.kind === "garment" && item.stage !== "ready") throw new Error(t("couture.errors.notReady"));
    return { item, quantity: l.quantity };
  });
  const left = (item: T) => remainingQuantity(item) - (planned.find((l) => l.item.id === item.id)?.quantity ?? 0);
  const complete = items.every((i) => left(i) <= 1e-9);
  // Le dernier vêtement emporte le tissu restant : il ne pourrait plus jamais être facturé.
  if (!complete && items.every((i) => i.kind !== "garment" || left(i) <= 1e-9)) throw new Error(t("couture.errors.fabricLeft"));

  const value = roundMoney(planned.reduce((sum, l) => sum + roundMoney(l.quantity * l.item.unitPrice), 0));
  const open = roundMoney(order.deposit - order.depositApplied);
  const total = remainingValue(items);
  let depositApplied = open;
  if (!complete && total > 0) {
    // Ce qui reste d'acompte ne doit jamais dépasser ce qui reste à livrer.
    const share = Math.max(roundMoney((open * value) / total), roundMoney(open - (total - value)));
    depositApplied = Math.min(share, open, value);
  }
  if (roundMoney(value - discount) < depositApplied) throw new Error(t("couture.errors.discountBelowDeposit"));
  return { lines: planned, value, discount, depositApplied, complete };
}

/** Surface de vente d'abord, puis réserve ; le manque éventuel reste à la surface (le tissu est déjà coupé). */
export async function cutFabricSources(db: Database, storeId: number, variantId: number, quantity: number) {
  const locations = await ensureLocationsForStore(db, storeId);
  const surface = Math.max(0, await getLocationBalance(db, variantId, locations.surface_vente));
  const reserve = Math.max(0, await getLocationBalance(db, variantId, locations.reserve));
  const fromReserve = Math.min(reserve, Math.max(0, quantity - surface));
  return [
    { locationId: locations.surface_vente, quantity: quantity - fromReserve },
    { locationId: locations.reserve, quantity: fromReserve },
  ].filter((s) => s.quantity > 1e-9);
}

/** Dans la transaction de l'appelant : le tissu coupé d'une commande annulée sort en perte, au coût des lots. */
export async function cutFabricLoss(db: Database, order: { id: number; storeId: number; number: string }, lines: CoutureDeliveryLine[], userId: number) {
  for (const line of lines) {
    if (line.quantity <= 0) continue;
    const item = await db
      .select()
      .from(schema.coutureOrderItems)
      .where(and(eq(schema.coutureOrderItems.id, line.itemId), eq(schema.coutureOrderItems.orderId, order.id)))
      .get();
    if (!item || item.kind !== "fabric" || item.variantId == null) throw new Error(t("couture.errors.itemMissing"));
    if (line.quantity > remainingQuantity(item) + 1e-9) throw new Error(t("couture.errors.quantityTooHigh"));
    let first: number | undefined;
    for (const source of await cutFabricSources(db, order.storeId, item.variantId, line.quantity)) {
      const movements = await consumeStockFefo(db, {
        variantId: item.variantId,
        locationId: source.locationId,
        quantity: source.quantity,
        movementType: "loss",
        referenceType: "couture_cut",
        referenceId: first,
        userId,
        note: order.number,
      });
      // Les mouvements suivants citent le premier : une ligne reste UNE perte dans les compteurs.
      if (first === undefined && movements.length > 0) {
        first = movements[0]!.id;
        for (const m of movements.slice(1)) {
          await db.update(schema.stockMovements).set({ referenceId: first }).where(eq(schema.stockMovements.id, m.id)).run();
        }
      }
    }
  }
}

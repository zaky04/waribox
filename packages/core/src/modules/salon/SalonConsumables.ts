import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly, isRelayDevice } from "../../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { logAction } from "../../services/AuditService";
import {
  getStockExemptVariants,
  registerIngredientSource,
  registerRelayedSaleHook,
  registerSaleCostSource,
  registerSaleHook,
} from "../../services/saleExtensions";
import { consumeStockFefo, ensureLocationsForStore } from "../../services/StockService";
import { getSalonServiceVariantIds, getServiceBase, SALON_MODULE_ID } from "./SalonService";

// Produits consommés par une prestation (shampoing, teinture, savon de lavage…) : une fiche par prestation, quantités PAR
// prestation réalisée, dans l'unité du produit. Toute vente de la prestation les sort du stock (réserve puis surface de
// vente, FEFO) et leur coût entre dans les marges. Sert aussi au lavage auto, qui vend les mêmes prestations.

const CONSUMPTION = "salon_consumption";

export interface ServiceProductInput {
  variantId: number;
  quantity: number;
}

export interface ServiceProduct extends ServiceProductInput {
  serviceVariantId: number;
  name: string;
  unit: string;
  /** Prix d'achat actuel : une estimation, la marge réelle prend le coût des lots sortis. */
  unitCost: number;
}

/** Fiches de toutes les prestations. */
export async function listServiceProducts(db: Database): Promise<ServiceProduct[]> {
  return db
    .select({
      serviceVariantId: schema.salonServiceProducts.serviceVariantId,
      variantId: schema.salonServiceProducts.productVariantId,
      quantity: schema.salonServiceProducts.quantity,
      name: schema.products.name,
      unit: schema.products.unit,
      unitCost: schema.products.purchasePrice,
    })
    .from(schema.salonServiceProducts)
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.salonServiceProducts.productVariantId))
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .orderBy(asc(schema.salonServiceProducts.id));
}

/** Remplace la fiche d'une prestation (liste vide : plus rien n'est consommé). */
export async function setServiceProducts(
  db: Database,
  input: { serviceVariantId: number; items: ServiceProductInput[]; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const ids = input.items.map((i) => i.variantId);
  if (input.items.some((i) => !(Number.isFinite(i.quantity) && i.quantity > 0))) throw new Error(t("salon.errors.consumedQuantity"));
  if (new Set(ids).size !== ids.length) throw new Error(t("salon.errors.consumedDuplicate"));
  await withTransaction(async () => {
    if ((await getSalonServiceVariantIds(db, [input.serviceVariantId])).length === 0) throw new Error(t("salon.errors.notAService"));
    const found = ids.length
      ? await db.select({ id: schema.productVariants.id }).from(schema.productVariants).where(inArray(schema.productVariants.id, ids))
      : [];
    // Un article sans stock propre (prestation, plat…) n'a rien à sortir.
    if (found.length !== ids.length || (await getStockExemptVariants(db, ids)).size > 0) throw new Error(t("salon.errors.consumedNotStocked"));
    await db.delete(schema.salonServiceProducts).where(eq(schema.salonServiceProducts.serviceVariantId, input.serviceVariantId));
    for (const item of input.items) {
      await db.insert(schema.salonServiceProducts).values({ serviceVariantId: input.serviceVariantId, productVariantId: item.variantId, quantity: item.quantity });
    }
    await logAction(db, {
      userId: input.userId,
      action: "set_salon_service_products",
      entity: "salon_service",
      entityId: input.serviceVariantId,
      metadata: { variantId: input.serviceVariantId, lines: input.items.length },
    });
  });
}

const balance = async (db: Database, variantId: number, locationId: number) =>
  (
    await db
      .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.variantId, variantId), eq(schema.stockMovements.locationId, locationId)))
      .get()
  )?.total ?? 0;

// Dans la transaction de la vente. Un manque ne bloque jamais l'encaissement (la prestation est faite) : le solde du
// produit devient négatif et se voit dans le stock. Les mouvements sont notés « service:<variante de la prestation> ».
async function consumeServiceProducts(
  db: Database,
  sale: { saleId: number; storeId: number; userId: number; items: { variantId: number; quantity: number }[] },
): Promise<void> {
  // Un appareil relié n'a pas les fiches : c'est le Maître qui sort les produits quand il applique sa vente.
  if (isRelayDevice()) return;
  const sold = new Map<number, number>();
  for (const i of sale.items) sold.set(i.variantId, (sold.get(i.variantId) ?? 0) + i.quantity);
  const sheetsOf = (ids: number[]) =>
    inChunks(ids, (chunk) => db.select().from(schema.salonServiceProducts).where(inArray(schema.salonServiceProducts.serviceVariantId, chunk)));
  const own = await sheetsOf([...sold.keys()]);
  // Un tarif par gabarit sans fiche à lui suit celle de sa prestation ; les mouvements restent au nom de ce qui est vendu.
  const lines: typeof own = [];
  for (const variantId of sold.keys()) {
    let sheet = own.filter((l) => l.serviceVariantId === variantId);
    if (sheet.length === 0) {
      const base = await getServiceBase(db, variantId);
      if (base != null) sheet = await sheetsOf([base]);
    }
    lines.push(...sheet.map((l) => ({ ...l, serviceVariantId: variantId })));
  }
  if (lines.length === 0) return;
  const locations = await ensureLocationsForStore(db, sale.storeId);
  for (const line of lines) {
    const out = {
      variantId: line.productVariantId,
      movementType: "adjustment" as const,
      referenceType: CONSUMPTION,
      referenceId: sale.saleId,
      userId: sale.userId,
      includeExpired: true,
      note: `service:${line.serviceVariantId}`,
    };
    let remaining = line.quantity * sold.get(line.serviceVariantId)!;
    for (const locationId of [locations.reserve, locations.surface_vente]) {
      const take = Math.min(remaining, Math.max(0, await balance(db, line.productVariantId, locationId)));
      if (take <= 0) continue;
      await consumeStockFefo(db, { ...out, locationId, quantity: take });
      remaining -= take;
    }
    if (remaining > 1e-9) await consumeStockFefo(db, { ...out, locationId: locations.reserve, quantity: remaining });
  }
}

registerSaleHook(SALON_MODULE_ID, (ctx) => consumeServiceProducts(ctx.db, ctx));
registerRelayedSaleHook(SALON_MODULE_ID, consumeServiceProducts);

// Coût des produits sortis pour les ventes (au coût de leur lot, à défaut au prix d'achat), rattaché à la prestation.
registerSaleCostSource(SALON_MODULE_ID, async (db, saleIds) => {
  const movements = await inChunks(saleIds, (ids) =>
    db
      .select()
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.referenceType, CONSUMPTION), inArray(schema.stockMovements.referenceId, ids))),
  );
  if (movements.length === 0) return [];
  const batchIds = [...new Set(movements.map((m) => m.batchId).filter((id): id is number => id != null))];
  const batches = await inChunks(batchIds, (ids) => db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, ids)));
  const batchCost = new Map(batches.map((b) => [b.id, b.unitCost]));
  const prices = await inChunks([...new Set(movements.map((m) => m.variantId))], (ids) =>
    db
      .select({ variantId: schema.productVariants.id, price: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  const priceOf = new Map(prices.map((p) => [p.variantId, p.price]));
  return movements.map((m) => ({
    saleId: m.referenceId!,
    variantId: Number(m.note!.slice("service:".length)),
    cost: -m.quantityDelta * ((m.batchId != null ? batchCost.get(m.batchId) : undefined) ?? priceOf.get(m.variantId) ?? 0),
  }));
});

// Un produit consommé sans prix de vente (teinture en vrac…) n'encombre pas la grille de vente.
registerIngredientSource(SALON_MODULE_ID, async (db) =>
  (await db.select({ id: schema.salonServiceProducts.productVariantId }).from(schema.salonServiceProducts)).map((r) => r.id),
);

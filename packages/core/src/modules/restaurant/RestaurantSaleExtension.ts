import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { consumeStockFefo, ensureLocationsForStore, recordMovement } from "../../services/StockService";
import { registerIngredientSource, registerRefundExtension, registerSaleCostSource, registerSaleExtension, registerSaleHook, registerStockExemption } from "../../services/saleExtensions";
import { quantitiesByVariant, roundQuantity, type OrderSplit } from "./payment";
import { RESTAURANT_MODULE_ID, getDishVariantIds, ingredientNeeds, planOrderPayment } from "./RestaurantService";

// Un plat avec fiche technique n'a pas de stock : `createSale` ne le contrôle ni ne le décrémente.
// Pour une vente donnée (remboursement) : les plats actuels ET ceux dont des ingrédients sont sortis à cette vente (la fiche
// a pu être retirée depuis), moins tout ce qui est réellement sorti de son propre stock à la vente.
// Matières premières (écartées de la grille de vente sans prix) : les ingrédients des fiches et les préparations.
registerIngredientSource(RESTAURANT_MODULE_ID, async (db) => {
  const items = await db.select({ id: schema.restaurantDishItems.ingredientVariantId }).from(schema.restaurantDishItems);
  const preparations = await db.select({ id: schema.restaurantPreparations.variantId }).from(schema.restaurantPreparations);
  return [...items, ...preparations].map((r) => r.id);
});

registerStockExemption(RESTAURANT_MODULE_ID, async (db, variantIds, saleId) => {
  const dishes = await getDishVariantIds(db, variantIds);
  if (saleId === undefined) return dishes;
  const fromStock = await db
    .select({ variantId: schema.stockMovements.variantId })
    .from(schema.stockMovements)
    .where(and(eq(schema.stockMovements.referenceType, "sale"), eq(schema.stockMovements.referenceId, saleId), eq(schema.stockMovements.movementType, "sale")));
  // Plats dont des ingrédients sont sortis pour cette vente (caisse comprise, où il n'y a pas de commande).
  const cooked = (await consumption(db, saleId)).filter((m) => m.note?.startsWith("dish:")).map((m) => Number(m.note!.slice(5)));
  const sold = new Set(fromStock.map((m) => m.variantId));
  const wanted = new Set(variantIds);
  return [...new Set([...dishes, ...cooked])].filter((id) => wanted.has(id) && !sold.has(id));
}, { givesBack: true });

// Sorties d'ingrédients d'une vente, dans l'ordre où elles ont eu lieu.
const consumption = (db: Database, saleId: number) =>
  db
    .select()
    .from(schema.stockMovements)
    .where(and(eq(schema.stockMovements.referenceType, "restaurant_order"), eq(schema.stockMovements.referenceId, saleId)))
    .orderBy(asc(schema.stockMovements.id));

// Les sorties d'ingrédients sont notées « dish:<variante du plat> » : un remboursement restitue ainsi exactement ce que CE
// plat a sorti (mêmes lots, mêmes emplacements), même si la fiche a changé entre-temps.
const dishTag = (dishVariantId: number) => `dish:${dishVariantId}`;

const balance = async (db: Database, variantId: number, locationId: number) =>
  (
    await db
      .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.variantId, variantId), eq(schema.stockMovements.locationId, locationId)))
      .get()
  )?.total ?? 0;

// Toute vente d'un plat avec fiche (commande par table ou caisse) sort ses ingrédients : réserve d'abord, puis surface de
// vente (FEFO). Un manque ne bloque pas l'encaissement (le client a mangé) : le solde de l'ingrédient devient négatif,
// visible dans le stock.
registerSaleHook(RESTAURANT_MODULE_ID, async (ctx) => {
  const sold = new Map<number, number>();
  for (const i of ctx.items) sold.set(i.variantId, (sold.get(i.variantId) ?? 0) + i.quantity);
  const dishIds = new Set(await getDishVariantIds(ctx.db, [...sold.keys()]));
  if (dishIds.size === 0) return; // vente sans plat : rien à exiger (un appareil relié vend ses boissons)
  assertMasterOnly("operation");
  const locations = await ensureLocationsForStore(ctx.db, ctx.storeId);
  for (const [dishVariantId, portions] of [...sold].filter(([v]) => dishIds.has(v))) {
    const out = { movementType: "adjustment" as const, referenceType: "restaurant_order", referenceId: ctx.saleId, userId: ctx.userId, includeExpired: true, note: dishTag(dishVariantId) };
    for (const [variantId, needed] of await ingredientNeeds(ctx.db, [{ variantId: dishVariantId, quantity: portions }])) {
      let remaining = needed;
      for (const locationId of [locations.reserve, locations.surface_vente]) {
        const take = Math.min(remaining, Math.max(0, await balance(ctx.db, variantId, locationId)));
        if (take <= 0) continue;
        await consumeStockFefo(ctx.db, { ...out, variantId, locationId, quantity: take });
        remaining -= take;
      }
      if (remaining > 1e-9) await consumeStockFefo(ctx.db, { ...out, variantId, locationId: locations.reserve, quantity: remaining });
    }
  }
});

// Coût matière des plats vendus : les ingrédients sortis pour la vente, au coût de leur lot (à défaut, au prix d'achat
// de la fiche de l'ingrédient). Les sorties d'avant l'étiquetage par plat sont réparties entre les plats de la vente.
registerSaleCostSource(RESTAURANT_MODULE_ID, async (db, saleIds) => {
  const movements = await inChunks(saleIds, (ids) =>
    db
      .select()
      .from(schema.stockMovements)
      .where(and(eq(schema.stockMovements.referenceType, "restaurant_order"), inArray(schema.stockMovements.referenceId, ids))),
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

  const costs: { saleId: number; variantId: number; cost: number }[] = [];
  const unlabelled = new Map<number, number>();
  for (const m of movements) {
    const saleId = m.referenceId!;
    const cost = -m.quantityDelta * ((m.batchId != null ? batchCost.get(m.batchId) : undefined) ?? priceOf.get(m.variantId) ?? 0);
    if (m.note?.startsWith("dish:")) costs.push({ saleId, variantId: Number(m.note.slice(5)), cost });
    else unlabelled.set(saleId, (unlabelled.get(saleId) ?? 0) + cost);
  }
  if (unlabelled.size === 0) return costs;

  const sold = await inChunks([...unlabelled.keys()], (ids) => db.select().from(schema.saleItems).where(inArray(schema.saleItems.saleId, ids)));
  const dishes = new Set(await getDishVariantIds(db, [...new Set(sold.map((i) => i.variantId))]));
  for (const [saleId, cost] of unlabelled) {
    const lines = sold.filter((i) => i.saleId === saleId);
    // Fiche retirée depuis : le coût reste dans la marge, réparti sur toute la vente.
    const own = lines.some((i) => dishes.has(i.variantId)) ? lines.filter((i) => dishes.has(i.variantId)) : lines;
    const total = own.reduce((s, i) => s + i.quantity, 0);
    for (const line of own) costs.push({ saleId, variantId: line.variantId, cost: (cost * line.quantity) / total });
  }
  return costs;
});

// Encaissement d'une commande (clé `extensions.restaurant = { orderId, split? }`), DANS la transaction de la vente :
// la commande doit être encore ouverte et la vente correspondre à ce qu'on prend (relus ici : pas de double
// encaissement). Tout pris : la commande est clôturée. Une partie : elle passe dans une commande « payée » à part et le
// reste demeure ouvert. Les ingrédients sortent par le crochet de vente ci-dessus, pour les seules quantités vendues.
registerSaleExtension(RESTAURANT_MODULE_ID, async (ctx) => {
  assertMasterOnly("operation");
  const data = ctx.data as { orderId?: number; split?: OrderSplit } | undefined;
  const orderId = data?.orderId;
  if (!orderId) throw new Error(t("restaurant.errors.orderNotFound"));
  const order = await ctx.db.select().from(schema.restaurantOrders).where(eq(schema.restaurantOrders.id, orderId)).get();
  if (!order) throw new Error(t("restaurant.errors.orderNotFound"));
  if (order.status !== "open") throw new Error(t("restaurant.errors.orderClosed"));
  if (order.storeId !== ctx.storeId) throw new Error(t("restaurant.errors.orderNotFound"));

  const plan = await planOrderPayment(ctx.db, orderId, data.split);
  const expected = quantitiesByVariant(plan.portions);
  const sold = quantitiesByVariant(ctx.items.map((i) => ({ lineId: 0, variantId: i.variantId, quantity: i.quantity })));
  if (expected.size !== sold.size || [...expected].some(([v, q]) => sold.get(v) !== q)) throw new Error(t("restaurant.errors.saleMismatch"));

  const closed = { status: "paid", saleId: ctx.saleId, closedAt: new Date().toISOString() } as const;
  if (plan.everything) {
    await ctx.db.update(schema.restaurantOrders).set({ ...closed, sharesLeft: null }).where(eq(schema.restaurantOrders.id, orderId));
    return;
  }
  const part = await ctx.db
    .insert(schema.restaurantOrders)
    .values({ ...closed, storeId: order.storeId, tableLabel: order.tableLabel, createdBy: ctx.userId })
    .returning()
    .get();
  for (const portion of plan.portions) {
    const line = (await ctx.db.select().from(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.id, portion.lineId)).get())!;
    const rest = roundQuantity(line.quantity - portion.quantity);
    if (rest <= 0) {
      await ctx.db.update(schema.restaurantOrderLines).set({ orderId: part.id }).where(eq(schema.restaurantOrderLines.id, line.id));
    } else {
      await ctx.db.update(schema.restaurantOrderLines).set({ quantity: rest }).where(eq(schema.restaurantOrderLines.id, line.id));
      await ctx.db.insert(schema.restaurantOrderLines).values({ orderId: part.id, variantId: line.variantId, quantity: portion.quantity, note: line.note, sentAt: line.sentAt });
    }
  }
  const sharesLeft = data.split?.kind === "equal" ? data.split.parts - 1 : null;
  await ctx.db.update(schema.restaurantOrders).set({ sharesLeft }).where(eq(schema.restaurantOrders.id, orderId));
});

// Remboursement d'un plat : servi = consommé, les ingrédients ne reviennent PAS, sauf si la remise en stock est demandée
// (`restock`). Ils retournent alors dans les lots d'où ils sont sortis (donc à leur coût), au prorata des portions, dans la
// transaction du remboursement. Le plat lui-même ne reçoit aucun mouvement.
registerRefundExtension(RESTAURANT_MODULE_ID, async (ctx) => {
  const restocked = new Map<number, number>();
  for (const l of ctx.lines) if (l.restock) restocked.set(l.variantId, (restocked.get(l.variantId) ?? 0) + l.quantity);
  if (restocked.size === 0) return;

  const consumed = await consumption(ctx.db, ctx.saleId);
  if (consumed.length === 0) return;

  for (const [dishVariantId, portions] of restocked) {
    const own = consumed.filter((m) => m.note === dishTag(dishVariantId));
    if (own.length === 0) {
      // Vente encaissée avant l'étiquetage par plat : impossible de savoir quoi rendre, on refuse plutôt que d'ignorer.
      const isDish = (await getDishVariantIds(ctx.db, [dishVariantId])).length > 0;
      if (isDish && consumed.some((m) => m.note == null)) throw new Error(t("restaurant.errors.restockUnavailable"));
      continue;
    }
    const soldRows = await ctx.db
      .select({ quantity: schema.saleItems.quantity })
      .from(schema.saleItems)
      .where(and(eq(schema.saleItems.saleId, ctx.saleId), eq(schema.saleItems.variantId, dishVariantId)));
    const priorRows = await ctx.db
      .select({ quantity: schema.refundItems.quantity })
      .from(schema.refundItems)
      .innerJoin(schema.saleItems, eq(schema.saleItems.id, schema.refundItems.saleItemId))
      .where(and(eq(schema.saleItems.saleId, ctx.saleId), eq(schema.saleItems.variantId, dishVariantId), eq(schema.refundItems.restocked, true), ne(schema.refundItems.refundId, ctx.refundId)));
    const sold = soldRows.reduce((s, r) => s + r.quantity, 0);
    const prior = priorRows.reduce((s, r) => s + r.quantity, 0);

    for (const ingredientId of new Set(own.map((m) => m.variantId))) {
      const movements = own.filter((m) => m.variantId === ingredientId);
      const total = movements.reduce((s, m) => s - m.quantityDelta, 0);
      // Tranche [from, to] de ce qui est sorti : la suite de ce que les remboursements précédents ont déjà rendu.
      const from = (total * prior) / sold;
      const to = (total * (prior + portions)) / sold;
      let start = 0;
      for (const m of movements) {
        const end = start - m.quantityDelta;
        const back = Math.min(to, end) - Math.max(from, start);
        start = end;
        if (back <= 1e-9) continue;
        await recordMovement(ctx.db, {
          variantId: ingredientId,
          locationId: m.locationId,
          quantityDelta: back,
          movementType: "return",
          referenceType: "refund",
          referenceId: ctx.refundId,
          batchId: m.batchId ?? undefined,
          userId: ctx.userId,
          note: dishTag(dishVariantId),
        });
      }
    }
  }
});

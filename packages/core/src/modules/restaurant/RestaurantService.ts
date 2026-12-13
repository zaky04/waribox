import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { getCurrency, t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { createSale, type PaymentMethod } from "../../services/SalesService";
import { ensureLocationsForStore } from "../../services/StockService";
import { computeRecipeCost } from "../bakery/BakeryService";
import { tableKey } from "./floor";
import { planPayment, quantitiesByVariant, type OrderSplit, type PayableLine, type PaymentPlan } from "./payment";

// Module « Restaurant / maquis » — fiches techniques des plats et commandes par table.
//
// - Un plat = une variante de produit ordinaire + sa FICHE TECHNIQUE (ingrédients pour UNE portion). Le calcul de coût
//   est celui des recettes de la boulangerie (`computeRecipeCost`, rendement = 1 portion).
// - Un plat avec fiche n'a PAS de stock propre (il se prépare à la commande) : voir `registerStockExemption`. À
//   l'encaissement, ses ingrédients sortent du stock (extension de vente, même transaction que la vente).
// - Une SOUS-FICHE (« préparation » : sauce, pâte…) a un rendement : ses ingrédients valent pour N unités. Elle sert
//   d'ingrédient à des plats ou à d'autres préparations, et se développe jusqu'aux matières premières (coût, sorties).
// - Une boisson ou tout produit sans fiche se vend comme d'habitude, depuis son stock.
// - Une commande est ouverte par table, envoyée en cuisine (ticket) en une ou plusieurs fois, puis encaissée par
//   `createSale` (`payOrder`). Écritures réservées au Maître (non répliquées).
// - `payOrder` appelle `createSale`, qui ouvre sa propre transaction (non réentrante) : ne pas l'appeler depuis une autre.

export const RESTAURANT_MODULE_ID = "restaurant";

// ---------------------------------------------------------------------------
// Fiches techniques
// ---------------------------------------------------------------------------

export interface DishSheetInput {
  dishVariantId: number;
  /** Quantités pour UNE portion (ou pour `preparationYield` unités), dans l'unité du produit ingrédient. */
  items: { ingredientVariantId: number; quantity: number }[];
  /** Sous-fiche : nombre d'unités de cette préparation que donnent les quantités ci-dessus (absent = plat). */
  preparationYield?: number | null;
  userId?: number;
}

export async function setDishSheet(db: Database, input: DishSheetInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  if (input.items.length === 0) throw new Error(t("restaurant.errors.itemsRequired"));
  const seen = new Set<number>();
  for (const item of input.items) {
    if (!(Number.isFinite(item.quantity) && item.quantity > 0)) throw new Error(t("restaurant.errors.quantityInvalid"));
    if (item.ingredientVariantId === input.dishVariantId) throw new Error(t("restaurant.errors.selfIngredient"));
    if (seen.has(item.ingredientVariantId)) throw new Error(t("restaurant.errors.duplicateIngredient"));
    seen.add(item.ingredientVariantId);
  }
  const preparationYield = input.preparationYield ?? null;
  if (preparationYield != null && !(Number.isFinite(preparationYield) && preparationYield > 0)) throw new Error(t("restaurant.errors.yieldInvalid"));
  const ids = [input.dishVariantId, ...seen];
  const found = await db.select({ id: schema.productVariants.id }).from(schema.productVariants).where(inArray(schema.productVariants.id, ids));
  if (found.length !== ids.length) throw new Error(t("restaurant.errors.productNotFound"));

  return withTransaction(async () => {
    const sheets = await loadSheets(db);
    // Un plat n'entre pas dans une autre fiche (seule une préparation, qui a un rendement, le peut).
    for (const id of seen) if (sheets.items.has(id) && !sheets.yields.has(id)) throw new Error(t("restaurant.errors.ingredientIsDish"));
    // Et un produit déjà utilisé comme ingrédient ne devient pas un plat (il n'aurait plus de stock vendable).
    const used = [...sheets.items].some(([dish, items]) => dish !== input.dishVariantId && items.some((i) => i.ingredientVariantId === input.dishVariantId));
    if (used && preparationYield == null) throw new Error(t("restaurant.errors.dishIsIngredient"));
    // Pas de boucle : une préparation ne peut pas dépendre d'elle-même, directement ou par ses sous-fiches.
    const visited = new Set<number>();
    const reaches = (variantId: number): boolean => {
      if (variantId === input.dishVariantId) return true;
      if (visited.has(variantId)) return false;
      visited.add(variantId);
      return (sheets.items.get(variantId) ?? []).some((i) => reaches(i.ingredientVariantId));
    };
    if ([...seen].some(reaches)) throw new Error(t("restaurant.errors.cycle"));

    await db.delete(schema.restaurantDishItems).where(eq(schema.restaurantDishItems.dishVariantId, input.dishVariantId));
    await db.delete(schema.restaurantPreparations).where(eq(schema.restaurantPreparations.variantId, input.dishVariantId));
    for (const item of input.items) {
      await db.insert(schema.restaurantDishItems).values({ dishVariantId: input.dishVariantId, ingredientVariantId: item.ingredientVariantId, quantity: item.quantity });
    }
    if (preparationYield != null) await db.insert(schema.restaurantPreparations).values({ variantId: input.dishVariantId, yieldQuantity: preparationYield });
    await logAction(db, { userId: input.userId, action: "set_restaurant_dish_sheet", entity: "product_variant", entityId: input.dishVariantId, metadata: { items: input.items.length, preparationYield } });
  });
}

interface Sheets {
  /** Variante ayant une fiche (plat ou préparation) → ses lignes. */
  items: Map<number, { ingredientVariantId: number; quantity: number }[]>;
  /** Préparations seulement : unités obtenues. */
  yields: Map<number, number>;
}

async function loadSheets(db: Database): Promise<Sheets> {
  const rows = await db.select().from(schema.restaurantDishItems).orderBy(asc(schema.restaurantDishItems.id));
  const preparations = await db.select().from(schema.restaurantPreparations);
  const items: Sheets["items"] = new Map();
  for (const r of rows) items.set(r.dishVariantId, [...(items.get(r.dishVariantId) ?? []), r]);
  return { items, yields: new Map(preparations.map((p) => [p.variantId, p.yieldQuantity] as const)) };
}

/** Profondeur maximale de sous-fiches (les boucles sont refusées à la saisie ; garde-fou). */
const MAX_DEPTH = 8;

export async function removeDishSheet(db: Database, dishVariantId: number, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await withTransaction(async () => {
    const used = await db.select({ id: schema.restaurantDishItems.id }).from(schema.restaurantDishItems).where(eq(schema.restaurantDishItems.ingredientVariantId, dishVariantId)).get();
    const preparation = await db.select().from(schema.restaurantPreparations).where(eq(schema.restaurantPreparations.variantId, dishVariantId)).get();
    // Retirer la fiche d'une préparation utilisée en ferait un ingrédient sans stock : les plats ne sortiraient plus rien.
    if (preparation && used) throw new Error(t("restaurant.errors.preparationUsed"));
    await db.delete(schema.restaurantDishItems).where(eq(schema.restaurantDishItems.dishVariantId, dishVariantId));
    await db.delete(schema.restaurantPreparations).where(eq(schema.restaurantPreparations.variantId, dishVariantId));
    await logAction(db, { userId, action: "remove_restaurant_dish_sheet", entity: "product_variant", entityId: dishVariantId });
  });
}

export interface DishView {
  dishVariantId: number;
  name: string;
  unit: string;
  /** Sous-fiche : unités obtenues (null = plat, fiche d'une portion). */
  preparationYield: number | null;
  salePrice: number;
  ingredients: { ingredientVariantId: number; name: string; unit: string; quantity: number; unitCost: number; isPreparation: boolean }[];
  /** Coût d'une portion, ou d'une unité de la préparation. */
  costPerPortion: number;
  marginPerPortion: number;
  marginPercent: number;
}

/** Plats et préparations avec fiche, leur coût de revient estimé (prix d'achat courant des ingrédients) et leur marge. */
export async function listDishes(db: Database): Promise<DishView[]> {
  const sheets = await loadSheets(db);
  if (sheets.items.size === 0) return [];
  const variantRows = await db
    .select({
      variantId: schema.productVariants.id,
      name: schema.products.name,
      unit: schema.products.unit,
      purchasePrice: schema.products.purchasePrice,
      salePrice: schema.products.salePrice,
      priceOverride: schema.productVariants.priceOverride,
    })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId));
  const byId = new Map(variantRows.map((v) => [v.variantId, v] as const));
  // Coût d'une unité : prix d'achat, ou — pour une préparation — coût de sa sous-fiche rapporté à son rendement, sans
  // arrondi intermédiaire (un coût au gramme arrondi à la devise fausserait tout).
  const unitCostOf = (variantId: number, depth = 0): number => {
    const yieldQuantity = sheets.yields.get(variantId);
    if (yieldQuantity == null || depth > MAX_DEPTH) return byId.get(variantId)?.purchasePrice ?? 0;
    return (sheets.items.get(variantId) ?? []).reduce((n, i) => n + i.quantity * unitCostOf(i.ingredientVariantId, depth + 1), 0) / yieldQuantity;
  };
  return [...sheets.items]
    .map(([id, items]) => {
      const dish = byId.get(id);
      const preparationYield = sheets.yields.get(id) ?? null;
      const ingredients = items.map((i) => {
        const v = byId.get(i.ingredientVariantId);
        return { ingredientVariantId: i.ingredientVariantId, name: v?.name ?? `#${i.ingredientVariantId}`, unit: v?.unit ?? "unite", quantity: i.quantity, unitCost: unitCostOf(i.ingredientVariantId), isPreparation: sheets.yields.has(i.ingredientVariantId) };
      });
      const salePrice = dish ? (dish.priceOverride ?? dish.salePrice) : 0;
      const cost = computeRecipeCost(ingredients, preparationYield ?? 1, salePrice);
      return { dishVariantId: id, name: dish?.name ?? `#${id}`, unit: dish?.unit ?? "unite", preparationYield, salePrice, ingredients, costPerPortion: cost.costPerUnit, marginPerPortion: cost.marginPerUnit, marginPercent: cost.marginPercent };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Variantes qui sont des plats (avec fiche) parmi `variantIds`. */
export async function getDishVariantIds(db: Database, variantIds: number[]): Promise<number[]> {
  if (variantIds.length === 0) return [];
  // Table lue en entier puis filtrée : `variantIds` peut être tout le catalogue (alertes de stock bas).
  const wanted = new Set(variantIds);
  const rows = await db.select({ id: schema.restaurantDishItems.dishVariantId }).from(schema.restaurantDishItems);
  return [...new Set(rows.map((r) => r.id))].filter((id) => wanted.has(id));
}

// ---------------------------------------------------------------------------
// Commandes par table
// ---------------------------------------------------------------------------

export interface OrderLineView {
  id: number;
  variantId: number;
  name: string;
  quantity: number;
  unitPrice: number;
  total: number;
  note: string | null;
  sent: boolean;
}

export interface OrderView {
  id: number;
  storeId: number;
  tableLabel: string;
  status: string;
  saleId: number | null;
  createdAt: string;
  lines: OrderLineView[];
  total: number;
  /** Addition en parts égales : parts encore à encaisser (null = pas de partage en cours). */
  sharesLeft: number | null;
}

export const getOrderRow = async (db: Database, orderId: number) => {
  const order = await db.select().from(schema.restaurantOrders).where(eq(schema.restaurantOrders.id, orderId)).get();
  if (!order) throw new Error(t("restaurant.errors.orderNotFound"));
  return order;
};

export const assertOpen = (order: { status: string }) => {
  if (order.status !== "open") throw new Error(t("restaurant.errors.orderClosed"));
};

export async function priceOf(db: Database, variantIds: number[]) {
  if (variantIds.length === 0) return new Map<number, { name: string; unitPrice: number; taxRate: number }>();
  const rows = await db
    .select({ id: schema.productVariants.id, name: schema.products.name, salePrice: schema.products.salePrice, override: schema.productVariants.priceOverride, taxRate: schema.products.taxRate })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, variantIds));
  return new Map(rows.map((r) => [r.id, { name: r.name, unitPrice: r.override ?? r.salePrice, taxRate: r.taxRate ?? 0 }] as const));
}

export async function getOrder(db: Database, orderId: number): Promise<OrderView> {
  const order = await getOrderRow(db, orderId);
  const lines = await db.select().from(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.orderId, orderId)).orderBy(asc(schema.restaurantOrderLines.id));
  const prices = await priceOf(db, [...new Set(lines.map((l) => l.variantId))]);
  const views = lines.map((l) => {
    const p = prices.get(l.variantId);
    const unitPrice = p?.unitPrice ?? 0;
    return { id: l.id, variantId: l.variantId, name: p?.name ?? `#${l.variantId}`, quantity: l.quantity, unitPrice, total: roundMoney(l.quantity * unitPrice), note: l.note, sent: l.sentAt != null };
  });
  return { id: order.id, storeId: order.storeId, tableLabel: order.tableLabel, status: order.status, saleId: order.saleId, createdAt: order.createdAt, lines: views, total: roundMoney(views.reduce((s, l) => s + l.total, 0)), sharesLeft: order.sharesLeft };
}

export async function listOpenOrders(db: Database, storeId: number): Promise<OrderView[]> {
  const rows = await db
    .select({ id: schema.restaurantOrders.id })
    .from(schema.restaurantOrders)
    .where(and(eq(schema.restaurantOrders.storeId, storeId), eq(schema.restaurantOrders.status, "open")))
    .orderBy(asc(schema.restaurantOrders.id));
  return Promise.all(rows.map((r) => getOrder(db, r.id)));
}

/** Le nom d'une table définie fait foi sur sa saisie libre (« terrasse 1 » rejoint « Terrasse 1 »). */
export async function canonicalTableLabel(db: Database, storeId: number, label: string) {
  const tables = await db.select({ name: schema.restaurantTables.name }).from(schema.restaurantTables).where(eq(schema.restaurantTables.storeId, storeId));
  return tables.find((x) => tableKey(x.name) === tableKey(label))?.name ?? label.trim();
}

/** Une seule commande ouverte par table (à relire dans la transaction qui écrit). */
export async function assertTableFree(db: Database, storeId: number, label: string) {
  const open = await db
    .select({ label: schema.restaurantOrders.tableLabel })
    .from(schema.restaurantOrders)
    .where(and(eq(schema.restaurantOrders.storeId, storeId), eq(schema.restaurantOrders.status, "open")));
  if (open.some((o) => tableKey(o.label) === tableKey(label))) throw new Error(t("restaurant.errors.tableBusy", { table: label }));
}

export async function openOrder(db: Database, input: { storeId: number; tableLabel: string; userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!input.tableLabel.trim()) throw new Error(t("restaurant.errors.tableRequired"));
  return withTransaction(async () => {
    const label = await canonicalTableLabel(db, input.storeId, input.tableLabel);
    await assertTableFree(db, input.storeId, label);
    return db.insert(schema.restaurantOrders).values({ storeId: input.storeId, tableLabel: label, createdBy: input.userId }).returning().get();
  });
}

export async function addOrderLine(db: Database, input: { orderId: number; variantId: number; quantity: number; note?: string }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!(Number.isFinite(input.quantity) && input.quantity > 0)) throw new Error(t("restaurant.errors.quantityInvalid"));
  return withTransaction(async () => {
    assertOpen(await getOrderRow(db, input.orderId));
    if ((await priceOf(db, [input.variantId])).size === 0) throw new Error(t("restaurant.errors.productNotFound"));
    const note = input.note?.trim() || null;
    // Même plat, même remarque, pas encore parti en cuisine : on additionne plutôt que d'ajouter une ligne.
    const same = (await db.select().from(schema.restaurantOrderLines).where(and(eq(schema.restaurantOrderLines.orderId, input.orderId), eq(schema.restaurantOrderLines.variantId, input.variantId), isNull(schema.restaurantOrderLines.sentAt)))).find((l) => (l.note ?? null) === note);
    if (same) {
      return db.update(schema.restaurantOrderLines).set({ quantity: same.quantity + input.quantity }).where(eq(schema.restaurantOrderLines.id, same.id)).returning().get();
    }
    return db.insert(schema.restaurantOrderLines).values({ orderId: input.orderId, variantId: input.variantId, quantity: input.quantity, note }).returning().get();
  });
}

/** Retire une ligne qui n'est pas encore partie en cuisine. */
export async function removeOrderLine(db: Database, lineId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  return withTransaction(async () => {
    const line = await db.select().from(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.id, lineId)).get();
    if (!line) throw new Error(t("restaurant.errors.lineNotFound"));
    assertOpen(await getOrderRow(db, line.orderId));
    if (line.sentAt) throw new Error(t("restaurant.errors.lineSent"));
    await db.delete(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.id, lineId));
  });
}

export interface KitchenTicket {
  orderId: number;
  tableLabel: string;
  at: string;
  lines: { name: string; quantity: number; note: string | null }[];
}

/** Envoie en cuisine les lignes pas encore parties ; renvoie le ticket cuisine (uniquement ces lignes). */
export async function sendToKitchen(db: Database, orderId: number, userId: number | undefined, actingPermissions: PermissionSet): Promise<KitchenTicket> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  return withTransaction(async () => {
    const order = await getOrderRow(db, orderId);
    assertOpen(order);
    const pending = await db.select().from(schema.restaurantOrderLines).where(and(eq(schema.restaurantOrderLines.orderId, orderId), isNull(schema.restaurantOrderLines.sentAt))).orderBy(asc(schema.restaurantOrderLines.id));
    if (pending.length === 0) throw new Error(t("restaurant.errors.nothingToSend"));
    const at = new Date().toISOString();
    await db.update(schema.restaurantOrderLines).set({ sentAt: at }).where(inArray(schema.restaurantOrderLines.id, pending.map((l) => l.id)));
    const prices = await priceOf(db, [...new Set(pending.map((l) => l.variantId))]);
    await logAction(db, { userId, action: "send_restaurant_order_to_kitchen", entity: "restaurant_order", entityId: orderId, metadata: { lines: pending.length } });
    return { orderId, tableLabel: order.tableLabel, at, lines: pending.map((l) => ({ name: prices.get(l.variantId)?.name ?? `#${l.variantId}`, quantity: l.quantity, note: l.note })) };
  });
}

export async function cancelOrder(db: Database, orderId: number, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    assertOpen(await getOrderRow(db, orderId));
    await db.update(schema.restaurantOrders).set({ status: "cancelled", closedAt: new Date().toISOString() }).where(eq(schema.restaurantOrders.id, orderId));
    await logAction(db, { userId, action: "cancel_restaurant_order", entity: "restaurant_order", entityId: orderId });
  });
}

export interface PayOrderInput {
  orderId: number;
  userId: number;
  paymentMethod: PaymentMethod;
  amountPaid?: number;
  customerId?: number | null;
  /** Remise en montant, comme à la caisse (pas sur une addition partagée). */
  discount?: number;
  /** N'encaisser qu'une partie : des plats choisis, ou une part égale. */
  split?: OrderSplit;
}

/** Ce que prendrait cet encaissement, aux prix du moment (relu aussi dans la transaction de la vente). */
export async function planOrderPayment(db: Database, orderId: number, split: OrderSplit | undefined): Promise<PaymentPlan> {
  const rows = await db.select().from(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.orderId, orderId)).orderBy(asc(schema.restaurantOrderLines.id));
  const prices = await priceOf(db, [...new Set(rows.map((l) => l.variantId))]);
  const lines: PayableLine[] = rows.map((l) => ({ id: l.id, variantId: l.variantId, quantity: l.quantity, unitPrice: prices.get(l.variantId)?.unitPrice ?? 0, sent: l.sentAt != null }));
  const plan = planPayment(lines, split, getCurrency().decimals);
  if (typeof plan === "string") throw new Error(t(`restaurant.errors.${plan}`));
  return plan;
}

/**
 * Encaisse la commande : une vente ordinaire (`createSale`) dont l'extension « restaurant » sort les ingrédients des
 * plats et clôt la commande (ou en retire la part payée), dans la même transaction. Ne s'appelle pas depuis une autre
 * transaction.
 */
export async function payOrder(db: Database, input: PayOrderInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const order = await getOrderRow(db, input.orderId);
  assertOpen(order);
  const plan = await planOrderPayment(db, order.id, input.split);
  if (!plan.everything && input.discount) throw new Error(t("restaurant.errors.discountOnSplit"));
  // Une ligne par variante dans la vente (les remarques ne concernent que la cuisine).
  const qty = quantitiesByVariant(plan.portions);
  const prices = await priceOf(db, [...qty.keys()]);
  const locations = await ensureLocationsForStore(db, order.storeId);
  return createSale(
    db,
    {
      userId: input.userId,
      customerId: input.customerId ?? null,
      saleMode: "pos",
      items: [...qty].map(([variantId, quantity]) => ({ variantId, quantity, unitPrice: prices.get(variantId)?.unitPrice ?? 0, taxRate: prices.get(variantId)?.taxRate ?? 0 })),
      discount: input.discount,
      paymentMethod: input.paymentMethod,
      amountPaid: input.amountPaid,
      surfaceLocationId: locations.surface_vente,
      storeId: order.storeId,
      extensions: { [RESTAURANT_MODULE_ID]: { orderId: order.id, split: input.split } },
    },
    actingPermissions,
  );
}

/**
 * Matières premières à sortir pour des quantités vendues : somme par ingrédient, sous-fiches développées (une préparation
 * ne sort jamais elle-même du stock).
 */
export async function ingredientNeeds(db: Database, dishes: { variantId: number; quantity: number }[]): Promise<Map<number, number>> {
  const sheets = await loadSheets(db);
  const needs = new Map<number, number>();
  // `quantity` : portions d'un plat, ou unités d'une préparation.
  const expand = (variantId: number, quantity: number, depth: number) => {
    const factor = quantity / (sheets.yields.get(variantId) ?? 1);
    for (const item of sheets.items.get(variantId) ?? []) {
      const needed = item.quantity * factor;
      if (sheets.yields.has(item.ingredientVariantId) && depth < MAX_DEPTH) expand(item.ingredientVariantId, needed, depth + 1);
      else needs.set(item.ingredientVariantId, (needs.get(item.ingredientVariantId) ?? 0) + needed);
    }
  };
  for (const d of dishes) expand(d.variantId, d.quantity, 0);
  return needs;
}

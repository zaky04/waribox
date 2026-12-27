import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { getCurrency, t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { hasPermission, requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { listUsers } from "../../auth/AuthService";
import { ApprovalDeniedError, loadApprover, verifyApprovalInput, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { createSale, type PaymentMethod } from "../../services/SalesService";
import { ensureLocationsForStore } from "../../services/StockService";
import { computeRecipeCost } from "../bakery/BakeryService";
import { tableKey } from "./floor";
import { consumeIngredient, getIngredientStock } from "./ingredientStock";
import { planPayment, quantitiesByVariant, roundQuantity, type OrderSplit, type PayableLine, type PaymentPlan } from "./payment";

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

/** Il faut un responsable (droit `approve_actions`) : l'écran demande alors son code. */
export class ManagerRequiredError extends Error {
  constructor() {
    super(t("restaurant.errors.managerRequired"));
    this.name = "ManagerRequiredError";
  }
}

// ---------------------------------------------------------------------------
// Fiches techniques
// ---------------------------------------------------------------------------

export interface DishSheetInput {
  dishVariantId: number;
  /** Quantités pour UNE portion (ou pour `preparationYield` unités), dans l'unité du produit ingrédient. */
  items: { ingredientVariantId: number; quantity: number }[];
  /** Sous-fiche : nombre d'unités de cette préparation que donnent les quantités ci-dessus (absent = plat). */
  preparationYield?: number | null;
  /** Menu (formule) : la fiche peut contenir des plats et des boissons, en plus des ingrédients. */
  isMenu?: boolean;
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
  const isMenu = input.isMenu === true;
  if (isMenu && preparationYield != null) throw new Error(t("restaurant.errors.menuNotPreparation"));
  const ids = [input.dishVariantId, ...seen];
  const found = await db.select({ id: schema.productVariants.id }).from(schema.productVariants).where(inArray(schema.productVariants.id, ids));
  if (found.length !== ids.length) throw new Error(t("restaurant.errors.productNotFound"));

  return withTransaction(async () => {
    const sheets = await loadSheets(db);
    // Un plat n'entre pas dans une autre fiche, sauf dans un menu (une préparation, qui a un rendement, entre partout).
    // Un menu n'entre nulle part.
    for (const id of seen) {
      if (sheets.menus.has(id)) throw new Error(t("restaurant.errors.ingredientIsMenu"));
      if (!isMenu && sheets.items.has(id) && !sheets.yields.has(id)) throw new Error(t("restaurant.errors.ingredientIsDish"));
    }
    // Et un produit déjà utilisé comme ingrédient d'un plat ne devient pas un plat (il n'aurait plus de stock vendable).
    const parents = [...sheets.items].filter(([dish, items]) => dish !== input.dishVariantId && items.some((i) => i.ingredientVariantId === input.dishVariantId)).map(([dish]) => dish);
    if (preparationYield == null && parents.some((p) => !sheets.menus.has(p))) throw new Error(t("restaurant.errors.dishIsIngredient"));
    if (isMenu && parents.length > 0) throw new Error(t("restaurant.errors.ingredientIsMenu"));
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
    await db.delete(schema.restaurantMenus).where(eq(schema.restaurantMenus.variantId, input.dishVariantId));
    if (isMenu) await db.insert(schema.restaurantMenus).values({ variantId: input.dishVariantId });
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
  menus: Set<number>;
}

async function loadSheets(db: Database): Promise<Sheets> {
  const rows = await db.select().from(schema.restaurantDishItems).orderBy(asc(schema.restaurantDishItems.id));
  const preparations = await db.select().from(schema.restaurantPreparations);
  const items: Sheets["items"] = new Map();
  for (const r of rows) items.set(r.dishVariantId, [...(items.get(r.dishVariantId) ?? []), r]);
  const menus = await db.select().from(schema.restaurantMenus);
  return { items, yields: new Map(preparations.map((p) => [p.variantId, p.yieldQuantity] as const)), menus: new Set(menus.map((m) => m.variantId)) };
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
    // De même pour un plat compris dans un menu.
    if (used && (await db.select().from(schema.restaurantDishItems).where(eq(schema.restaurantDishItems.dishVariantId, dishVariantId)).get())) throw new Error(t("restaurant.errors.dishInMenu"));
    await db.delete(schema.restaurantMenus).where(eq(schema.restaurantMenus.variantId, dishVariantId));
    await db.delete(schema.restaurantDishOptions).where(eq(schema.restaurantDishOptions.dishVariantId, dishVariantId));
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
  isMenu: boolean;
  /** Accompagnements proposés avec ce plat (variantes du catalogue). */
  options: number[];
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
    // Une préparation (ou, dans un menu, un plat) coûte ce que coûte sa fiche.
    const yieldQuantity = sheets.yields.get(variantId) ?? 1;
    if (!sheets.items.has(variantId) || depth > MAX_DEPTH) return byId.get(variantId)?.purchasePrice ?? 0;
    return (sheets.items.get(variantId) ?? []).reduce((n, i) => n + i.quantity * unitCostOf(i.ingredientVariantId, depth + 1), 0) / yieldQuantity;
  };
  const options = await db.select().from(schema.restaurantDishOptions).orderBy(asc(schema.restaurantDishOptions.id));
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
      return { dishVariantId: id, name: dish?.name ?? `#${id}`, unit: dish?.unit ?? "unite", preparationYield, isMenu: sheets.menus.has(id), options: options.filter((o) => o.dishVariantId === id).map((o) => o.optionVariantId), salePrice, ingredients, costPerPortion: cost.costPerUnit, marginPerPortion: cost.marginPerUnit, marginPercent: cost.marginPercent };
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

/** Accompagnements proposés avec un plat : des articles du catalogue, vendus à leur propre prix (0 = offert). */
export async function setDishOptions(db: Database, input: { dishVariantId: number; optionVariantIds: number[]; userId?: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const optionIds = [...new Set(input.optionVariantIds)];
  if (optionIds.includes(input.dishVariantId)) throw new Error(t("restaurant.errors.selfIngredient"));
  if (optionIds.length > 0 && (await priceOf(db, optionIds)).size !== optionIds.length) throw new Error(t("restaurant.errors.productNotFound"));
  await withTransaction(async () => {
    if ((await getDishVariantIds(db, [input.dishVariantId])).length === 0) throw new Error(t("restaurant.errors.productNotFound"));
    await db.delete(schema.restaurantDishOptions).where(eq(schema.restaurantDishOptions.dishVariantId, input.dishVariantId));
    for (const optionVariantId of optionIds) await db.insert(schema.restaurantDishOptions).values({ dishVariantId: input.dishVariantId, optionVariantId });
    await logAction(db, { userId: input.userId, action: "set_restaurant_dish_options", entity: "product_variant", entityId: input.dishVariantId, metadata: { count: optionIds.length } });
  });
}

/** Variante → accompagnements proposés. */
export async function listDishOptions(db: Database): Promise<Map<number, number[]>> {
  const rows = await db.select().from(schema.restaurantDishOptions).orderBy(asc(schema.restaurantDishOptions.id));
  const result = new Map<number, number[]>();
  for (const r of rows) result.set(r.dishVariantId, [...(result.get(r.dishVariantId) ?? []), r.optionVariantId]);
  return result;
}

// ---------------------------------------------------------------------------
// Disponibilité du jour
// ---------------------------------------------------------------------------

export async function listUnavailable(db: Database, storeId: number): Promise<number[]> {
  const rows = await db.select().from(schema.restaurantUnavailable).where(eq(schema.restaurantUnavailable.storeId, storeId));
  return rows.map((r) => r.variantId);
}

/** Signale un plat ou une boisson indisponible (ou de nouveau disponible) : il ne s'ajoute plus aux commandes. */
export async function setUnavailable(db: Database, input: { storeId: number; variantId: number; unavailable: boolean; userId?: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    if ((await priceOf(db, [input.variantId])).size === 0) throw new Error(t("restaurant.errors.productNotFound"));
    await db.delete(schema.restaurantUnavailable).where(and(eq(schema.restaurantUnavailable.storeId, input.storeId), eq(schema.restaurantUnavailable.variantId, input.variantId)));
    if (input.unavailable) await db.insert(schema.restaurantUnavailable).values({ storeId: input.storeId, variantId: input.variantId, markedBy: input.userId });
    await logAction(db, { userId: input.userId, action: input.unavailable ? "restaurant_dish_unavailable" : "restaurant_dish_available", entity: "product_variant", entityId: input.variantId, metadata: { variantId: input.variantId } });
  });
}

export interface IngredientWarning {
  variantId: number;
  name: string;
  unit: string;
  /** Quantité qui devra être prise dans un lot périmé. */
  expired: number;
  /** Quantité qui manque au stock. */
  missing: number;
}

/** Ce qui, pour préparer ces quantités, ne se trouve pas en stock frais (information : rien n'est bloqué). */
export async function checkIngredients(db: Database, storeId: number, dishes: { variantId: number; quantity: number }[]): Promise<IngredientWarning[]> {
  const needs = await ingredientNeeds(db, dishes);
  if (needs.size === 0) return [];
  const locations = await ensureLocationsForStore(db, storeId);
  const warnings: IngredientWarning[] = [];
  for (const [variantId, needed] of needs) {
    const stock = await getIngredientStock(db, variantId, [locations.reserve, locations.surface_vente]);
    const short = needed - stock.reduce((n, s) => n + s.fresh, 0);
    if (short <= 1e-9) continue;
    const expired = Math.min(short, stock.reduce((n, s) => n + s.expired, 0));
    const info = await variantInfo(db, variantId);
    warnings.push({ variantId, name: info.name, unit: info.unit, expired, missing: Math.max(0, short - expired) });
  }
  return warnings;
}

/** Plats dont une portion ne peut plus être préparée avec du stock frais. */
export async function listShortDishes(db: Database, storeId: number): Promise<number[]> {
  const sheets = await loadSheets(db);
  if (sheets.items.size === 0) return [];
  const locations = await ensureLocationsForStore(db, storeId);
  const fresh = new Map<number, number>(); // chaque ingrédient n'est lu qu'une fois
  const short: number[] = [];
  for (const id of sheets.items.keys()) {
    if (sheets.yields.has(id)) continue;
    for (const [variantId, needed] of expandNeeds(sheets, [{ variantId: id, quantity: 1 }])) {
      if (!fresh.has(variantId)) fresh.set(variantId, (await getIngredientStock(db, variantId, [locations.reserve, locations.surface_vente])).reduce((n, s) => n + s.fresh, 0));
      if (needed - fresh.get(variantId)! > 1e-9) {
        short.push(id);
        break;
      }
    }
  }
  return short;
}

async function variantInfo(db: Database, variantId: number) {
  const row = await db
    .select({ name: schema.products.name, unit: schema.products.unit })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.productVariants.id, variantId))
    .get();
  return { name: row?.name ?? `#${variantId}`, unit: row?.unit ?? "unite" };
}

export const variantName = async (db: Database, variantId: number) => (await variantInfo(db, variantId)).name;

// ---------------------------------------------------------------------------
// Serveurs
// ---------------------------------------------------------------------------

/** Personnes à qui une table peut être confiée : actives, qui vendent, de cette boutique (ou de toutes). */
export async function listServers(db: Database, storeId: number): Promise<{ id: number; fullName: string }[]> {
  return (await listUsers(db))
    .filter((u) => u.isActive && u.permissions.manage_sales && (u.storeId == null || u.storeId === storeId))
    .map((u) => ({ id: u.id, fullName: u.fullName }));
}

export async function assignServer(db: Database, input: { orderId: number; serverId: number; userId?: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const order = await getOrderRow(db, input.orderId);
  const server = (await listServers(db, order.storeId)).find((s) => s.id === input.serverId);
  if (!server) throw new Error(t("restaurant.errors.serverNotFound"));
  await withTransaction(async () => {
    assertOpen(await getOrderRow(db, input.orderId));
    await db.update(schema.restaurantOrders).set({ serverId: server.id }).where(eq(schema.restaurantOrders.id, input.orderId));
    await logAction(db, { userId: input.userId, action: "assign_restaurant_server", entity: "restaurant_order", entityId: input.orderId, metadata: { serverId: server.id, table: order.tableLabel } });
  });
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
  serverId: number | null;
  serverName: string | null;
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
  const server = order.serverId == null ? undefined : await db.select({ fullName: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, order.serverId)).get();
  return { serverId: order.serverId, serverName: server?.fullName ?? null, id: order.id, storeId: order.storeId, tableLabel: order.tableLabel, status: order.status, saleId: order.saleId, createdAt: order.createdAt, lines: views, total: roundMoney(views.reduce((s, l) => s + l.total, 0)), sharesLeft: order.sharesLeft };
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
    return db.insert(schema.restaurantOrders).values({ storeId: input.storeId, tableLabel: label, createdBy: input.userId, serverId: input.userId }).returning().get();
  });
}

export async function addOrderLine(
  db: Database,
  input: { orderId: number; variantId: number; quantity: number; note?: string; options?: number[] },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!(Number.isFinite(input.quantity) && input.quantity > 0)) throw new Error(t("restaurant.errors.quantityInvalid"));
  return withTransaction(async () => {
    const order = await getOrderRow(db, input.orderId);
    assertOpen(order);
    const options = [...new Set(input.options ?? [])];
    const prices = await priceOf(db, [input.variantId, ...options]);
    if (prices.size !== new Set([input.variantId, ...options]).size) throw new Error(t("restaurant.errors.productNotFound"));
    if (options.length > 0) {
      const offered = (await listDishOptions(db)).get(input.variantId) ?? [];
      if (options.some((o) => !offered.includes(o))) throw new Error(t("restaurant.errors.optionNotOffered"));
    }
    const unavailable = new Set(await listUnavailable(db, order.storeId));
    for (const id of [input.variantId, ...options]) {
      if (unavailable.has(id)) throw new Error(t("restaurant.errors.unavailable", { name: prices.get(id)!.name }));
    }
    const add = async (variantId: number, note: string | null) => {
      // Même plat, même remarque, pas encore parti en cuisine : on additionne plutôt que d'ajouter une ligne.
      const same = (await db.select().from(schema.restaurantOrderLines).where(and(eq(schema.restaurantOrderLines.orderId, input.orderId), eq(schema.restaurantOrderLines.variantId, variantId), isNull(schema.restaurantOrderLines.sentAt)))).find((l) => (l.note ?? null) === note);
      if (same) {
        return db.update(schema.restaurantOrderLines).set({ quantity: same.quantity + input.quantity }).where(eq(schema.restaurantOrderLines.id, same.id)).returning().get();
      }
      return db.insert(schema.restaurantOrderLines).values({ orderId: input.orderId, variantId, quantity: input.quantity, note }).returning().get();
    };
    const line = await add(input.variantId, input.note?.trim() || null);
    for (const option of options) await add(option, t("restaurant.orders.withDish", { dish: prices.get(input.variantId)!.name }));
    return line;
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
  serverName: string | null;
  at: string;
  lines: { name: string; quantity: number; note: string | null }[];
  /** Ingrédients qui manquent ou sont périmés pour ce qui vient de partir. */
  warnings: IngredientWarning[];
}

/** Envoie en cuisine les lignes pas encore parties ; renvoie le ticket cuisine (uniquement ces lignes). */
export async function sendToKitchen(db: Database, orderId: number, userId: number | undefined, actingPermissions: PermissionSet): Promise<KitchenTicket> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const ticket = await withTransaction(async () => {
    const order = await getOrderRow(db, orderId);
    assertOpen(order);
    const pending = await db.select().from(schema.restaurantOrderLines).where(and(eq(schema.restaurantOrderLines.orderId, orderId), isNull(schema.restaurantOrderLines.sentAt))).orderBy(asc(schema.restaurantOrderLines.id));
    if (pending.length === 0) throw new Error(t("restaurant.errors.nothingToSend"));
    const at = new Date().toISOString();
    await db.update(schema.restaurantOrderLines).set({ sentAt: at }).where(inArray(schema.restaurantOrderLines.id, pending.map((l) => l.id)));
    const sheets = await loadSheets(db);
    const lines: KitchenTicket["lines"] = [];
    for (const l of pending) {
      // La cuisine lit la composition d'un menu sous son nom.
      const parts: string[] = [];
      if (sheets.menus.has(l.variantId)) {
        for (const item of sheets.items.get(l.variantId) ?? []) parts.push(`${item.quantity} x ${await variantName(db, item.ingredientVariantId)}`);
      }
      lines.push({ name: await variantName(db, l.variantId), quantity: l.quantity, note: [parts.join(", "), l.note].filter(Boolean).join(" — ") || null });
    }
    const server = order.serverId == null ? undefined : await db.select({ fullName: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, order.serverId)).get();
    await logAction(db, { userId, action: "send_restaurant_order_to_kitchen", entity: "restaurant_order", entityId: orderId, metadata: { lines: pending.length } });
    return { orderId, storeId: order.storeId, tableLabel: order.tableLabel, serverName: server?.fullName ?? null, at, lines, sent: pending.map((l) => ({ variantId: l.variantId, quantity: l.quantity })) };
  });
  const { storeId, sent, ...rest } = ticket;
  return { ...rest, warnings: await checkIngredients(db, storeId, sent) };
}

// ---------------------------------------------------------------------------
// Annulation et correction de ce qui est parti en cuisine
// ---------------------------------------------------------------------------

export interface KitchenReversal {
  reason: string;
  userId?: number;
  /** Code d'un responsable, quand la personne n'a pas elle-même le droit d'approuver. */
  approval?: ApprovalInput;
}

const requireReason = (reason: string) => {
  const clean = reason.trim();
  if (!clean) throw new Error(t("restaurant.errors.reasonRequired"));
  return clean;
};

/**
 * Défaire ce qui est en cuisine exige `approve_actions` : la personne elle-même, ou un responsable qui saisit son code.
 * Hors transaction : un code faux doit laisser son compteur d'essais. Renvoie l'approbateur (null si inutile ou absent).
 */
async function kitchenApprover(db: Database, input: KitchenReversal, actingPermissions: PermissionSet): Promise<number | null> {
  if (hasPermission(actingPermissions, "approve_actions")) return input.userId ?? null;
  const approverId = await verifyApprovalInput(db, input.userId, input.approval);
  if (approverId == null) return null;
  const approver = await loadApprover(db, approverId);
  if (!approver || !hasPermission(approver.perms, "approve_actions")) throw new ApprovalDeniedError(t("coreErrors.approval.invalidApprover"));
  return approverId;
}

/**
 * Sort en perte les ingrédients de plats préparés puis abandonnés (lots frais d'abord), dans la transaction en cours.
 * Une saisie = une perte : les mouvements suivant le premier le citent en référence.
 */
async function loseIngredients(db: Database, storeId: number, dishes: { variantId: number; quantity: number }[], who: { userId?: number; approvedBy: number; note: string }) {
  const locations = await ensureLocationsForStore(db, storeId);
  const movements: number[] = [];
  for (const [variantId, needed] of await ingredientNeeds(db, dishes)) {
    const out = await consumeIngredient(db, [locations.reserve, locations.surface_vente], needed, { variantId, movementType: "loss", referenceType: KITCHEN_LOSS_REASON, userId: who.userId, approvedBy: who.approvedBy, note: who.note });
    movements.push(...out.movements.map((m) => m.id));
  }
  if (movements.length > 1) {
    await db.update(schema.stockMovements).set({ referenceId: movements[0] }).where(inArray(schema.stockMovements.id, movements.slice(1)));
  }
}

export const KITCHEN_LOSS_REASON = "restaurant_cancel";

export async function cancelOrder(db: Database, input: KitchenReversal & { orderId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = requireReason(input.reason);
  const sentLines = () =>
    db.select().from(schema.restaurantOrderLines).where(and(eq(schema.restaurantOrderLines.orderId, input.orderId), isNotNull(schema.restaurantOrderLines.sentAt)));
  assertOpen(await getOrderRow(db, input.orderId));
  const approverId = (await sentLines()).length > 0 ? await kitchenApprover(db, input, actingPermissions) : null;
  await withTransaction(async () => {
    const order = await getOrderRow(db, input.orderId);
    assertOpen(order);
    const sent = await sentLines();
    if (sent.length > 0) {
      if (approverId == null) throw new ManagerRequiredError();
      await loseIngredients(db, order.storeId, sent, { userId: input.userId, approvedBy: approverId, note: reason });
    }
    const total = (await getOrder(db, order.id)).total;
    await db.update(schema.restaurantOrders).set({ status: "cancelled", closedAt: new Date().toISOString() }).where(eq(schema.restaurantOrders.id, order.id));
    await logAction(db, { userId: input.userId, action: "cancel_restaurant_order", entity: "restaurant_order", entityId: order.id, metadata: { table: order.tableLabel, reason, total, count: sent.length, approvedBy: sent.length > 0 ? approverId : null } });
  });
}

/**
 * Diminue ou retire (`quantity` = 0) une ligne déjà partie en cuisine : motif, responsable, journal, et les ingrédients
 * de la part retirée sortent en perte. Pour en ajouter, on ajoute une ligne (elle partira en cuisine).
 */
export async function correctSentLine(db: Database, input: KitchenReversal & { lineId: number; quantity: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = requireReason(input.reason);
  const approverId = await kitchenApprover(db, input, actingPermissions);
  if (approverId == null) throw new ManagerRequiredError();
  await withTransaction(async () => {
    const line = await db.select().from(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.id, input.lineId)).get();
    if (!line) throw new Error(t("restaurant.errors.lineNotFound"));
    const order = await getOrderRow(db, line.orderId);
    assertOpen(order);
    if (!line.sentAt) throw new Error(t("restaurant.errors.lineNotSent"));
    if (!(Number.isFinite(input.quantity) && input.quantity >= 0 && input.quantity < line.quantity)) throw new Error(t("restaurant.errors.correctionInvalid"));
    const removed = roundQuantity(line.quantity - input.quantity);
    await loseIngredients(db, order.storeId, [{ variantId: line.variantId, quantity: removed }], { userId: input.userId, approvedBy: approverId, note: reason });
    if (input.quantity === 0) await db.delete(schema.restaurantOrderLines).where(eq(schema.restaurantOrderLines.id, line.id));
    else await db.update(schema.restaurantOrderLines).set({ quantity: input.quantity }).where(eq(schema.restaurantOrderLines.id, line.id));
    // L'addition change : un partage en parts égales en cours ne vaut plus.
    await db.update(schema.restaurantOrders).set({ sharesLeft: null }).where(eq(schema.restaurantOrders.id, order.id));
    await logAction(db, { userId: input.userId, action: "correct_restaurant_order_line", entity: "restaurant_order", entityId: order.id, metadata: { table: order.tableLabel, product: await variantName(db, line.variantId), before: line.quantity, after: input.quantity, reason, approvedBy: approverId } });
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
  return expandNeeds(await loadSheets(db), dishes);
}

function expandNeeds(sheets: Sheets, dishes: { variantId: number; quantity: number }[]): Map<number, number> {
  const needs = new Map<number, number>();
  // `quantity` : portions d'un plat, ou unités d'une préparation.
  const expand = (variantId: number, quantity: number, depth: number) => {
    const factor = quantity / (sheets.yields.get(variantId) ?? 1);
    for (const item of sheets.items.get(variantId) ?? []) {
      const needed = item.quantity * factor;
      if (sheets.items.has(item.ingredientVariantId) && depth < MAX_DEPTH) expand(item.ingredientVariantId, needed, depth + 1);
      else needs.set(item.ingredientVariantId, (needs.get(item.ingredientVariantId) ?? 0) + needed);
    }
  };
  for (const d of dishes) expand(d.variantId, d.quantity, 0);
  return needs;
}

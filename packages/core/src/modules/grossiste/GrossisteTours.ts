import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { registerDrawerExclusion, registerPaymentKind, registerRepaymentDrawerExclusion } from "../../domain/paymentKinds";
import type { PackInput } from "../../domain/pack";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly, isRelayDevice } from "../../domain/relayGuard";
import { roundMoney } from "../../domain/money";
import { assertValidAmount } from "../../domain/validation";
import { variantDisplayName } from "../../domain/variantGrid";
import type { ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { recordCreditRepayment } from "../../services/CreditsService";
import { createSale, type PaymentMethod } from "../../services/SalesService";
import { registerSaleHook } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore, getSellableQuantity } from "../../services/StockService";
import { cartLinePrice, isWholePacks, sellsPacks, totalsByVariant } from "../quincaillerie/pricing";
import { getHardwarePricing, type Packaging, type Wholesale } from "../quincaillerie/QuincaillerieService";
import { getGrossisteSettings, GROSSISTE_MODULE_ID, isGrossiste } from "./GrossisteClients";
import { recordShortfallInTx } from "./GrossisteDriverDebts";

// Commandes et tournées de livraison. Les marchandises chargées restent dans le stock de la surface de vente jusqu'à
// leur vente (à la livraison d'une commande, ou en route) ; tant qu'elles sont à bord, le comptoir ne peut pas les
// vendre. Les espèces encaissées dehors n'entrent dans un tiroir qu'à la remise du livreur.

registerPaymentKind({ referenceType: "grossiste_driver_settlement", drawer: 1, cashFlow: "none" });
registerDrawerExclusion(GROSSISTE_MODULE_ID, async (db, payments) => {
  const ids = payments.filter((p) => p.referenceType === "sale").map((p) => p.referenceId);
  const tourSales = await inChunks(ids, (chunk) =>
    db.select({ saleId: schema.grossisteSales.saleId }).from(schema.grossisteSales).where(and(inArray(schema.grossisteSales.saleId, chunk), isNotNull(schema.grossisteSales.tourId))),
  );
  const out = new Set(tourSales.map((s) => s.saleId));
  return payments.filter((p) => p.referenceType === "sale" && out.has(p.referenceId)).map((p) => p.id);
});

registerRepaymentDrawerExclusion(GROSSISTE_MODULE_ID, async (db, repaymentIds) => {
  const rows = await inChunks(repaymentIds, (chunk) =>
    db.select({ id: schema.grossisteTourRepayments.repaymentId }).from(schema.grossisteTourRepayments).where(inArray(schema.grossisteTourRepayments.repaymentId, chunk)),
  );
  return rows.map((r) => r.id);
});

export interface OrderItem {
  variantId: number;
  /** En unités de base, carton ou non. */
  quantity: number;
  unitPrice: number;
  /** Ligne commandée en cartons : le conditionnement choisi, avec son nom et sa contenance d'alors. */
  packagingId?: number;
  pack?: PackInput;
}
export type GrossisteOrder = Omit<typeof schema.grossisteOrders.$inferSelect, "items"> & { items: OrderItem[] };
export interface LoadLine {
  variantId: number;
  /** En unités de base, carton ou non. */
  quantity: number;
  /** Ligne saisie en cartons (absent = à l'unité). */
  packagingId?: number;
}
export interface ClosingLine {
  variantId: number;
  expected: number;
  /** null = tournée abandonnée : rien n'a été compté. */
  returned: number | null;
}
export type GrossisteTour = Omit<typeof schema.grossisteTours.$inferSelect, "loaded" | "closing"> & { loaded: LoadLine[]; closing: ClosingLine[] | null };

/** Saisie transportée par la vente (`extensions.grossiste`). */
export interface GrossisteSaleData {
  repId?: number | null;
  tour?: { tourId: number; orderId?: number };
}

const EPS = 1e-9;
const nowStamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);
const parseOrder = (row: typeof schema.grossisteOrders.$inferSelect): GrossisteOrder => ({ ...row, items: JSON.parse(row.items) as OrderItem[] });
const parseTour = (row: typeof schema.grossisteTours.$inferSelect): GrossisteTour => ({
  ...row,
  loaded: JSON.parse(row.loaded) as LoadLine[],
  closing: row.closing ? (JSON.parse(row.closing) as ClosingLine[]) : null,
});
const add = (map: Map<number, number>, key: number, delta: number) => map.set(key, (map.get(key) ?? 0) + delta);
/** Deux saisies du même article à l'unité et en carton restent deux lignes : leurs prix diffèrent. */
export const orderLineKey = (line: { variantId: number; packagingId?: number }) => `${line.variantId}:${line.packagingId ?? 0}`;

/**
 * Prix des lignes d'une commande ou d'une vente en route : ceux de la vente au comptoir (carton, prix de gros dès que le
 * total de l'article atteint le seuil). Partagé par l'écran et le service pour qu'ils ne divergent pas.
 */
export function priceGrossisteLines(
  pricing: { packagings: Packaging[]; wholesale: Wholesale[] },
  articles: { variantId: number; price: number }[],
  lines: LoadLine[],
): OrderItem[] {
  const merged = new Map<string, LoadLine>();
  for (const line of lines) {
    const key = orderLineKey(line);
    merged.set(key, { ...line, quantity: (merged.get(key)?.quantity ?? 0) + line.quantity });
  }
  const totals = totalsByVariant(lines);
  return [...merged.values()].map(({ variantId, quantity, packagingId }) => {
    const article = articles.find((a) => a.variantId === variantId);
    if (!article) throw new Error(t("grossiste.errors.article"));
    let pack: Packaging | undefined;
    if (packagingId != null) {
      pack = pricing.packagings.find((p) => p.id === packagingId && p.variantId === variantId);
      if (!pack || !isWholePacks(quantity, pack.factor)) throw new Error(t("grossiste.errors.pack"));
    }
    const { unitPrice } = cartLinePrice(pricing, { variantId, quantity, packagingId, retailPrice: article.price }, totals.get(variantId)!);
    return { variantId, quantity, unitPrice, ...(pack ? { packagingId, pack: { name: pack.name, factor: pack.factor } } : {}) };
  });
}

async function loadPricing(db: Database) {
  return sellsPacks((await getSettings(db)).sectorType) ? getHardwarePricing(db) : { packagings: [], wholesale: [] };
}

const sumByVariant = (lines: LoadLine[]) => {
  const map = new Map<number, number>();
  for (const l of lines) add(map, l.variantId, l.quantity);
  return map;
};

export interface TourState {
  /** Chargé moins vendu, par variante. */
  onBoard: Map<number, number>;
  /** À bord et pas promis à une commande de la tournée en attente. */
  free: Map<number, number>;
}

export async function getTruckState(db: Database, tourId: number): Promise<TourState> {
  const tour = await db.select().from(schema.grossisteTours).where(eq(schema.grossisteTours.id, tourId)).get();
  if (!tour) return { onBoard: new Map(), free: new Map() };
  const onBoard = sumByVariant(parseTour(tour).loaded);
  const sold = await db
    .select({ variantId: schema.saleItems.variantId, quantity: schema.saleItems.quantity })
    .from(schema.grossisteSales)
    .innerJoin(schema.saleItems, eq(schema.saleItems.saleId, schema.grossisteSales.saleId))
    .where(eq(schema.grossisteSales.tourId, tourId));
  for (const s of sold) add(onBoard, s.variantId, -s.quantity);
  const free = new Map(onBoard);
  const pending = await db.select().from(schema.grossisteOrders).where(and(eq(schema.grossisteOrders.tourId, tourId), eq(schema.grossisteOrders.status, "pending")));
  for (const o of pending) for (const i of parseOrder(o).items) add(free, i.variantId, -i.quantity);
  return { onBoard, free };
}

/** Quantités à bord de toutes les tournées ouvertes d'une boutique. */
export async function getOnBoard(db: Database, storeId: number): Promise<Map<number, number>> {
  const open = await db
    .select({ id: schema.grossisteTours.id })
    .from(schema.grossisteTours)
    .where(and(eq(schema.grossisteTours.storeId, storeId), eq(schema.grossisteTours.status, "open")));
  const total = new Map<number, number>();
  for (const tour of open) for (const [variantId, quantity] of (await getTruckState(db, tour.id)).onBoard) add(total, variantId, quantity);
  return total;
}

export interface SellableArticle {
  variantId: number;
  name: string;
  price: number;
  taxRate: number;
  /** Stock de la surface de vente, hors marchandises à bord d'une tournée ouverte. */
  available: number;
}

export async function listArticles(db: Database, storeId: number): Promise<SellableArticle[]> {
  const locations = await ensureLocationsForStore(db, storeId);
  const onBoard = await getOnBoard(db, storeId);
  const rows = await db
    .select({ variant: schema.productVariants, product: schema.products })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId));
  const balances = await db
    .select({ variantId: schema.stockMovements.variantId, delta: schema.stockMovements.quantityDelta })
    .from(schema.stockMovements)
    .where(eq(schema.stockMovements.locationId, locations.surface_vente));
  const stock = new Map<number, number>();
  for (const b of balances) add(stock, b.variantId, b.delta);
  return rows
    .filter((r) => r.product.isActive)
    .map((r) => ({
      variantId: r.variant.id,
      name: variantDisplayName(r.variant, r.product.name),
      price: r.variant.priceOverride ?? r.product.salePrice,
      taxRate: r.product.taxRate ?? 0,
      available: (stock.get(r.variant.id) ?? 0) - (onBoard.get(r.variant.id) ?? 0),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const sumByLine = (lines: LoadLine[]) => {
  const map = new Map<string, number>();
  for (const l of lines) map.set(orderLineKey(l), (map.get(orderLineKey(l)) ?? 0) + l.quantity);
  return map;
};

function assertLines(lines: LoadLine[]) {
  if (lines.some((l) => !(l.quantity > 0) || !Number.isFinite(l.quantity))) throw new Error(t("grossiste.errors.quantity"));
}

export async function createClientOrder(
  db: Database,
  input: { storeId: number; customerId: number; repId?: number | null; items: LoadLine[]; note?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<GrossisteOrder> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.items.length === 0) throw new Error(t("grossiste.errors.empty"));
  assertLines(input.items);
  const order = await withTransaction(async () => {
    const articles = await listArticles(db, input.storeId);
    const items = priceGrossisteLines(await loadPricing(db), articles, input.items);
    if (!(await db.select({ id: schema.customers.id }).from(schema.customers).where(eq(schema.customers.id, input.customerId)).get())) {
      throw new Error(t("grossiste.errors.customer"));
    }
    const profile = await db.select().from(schema.grossisteClients).where(eq(schema.grossisteClients.customerId, input.customerId)).get();
    return db
      .insert(schema.grossisteOrders)
      .values({
        storeId: input.storeId,
        customerId: input.customerId,
        repId: input.repId ?? profile?.repId ?? null,
        items: JSON.stringify(items),
        note: input.note?.trim() || null,
        createdBy: input.userId,
      })
      .returning()
      .get();
  });
  await logAction(db, { userId: input.userId, action: "grossiste_create_order", entity: "grossiste_order", entityId: order.id });
  return parseOrder(order);
}

export async function cancelClientOrder(db: Database, input: { orderId: number; reason: string; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("grossiste.errors.reason"));
  await withTransaction(async () => {
    const order = await db.select().from(schema.grossisteOrders).where(eq(schema.grossisteOrders.id, input.orderId)).get();
    if (!order || order.status !== "pending") throw new Error(t("grossiste.errors.orderNotPending"));
    await db.update(schema.grossisteOrders).set({ status: "cancelled", cancelReason: reason, closedAt: nowStamp() }).where(eq(schema.grossisteOrders.id, order.id)).run();
  });
  await logAction(db, { userId: input.userId, action: "grossiste_cancel_order", entity: "grossiste_order", entityId: input.orderId, metadata: { reason } });
}

/** Retire de sa tournée une commande à reporter : ses marchandises restent à bord, libres. */
export async function releaseClientOrder(db: Database, input: { orderId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  await withTransaction(async () => {
    const order = await db.select().from(schema.grossisteOrders).where(eq(schema.grossisteOrders.id, input.orderId)).get();
    if (!order || order.status !== "pending" || order.tourId == null) throw new Error(t("grossiste.errors.orderNotPending"));
    await db.update(schema.grossisteOrders).set({ tourId: null }).where(eq(schema.grossisteOrders.id, order.id)).run();
  });
  await logAction(db, { userId: input.userId, action: "grossiste_release_order", entity: "grossiste_order", entityId: input.orderId });
}

export type OrderRow = GrossisteOrder & { customerName: string; customerAddress: string | null; customerPhone: string | null; repName: string; total: number };

export async function listClientOrders(db: Database, storeId: number, filter: { status?: string; tourId?: number } = {}): Promise<OrderRow[]> {
  const conditions = [eq(schema.grossisteOrders.storeId, storeId)];
  if (filter.status) conditions.push(eq(schema.grossisteOrders.status, filter.status));
  if (filter.tourId != null) conditions.push(eq(schema.grossisteOrders.tourId, filter.tourId));
  const rows = await db.select().from(schema.grossisteOrders).where(and(...conditions)).orderBy(desc(schema.grossisteOrders.id)).limit(200);
  const customers = await inChunks(rows.map((r) => r.customerId), (ids) => db.select().from(schema.customers).where(inArray(schema.customers.id, ids)));
  const reps = await db.select().from(schema.grossisteReps).where(eq(schema.grossisteReps.storeId, storeId));
  return rows.map((r) => {
    const order = parseOrder(r);
    const customer = customers.find((c) => c.id === r.customerId);
    return {
      ...order,
      customerName: customer?.fullName ?? "",
      customerAddress: customer?.address ?? null,
      customerPhone: customer?.phone ?? null,
      repName: reps.find((rep) => rep.id === r.repId)?.name ?? "",
      total: roundMoney(order.items.reduce((sum, i) => sum + roundMoney(i.quantity * i.unitPrice), 0)),
    };
  });
}

export async function startTruckTour(
  db: Database,
  input: { storeId: number; driverId: number; orderIds: number[]; extra?: LoadLine[]; note?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<GrossisteTour> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const extra = input.extra ?? [];
  assertLines(extra);
  const tour = await withTransaction(async () => {
    const driver = await db.select({ isActive: schema.users.isActive }).from(schema.users).where(eq(schema.users.id, input.driverId)).get();
    if (!driver?.isActive) throw new Error(t("grossiste.errors.driver"));
    const open = await db
      .select({ id: schema.grossisteTours.id })
      .from(schema.grossisteTours)
      .where(and(eq(schema.grossisteTours.driverId, input.driverId), eq(schema.grossisteTours.status, "open")))
      .get();
    if (open) throw new Error(t("grossiste.errors.tourAlreadyOpen"));
    const orderIds = [...new Set(input.orderIds)];
    const orders = orderIds.length ? await db.select().from(schema.grossisteOrders).where(inArray(schema.grossisteOrders.id, orderIds)) : [];
    if (orders.length !== orderIds.length || orders.some((o) => o.status !== "pending" || o.tourId != null || o.storeId !== input.storeId)) {
      throw new Error(t("grossiste.errors.orderNotPending"));
    }
    const loaded = sumByVariant([...orders.flatMap((o) => parseOrder(o).items), ...extra]);
    if (loaded.size === 0) throw new Error(t("grossiste.errors.empty"));
    const articles = await listArticles(db, input.storeId);
    for (const [variantId, quantity] of loaded) {
      const article = articles.find((a) => a.variantId === variantId);
      if (!article) throw new Error(t("grossiste.errors.article"));
      if (quantity > article.available + EPS) throw new Error(t("grossiste.errors.stock", { name: article.name, available: Math.max(0, article.available) }));
    }
    const created = await db
      .insert(schema.grossisteTours)
      .values({
        storeId: input.storeId,
        driverId: input.driverId,
        loaded: JSON.stringify([...loaded].map(([variantId, quantity]) => ({ variantId, quantity }))),
        note: input.note?.trim() || null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    if (orderIds.length) await db.update(schema.grossisteOrders).set({ tourId: created.id }).where(inArray(schema.grossisteOrders.id, orderIds)).run();
    return created;
  });
  await logAction(db, { userId: input.userId, action: "grossiste_start_tour", entity: "grossiste_tour", entityId: tour.id, metadata: { driverId: input.driverId, orders: input.orderIds } });
  return parseTour(tour);
}

export interface TourSaleInput {
  tourId: number;
  /** Commande livrée ; absent = vente en route depuis le chargement. */
  orderId?: number;
  customerId?: number | null;
  /** Commande : quantités réellement livrées (absent = celles commandées). Vente en route : obligatoire. */
  items?: LoadLine[];
  paymentMethod: PaymentMethod;
  /** Absent = tout payé (rien à crédit). Ignoré à crédit : 0. */
  amountPaid?: number;
  userId: number;
  approval?: ApprovalInput;
}

/** Livraison d'une commande, ou vente en route : une vraie vente, au nom du livreur. */
export async function sellOnTour(db: Database, input: TourSaleInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const tour = await db.select().from(schema.grossisteTours).where(eq(schema.grossisteTours.id, input.tourId)).get();
  if (!tour || tour.status !== "open") throw new Error(t("grossiste.errors.tourNotOpen"));
  let order: GrossisteOrder | null = null;
  if (input.orderId != null) {
    const row = await db.select().from(schema.grossisteOrders).where(eq(schema.grossisteOrders.id, input.orderId)).get();
    if (!row || row.status !== "pending" || row.tourId !== tour.id) throw new Error(t("grossiste.errors.orderNotPending"));
    order = parseOrder(row);
  }
  const lines = (input.items ?? order?.items ?? []).filter((l) => l.quantity !== 0);
  if (lines.length === 0) throw new Error(t("grossiste.errors.empty"));
  assertLines(lines);
  const articles = await listArticles(db, tour.storeId);
  // Une commande garde le prix convenu à la prise de commande, même livrée en partie : sous le seuil du prix de gros,
  // c'est la vente qui demande alors l'accord d'un responsable.
  const agreed = new Map((order?.items ?? []).map((i) => [orderLineKey(i), i]));
  const others = lines.filter((l) => !agreed.has(orderLineKey(l)));
  const priced = [
    ...[...sumByLine(lines.filter((l) => agreed.has(orderLineKey(l))))].map(([key, quantity]) => ({ ...agreed.get(key)!, quantity })),
    ...(others.length ? priceGrossisteLines(await loadPricing(db), articles, others) : []),
  ];
  const items = priced.map(({ variantId, quantity, unitPrice, pack }) => {
    const article = articles.find((a) => a.variantId === variantId);
    if (!article) throw new Error(t("grossiste.errors.article"));
    return { variantId, quantity, unitPrice, taxRate: article.taxRate, pack };
  });
  const locations = await ensureLocationsForStore(db, tour.storeId);
  const data: GrossisteSaleData = { repId: order?.repId, tour: { tourId: tour.id, ...(order ? { orderId: order.id } : {}) } };
  return createSale(
    db,
    {
      userId: tour.driverId,
      customerId: order?.customerId ?? input.customerId ?? null,
      saleMode: "pos",
      items,
      paymentMethod: input.paymentMethod,
      amountPaid: input.paymentMethod === "credit" ? 0 : input.amountPaid,
      surfaceLocationId: locations.surface_vente,
      storeId: tour.storeId,
      approval: input.approval,
      extensions: { [GROSSISTE_MODULE_ID]: data },
    },
    actingPermissions,
  );
}

// Toute vente d'un grossiste : attribution au commercial, contrôle des marchandises à bord, clôture de la commande.
registerSaleHook(GROSSISTE_MODULE_ID, async ({ db, saleId, customerId, storeId, items, paymentMethod, amountPaid, data }) => {
  if (isRelayDevice() || !(await isGrossiste(db))) return;
  const input = (data ?? {}) as GrossisteSaleData;
  const profile = customerId == null ? undefined : await db.select().from(schema.grossisteClients).where(eq(schema.grossisteClients.customerId, customerId)).get();
  const repId = input.repId ?? profile?.repId ?? null;
  const rep = repId == null ? undefined : await db.select().from(schema.grossisteReps).where(eq(schema.grossisteReps.id, repId)).get();

  if (input.tour) {
    const tour = await db.select().from(schema.grossisteTours).where(eq(schema.grossisteTours.id, input.tour.tourId)).get();
    if (!tour || tour.status !== "open" || tour.storeId !== storeId) throw new Error(t("grossiste.errors.tourNotOpen"));
    const { free } = await getTruckState(db, tour.id);
    if (input.tour.orderId != null) {
      const order = await db.select().from(schema.grossisteOrders).where(eq(schema.grossisteOrders.id, input.tour.orderId)).get();
      if (!order || order.status !== "pending" || order.tourId !== tour.id || order.customerId !== customerId) {
        throw new Error(t("grossiste.errors.orderNotPending"));
      }
      // La part réservée à cette commande est à elle : on la rend avant de contrôler.
      for (const i of parseOrder(order).items) add(free, i.variantId, i.quantity);
      await db.update(schema.grossisteOrders).set({ status: "delivered", saleId, closedAt: nowStamp() }).where(eq(schema.grossisteOrders.id, order.id)).run();
    }
    for (const [variantId, quantity] of sumByVariant(items)) {
      if (quantity > (free.get(variantId) ?? 0) + EPS) throw new Error(t("grossiste.errors.notOnBoard", { available: Math.max(0, free.get(variantId) ?? 0) }));
    }
  } else {
    // Le comptoir ne vend pas ce qui est parti dans un camion (le stock a déjà diminué de cette vente).
    const onBoard = await getOnBoard(db, storeId);
    if (onBoard.size > 0) {
      const locations = await ensureLocationsForStore(db, storeId);
      for (const item of items) {
        const aboard = onBoard.get(item.variantId) ?? 0;
        if (aboard <= EPS || (item.locationId != null && item.locationId !== locations.surface_vente)) continue;
        if ((await getSellableQuantity(db, item.variantId, locations.surface_vente)).total < aboard - EPS) throw new Error(t("grossiste.errors.onTruck", { quantity: aboard }));
      }
    }
  }

  if (!rep && !input.tour) return;
  const { commissionBasis } = await getGrossisteSettings(db);
  await db.insert(schema.grossisteSales).values({
    saleId,
    storeId,
    repId: rep?.id ?? null,
    commissionPercent: rep?.commissionPercent ?? 0,
    commissionBasis,
    tourId: input.tour?.tourId ?? null,
    driverCash: input.tour && paymentMethod === "cash" ? amountPaid : 0,
  });
});

export interface TourDetail {
  tour: GrossisteTour;
  driverName: string;
  /** À bord et libre, par variante (pour les ventes en route et le retour). */
  lines: { variantId: number; name: string; onBoard: number; free: number; price: number }[];
  orders: OrderRow[];
  cashDue: number;
  /** Anciennes dettes encaissées pendant cette tournée. */
  collected: { id: number; customerName: string; amount: number; method: string }[];
}

export interface CollectableDebt {
  creditId: number;
  customerName: string;
  reference: string;
  remaining: number;
  dueDate: string | null;
}

/** Créances ouvertes de la boutique, que le livreur peut encaisser. */
export async function listCollectableDebts(db: Database, storeId: number): Promise<CollectableDebt[]> {
  const credits = await db
    .select({ credit: schema.customerCredits, customerName: schema.customers.fullName, reference: schema.sales.number })
    .from(schema.customerCredits)
    .innerJoin(schema.customers, eq(schema.customers.id, schema.customerCredits.customerId))
    .leftJoin(schema.sales, eq(schema.sales.id, schema.customerCredits.saleId))
    .where(and(eq(schema.customerCredits.storeId, storeId), ne(schema.customerCredits.status, "settled")));
  return credits
    .filter((c) => c.credit.remainingBalance > 0.005)
    .map((c) => ({ creditId: c.credit.id, customerName: c.customerName, reference: c.reference ?? "", remaining: c.credit.remainingBalance, dueDate: c.credit.dueDate }))
    .sort((a, b) => a.customerName.localeCompare(b.customerName) || a.creditId - b.creditId);
}

/**
 * Le livreur encaisse une ancienne dette : c'est un règlement ordinaire (au nom du livreur), mais les espèces restent
 * à remettre au retour au lieu d'entrer aussitôt dans un tiroir.
 */
export async function collectDebtOnTour(
  db: Database,
  input: { tourId: number; creditId: number; amount: number; method: Exclude<PaymentMethod, "credit">; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!["cash", "mobile_money", "card"].includes(input.method)) throw new Error(t("grossiste.errors.method"));
  const tour = await db.select().from(schema.grossisteTours).where(eq(schema.grossisteTours.id, input.tourId)).get();
  if (!tour || tour.status !== "open") throw new Error(t("grossiste.errors.tourNotOpen"));
  await recordCreditRepayment(
    db,
    { creditId: input.creditId, amount: input.amount, method: input.method, userId: tour.driverId },
    actingPermissions,
    async (repayment) => {
      const current = await db.select({ status: schema.grossisteTours.status, storeId: schema.grossisteTours.storeId }).from(schema.grossisteTours).where(eq(schema.grossisteTours.id, tour.id)).get();
      const credit = await db.select({ storeId: schema.customerCredits.storeId }).from(schema.customerCredits).where(eq(schema.customerCredits.id, input.creditId)).get();
      if (current?.status !== "open") throw new Error(t("grossiste.errors.tourNotOpen"));
      if (credit?.storeId !== current.storeId) throw new Error(t("coreErrors.credits.notFound"));
      await db.insert(schema.grossisteTourRepayments).values({ tourId: tour.id, repaymentId: repayment.id, driverCash: input.method === "cash" ? repayment.amount : 0 });
    },
  );
  await logAction(db, { userId: input.userId, action: "grossiste_tour_repayment", entity: "grossiste_tour", entityId: tour.id, metadata: { creditId: input.creditId, amount: input.amount, method: input.method } });
}

/** Espèces que le livreur détient : ventes et dettes encaissées dehors, pas encore remises. */
async function cashDueOf(db: Database, storeId: number, driverId: number) {
  const mine = and(eq(schema.grossisteTours.storeId, storeId), eq(schema.grossisteTours.driverId, driverId));
  const sales = await db
    .select({ id: schema.grossisteSales.id, cash: schema.grossisteSales.driverCash })
    .from(schema.grossisteSales)
    .innerJoin(schema.grossisteTours, eq(schema.grossisteTours.id, schema.grossisteSales.tourId))
    .where(and(mine, isNull(schema.grossisteSales.settlementId)));
  const debts = await db
    .select({ id: schema.grossisteTourRepayments.id, cash: schema.grossisteTourRepayments.driverCash })
    .from(schema.grossisteTourRepayments)
    .innerJoin(schema.grossisteTours, eq(schema.grossisteTours.id, schema.grossisteTourRepayments.tourId))
    .where(and(mine, isNull(schema.grossisteTourRepayments.settlementId)));
  return {
    saleIds: sales.map((s) => s.id),
    debtIds: debts.map((d) => d.id),
    total: roundMoney([...sales, ...debts].reduce((sum, d) => sum + d.cash, 0)),
  };
}

export async function getTruckTourDetail(db: Database, tourId: number): Promise<TourDetail | null> {
  const row = await db.select().from(schema.grossisteTours).where(eq(schema.grossisteTours.id, tourId)).get();
  if (!row) return null;
  const { onBoard, free } = await getTruckState(db, row.id);
  const articles = await listArticles(db, row.storeId);
  const driver = await db.select({ name: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, row.driverId)).get();
  const due = await cashDueOf(db, row.storeId, row.driverId);
  const collected = await db
    .select({ id: schema.creditRepayments.id, customerName: schema.customers.fullName, amount: schema.creditRepayments.amount, method: schema.creditRepayments.method })
    .from(schema.grossisteTourRepayments)
    .innerJoin(schema.creditRepayments, eq(schema.creditRepayments.id, schema.grossisteTourRepayments.repaymentId))
    .innerJoin(schema.customerCredits, eq(schema.customerCredits.id, schema.creditRepayments.creditId))
    .innerJoin(schema.customers, eq(schema.customers.id, schema.customerCredits.customerId))
    .where(eq(schema.grossisteTourRepayments.tourId, row.id));
  return {
    tour: parseTour(row),
    driverName: driver?.name ?? "",
    lines: [...onBoard].map(([variantId, quantity]) => {
      const article = articles.find((a) => a.variantId === variantId);
      return { variantId, name: article?.name ?? "", price: article?.price ?? 0, onBoard: quantity, free: free.get(variantId) ?? 0 };
    }),
    orders: await listClientOrders(db, row.storeId, { tourId: row.id }),
    cashDue: due.total,
    collected: collected.map((c) => ({ ...c, method: c.method ?? "cash" })),
  };
}

export async function listTruckTours(db: Database, storeId: number, limit = 30) {
  const rows = await db.select().from(schema.grossisteTours).where(eq(schema.grossisteTours.storeId, storeId)).orderBy(desc(schema.grossisteTours.id)).limit(limit);
  const users = await db.select({ id: schema.users.id, name: schema.users.fullName }).from(schema.users);
  return rows.map((r) => ({ ...parseTour(r), driverName: users.find((u) => u.id === r.driverId)?.name ?? "" }));
}

/**
 * Retour du camion : compare ce qui devait revenir (chargé - vendu) à ce qui est compté, et encaisse les espèces du
 * livreur. Un manque est tracé (audit) sans rien ajuster : l'inventaire le relèvera.
 */
export async function closeTruckTour(
  db: Database,
  input: { tourId: number; returned: LoadLine[]; counted?: number; note?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<GrossisteTour> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.counted !== undefined) {
    requirePermission(actingPermissions, "open_close_cash");
    assertValidAmount(input.counted, { allowZero: true });
  }
  if (input.returned.some((l) => !(l.quantity >= 0) || !Number.isFinite(l.quantity))) throw new Error(t("grossiste.errors.quantity"));
  const closed = await withTransaction(async () => {
    const row = await db.select().from(schema.grossisteTours).where(eq(schema.grossisteTours.id, input.tourId)).get();
    if (!row || row.status !== "open") throw new Error(t("grossiste.errors.tourNotOpen"));
    const pending = await db
      .select({ id: schema.grossisteOrders.id })
      .from(schema.grossisteOrders)
      .where(and(eq(schema.grossisteOrders.tourId, row.id), eq(schema.grossisteOrders.status, "pending")));
    if (pending.length) throw new Error(t("grossiste.errors.openOrders", { count: pending.length }));
    const { onBoard } = await getTruckState(db, row.id);
    const returned = sumByVariant(input.returned);
    const closing: ClosingLine[] = [...onBoard].map(([variantId, expected]) => ({ variantId, expected, returned: returned.get(variantId) ?? 0 }));
    const missing = closing.reduce((sum, l) => sum + Math.max(0, l.expected - (l.returned ?? 0)), 0);

    const due = await cashDueOf(db, row.storeId, row.driverId);
    const expectedCash = due.total;
    if (expectedCash > 0 && input.counted === undefined) throw new Error(t("grossiste.errors.cashRequired", { amount: expectedCash }));
    if (expectedCash <= 0 && (input.counted ?? 0) > 0) throw new Error(t("grossiste.errors.nothingToSettle"));
    if (expectedCash > 0) {
      const counted = input.counted!;
      const settlement = await db
        .insert(schema.grossisteSettlements)
        .values({ storeId: row.storeId, driverId: row.driverId, expected: expectedCash, counted, difference: roundMoney(counted - expectedCash), note: input.note?.trim() || null, createdBy: input.userId })
        .returning()
        .get();
      if (due.saleIds.length) await db.update(schema.grossisteSales).set({ settlementId: settlement.id }).where(inArray(schema.grossisteSales.id, due.saleIds)).run();
      if (due.debtIds.length) await db.update(schema.grossisteTourRepayments).set({ settlementId: settlement.id }).where(inArray(schema.grossisteTourRepayments.id, due.debtIds)).run();
      if (settlement.difference < -0.005) {
        await recordShortfallInTx(db, { storeId: row.storeId, driverId: row.driverId, settlementId: settlement.id, amount: -settlement.difference, userId: input.userId });
      }
      // Les espèces remises entrent dans le tiroir de la personne qui les reçoit.
      if (counted > 0) {
        await db.insert(schema.payments).values({ referenceType: "grossiste_driver_settlement", referenceId: settlement.id, method: "cash", amount: counted, receivedBy: input.userId, storeId: row.storeId });
      }
    }
    const updated = await db
      .update(schema.grossisteTours)
      .set({ status: "closed", closing: JSON.stringify(closing), missingUnits: missing, closedBy: input.userId, closedAt: nowStamp(), note: input.note?.trim() || row.note })
      .where(eq(schema.grossisteTours.id, row.id))
      .returning()
      .get();
    await logAction(db, { userId: input.userId, action: "grossiste_close_tour", entity: "grossiste_tour", entityId: row.id, metadata: { missing, expectedCash, counted: input.counted } });
    if (missing > EPS) await logAction(db, { userId: input.userId, action: "grossiste_tour_gap", entity: "grossiste_tour", entityId: row.id, metadata: { driverId: row.driverId, missing } });
    return updated;
  });
  return parseTour(closed);
}

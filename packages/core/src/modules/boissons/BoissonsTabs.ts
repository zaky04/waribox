import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly, isRelayDevice } from "../../domain/relayGuard";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerSaleExtension, registerSaleHook } from "../../services/saleExtensions";
import { createSale, type CreateSaleInput } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore, getStockLevels } from "../../services/StockService";
import type { BoissonsSaleData } from "./BoissonsSaleExtension";
import { BOISSONS_MODULE_ID } from "./BoissonsService";
import { bottlePriceOf } from "./pricing";

// Additions d'une buvette : une table, ou l'ardoise d'un client. Ce qui est servi ne sort du stock qu'à l'encaissement
// (une vente ordinaire, avec ses emballages), mais n'est plus vendable ailleurs. Une ligne servie ne se supprime pas :
// elle s'annule avec un motif, par un responsable (ou avec son code), et l'annulation est journalisée. Réservé au Maître
// (tables hors instantané).

export const BOISSONS_TAB_ID = "boissons-tab";

export type TabKind = "table" | "ardoise";

export interface TabLineView {
  id: number;
  variantId: number;
  name: string;
  quantity: number;
  cold: boolean;
  unitPrice: number;
  total: number;
}

export interface TabView {
  id: number;
  storeId: number;
  kind: TabKind;
  label: string;
  customerId: number | null;
  createdAt: string;
  /** Lignes non annulées, aux prix du moment. */
  lines: TabLineView[];
  total: number;
}

const sameLabel = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

const activeLines = (db: Database, tabId: number) =>
  db
    .select()
    .from(schema.boissonTabLines)
    .where(and(eq(schema.boissonTabLines.tabId, tabId), isNull(schema.boissonTabLines.cancelledAt)))
    .orderBy(asc(schema.boissonTabLines.id));

async function requireOpenTab(db: Database, tabId: number) {
  const tab = await db.select().from(schema.boissonTabs).where(eq(schema.boissonTabs.id, tabId)).get();
  if (!tab) throw new Error(t("boissons.errors.tabNotFound"));
  if (tab.status !== "open") throw new Error(t("boissons.errors.tabClosed"));
  return tab;
}

/** Article, prix ambiant et frais, taux et fiche boisson de chaque variante. */
async function drinksOfVariants(db: Database, variantIds: number[]) {
  if (variantIds.length === 0) return new Map<number, Drink>();
  const rows = await db
    .select({ variant: schema.productVariants, product: schema.products, profile: schema.boissonProfiles })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .innerJoin(schema.boissonProfiles, eq(schema.boissonProfiles.productId, schema.products.id))
    .where(inArray(schema.productVariants.id, variantIds));
  return new Map<number, Drink>(
    rows.map((r) => [r.variant.id, { name: r.product.name, unitPrice: r.variant.priceOverride ?? r.product.salePrice, taxRate: r.product.taxRate, profile: r.profile }]),
  );
}
interface Drink {
  name: string;
  unitPrice: number;
  taxRate: number | null;
  profile: typeof schema.boissonProfiles.$inferSelect;
}

export async function listOpenTabs(db: Database, storeId: number): Promise<TabView[]> {
  const tabs = await db
    .select()
    .from(schema.boissonTabs)
    .where(and(eq(schema.boissonTabs.storeId, storeId), eq(schema.boissonTabs.status, "open")))
    .orderBy(asc(schema.boissonTabs.id));
  if (tabs.length === 0) return [];
  const lines = await db
    .select()
    .from(schema.boissonTabLines)
    .where(and(inArray(schema.boissonTabLines.tabId, tabs.map((x) => x.id)), isNull(schema.boissonTabLines.cancelledAt)))
    .orderBy(asc(schema.boissonTabLines.id));
  const drinks = await drinksOfVariants(db, [...new Set(lines.map((l) => l.variantId))]);
  return tabs.map((tab) => {
    const views = lines
      .filter((l) => l.tabId === tab.id)
      .map((l) => {
        const drink = drinks.get(l.variantId);
        const unitPrice = drink ? bottlePriceOf(drink.profile, drink.unitPrice, l.cold) : 0;
        return { id: l.id, variantId: l.variantId, name: drink?.name ?? `#${l.variantId}`, quantity: l.quantity, cold: l.cold, unitPrice, total: roundMoney(unitPrice * l.quantity) };
      });
    return {
      id: tab.id,
      storeId: tab.storeId,
      kind: tab.kind as TabKind,
      label: tab.label,
      customerId: tab.customerId,
      createdAt: tab.createdAt,
      lines: views,
      total: roundMoney(views.reduce((n, l) => n + l.total, 0)),
    };
  });
}

/** Bouteilles servies et pas encore encaissées, par variante. Un inventaire doit les ajouter au comptage. */
export async function getOpenTabQuantities(db: Database, storeId: number, exceptTabId?: number): Promise<Map<number, number>> {
  const rows = await db
    .select({ tabId: schema.boissonTabs.id, variantId: schema.boissonTabLines.variantId, quantity: schema.boissonTabLines.quantity })
    .from(schema.boissonTabLines)
    .innerJoin(schema.boissonTabs, eq(schema.boissonTabs.id, schema.boissonTabLines.tabId))
    .where(and(eq(schema.boissonTabs.storeId, storeId), eq(schema.boissonTabs.status, "open"), isNull(schema.boissonTabLines.cancelledAt)));
  const map = new Map<number, number>();
  for (const row of rows) if (row.tabId !== exceptTabId) map.set(row.variantId, (map.get(row.variantId) ?? 0) + row.quantity);
  return map;
}

async function surfaceQuantity(db: Database, storeId: number, variantId: number): Promise<number> {
  const surface = (await ensureLocationsForStore(db, storeId)).surface_vente;
  const levels = await getStockLevels(db, storeId);
  return levels.find((l) => l.variantId === variantId && l.locationId === surface)?.quantity ?? 0;
}

export async function openTab(
  db: Database,
  input: { storeId: number; kind: TabKind; label?: string; customerId?: number | null; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (input.kind !== "table" && input.kind !== "ardoise") throw new Error(t("boissons.errors.tabNotFound"));
  return withTransaction(async () => {
    let label = input.label?.trim() ?? "";
    let customerId = input.customerId ?? null;
    if (input.kind === "ardoise") {
      if (customerId == null) throw new Error(t("boissons.errors.tabCustomerRequired"));
      const customer = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId)).get();
      if (!customer) throw new Error(t("boissons.errors.tabCustomerRequired"));
      label = customer.fullName;
    } else if (!label) {
      throw new Error(t("boissons.errors.tableRequired"));
    }
    const open = await db
      .select()
      .from(schema.boissonTabs)
      .where(and(eq(schema.boissonTabs.storeId, input.storeId), eq(schema.boissonTabs.status, "open"), eq(schema.boissonTabs.kind, input.kind)));
    if (open.some((x) => (input.kind === "ardoise" ? x.customerId === customerId : sameLabel(x.label, label)))) {
      throw new Error(t("boissons.errors.tabBusy", { label }));
    }
    return db.insert(schema.boissonTabs).values({ storeId: input.storeId, kind: input.kind, label, customerId, createdBy: input.userId }).returning().get();
  });
}

export async function addTabLine(
  db: Database,
  input: { tabId: number; variantId: number; quantity: number; cold?: boolean; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw new Error(t("boissons.errors.quantityPositive"));
  return withTransaction(async () => {
    const tab = await requireOpenTab(db, input.tabId);
    const drink = (await drinksOfVariants(db, [input.variantId])).get(input.variantId);
    if (!drink) throw new Error(t("boissons.errors.productNotFound"));
    const promised = (await getOpenTabQuantities(db, tab.storeId)).get(input.variantId) ?? 0;
    const available = (await surfaceQuantity(db, tab.storeId, input.variantId)) - promised;
    if (input.quantity > available) throw new Error(t("boissons.errors.tabStock", { name: drink.name, available: Math.max(0, available) }));
    return db
      .insert(schema.boissonTabLines)
      .values({ tabId: tab.id, variantId: input.variantId, quantity: input.quantity, cold: input.cold === true, createdBy: input.userId })
      .returning()
      .get();
  });
}

interface CancelInput {
  reason: string;
  userId: number;
  approval?: ApprovalInput;
}

/** Responsable (ou son code) exigé quel que soit le seuil. Vérifié hors transaction (un PIN faux garde son compteur). */
async function approveCancel(db: Database, input: CancelInput, value: number, actingPermissions: PermissionSet) {
  return requireApproval(db, {
    kind: "stock",
    amount: Math.max(0.01, value),
    userId: input.userId,
    actingPermissions,
    approval: input.approval,
    thresholdOverride: 0,
  });
}

/** Annule tout ou partie d'une ligne servie (saisie par erreur, boisson reprise). Le stock n'a pas bougé. */
export async function cancelTabLine(db: Database, input: CancelInput & { lineId: number; quantity?: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("boissons.errors.cancelReason"));
  const line = await db.select().from(schema.boissonTabLines).where(eq(schema.boissonTabLines.id, input.lineId)).get();
  if (!line) throw new Error(t("boissons.errors.tabNotFound"));
  const quantity = input.quantity ?? line.quantity;
  const drink = (await drinksOfVariants(db, [line.variantId])).get(line.variantId);
  const value = drink ? roundMoney(bottlePriceOf(drink.profile, drink.unitPrice, line.cold) * quantity) : 0;
  const approvedBy = await approveCancel(db, input, value, actingPermissions);
  await withTransaction(async () => {
    const current = await db.select().from(schema.boissonTabLines).where(eq(schema.boissonTabLines.id, line.id)).get();
    const tab = await requireOpenTab(db, line.tabId);
    if (!current || current.cancelledAt || !Number.isInteger(quantity) || quantity <= 0 || quantity > current.quantity) {
      throw new Error(t("boissons.errors.cancelQuantity"));
    }
    const cancelled = { cancelledAt: new Date().toISOString(), cancelledBy: input.userId, cancelReason: reason };
    if (quantity === current.quantity) {
      await db.update(schema.boissonTabLines).set(cancelled).where(eq(schema.boissonTabLines.id, line.id));
    } else {
      await db.update(schema.boissonTabLines).set({ quantity: current.quantity - quantity }).where(eq(schema.boissonTabLines.id, line.id));
      await db.insert(schema.boissonTabLines).values({ tabId: tab.id, variantId: current.variantId, quantity, cold: current.cold, createdBy: current.createdBy, ...cancelled });
    }
    await logAction(db, {
      userId: input.userId,
      action: "boisson_tab_line_cancel",
      entity: "boisson_tab",
      entityId: tab.id,
      metadata: { label: tab.label, variantId: current.variantId, quantity, amount: value, reason, approvedBy },
    });
  });
}

/** Ferme une addition sans l'encaisser. Vide : libre. Avec des boissons servies : motif et responsable. */
export async function cancelTab(db: Database, input: CancelInput & { tabId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const reason = input.reason.trim();
  const before = await requireOpenTab(db, input.tabId);
  const view = (await listOpenTabs(db, before.storeId)).find((x) => x.id === before.id)!;
  if (view.lines.length > 0 && !reason) throw new Error(t("boissons.errors.cancelReason"));
  const approvedBy = view.lines.length > 0 ? await approveCancel(db, input, view.total, actingPermissions) : null;
  await withTransaction(async () => {
    const tab = await requireOpenTab(db, input.tabId);
    const lines = await activeLines(db, tab.id);
    // Une boisson ajoutée entre-temps n'a pas été couverte par ce motif ni par cette approbation.
    if (lines.map((l) => `${l.id}:${l.quantity}`).join() !== view.lines.map((l) => `${l.id}:${l.quantity}`).join()) {
      throw new Error(t("boissons.errors.tabChanged"));
    }
    const at = new Date().toISOString();
    if (lines.length > 0) {
      await db
        .update(schema.boissonTabLines)
        .set({ cancelledAt: at, cancelledBy: input.userId, cancelReason: reason })
        .where(inArray(schema.boissonTabLines.id, lines.map((l) => l.id)));
      await logAction(db, {
        userId: input.userId,
        action: "boisson_tab_cancel",
        entity: "boisson_tab",
        entityId: tab.id,
        metadata: { label: tab.label, quantity: lines.reduce((n, l) => n + l.quantity, 0), amount: view.total, reason, approvedBy },
      });
    }
    await db
      .update(schema.boissonTabs)
      .set({ status: "cancelled", cancelReason: reason || null, closedBy: input.userId, closedAt: at })
      .where(eq(schema.boissonTabs.id, tab.id));
  });
}

export interface PayTabInput {
  tabId: number;
  userId: number;
  paymentMethod: "cash" | "card" | "mobile_money" | "credit";
  /** Client d'une table (emballages emportés ou crédit) ; l'ardoise garde le sien. */
  customerId?: number | null;
  /** Bouteilles que le client emporte (consignées) ; les autres restent au magasin, dans les vides. */
  taken?: { variantId: number; bottles: number }[];
  approval?: ApprovalInput;
}

/**
 * Encaisse une addition : une vente ordinaire dont l'extension clôt l'addition dans la même transaction. Ne s'appelle pas
 * depuis une autre transaction.
 */
export async function payTab(db: Database, input: PayTabInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_sales");
  const tab = await requireOpenTab(db, input.tabId);
  const lines = await activeLines(db, tab.id);
  if (lines.length === 0) throw new Error(t("boissons.errors.tabEmpty"));
  const drinks = await drinksOfVariants(db, [...new Set(lines.map((l) => l.variantId))]);
  const settings = await getSettings(db);

  // Une ligne de vente par boisson et par température.
  const grouped = new Map<string, { variantId: number; cold: boolean; quantity: number }>();
  for (const line of lines) {
    const key = `${line.variantId}:${line.cold}`;
    grouped.set(key, { variantId: line.variantId, cold: line.cold, quantity: (grouped.get(key)?.quantity ?? 0) + line.quantity });
  }
  const items: CreateSaleInput["items"] = [...grouped.values()].map((g) => {
    const drink = drinks.get(g.variantId);
    if (!drink) throw new Error(t("boissons.errors.productNotFound"));
    return {
      variantId: g.variantId,
      quantity: g.quantity,
      unitPrice: bottlePriceOf(drink.profile, drink.unitPrice, g.cold),
      taxRate: settings.taxEnabled ? (drink.taxRate ?? settings.defaultTaxRate ?? 0) : 0,
      ...(g.cold && drink.profile.coldPrice > 0 ? { pack: { name: t("boissons.cold"), factor: 1 } } : {}),
    };
  });
  const served = new Map<number, number>();
  for (const line of lines) served.set(line.variantId, (served.get(line.variantId) ?? 0) + line.quantity);
  const taken = new Map((input.taken ?? []).map((x) => [x.variantId, x.bottles]));
  for (const [variantId, bottles] of taken) {
    if (!Number.isInteger(bottles) || bottles < 0 || bottles > (served.get(variantId) ?? 0)) throw new Error(t("boissons.errors.takenExceedsServed"));
  }
  const data: BoissonsSaleData = {
    lines: [...served].map(([variantId, quantity]) => ({
      variantId,
      crates: 0,
      bottlesReturned: drinks.get(variantId)!.profile.bottleContainerId == null ? 0 : quantity - (taken.get(variantId) ?? 0),
      cratesReturned: 0,
    })),
  };
  const locations = await ensureLocationsForStore(db, tab.storeId);
  return createSale(
    db,
    {
      userId: input.userId,
      customerId: tab.customerId ?? input.customerId ?? null,
      saleMode: "pos",
      items,
      paymentMethod: input.paymentMethod,
      amountPaid: input.paymentMethod === "credit" ? 0 : undefined,
      surfaceLocationId: locations.surface_vente,
      storeId: tab.storeId,
      extensions: { [BOISSONS_MODULE_ID]: data, [BOISSONS_TAB_ID]: { tabId: tab.id } },
      approval: input.approval,
    },
    actingPermissions,
  );
}

registerSaleExtension(BOISSONS_TAB_ID, async (ctx) => {
  const tab = await requireOpenTab(ctx.db, (ctx.data as { tabId: number }).tabId);
  const totals = (rows: { variantId: number; quantity: number }[]) => {
    const map = new Map<number, number>();
    for (const row of rows) map.set(row.variantId, (map.get(row.variantId) ?? 0) + row.quantity);
    return JSON.stringify([...map].sort((a, b) => a[0] - b[0]));
  };
  if (tab.storeId !== ctx.storeId || totals(await activeLines(ctx.db, tab.id)) !== totals(ctx.items)) {
    throw new Error(t("boissons.errors.tabChanged"));
  }
  await ctx.db
    .update(schema.boissonTabs)
    .set({ status: "paid", saleId: ctx.saleId, closedBy: ctx.userId, closedAt: new Date().toISOString() })
    .where(eq(schema.boissonTabs.id, tab.id));
});

// Aucune vente ne doit emporter ce qui est servi sur une addition ouverte : elle ne pourrait plus être encaissée. Le
// crochet s'exécute après les sorties de la vente, dans sa transaction.
registerSaleHook(BOISSONS_TAB_ID, async (ctx) => {
  if (isRelayDevice()) return;
  const held = await getOpenTabQuantities(ctx.db, ctx.storeId, (ctx.data as { tabId?: number } | undefined)?.tabId);
  if (held.size === 0) return;
  const surface = (await ensureLocationsForStore(ctx.db, ctx.storeId)).surface_vente;
  const sold = [...new Set(ctx.items.filter((i) => (i.locationId ?? surface) === surface).map((i) => i.variantId))].filter((id) => held.has(id));
  for (const variantId of sold) {
    const left = await surfaceQuantity(ctx.db, ctx.storeId, variantId);
    if (left < held.get(variantId)!) {
      const drink = (await drinksOfVariants(ctx.db, [variantId])).get(variantId);
      throw new Error(t("boissons.errors.servedOnTabs", { name: drink?.name ?? "", count: held.get(variantId) }));
    }
  }
});

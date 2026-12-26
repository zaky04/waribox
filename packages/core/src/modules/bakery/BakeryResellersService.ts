import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, ne } from "drizzle-orm";
import { inChunks } from "../../domain/periodReads";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import type { ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { recordCreditRepayment } from "../../services/CreditsService";
import { findOrCreateCustomerByNameAndPhone } from "../../services/CustomersService";
import { createRefund, getRefundedQuantities } from "../../services/RefundsService";
import { registerPriceRule } from "../../services/saleExtensions";
import { createSale } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore } from "../../services/StockService";
import { listRecipes } from "./BakeryService";

// Revendeurs et dépôts de pain. Rien de parallèle au cœur : un revendeur est un CLIENT, une livraison est une VENTE (à
// crédit ou payée), les invendus repris sont un REMBOURSEMENT avec remise en stock (la dette baisse d'abord), le
// paiement est un règlement de CRÉANCE. La commission est une remise sur le prix public, ou un prix convenu par produit.

export type ResellerPaymentMethod = "cash" | "card" | "mobile_money";

export interface ResellerPrice {
  variantId: number;
  price: number;
}

export interface ResellerView {
  id: number;
  customerId: number;
  name: string;
  phone: string | null;
  discountPercent: number;
  isActive: boolean;
  prices: ResellerPrice[];
  /** Ce qu'il doit dans la boutique. */
  due: number;
}

export interface ResellerProduct {
  variantId: number;
  name: string;
  publicPrice: number;
  price: number;
}

/** Prix d'un revendeur : le prix convenu, sinon le prix public moins sa commission. */
export function resellerPrice(publicPrice: number, discountPercent: number, agreed?: number): number {
  return agreed ?? roundMoney(publicPrice * (1 - discountPercent / 100));
}

/** Les produits livrables (finis, des recettes actives) au prix de ce revendeur, plus ceux qui ont un prix convenu. */
export async function listResellerProducts(db: Database, resellerId: number): Promise<ResellerProduct[]> {
  const reseller = await db.select().from(schema.bakeryResellers).where(eq(schema.bakeryResellers.id, resellerId)).get();
  if (!reseller) throw new Error(t("bakery.resellers.errors.notFound"));
  const agreed = new Map((await pricesOf(db, [resellerId])).map((p) => [p.variantId, p.price] as const));
  const products = (await listRecipes(db, { activeOnly: true }))
    .filter((r) => !r.isIntermediate)
    .flatMap((r) => [
      { variantId: r.outputVariantId, name: r.outputName, publicPrice: r.salePrice },
      ...r.sizes.map((z) => ({ variantId: z.outputVariantId, name: z.outputName, publicPrice: z.salePrice })),
    ]);
  return products.map((p) => ({ ...p, price: resellerPrice(p.publicPrice, reseller.discountPercent, agreed.get(p.variantId)) }));
}

const pricesOf = (db: Database, resellerIds: number[]) =>
  inChunks(resellerIds, (ids) => db.select().from(schema.bakeryResellerPrices).where(inArray(schema.bakeryResellerPrices.resellerId, ids)));

const openCredits = (db: Database, customerId: number, storeId: number) =>
  db
    .select()
    .from(schema.customerCredits)
    .where(and(eq(schema.customerCredits.customerId, customerId), eq(schema.customerCredits.storeId, storeId), ne(schema.customerCredits.status, "settled")))
    .orderBy(asc(schema.customerCredits.id));

export async function listResellers(db: Database, storeId: number): Promise<ResellerView[]> {
  const rows = await db
    .select({ r: schema.bakeryResellers, name: schema.customers.fullName, phone: schema.customers.phone })
    .from(schema.bakeryResellers)
    .innerJoin(schema.customers, eq(schema.customers.id, schema.bakeryResellers.customerId))
    .orderBy(asc(schema.customers.fullName));
  const prices = await pricesOf(db, rows.map(({ r }) => r.id));
  const views: ResellerView[] = [];
  for (const { r, name, phone } of rows) {
    const due = roundMoney((await openCredits(db, r.customerId, storeId)).reduce((sum, c) => sum + c.remainingBalance, 0));
    views.push({
      id: r.id,
      customerId: r.customerId,
      name,
      phone,
      discountPercent: r.discountPercent,
      isActive: r.isActive,
      prices: prices.filter((p) => p.resellerId === r.id).map((p) => ({ variantId: p.variantId, price: p.price })),
      due,
    });
  }
  return views;
}

export interface SaveResellerInput {
  /** Absent = nouveau revendeur. */
  id?: number;
  /** Nouveau revendeur : un client existant, ou un nom (retrouvé par téléphone ou nom, sinon créé). */
  customerId?: number;
  customerName?: string;
  customerPhone?: string;
  discountPercent: number;
  prices: ResellerPrice[];
  userId?: number;
}

// Fixer une commission ou un prix convenu est une décision de prix.
export async function saveReseller(db: Database, input: SaveResellerInput, actingPermissions: PermissionSet): Promise<number> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "edit_product_prices");
  if (!(Number.isFinite(input.discountPercent) && input.discountPercent >= 0 && input.discountPercent < 100)) {
    throw new Error(t("bakery.resellers.errors.discountInvalid"));
  }
  const seen = new Set<number>();
  for (const price of input.prices) {
    assertValidAmount(price.price);
    if (seen.has(price.variantId)) throw new Error(t("bakery.errors.duplicateIngredient"));
    seen.add(price.variantId);
  }
  return withTransaction(async () => {
    let id = input.id;
    if (id == null) {
      const customer = input.customerId
        ? await db.select().from(schema.customers).where(eq(schema.customers.id, input.customerId)).get()
        : input.customerName?.trim()
          ? await findOrCreateCustomerByNameAndPhone(db, input.customerName.trim(), input.customerPhone?.trim() || undefined)
          : undefined;
      if (!customer) throw new Error(t("bakery.resellers.errors.customerRequired"));
      const taken = await db.select({ id: schema.bakeryResellers.id }).from(schema.bakeryResellers).where(eq(schema.bakeryResellers.customerId, customer.id)).get();
      if (taken) throw new Error(t("bakery.resellers.errors.exists"));
      id = (await db.insert(schema.bakeryResellers).values({ customerId: customer.id, discountPercent: input.discountPercent }).returning().get()).id;
    } else {
      const updated = await db.update(schema.bakeryResellers).set({ discountPercent: input.discountPercent }).where(eq(schema.bakeryResellers.id, id)).returning().get();
      if (!updated) throw new Error(t("bakery.resellers.errors.notFound"));
    }
    await db.delete(schema.bakeryResellerPrices).where(eq(schema.bakeryResellerPrices.resellerId, id));
    for (const price of input.prices) {
      await db.insert(schema.bakeryResellerPrices).values({ resellerId: id, variantId: price.variantId, price: roundMoney(price.price) });
    }
    await logAction(db, { userId: input.userId, action: "save_bakery_reseller", entity: "bakery_reseller", entityId: id, metadata: { discountPercent: input.discountPercent, items: input.prices.length } });
    return id;
  });
}

export async function setResellerActive(db: Database, resellerId: number, isActive: boolean, userId: number | undefined, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "edit_product_prices");
  const updated = await db.update(schema.bakeryResellers).set({ isActive }).where(eq(schema.bakeryResellers.id, resellerId)).returning().get();
  if (!updated) throw new Error(t("bakery.resellers.errors.notFound"));
  await logAction(db, { userId, action: "set_bakery_reseller_active", entity: "bakery_reseller", entityId: resellerId, metadata: { isActive } });
}

export interface DeliverToResellerInput {
  resellerId: number;
  storeId: number;
  lines: { variantId: number; quantity: number }[];
  /** Payé à la livraison (défaut : rien, tout à crédit). */
  amountPaid?: number;
  paymentMethod?: ResellerPaymentMethod;
  userId: number;
  approval?: ApprovalInput;
}

/**
 * Livraison : une vente ordinaire au nom du revendeur, au prix calculé ICI. Plafond de crédit, droit de vendre à
 * crédit, stock et périmés sont ceux de toute vente.
 */
export async function deliverToReseller(db: Database, input: DeliverToResellerInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  const reseller = await db.select().from(schema.bakeryResellers).where(eq(schema.bakeryResellers.id, input.resellerId)).get();
  if (!reseller) throw new Error(t("bakery.resellers.errors.notFound"));
  if (!reseller.isActive) throw new Error(t("bakery.resellers.errors.inactive"));
  const lines = input.lines.filter((l) => l.quantity !== 0);
  if (lines.length === 0) throw new Error(t("bakery.resellers.errors.linesRequired"));
  const products = new Map((await listResellerProducts(db, reseller.id)).map((p) => [p.variantId, p] as const));
  const settings = await getSettings(db);
  const items = [];
  for (const line of lines) {
    if (!(Number.isFinite(line.quantity) && line.quantity > 0)) throw new Error(t("bakery.errors.quantityInvalid"));
    const product = products.get(line.variantId);
    if (!product) throw new Error(t("bakery.errors.productNotFound"));
    const tax = await db
      .select({ taxRate: schema.products.taxRate })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.productVariants.id, line.variantId))
      .get();
    items.push({ variantId: line.variantId, quantity: line.quantity, unitPrice: product.price, taxRate: settings.taxEnabled ? (tax?.taxRate ?? settings.defaultTaxRate ?? 0) : 0 });
  }
  const amountPaid = roundMoney(input.amountPaid ?? 0);
  assertValidAmount(amountPaid, { allowZero: true });
  const locations = await ensureLocationsForStore(db, input.storeId);
  return createSale(
    db,
    {
      userId: input.userId,
      customerId: reseller.customerId,
      saleMode: "form",
      items,
      amountPaid,
      paymentMethod: input.paymentMethod ?? "cash",
      surfaceLocationId: locations.surface_vente,
      storeId: input.storeId,
      approval: input.approval,
    },
    actingPermissions,
  );
}

export interface ResellerDelivery {
  saleId: number;
  number: string;
  createdAt: string;
  total: number;
  /** Encore dû sur cette livraison. */
  due: number;
  lines: { saleItemId: number; variantId: number; name: string; quantity: number; returned: number; unitPrice: number }[];
}

/** Les dernières ventes faites à ce revendeur dans la boutique. */
export async function listResellerDeliveries(db: Database, resellerId: number, storeId: number, limit = 15): Promise<ResellerDelivery[]> {
  const reseller = await db.select().from(schema.bakeryResellers).where(eq(schema.bakeryResellers.id, resellerId)).get();
  if (!reseller) throw new Error(t("bakery.resellers.errors.notFound"));
  const sales = await db
    .select()
    .from(schema.sales)
    .where(and(eq(schema.sales.customerId, reseller.customerId), eq(schema.sales.storeId, storeId)))
    .orderBy(desc(schema.sales.id))
    .limit(limit);
  const credits = await openCredits(db, reseller.customerId, storeId);
  const deliveries: ResellerDelivery[] = [];
  for (const sale of sales) {
    const lines = await db
      .select({ item: schema.saleItems, name: schema.products.name })
      .from(schema.saleItems)
      .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.saleItems.variantId))
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.saleItems.saleId, sale.id))
      .orderBy(asc(schema.saleItems.id));
    const refunded = await getRefundedQuantities(db, sale.id);
    deliveries.push({
      saleId: sale.id,
      number: sale.number,
      createdAt: sale.createdAt,
      total: sale.total,
      due: roundMoney(credits.filter((c) => c.saleId === sale.id).reduce((sum, c) => sum + c.remainingBalance, 0)),
      lines: lines.map(({ item, name }) => ({ saleItemId: item.id, variantId: item.variantId, name, quantity: item.quantity, returned: refunded[item.id] ?? 0, unitPrice: item.unitPrice })),
    });
  }
  return deliveries;
}

/**
 * Invendus repris : remboursement de la livraison avec remise en stock. Ce que le revendeur devait baisse d'abord ;
 * de l'argent n'est rendu que s'il avait déjà payé. Le pain repris repasse par la fin de journée (invendus).
 */
export async function returnResellerUnsold(
  db: Database,
  input: { resellerId: number; saleId: number; lines: { saleItemId: number; quantity: number }[]; userId: number; approval?: ApprovalInput },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  const reseller = await db.select().from(schema.bakeryResellers).where(eq(schema.bakeryResellers.id, input.resellerId)).get();
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, input.saleId)).get();
  if (!reseller || !sale || sale.customerId !== reseller.customerId) throw new Error(t("bakery.resellers.errors.deliveryNotFound"));
  return createRefund(
    db,
    {
      saleId: sale.id,
      userId: input.userId,
      reason: t("bakery.resellers.returnReason"),
      method: "cash",
      items: input.lines.filter((l) => l.quantity > 0).map((l) => ({ saleItemId: l.saleItemId, quantity: l.quantity, restock: true })),
      approval: input.approval,
    },
    actingPermissions,
  );
}

/** Le revendeur paie : réparti sur ses créances les plus anciennes (un règlement ordinaire par créance). */
export async function collectResellerPayment(
  db: Database,
  input: { resellerId: number; storeId: number; amount: number; method: ResellerPaymentMethod; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  assertValidAmount(input.amount);
  const reseller = await db.select().from(schema.bakeryResellers).where(eq(schema.bakeryResellers.id, input.resellerId)).get();
  if (!reseller) throw new Error(t("bakery.resellers.errors.notFound"));
  const credits = (await openCredits(db, reseller.customerId, input.storeId)).filter((c) => c.remainingBalance > 0);
  const due = roundMoney(credits.reduce((sum, c) => sum + c.remainingBalance, 0));
  let left = roundMoney(input.amount);
  if (left > due + 0.005) throw new Error(t("bakery.resellers.errors.tooMuch"));
  for (const credit of credits) {
    if (left <= 0.005) break;
    const amount = roundMoney(Math.min(left, credit.remainingBalance));
    await recordCreditRepayment(db, { creditId: credit.id, amount, method: input.method, userId: input.userId }, actingPermissions);
    left = roundMoney(left - amount);
  }
}

// Le prix d'un revendeur est autorisé à la vente (sinon il passerait pour une remise à approuver), pour lui seulement.
registerPriceRule("bakery-resellers", async (db, lines, { customerId }) => {
  const none = lines.map(() => null);
  if (customerId == null || (await getSettings(db)).sectorType !== "boulangerie") return none;
  const reseller = await db
    .select()
    .from(schema.bakeryResellers)
    .where(and(eq(schema.bakeryResellers.customerId, customerId), eq(schema.bakeryResellers.isActive, true)))
    .get();
  if (!reseller) return none;
  const products = new Map((await listResellerProducts(db, reseller.id)).map((p) => [p.variantId, p.price] as const));
  return lines.map((line) => products.get(line.variantId) ?? null);
});

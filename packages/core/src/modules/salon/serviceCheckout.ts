import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { asc, eq, inArray } from "drizzle-orm";
import { inChunks } from "../../domain/periodReads";
import type { PermissionSet } from "../../domain/permissions";
import type { ApprovalInput } from "../../services/ApprovalService";
import { getActivePromotionsWithProducts } from "../../services/PromotionsService";
import { createSale, type PaymentMethod } from "../../services/SalesService";
import { getSettings } from "../../services/SettingsService";
import { ensureLocationsForStore } from "../../services/StockService";
import { priceCheckout } from "./checkoutPricing";
import { getStaffOfStore, recordCommission } from "./SalonCommissions";
import { getSalonServiceVariantIds } from "./SalonService";

// Encaissement de prestations préparées d'avance (rendez-vous du salon, véhicule du lavage) et écriture des commissions.

/** Part d'un employé dans une prestation faite à plusieurs (`share` entre 0 et 1). */
export interface CommissionShare {
  staffId: number;
  share: number;
}

/** Qui a fait la prestation d'une ligne : une personne, plusieurs, ou personne. */
export type LineStaff = number | CommissionShare[] | null;

export interface ServiceLineInput {
  variantId: number;
  quantity: number;
}

export interface ServiceCheckoutOptions {
  userId: number;
  paymentMethod: PaymentMethod;
  amountPaid?: number;
  discount?: number;
  /** Promotions en cours que le caissier a laissées cochées. */
  promotionIds?: number[];
  /** Points de fidélité du client à échanger. */
  redeemPoints?: number;
  customerId?: number | null;
  newCustomerName?: string;
  /** Produits vendus en même temps (sortent du stock, sans commission). */
  products?: ServiceLineInput[];
  approval?: ApprovalInput;
}

/**
 * Commissions d'une vente qui vient d'être écrite (dans sa transaction) : qui a fait chaque ligne, dans l'ordre.
 * `extraBase` : ce qui a été offert sur une ligne et compte quand même pour la commission.
 */
export async function recordSaleCommissions(db: Database, saleId: number, storeId: number, staffByLine: LineStaff[], extraBase: number[] = []): Promise<void> {
  if (staffByLine.every((s) => s == null)) return;
  const sale = (await db.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get())!;
  const saleLines = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId)).orderBy(asc(schema.saleItems.id));
  const services = new Set(await getSalonServiceVariantIds(db, saleLines.map((l) => l.variantId)));
  for (const [index, who] of staffByLine.entries()) {
    const item = saleLines[index];
    if (who == null || !item) continue;
    if (!services.has(item.variantId)) throw new Error(t("salon.errors.notAService"));
    const shares = typeof who === "number" ? [{ staffId: who, share: 1 }] : who;
    const staff = await Promise.all(shares.map((s) => getStaffOfStore(db, s.staffId, storeId)));
    await recordCommission(db, { sale, item, shares: shares.map((s, i) => ({ staff: staff[i]!, share: s.share })), extraBase: extraBase[index] });
  }
}

/**
 * Vente ordinaire (prix du catalogue, promotions et points comme à la caisse) des prestations réservées, plus les
 * produits ajoutés. `extension` reçoit `staffByLine` : l'employé pour les prestations réservées, personne pour le reste.
 */
export async function sellBookedServices(
  db: Database,
  input: ServiceCheckoutOptions & {
    storeId: number;
    staffId: number | CommissionShare[];
    booked: ServiceLineInput[];
    /** Ligne réservée dont une unité est offerte. */
    freeLine?: number;
    extension: { id: string; data: Record<string, unknown> };
  },
  actingPermissions: PermissionSet,
) {
  const lines = [...input.booked.map((b) => ({ variantId: b.variantId, quantity: b.quantity })), ...(input.products ?? [])];
  const catalogue = await inChunks([...new Set(lines.map((l) => l.variantId))], (ids) =>
    db
      .select({ id: schema.productVariants.id, productId: schema.productVariants.productId, override: schema.productVariants.priceOverride, salePrice: schema.products.salePrice, taxRate: schema.products.taxRate })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  const byId = new Map(catalogue.map((c) => [c.id, c] as const));
  const settings = await getSettings(db);
  const priced = lines.map((l) => {
    const row = byId.get(l.variantId);
    return {
      variantId: l.variantId,
      productId: row?.productId ?? 0,
      quantity: l.quantity,
      unitPrice: row ? (row.override ?? row.salePrice) : 0,
      taxRate: settings.taxEnabled ? (row?.taxRate ?? settings.defaultTaxRate ?? 0) : 0,
    };
  });
  const price = priceCheckout({
    lines: priced,
    promotions: settings.enablePromotions ? await getActivePromotionsWithProducts(db) : [],
    promotionIds: input.promotionIds ?? [],
    discount: input.discount,
    redeemPoints: input.redeemPoints,
    availablePoints: input.customerId
      ? (await db.select({ points: schema.customers.loyaltyPoints }).from(schema.customers).where(eq(schema.customers.id, input.customerId)).get())?.points
      : 0,
    loyaltyRatio: settings.loyaltyPointsRatio,
    freeLine: input.freeLine,
  });
  // Plus de points demandés que possible : on le dit plutôt que d'en échanger moins en silence.
  if ((input.redeemPoints ?? 0) > price.redeemPoints + 1e-9) throw new Error(t("salon.errors.points", { max: price.redeemPoints }));
  const items = priced.map(({ productId: _productId, ...line }, i) => ({ ...line, discount: price.lineDiscounts[i] || undefined }));
  const locations = await ensureLocationsForStore(db, input.storeId);
  return createSale(
    db,
    {
      userId: input.userId,
      customerId: input.customerId,
      newCustomerName: input.newCustomerName,
      saleMode: "pos",
      items,
      discount: (input.discount ?? 0) + price.invoicePromoDiscount || undefined,
      redeemPoints: price.redeemPoints || undefined,
      paymentMethod: input.paymentMethod,
      amountPaid: input.amountPaid,
      surfaceLocationId: locations.surface_vente,
      storeId: input.storeId,
      approval: input.approval,
      extensions: {
        [input.extension.id]: {
          ...input.extension.data,
          ...(input.freeLine != null ? { free: { line: input.freeLine, amount: price.freeAmount } } : {}),
          staffByLine: lines.map((_, i) => (i < input.booked.length ? input.staffId : null)),
        },
      },
    },
    actingPermissions,
  );
}

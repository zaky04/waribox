import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq, inArray } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { registerQuantityOffers } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";

// Offres par quantité du supermarché : « 3 pour 2 » (le prix suit le catalogue) ou « N pour un prix ». Le calcul est dans
// domain/quantityOffer.ts ; la vente les contrôle et le remboursement relit les termes gardés sur la ligne vendue.
// Réglage réservé au Maître (table incluse dans l'instantané).

export type QuantityOffer = typeof schema.supermarketOffers.$inferSelect;

const isLive = (offer: QuantityOffer, today: string) => (!offer.startDate || offer.startDate <= today) && (!offer.endDate || today <= offer.endDate);

registerQuantityOffers("supermarche", async (db, variantIds) => {
  if ((await getSettings(db)).sectorType !== "supermarche") return [];
  const today = todayISO();
  const rows = await db.select().from(schema.supermarketOffers).where(inArray(schema.supermarketOffers.variantId, variantIds));
  return rows.filter((offer) => isLive(offer, today));
});

export interface QuantityOfferInput {
  variantId: number;
  groupQuantity: number;
  /** « N pour M » : M unités payées. */
  payQuantity?: number | null;
  /** « N pour un prix » : prix TTC du lot. */
  groupPrice?: number | null;
  startDate?: string | null;
  endDate?: string | null;
  userId?: number;
}

/** Crée ou remplace l'offre d'un produit. */
export async function setQuantityOffer(db: Database, input: QuantityOfferInput, actingPermissions: PermissionSet): Promise<QuantityOffer> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_promotions");
  const payQuantity = input.payQuantity ?? null;
  const groupPrice = input.groupPrice ?? null;
  if (!(Number.isInteger(input.groupQuantity) && input.groupQuantity >= 2)) throw new Error(t("supermarche.errors.offerQuantity"));
  if ((payQuantity == null) === (groupPrice == null)) throw new Error(t("supermarche.errors.offerKind"));
  if (payQuantity != null && !(Number.isInteger(payQuantity) && payQuantity >= 1 && payQuantity < input.groupQuantity)) {
    throw new Error(t("supermarche.errors.offerPay"));
  }
  const startDate = input.startDate || null;
  const endDate = input.endDate || null;
  if (startDate && endDate && startDate > endDate) throw new Error(t("coreErrors.promotions.dateOrder"));
  return withTransaction(async () => {
    const row = await db
      .select({ override: schema.productVariants.priceOverride, salePrice: schema.products.salePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.productVariants.id, input.variantId))
      .get();
    if (!row) throw new Error(t("supermarche.errors.productNotFound"));
    const unitPrice = row.override ?? row.salePrice;
    if (groupPrice != null && !(Number.isFinite(groupPrice) && groupPrice > 0 && groupPrice < unitPrice * input.groupQuantity)) {
      throw new Error(t("supermarche.errors.offerPrice"));
    }
    const values = { variantId: input.variantId, groupQuantity: input.groupQuantity, payQuantity, groupPrice, startDate, endDate };
    const offer = await db
      .insert(schema.supermarketOffers)
      .values(values)
      .onConflictDoUpdate({ target: schema.supermarketOffers.variantId, set: values })
      .returning()
      .get();
    await logAction(db, {
      userId: input.userId,
      action: "supermarket_offer",
      entity: "product",
      entityId: input.variantId,
      metadata: { variantId: input.variantId, quantity: input.groupQuantity, ...(payQuantity != null ? { payQuantity } : { price: groupPrice }) },
    });
    return offer;
  });
}

export async function removeQuantityOffer(db: Database, variantId: number, actingPermissions: PermissionSet, userId?: number) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_promotions");
  await db.delete(schema.supermarketOffers).where(eq(schema.supermarketOffers.variantId, variantId));
  await logAction(db, { userId, action: "supermarket_offer_removed", entity: "product", entityId: variantId, metadata: { variantId } });
}

export async function listQuantityOffers(db: Database): Promise<QuantityOffer[]> {
  return db.select().from(schema.supermarketOffers);
}

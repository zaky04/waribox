import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq } from "drizzle-orm";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertValidAmount } from "../../domain/validation";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerServiceBase } from "../salon/SalonService";

// Tarifs par gabarit de véhicule (moto, berline, 4×4…). Chaque tarif est une VARIANTE de la prestation, avec son prix :
// la caisse, le contrôle des prix, les commissions et les marges le traitent comme n'importe quelle prestation. Il suit
// la fiche de produits et les taux de commission de la prestation de base (voir registerServiceBase). Le prix de la
// prestation elle-même sert quand le gabarit n'est pas choisi ou n'a pas de tarif.

export type WashSize = typeof schema.washSizes.$inferSelect;
export type WashSizePrice = { serviceVariantId: number; sizeId: number; variantId: number; price: number };

export async function listWashSizes(db: Database): Promise<WashSize[]> {
  return db.select().from(schema.washSizes).where(eq(schema.washSizes.isActive, true)).orderBy(asc(schema.washSizes.id));
}

/** Tarifs en vigueur (gabarits et variantes actifs). */
export async function listWashSizePrices(db: Database): Promise<WashSizePrice[]> {
  const rows = await db
    .select({
      serviceVariantId: schema.washSizePrices.serviceVariantId,
      sizeId: schema.washSizePrices.sizeId,
      variantId: schema.washSizePrices.variantId,
      override: schema.productVariants.priceOverride,
      variantActive: schema.productVariants.isActive,
      sizeActive: schema.washSizes.isActive,
    })
    .from(schema.washSizePrices)
    .innerJoin(schema.washSizes, eq(schema.washSizes.id, schema.washSizePrices.sizeId))
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.washSizePrices.variantId));
  return rows
    .filter((r) => r.variantActive && r.sizeActive)
    .map((r) => ({ serviceVariantId: r.serviceVariantId, sizeId: r.sizeId, variantId: r.variantId, price: r.override ?? 0 }));
}

/** Prestation de base de chaque variante de tarif (retirées comprises), pour les tickets déjà saisis. */
export async function getWashBaseVariants(db: Database): Promise<Map<number, number>> {
  const rows = await db.select().from(schema.washSizePrices);
  return new Map(rows.map((r) => [r.variantId, r.serviceVariantId]));
}

registerServiceBase(async (db, variantId) => (await getWashBaseVariants(db)).get(variantId) ?? null);

export async function saveWashSize(db: Database, input: { name: string; userId: number }, actingPermissions: PermissionSet): Promise<WashSize> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const name = input.name.trim();
  if (!name) throw new Error(t("salon.errors.name"));
  return withTransaction(async () => {
    const all = await db.select().from(schema.washSizes);
    const same = all.find((s) => s.name.toLocaleLowerCase() === name.toLocaleLowerCase());
    if (same?.isActive) throw new Error(t("lavage.errors.sizeExists"));
    // Un gabarit retiré puis recréé revient, avec ses anciens tarifs désactivés.
    const size = same
      ? await db.update(schema.washSizes).set({ isActive: true }).where(eq(schema.washSizes.id, same.id)).returning().get()
      : await db.insert(schema.washSizes).values({ name }).returning().get();
    await logAction(db, { userId: input.userId, action: "save_wash_size", entity: "wash_size", entityId: size!.id, metadata: { name: size!.name } });
    return size!;
  });
}

/** Retire un gabarit : ses tarifs ne sont plus proposés (les tickets et ventes passés les gardent). */
export async function removeWashSize(db: Database, input: { sizeId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await withTransaction(async () => {
    const size = await db.select().from(schema.washSizes).where(eq(schema.washSizes.id, input.sizeId)).get();
    if (!size) throw new Error(t("lavage.errors.sizeNotFound"));
    await db.update(schema.washSizes).set({ isActive: false }).where(eq(schema.washSizes.id, size.id));
    for (const row of await db.select().from(schema.washSizePrices).where(eq(schema.washSizePrices.sizeId, size.id))) {
      await db.update(schema.productVariants).set({ isActive: false }).where(eq(schema.productVariants.id, row.variantId));
    }
    await logAction(db, { userId: input.userId, action: "remove_wash_size", entity: "wash_size", entityId: size.id, metadata: { name: size.name } });
  });
}

export interface SetWashSizePriceInput {
  serviceVariantId: number;
  sizeId: number;
  /** null = pas de tarif particulier pour ce gabarit. */
  price: number | null;
  userId: number;
  approval?: ApprovalInput;
}

export async function setWashSizePrice(db: Database, input: SetWashSizePriceInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  requirePermission(actingPermissions, "edit_product_prices");
  if (input.price !== null) assertValidAmount(input.price, { allowZero: true });
  const find = async () => {
    const service = await db
      .select({
        productId: schema.productVariants.productId,
        salePrice: schema.products.salePrice,
        override: schema.productVariants.priceOverride,
        duration: schema.salonServices.durationMinutes,
      })
      .from(schema.salonServices)
      .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.salonServices.variantId))
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.salonServices.variantId, input.serviceVariantId))
      .get();
    // Pas de tarif sur un tarif : seule une prestation de base en porte.
    if (!service || (await getWashBaseVariants(db)).has(input.serviceVariantId)) throw new Error(t("salon.errors.notAService"));
    const row = await db
      .select({ variantId: schema.washSizePrices.variantId, price: schema.productVariants.priceOverride, isActive: schema.productVariants.isActive })
      .from(schema.washSizePrices)
      .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.washSizePrices.variantId))
      .where(and(eq(schema.washSizePrices.serviceVariantId, input.serviceVariantId), eq(schema.washSizePrices.sizeId, input.sizeId)))
      .get();
    const basePrice = service.override ?? service.salePrice;
    return { service, row, change: Math.abs((input.price ?? basePrice) - (row?.isActive ? (row.price ?? basePrice) : basePrice)) };
  };
  // Hors transaction : un PIN refusé doit laisser son compteur d'essais.
  const { change } = await find();
  const approvedBy =
    change > 0.001 ? await requireApproval(db, { kind: "price", amount: change, userId: input.userId, actingPermissions, approval: input.approval }) : null;
  await withTransaction(async () => {
    const { service, row } = await find();
    const size = await db.select().from(schema.washSizes).where(eq(schema.washSizes.id, input.sizeId)).get();
    if (!size?.isActive) throw new Error(t("lavage.errors.sizeNotFound"));
    if (input.price === null) {
      if (row) await db.update(schema.productVariants).set({ isActive: false }).where(eq(schema.productVariants.id, row.variantId));
    } else if (row) {
      await db.update(schema.productVariants).set({ priceOverride: input.price, isActive: true }).where(eq(schema.productVariants.id, row.variantId));
    } else {
      await db.update(schema.products).set({ hasVariants: true }).where(eq(schema.products.id, service.productId));
      const variant = await db
        .insert(schema.productVariants)
        .values({ productId: service.productId, attributes: JSON.stringify({ gabarit: size.name }), priceOverride: input.price })
        .returning()
        .get();
      await db.insert(schema.salonServices).values({ variantId: variant.id, durationMinutes: service.duration });
      await db.insert(schema.washSizePrices).values({ serviceVariantId: input.serviceVariantId, sizeId: size.id, variantId: variant.id });
    }
    await logAction(db, {
      userId: input.userId,
      action: "set_wash_size_price",
      entity: "wash_size",
      entityId: size.id,
      metadata: { variantId: input.serviceVariantId, salePrice: input.price, approvedBy },
    });
  });
}

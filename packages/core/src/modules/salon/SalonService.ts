import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { getCurrency, t } from "@gestion-boutique/i18n";
import { and, asc, eq, inArray } from "drizzle-orm";
import { inChunks } from "../../domain/periodReads";
import { sizeLabel, variantDisplayName } from "../../domain/variantGrid";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertValidAmount } from "../../domain/validation";
import { logAction } from "../../services/AuditService";
import type { ApprovalInput } from "../../services/ApprovalService";
import { createProductInTransaction, updateProduct } from "../../services/ProductsService";
import { registerStockExemption } from "../../services/saleExtensions";
import { commissionFor, isValidRate, type CommissionKind, type CommissionRate } from "./commission";

export const SALON_MODULE_ID = "salon";

/** Variantes qui sont des prestations (parmi `variantIds`). */
export async function getSalonServiceVariantIds(db: Database, variantIds: number[]): Promise<number[]> {
  const rows = await inChunks([...new Set(variantIds)], (ids) =>
    db.select({ variantId: schema.salonServices.variantId }).from(schema.salonServices).where(inArray(schema.salonServices.variantId, ids)),
  );
  return rows.map((r) => r.variantId);
}

// Une prestation n'a pas de stock : `createSale` ne le contrôle ni ne le décrémente, un remboursement n'y remet rien.
registerStockExemption(SALON_MODULE_ID, (db, variantIds) => getSalonServiceVariantIds(db, variantIds));

export interface SalonServiceEntry {
  variantId: number;
  productId: number;
  name: string;
  price: number;
  taxRate: number | null;
  durationMinutes: number;
  /** Tarif d'un gabarit de véhicule (lavage) : « Berline »… ; absent = la prestation elle-même. */
  sizeName?: string;
  /** Faux = tarif retiré, encore porté par d'anciens tickets. */
  isActive: boolean;
}

// Variante qui n'est qu'un autre tarif d'une prestation (gabarit) : elle en suit la fiche de produits et les taux.
export type ServiceBaseResolver = (db: Database, variantId: number) => Promise<number | null>;

let serviceBase: ServiceBaseResolver = async () => null;

export function registerServiceBase(resolver: ServiceBaseResolver): void {
  serviceBase = resolver;
}

export function getServiceBase(db: Database, variantId: number): Promise<number | null> {
  return serviceBase(db, variantId);
}

/** Catalogue des prestations, par nom. */
export async function listSalonServices(db: Database, options: { includeRetired?: boolean } = {}): Promise<SalonServiceEntry[]> {
  const rows = await db
    .select({
      variantId: schema.salonServices.variantId,
      productId: schema.products.id,
      name: schema.products.name,
      salePrice: schema.products.salePrice,
      priceOverride: schema.productVariants.priceOverride,
      taxRate: schema.products.taxRate,
      isActive: schema.products.isActive,
      variantActive: schema.productVariants.isActive,
      attributes: schema.productVariants.attributes,
      durationMinutes: schema.salonServices.durationMinutes,
    })
    .from(schema.salonServices)
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.salonServices.variantId))
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .orderBy(asc(schema.products.name), asc(schema.salonServices.id));
  return rows
    .filter((r) => r.isActive && (r.variantActive || options.includeRetired))
    .map((r) => ({
      variantId: r.variantId,
      productId: r.productId,
      name: variantDisplayName({ attributes: r.attributes }, r.name),
      sizeName: sizeLabel(r.attributes) || undefined,
      isActive: r.variantActive,
      price: r.priceOverride ?? r.salePrice,
      taxRate: r.taxRate,
      durationMinutes: r.durationMinutes,
    }));
}

function assertDuration(minutes: number): void {
  if (!Number.isInteger(minutes) || minutes <= 0 || minutes > 24 * 60) throw new Error(t("salon.errors.duration"));
}

export interface CreateSalonServiceInput {
  name: string;
  price: number;
  durationMinutes: number;
  createdBy?: number;
}

export async function createSalonService(db: Database, input: CreateSalonServiceInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const name = input.name.trim();
  if (!name) throw new Error(t("salon.errors.name"));
  assertValidAmount(input.price, { allowZero: true });
  assertDuration(input.durationMinutes);
  return withTransaction(async () => {
    const { product, defaultVariant } = await createProductInTransaction(
      db,
      { name, purchasePrice: 0, salePrice: input.price, lowStockThreshold: 0, createdBy: input.createdBy },
      actingPermissions,
    );
    await db.insert(schema.salonServices).values({ variantId: defaultVariant.id, durationMinutes: input.durationMinutes });
    return { productId: product.id, variantId: defaultVariant.id };
  });
}

export interface UpdateSalonServiceInput extends Omit<CreateSalonServiceInput, "createdBy"> {
  variantId: number;
  userId: number;
  /** Changement de prix au-delà du seuil (voir updateProduct). */
  approval?: ApprovalInput;
}

export async function updateSalonService(db: Database, input: UpdateSalonServiceInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const name = input.name.trim();
  if (!name) throw new Error(t("salon.errors.name"));
  assertDuration(input.durationMinutes);
  const service = await db
    .select({ productId: schema.productVariants.productId, attributes: schema.productVariants.attributes })
    .from(schema.salonServices)
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.salonServices.variantId))
    .where(eq(schema.salonServices.variantId, input.variantId))
    .get();
  // Un tarif par gabarit se corrige avec les gabarits : ici on changerait le prix de la prestation entière.
  if (!service || sizeLabel(service.attributes)) throw new Error(t("salon.errors.notAService"));
  // Le produit d'abord : un changement de prix refusé ne doit rien modifier.
  await updateProduct(db, service.productId, { name, salePrice: input.price, updatedBy: input.userId, approval: input.approval }, actingPermissions);
  const variants = await db.select({ id: schema.productVariants.id }).from(schema.productVariants).where(eq(schema.productVariants.productId, service.productId));
  await db
    .update(schema.salonServices)
    .set({ durationMinutes: input.durationMinutes })
    .where(inArray(schema.salonServices.variantId, variants.map((v) => v.id)));
}

// ——— Employés et taux de commission (droit `manage_expenses` : ce sont des sommes à verser) ———

export type SalonStaff = typeof schema.salonStaff.$inferSelect;
export type SalonCommissionRule = typeof schema.salonCommissionRules.$inferSelect;

export async function listSalonStaff(db: Database, storeId: number, includeInactive = false): Promise<SalonStaff[]> {
  const rows = await db.select().from(schema.salonStaff).where(eq(schema.salonStaff.storeId, storeId)).orderBy(asc(schema.salonStaff.name));
  return includeInactive ? rows : rows.filter((s) => s.isActive);
}

export interface SaveSalonStaffInput {
  id?: number;
  storeId: number;
  name: string;
  commissionKind: CommissionKind;
  commissionValue: number;
  isActive?: boolean;
  userId: number;
}

export async function saveSalonStaff(db: Database, input: SaveSalonStaffInput, actingPermissions: PermissionSet): Promise<SalonStaff> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  const name = input.name.trim();
  if (!name) throw new Error(t("salon.errors.name"));
  if (!isValidRate({ kind: input.commissionKind, value: input.commissionValue })) throw new Error(t("salon.errors.rate"));
  return withTransaction(async () => {
    const same = (await listSalonStaff(db, input.storeId, true)).find((s) => s.name.toLocaleLowerCase() === name.toLocaleLowerCase() && s.id !== input.id);
    if (same) throw new Error(t("salon.errors.staffExists"));
    const values = { name, commissionKind: input.commissionKind, commissionValue: input.commissionValue, isActive: input.isActive ?? true };
    const staff = input.id
      ? await db
          .update(schema.salonStaff)
          .set(values)
          .where(and(eq(schema.salonStaff.id, input.id), eq(schema.salonStaff.storeId, input.storeId)))
          .returning()
          .get()
      : await db.insert(schema.salonStaff).values({ ...values, storeId: input.storeId }).returning().get();
    if (!staff) throw new Error(t("salon.errors.staffNotFound"));
    await logAction(db, { userId: input.userId, action: "save_salon_staff", entity: "salon_staff", entityId: staff.id, metadata: values });
    return staff;
  });
}

export async function listCommissionRules(db: Database, staffId: number): Promise<SalonCommissionRule[]> {
  return db.select().from(schema.salonCommissionRules).where(eq(schema.salonCommissionRules.staffId, staffId));
}

export interface SetCommissionRuleInput {
  staffId: number;
  variantId: number;
  /** null = revenir à la commission par défaut de l'employé. */
  rate: CommissionRate | null;
  userId: number;
}

export async function setCommissionRule(db: Database, input: SetCommissionRuleInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_expenses");
  if (input.rate && !isValidRate(input.rate)) throw new Error(t("salon.errors.rate"));
  await withTransaction(async () => {
    if ((await getSalonServiceVariantIds(db, [input.variantId])).length === 0) throw new Error(t("salon.errors.notAService"));
    await db
      .delete(schema.salonCommissionRules)
      .where(and(eq(schema.salonCommissionRules.staffId, input.staffId), eq(schema.salonCommissionRules.variantId, input.variantId)));
    if (input.rate) {
      await db.insert(schema.salonCommissionRules).values({ staffId: input.staffId, variantId: input.variantId, kind: input.rate.kind, value: input.rate.value });
    }
    await logAction(db, {
      userId: input.userId,
      action: "set_salon_commission_rule",
      entity: "salon_staff",
      entityId: input.staffId,
      metadata: { variantId: input.variantId, rate: input.rate },
    });
  });
}

/** Commission d'un employé pour une prestation : son exception, sinon sa commission par défaut. */
export async function commissionOf(db: Database, staff: SalonStaff, variantId: number, base: number, quantity: number): Promise<number> {
  const ruleFor = (id: number) =>
    db
      .select()
      .from(schema.salonCommissionRules)
      .where(and(eq(schema.salonCommissionRules.staffId, staff.id), eq(schema.salonCommissionRules.variantId, id)))
      .get();
  let rule = await ruleFor(variantId);
  if (!rule) {
    const base = await getServiceBase(db, variantId);
    if (base != null) rule = await ruleFor(base);
  }
  const rate = rule ?? { kind: staff.commissionKind, value: staff.commissionValue };
  return commissionFor({ kind: rate.kind as CommissionKind, value: rate.value }, base, quantity, getCurrency().decimals);
}

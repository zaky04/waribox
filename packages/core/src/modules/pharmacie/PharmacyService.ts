import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, gte, inArray, isNotNull, lte, or } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { inChunks } from "../../domain/periodReads";
import { areEquivalent, normalizeMolecule } from "../../domain/pharmacy";
import { registerExpiredSaleBan, registerExpiryRequirement, registerRestockOffByDefault, registerSaleHook } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";
import { getStockLevels, listExpiredBatches } from "../../services/StockService";

// Pharmacie : recherche par molécule, équivalents, ordonnances. L'application n'affirme rien de médical et ne décide
// aucune substitution : elle liste ce que disent les fiches produit et le stock, le pharmacien choisit.

type Product = typeof schema.products.$inferSelect;

// ---------- Ordonnance ----------

function isRealPastDate(value: string, today: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // « 2026-02-30 » passe le motif mais pas l'aller-retour.
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value && value <= today;
}

export interface PrescriptionDetails {
  prescriber?: string | null;
  patientName?: string | null;
  prescriptionDate?: string | null;
}

/** Ce qui manque à une ordonnance (null = complète). La référence reste facultative : toutes n'en portent pas. */
export function prescriptionProblem(details: PrescriptionDetails, today: string = todayISO()): "missing" | "date" | null {
  const date = details.prescriptionDate?.trim();
  if (!details.prescriber?.trim() || !details.patientName?.trim() || !date) return "missing";
  return isRealPastDate(date, today) ? null : "date";
}

const isPharmacySector = async (db: Database) => (await getSettings(db)).sectorType === "pharmacie";

// En pharmacie, un produit périmé ne se vend pas : pas de dérogation, pour aucun produit.
registerExpiredSaleBan("pharmacie", isPharmacySector);

// Est traité comme un médicament tout produit de la pharmacie qui n'est pas coché « pas un médicament » ; un produit sur
// ordonnance ou au registre des stupéfiants en reste un quoi qu'il arrive.
async function medicineVariants(db: Database, variantIds: number[]): Promise<number[]> {
  if (!(await isPharmacySector(db))) return [];
  const p = schema.products;
  const rows = await inChunks(variantIds, (ids) =>
    db
      .select({ id: schema.productVariants.id, notMedicine: p.notMedicine, rx: p.requiresPrescription, controlled: p.isControlled })
      .from(schema.productVariants)
      .innerJoin(p, eq(p.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  return rows.filter((r) => !r.notMedicine || r.rx || r.controlled).map((r) => r.id);
}

registerExpiryRequirement("pharmacie", medicineVariants);
registerRestockOffByDefault("pharmacie", medicineVariants);

// ---------- Ordonnance déjà servie ----------

export interface PrescriptionHistory {
  productId: number;
  /** Déjà délivré sur cette ordonnance, retours déduits, en unité de base (boîtes). */
  delivered: number;
  /** Quantité totale prescrite enregistrée à la première saisie, en unité de base. null = jamais précisée. */
  prescribed: number | null;
  /** Vente la plus récente qui a servi ce produit. */
  lastSoldAt: string;
}

/** Unités de la ligne → unité de base (une plaquette = 1 / nombre par boîte). */
const toBase = (quantity: number, variant: { parentVariantId: number | null; unitsPerParent: number | null }) =>
  variant.parentVariantId != null && (variant.unitsPerParent ?? 0) > 0 ? quantity / variant.unitsPerParent! : quantity;

/**
 * Ce qui a déjà été délivré sur une ordonnance. Deux ventes portent la même ordonnance si prescripteur, patient et date
 * sont les mêmes (sans accents ni casse) ; deux références différentes en font deux ordonnances.
 */
export async function getPrescriptionHistory(
  db: Database,
  details: PrescriptionDetails & { reference?: string | null },
  productIds: number[],
  excludeSaleId?: number,
): Promise<PrescriptionHistory[]> {
  const date = details.prescriptionDate?.trim();
  const prescriber = normalizeMolecule(details.prescriber);
  const patient = normalizeMolecule(details.patientName);
  const reference = normalizeMolecule(details.reference);
  if (!date || !prescriber || !patient || productIds.length === 0) return [];
  const sales = (await db.select().from(schema.sales).where(eq(schema.sales.prescriptionDate, date))).filter((sale) => {
    const other = normalizeMolecule(sale.prescriptionRef);
    return (
      sale.id !== excludeSaleId &&
      normalizeMolecule(sale.prescriber) === prescriber &&
      normalizeMolecule(sale.patientName) === patient &&
      (!reference || !other || reference === other)
    );
  });
  if (sales.length === 0) return [];
  const items = await inChunks(sales.map((x) => x.id), (ids) =>
    db
      .select({
        id: schema.saleItems.id,
        saleId: schema.saleItems.saleId,
        quantity: schema.saleItems.quantity,
        prescribed: schema.saleItems.prescribedQuantity,
        productId: schema.productVariants.productId,
        parentVariantId: schema.productVariants.parentVariantId,
        unitsPerParent: schema.productVariants.unitsPerParent,
      })
      .from(schema.saleItems)
      .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.saleItems.variantId))
      .where(inArray(schema.saleItems.saleId, ids)),
  );
  const wanted = items.filter((i) => productIds.includes(i.productId)).sort((a, b) => a.id - b.id);
  if (wanted.length === 0) return [];
  const refunds = await inChunks(wanted.map((i) => i.id), (ids) =>
    db
      .select({ saleItemId: schema.refundItems.saleItemId, quantity: schema.refundItems.quantity })
      .from(schema.refundItems)
      .where(inArray(schema.refundItems.saleItemId, ids)),
  );
  const found = new Map<number, PrescriptionHistory>();
  for (const item of wanted) {
    const kept = item.quantity - refunds.filter((r) => r.saleItemId === item.id).reduce((sum, r) => sum + r.quantity, 0);
    const soldAt = sales.find((x) => x.id === item.saleId)!.createdAt;
    const entry = found.get(item.productId) ?? { productId: item.productId, delivered: 0, prescribed: null, lastSoldAt: soldAt };
    entry.delivered += toBase(kept, item);
    if (entry.prescribed == null && item.prescribed != null) entry.prescribed = toBase(item.prescribed, item);
    if (soldAt > entry.lastSoldAt) entry.lastSoldAt = soldAt;
    found.set(item.productId, entry);
  }
  // Tout rendu : l'ordonnance n'a pas été servie, ce qui avait été saisi ne compte plus (voie de correction d'une faute de
  // frappe). Sinon la quantité prescrite reste celle saisie, même si la vente qui la portait a été rendue.
  return [...found.values()].filter((h) => h.delivered > 1e-9);
}

/** Âge d'une ordonnance en jours (dates « AAAA-MM-JJ »). */
export function prescriptionAgeDays(prescriptionDate: string, today: string = todayISO()): number {
  return Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${prescriptionDate}T00:00:00Z`)) / 86_400_000);
}

const round = (value: number) => Math.round(value * 1000) / 1000;

// Validité et réutilisation : contrôlées en pharmacie seulement, avec les seuls chiffres saisis par le pharmacien.
async function checkPrescriptionUse(
  db: Database,
  sale: typeof schema.sales.$inferSelect,
  productIds: number[],
): Promise<void> {
  const settings = await getSettings(db);
  if (settings.sectorType !== "pharmacie") return;
  const maxDays = settings.pharmacyPrescriptionValidityDays;
  if (maxDays > 0 && prescriptionAgeDays(sale.prescriptionDate!) > maxDays) {
    throw new Error(t("coreErrors.pharmacy.prescriptionExpired", { days: maxDays }));
  }
  const history = await getPrescriptionHistory(db, { ...sale, reference: sale.prescriptionRef }, productIds, sale.id);
  const lines = await db
    .select({
      quantity: schema.saleItems.quantity,
      prescribed: schema.saleItems.prescribedQuantity,
      productId: schema.productVariants.productId,
      parentVariantId: schema.productVariants.parentVariantId,
      unitsPerParent: schema.productVariants.unitsPerParent,
      name: schema.products.name,
    })
    .from(schema.saleItems)
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.saleItems.variantId))
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.saleItems.saleId, sale.id));

  for (const productId of productIds) {
    const own = lines.filter((l) => l.productId === productId);
    const product = own[0]!.name;
    const current = own.reduce((sum, l) => sum + toBase(l.quantity, l), 0);
    const entered = own.filter((l) => l.prescribed != null).map((l) => toBase(l.prescribed!, l));
    if (own.some((l) => l.prescribed != null && !(l.prescribed > 0))) {
      throw new Error(t("coreErrors.pharmacy.prescribedQuantityInvalid", { product }));
    }
    const past = history.find((h) => h.productId === productId);
    // La première quantité enregistrée fait foi : en taper une plus grande ne rouvre pas l'ordonnance.
    if (past?.prescribed != null && entered.some((q) => Math.abs(q - past.prescribed!) > 1e-6)) {
      throw new Error(t("coreErrors.pharmacy.prescribedQuantityConflict", { product, prescribed: round(past.prescribed) }));
    }
    const prescribed = past?.prescribed ?? (entered.length > 0 ? Math.min(...entered) : null);
    if (prescribed == null) {
      if (past) {
        throw new Error(t("coreErrors.pharmacy.prescriptionAlreadyServed", { product, delivered: round(past.delivered) }));
      }
      continue;
    }
    const delivered = past?.delivered ?? 0;
    if (delivered + current > prescribed + 1e-6) {
      throw new Error(
        t("coreErrors.pharmacy.prescriptionQuantityExceeded", { product, delivered: round(delivered), prescribed: round(prescribed) }),
      );
    }
  }
}

// Toute vente qui contient un produit « sur ordonnance » doit porter l'ordonnance complète, d'où qu'elle vienne. Le
// crochet relit la vente dans sa transaction : un refus annule tout (stock, paiement, points).
registerSaleHook("pharmacie", async ({ db, saleId, items }) => {
  const rows = await db
    .select({ productId: schema.products.id, requiresPrescription: schema.products.requiresPrescription })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, items.map((i) => i.variantId)));
  const productIds = [...new Set(rows.filter((r) => r.requiresPrescription).map((r) => r.productId))];
  if (productIds.length === 0) return;
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get();
  const problem = prescriptionProblem(sale ?? {});
  if (problem === "missing") throw new Error(t("coreErrors.pharmacy.prescriptionRequired"));
  if (problem === "date") throw new Error(t("coreErrors.pharmacy.prescriptionDateInvalid"));
  await checkPrescriptionUse(db, sale!, productIds);
});

// ---------- Molécule et équivalents ----------

export interface MoleculeOffer {
  variantId: number;
  /** Nom de la présentation détaillée (plaquette…), null pour le produit lui-même. */
  presentation: string | null;
  price: number;
  /** Stock vendable (hors lots périmés) à l'emplacement de vente. */
  shelfStock: number;
  /** Stock vendable ailleurs dans la boutique (réserve) : à transférer avant de vendre. */
  otherStock: number;
}

export interface MoleculeProduct {
  product: Product;
  offers: MoleculeOffer[];
}

function presentationName(attributes: string | null): string | null {
  try {
    return (JSON.parse(attributes ?? "{}") as { presentation?: string }).presentation ?? null;
  } catch {
    return null;
  }
}

async function describeProducts(
  db: Database,
  products: Product[],
  surfaceLocationId: number,
  storeId: number | undefined,
): Promise<MoleculeProduct[]> {
  if (products.length === 0) return [];
  const [variants, levels, expired] = await Promise.all([
    db.select().from(schema.productVariants),
    getStockLevels(db, storeId),
    listExpiredBatches(db, storeId),
  ]);
  const shelf = new Map<number, number>();
  const other = new Map<number, number>();
  const add = (variantId: number, locationId: number, quantity: number) => {
    const target = locationId === surfaceLocationId ? shelf : other;
    target.set(variantId, (target.get(variantId) ?? 0) + quantity);
  };
  for (const level of levels) add(level.variantId, level.locationId, level.quantity);
  for (const e of expired) add(e.variant.id, e.batch.locationId, -e.remaining);

  const described = products.map((product) => ({
    product,
    offers: variants
      .filter((v) => v.productId === product.id && v.isActive)
      .map((v) => ({
        variantId: v.id,
        presentation: v.parentVariantId == null ? null : presentationName(v.attributes),
        price: v.priceOverride ?? product.salePrice,
        shelfStock: Math.max(0, shelf.get(v.id) ?? 0),
        otherStock: Math.max(0, other.get(v.id) ?? 0),
      })),
  }));
  // Vendable tout de suite d'abord, puis disponible en réserve, puis en rupture ; à égalité, le moins cher.
  const rank = (m: MoleculeProduct) => (m.offers.some((o) => o.shelfStock > 0) ? 0 : m.offers.some((o) => o.otherStock > 0) ? 1 : 2);
  return described.sort((a, b) => rank(a) - rank(b) || a.product.salePrice - b.product.salePrice);
}

/** Produits de même DCI et même dosage (voir `areEquivalent`), avec leur stock. */
export async function findEquivalents(
  db: Database,
  productId: number,
  surfaceLocationId: number,
  storeId?: number,
): Promise<MoleculeProduct[]> {
  const products = await db.select().from(schema.products);
  const source = products.find((p) => p.id === productId);
  if (!source) return [];
  const matches = products.filter((p) => p.id !== source.id && p.isActive && areEquivalent(source, p));
  return describeProducts(db, matches, surfaceLocationId, storeId);
}

/** La saisie désigne-t-elle la molécule du produit ? À partir de 3 lettres, sans tenir compte des accents. */
export function matchesMolecule(dci: string | null | undefined, query: string): boolean {
  const wanted = normalizeMolecule(query);
  return wanted.length >= 3 && normalizeMolecule(dci).includes(wanted);
}

export async function searchByMolecule(
  db: Database,
  query: string,
  surfaceLocationId: number,
  storeId?: number,
): Promise<MoleculeProduct[]> {
  if (normalizeMolecule(query).length < 3) return [];
  const products = await db.select().from(schema.products);
  const matches = products.filter((p) => p.isActive && matchesMolecule(p.dci, query));
  return describeProducts(db, matches, surfaceLocationId, storeId);
}

// ---------- Registre des ordonnances ----------

export interface PrescriptionEntry {
  saleId: number;
  saleNumber: string;
  soldAt: string;
  sellerName: string;
  reference: string | null;
  prescriber: string | null;
  patientName: string | null;
  prescriptionDate: string | null;
  lines: { name: string; quantity: number; returned: number }[];
}

export interface PrescriptionRegisterFilter {
  /** Jours locaux « AAAA-MM-JJ » de la vente. */
  from: string;
  to: string;
  storeId?: number;
  /** Patient, prescripteur, référence ou numéro de vente. */
  search?: string;
}

/** Ventes portant une ordonnance, la plus récente d'abord. Données de patients : réservé à qui peut vendre. */
export async function listPrescriptionRegister(
  db: Database,
  filter: PrescriptionRegisterFilter,
  actingPermissions: PermissionSet,
): Promise<PrescriptionEntry[]> {
  requirePermission(actingPermissions, "manage_sales");
  const s = schema.sales;
  let sales = await db
    .select()
    .from(s)
    .where(
      and(
        gte(s.createdAt, localDayStartUtc(filter.from)),
        lte(s.createdAt, localDayEndUtc(filter.to)),
        or(isNotNull(s.prescriber), isNotNull(s.patientName), isNotNull(s.prescriptionRef)),
        filter.storeId ? eq(s.storeId, filter.storeId) : undefined,
      ),
    );
  const wanted = normalizeMolecule(filter.search);
  if (wanted) {
    sales = sales.filter((sale) =>
      [sale.patientName, sale.prescriber, sale.prescriptionRef, sale.number].some((v) => normalizeMolecule(v).includes(wanted)),
    );
  }
  if (sales.length === 0) return [];
  sales.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);

  const items = await inChunks(sales.map((x) => x.id), (ids) =>
    db
      .select({
        id: schema.saleItems.id,
        saleId: schema.saleItems.saleId,
        quantity: schema.saleItems.quantity,
        attributes: schema.productVariants.attributes,
        parentVariantId: schema.productVariants.parentVariantId,
        name: schema.products.name,
      })
      .from(schema.saleItems)
      .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.saleItems.variantId))
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.saleItems.saleId, ids)),
  );
  const refunded = await inChunks(items.map((i) => i.id), (ids) =>
    db
      .select({ saleItemId: schema.refundItems.saleItemId, quantity: schema.refundItems.quantity })
      .from(schema.refundItems)
      .where(inArray(schema.refundItems.saleItemId, ids)),
  );
  const users = await db.select({ id: schema.users.id, fullName: schema.users.fullName }).from(schema.users);
  items.sort((a, b) => a.id - b.id);

  return sales.map((sale) => ({
    saleId: sale.id,
    saleNumber: sale.number,
    soldAt: sale.createdAt,
    sellerName: users.find((u) => u.id === sale.userId)?.fullName ?? `#${sale.userId}`,
    reference: sale.prescriptionRef,
    prescriber: sale.prescriber,
    patientName: sale.patientName,
    prescriptionDate: sale.prescriptionDate,
    lines: items
      .filter((i) => i.saleId === sale.id)
      .map((i) => {
        const presentation = i.parentVariantId == null ? null : presentationName(i.attributes);
        return {
          name: presentation ? `${i.name} (${presentation})` : i.name,
          quantity: i.quantity,
          returned: refunded.filter((r) => r.saleItemId === i.id).reduce((sum, r) => sum + r.quantity, 0),
        };
      }),
  }));
}

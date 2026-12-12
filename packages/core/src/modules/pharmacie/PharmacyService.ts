import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, gte, inArray, isNotNull, lte, or } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { inChunks } from "../../domain/periodReads";
import { areEquivalent, normalizeMolecule } from "../../domain/pharmacy";
import { registerSaleHook } from "../../services/saleExtensions";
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

// Toute vente qui contient un produit « sur ordonnance » doit porter l'ordonnance complète, d'où qu'elle vienne. Le
// crochet relit la vente dans sa transaction : un refus annule tout (stock, paiement, points).
registerSaleHook("pharmacie", async ({ db, saleId, items }) => {
  const rows = await db
    .select({ requiresPrescription: schema.products.requiresPrescription })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, items.map((i) => i.variantId)));
  if (!rows.some((r) => r.requiresPrescription)) return;
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get();
  const problem = prescriptionProblem(sale ?? {});
  if (problem === "missing") throw new Error(t("coreErrors.pharmacy.prescriptionRequired"));
  if (problem === "date") throw new Error(t("coreErrors.pharmacy.prescriptionDateInvalid"));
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

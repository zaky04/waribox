import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, gte } from "drizzle-orm";
import { localDayStartUtc, utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { todayISO } from "../../domain/expiry";
import { isPromotionActiveOn } from "../../services/PromotionsService";

// Étiquettes de rayon du supermarché : nom, prix TTC, unité, code-barres s'il existe, et prix barré + prix démarqué
// quand une démarque (voir SupermarcheService.applyMarkdown) est active. Lecture seule : rien n'est écrit en base.
// Un code-barres n'est JAMAIS créé ici (contrairement aux étiquettes produit) : une variante sans code s'imprime sans.
// « Prix changé depuis une date » s'appuie sur le journal d'audit (action `update_product`, champ `salePrice`) : les
// changements de prix d'une variante (`priceOverride`) ne sont pas journalisés et n'apparaissent donc pas.

export interface ShelfLabelMarkdown {
  percent: number;
  /** Prix TTC après démarque (arrondi monnaie). */
  markdownPrice: number;
  promotionName: string;
}

export interface ShelfLabelCandidate {
  variantId: number;
  productId: number;
  /** Nom du produit, suivi de l'attribut de la variante s'il y en a un. */
  name: string;
  unit: string;
  /** Prix TTC de la variante (prix propre ou prix du produit). */
  price: number;
  barcode: string | null;
  markdown: ShelfLabelMarkdown | null;
  /** Le prix du produit a changé depuis la date demandée (voir `changedSince`). */
  changed: boolean;
  /** Jour local du dernier changement de prix dans la période, si `changed`. */
  changedOn: string | null;
}

export interface ShelfLabelOptions {
  /** Jour de référence pour les démarques actives (AAAA-MM-JJ). */
  today?: string;
  /** Si fourni : marque les produits dont le prix a changé depuis ce jour local (inclus). */
  changedSince?: string;
}

/** Libellé d'une variante : nom du produit + valeurs d'attributs (même règle que l'écran des ventes). */
export function shelfLabelName(productName: string, attributes: string | null): string {
  if (!attributes) return productName;
  try {
    const values = Object.values(JSON.parse(attributes) as Record<string, unknown>).filter(Boolean);
    return values.length ? `${productName} (${values.join(", ")})` : productName;
  } catch {
    return productName;
  }
}

/** Prix après une démarque de `percent` % (arrondi monnaie). */
export function markdownPriceFor(price: number, percent: number): number {
  return roundMoney(price * (1 - percent / 100));
}

/**
 * Produits dont le prix de vente a changé depuis `day` (jour local, inclus), avec le jour du dernier changement.
 * Lit le journal d'audit : seules les lignes `update_product` qui portent un changement de `salePrice` comptent.
 */
export async function getProductPriceChangesSince(db: Database, day: string): Promise<Map<number, string>> {
  const rows = await db
    .select()
    .from(schema.auditLog)
    .where(and(eq(schema.auditLog.action, "update_product"), eq(schema.auditLog.entity, "product"), gte(schema.auditLog.createdAt, localDayStartUtc(day))));
  const changed = new Map<number, string>();
  for (const row of rows) {
    if (row.entityId == null || !row.metadata) continue;
    let parsed: { changes?: Record<string, unknown> };
    try {
      parsed = JSON.parse(row.metadata) as { changes?: Record<string, unknown> };
    } catch {
      continue;
    }
    if (!parsed.changes || !("salePrice" in parsed.changes)) continue;
    const localDay = utcToLocalDay(row.createdAt);
    const previous = changed.get(row.entityId);
    if (!previous || localDay > previous) changed.set(row.entityId, localDay);
  }
  return changed;
}

/** Toutes les variantes actives, avec leur prix TTC, leur code-barres (s'il existe) et leur démarque active. */
export async function listShelfLabelCandidates(db: Database, options: ShelfLabelOptions = {}): Promise<ShelfLabelCandidate[]> {
  const today = options.today ?? todayISO();
  const [variants, products, markdowns, promotions, changes] = await Promise.all([
    db.select().from(schema.productVariants),
    db.select().from(schema.products),
    db.select().from(schema.supermarketMarkdowns),
    db.select().from(schema.promotions),
    options.changedSince ? getProductPriceChangesSince(db, options.changedSince) : Promise.resolve(new Map<number, string>()),
  ]);

  // Démarque active par produit : la remise la plus forte parmi les démarques dont la promotion est en cours.
  const activeMarkdown = new Map<number, ShelfLabelMarkdown>();
  for (const md of markdowns) {
    const promo = promotions.find((p) => p.id === md.promotionId);
    if (!promo || !isPromotionActiveOn(promo, today)) continue;
    const current = activeMarkdown.get(md.productId);
    if (current && current.percent >= promo.discountPercent) continue;
    activeMarkdown.set(md.productId, { percent: promo.discountPercent, markdownPrice: 0, promotionName: promo.name });
  }

  const productById = new Map(products.map((p) => [p.id, p]));
  const out: ShelfLabelCandidate[] = [];
  for (const v of variants) {
    if (!v.isActive) continue;
    const product = productById.get(v.productId);
    if (!product) continue;
    const price = v.priceOverride ?? product.salePrice;
    const md = activeMarkdown.get(product.id);
    const changedOn = changes.get(product.id) ?? null;
    out.push({
      variantId: v.id,
      productId: product.id,
      name: shelfLabelName(product.name, v.attributes),
      unit: product.unit,
      price,
      barcode: v.barcode ?? null,
      markdown: md ? { ...md, markdownPrice: markdownPriceFor(price, md.percent) } : null,
      changed: changedOn !== null,
      changedOn,
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

import type { Database } from "@gestion-boutique/database";

// Unités d'achat proposées par un module d'activité (carton, rouleau…). La page Achats saisit N conditionnements et
// convertit en unité de base AVANT `createPurchase` / `receivePurchase` : stock, lots et coûts restent en unité de base,
// le cœur de l'achat ne change pas. Le cœur ne connaît aucun métier.

export interface PurchaseUnit {
  id: number;
  variantId: number;
  name: string;
  /** Unités de base contenues. */
  factor: number;
  /** Prix de vente du conditionnement entier, si le métier en fixe un (devis, bons de service). */
  price?: number;
}

export type PurchaseUnitProvider = (db: Database) => Promise<PurchaseUnit[]>;

const providers = new Map<string, PurchaseUnitProvider>();

export function registerPurchaseUnits(moduleId: string, provider: PurchaseUnitProvider): void {
  providers.set(moduleId, provider);
}

export async function listPurchaseUnits(db: Database): Promise<PurchaseUnit[]> {
  const units: PurchaseUnit[] = [];
  for (const provider of providers.values()) units.push(...(await provider(db)));
  return units;
}

/** Quantité saisie en conditionnements → unité de base (sans résidu de virgule flottante). */
export function toBaseQuantity(quantity: number, factor = 1): number {
  return Math.round(quantity * factor * 1e6) / 1e6;
}

/** Ligne d'achat saisie « N conditionnements à tel coût » → unités de base et coût par unité de base. */
export function toBaseLine(line: { quantity: number; unitCost: number }, factor = 1): { quantity: number; unitCost: number } {
  return { quantity: toBaseQuantity(line.quantity, factor), unitCost: line.unitCost / factor };
}

import type { Database } from "@gestion-boutique/database";

// Point d'extension du bilan : un module d'activité ajoute les dettes que lui seul connaît (ex. gaz : les
// consignes à rendre) sans que le cœur connaisse aucun métier. Tous les modules enregistrés sont appelés ; chacun
// renvoie null s'il ne doit rien. L'enregistrement est un effet de bord d'import (comme accountantExtensions).

export interface BalanceContext {
  db: Database;
  /** Fin du jour du bilan, en horodatage UTC, pour les colonnes `created_at`. */
  utcTo: string;
}

export interface BalanceLiability {
  label: string;
  amount: number;
}

export type BalanceLiabilityProvider = (ctx: BalanceContext) => Promise<BalanceLiability | null>;

const providers = new Map<string, BalanceLiabilityProvider>();

export function registerBalanceLiability(moduleId: string, provider: BalanceLiabilityProvider): void {
  providers.set(moduleId, provider);
}

export async function getModuleLiabilities(ctx: BalanceContext): Promise<(BalanceLiability & { id: string })[]> {
  const liabilities: (BalanceLiability & { id: string })[] = [];
  for (const [id, provider] of providers) {
    const liability = await provider(ctx);
    if (liability) liabilities.push({ id, ...liability });
  }
  return liabilities;
}

// Et les créances que lui seul connaît (ex. ce que les assureurs doivent en pharmacie, les consignes versées aux
// fournisseurs de boissons, qui reviendront).
const assetProviders = new Map<string, BalanceLiabilityProvider>();

export function registerBalanceAsset(moduleId: string, provider: BalanceLiabilityProvider): void {
  assetProviders.set(moduleId, provider);
}

export async function getModuleAssets(ctx: BalanceContext): Promise<(BalanceLiability & { id: string })[]> {
  const assets: (BalanceLiability & { id: string })[] = [];
  for (const [id, provider] of assetProviders) {
    const asset = await provider(ctx);
    if (asset) assets.push({ id, ...asset });
  }
  return assets;
}

// Et les produits (revenus) qui ne sont ni des ventes ni des tickets de service (ex. commissions Mobile Money). Le
// compte de résultat les ajoute au résultat net ; un montant négatif est une perte (écart de solde) ou une reprise.
export interface OtherIncomeContext {
  db: Database;
  utcFrom: string;
  utcTo: string;
}

export interface OtherIncomeLine {
  label: string;
  amount: number;
}

export type OtherIncomeProvider = (ctx: OtherIncomeContext) => Promise<OtherIncomeLine[]>;

const incomeProviders = new Map<string, OtherIncomeProvider>();

export function registerOtherIncome(moduleId: string, provider: OtherIncomeProvider): void {
  incomeProviders.set(moduleId, provider);
}

export async function getOtherIncome(ctx: OtherIncomeContext): Promise<OtherIncomeLine[]> {
  const lines: OtherIncomeLine[] = [];
  for (const provider of incomeProviders.values()) lines.push(...(await provider(ctx)));
  return lines;
}

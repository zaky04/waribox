import type { Database } from "@gestion-boutique/database";

// Point d'extension du journal de trésorerie SYSCOHADA : un module d'activité ajoute les encaissements et
// décaissements qui ne sont ni des ventes ni des charges (ex. acompte d'une commande). La contrepartie est le compte
// Clients. L'enregistrement est un effet de bord d'import (comme accountantExtensions).

export interface TreasuryEntryContext {
  db: Database;
  utcFrom: string;
  utcTo: string;
  storeId?: number;
}

export interface TreasuryEntry {
  /** Horodatage UTC du mouvement. */
  at: string;
  piece: string;
  label: string;
  method: string | null;
  /** Compte en face de la trésorerie ; « clients » par défaut. */
  counterpart?: "clients" | "fournisseurs";
  /** Positif = argent qui entre, négatif = argent rendu. */
  amount: number;
}

export type TreasuryEntryProvider = (ctx: TreasuryEntryContext) => Promise<TreasuryEntry[]>;

const providers = new Map<string, TreasuryEntryProvider>();

export function registerTreasuryEntries(moduleId: string, provider: TreasuryEntryProvider): void {
  providers.set(moduleId, provider);
}

export async function getTreasuryEntries(ctx: TreasuryEntryContext): Promise<TreasuryEntry[]> {
  const entries: TreasuryEntry[] = [];
  for (const provider of providers.values()) entries.push(...(await provider(ctx)));
  return entries;
}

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
  /** Positif = argent qui entre, négatif = argent rendu. */
  amount: number;
  /** Compte en face de la trésorerie (défaut : Clients) : un compte du cœur nommé, ou le compte propre au module. */
  counterpart?: JournalAccount | "clients" | "fournisseurs" | "mobileMoney";
}

export interface JournalAccount {
  code: string;
  label: string;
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

// Part d'une vente portée par un tiers (assurance) : au journal des ventes, elle va sur son compte et non sur Clients,
// et la part d'un avoir qui lui revient ne sort pas de la trésorerie.
export interface ThirdPartyShares {
  account: JournalAccount;
  /** Identifiant de vente → montant porté par le tiers. */
  sales: Map<number, number>;
  /** Identifiant de remboursement → montant qui revient au tiers. */
  refunds: Map<number, number>;
}

export type ThirdPartyShareProvider = (db: Database, saleIds: number[], refundIds: number[]) => Promise<ThirdPartyShares | null>;

const shareProviders = new Map<string, ThirdPartyShareProvider>();

export function registerThirdPartyShares(moduleId: string, provider: ThirdPartyShareProvider): void {
  shareProviders.set(moduleId, provider);
}

export async function getThirdPartyShares(db: Database, saleIds: number[], refundIds: number[]): Promise<ThirdPartyShares[]> {
  const shares: ThirdPartyShares[] = [];
  for (const provider of shareProviders.values()) {
    const found = await provider(db, saleIds, refundIds);
    if (found) shares.push(found);
  }
  return shares;
}

// Écritures sans argent d'un module (ex. créance qui change de débiteur) : journal des opérations diverses.
export interface MiscEntry {
  at: string;
  piece: string;
  label: string;
  /** « mobileMoney » = le compte du solde électronique, celui des réglages SYSCOHADA. */
  debit: JournalAccount | "mobileMoney";
  credit: JournalAccount | "mobileMoney";
  amount: number;
}

export type MiscEntryProvider = (ctx: TreasuryEntryContext) => Promise<MiscEntry[]>;

const miscProviders = new Map<string, MiscEntryProvider>();

export function registerMiscEntries(moduleId: string, provider: MiscEntryProvider): void {
  miscProviders.set(moduleId, provider);
}

export async function getMiscEntries(ctx: TreasuryEntryContext): Promise<MiscEntry[]> {
  const entries: MiscEntry[] = [];
  for (const provider of miscProviders.values()) entries.push(...(await provider(ctx)));
  return entries;
}

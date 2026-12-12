import type { Database } from "@gestion-boutique/database";
import type { AccountantSheet } from "./AccountantExportService";

// Point d'extension du dossier comptable : un module d'activité ajoute ses pièces (ex. gaz : les consignes) sans que le
// cœur connaisse aucun métier. Tous les modules enregistrés sont appelés ; chacun ne renvoie rien s'il n'a rien sur la
// période. L'enregistrement est un effet de bord d'import (comme saleExtensions).

export interface AccountantSectionContext {
  db: Database;
  /** Jours locaux « AAAA-MM-JJ » de la période. */
  from: string;
  to: string;
  /** Les mêmes bornes en horodatages UTC, pour les colonnes `created_at`. */
  utcFrom: string;
  utcTo: string;
  storeId?: number;
}

export interface AccountantSection {
  /** Lignes ajoutées à la feuille Résumé. */
  summary: { label: string; amount: number }[];
  sheets: AccountantSheet[];
}

export type AccountantSectionProvider = (ctx: AccountantSectionContext) => Promise<AccountantSection | null>;

const providers = new Map<string, AccountantSectionProvider>();

export function registerAccountantSection(moduleId: string, provider: AccountantSectionProvider): void {
  providers.set(moduleId, provider);
}

export async function getAccountantSections(ctx: AccountantSectionContext): Promise<AccountantSection[]> {
  const sections: AccountantSection[] = [];
  for (const provider of providers.values()) {
    const section = await provider(ctx);
    if (section) sections.push(section);
  }
  return sections;
}

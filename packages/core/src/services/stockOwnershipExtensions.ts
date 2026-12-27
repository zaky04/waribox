import type { Database } from "@gestion-boutique/database";

// Point d'extension de la valeur du stock : un module déclare les lots qui sont en magasin sans appartenir au commerce
// (ex. dépôt-vente). Ils restent vendables et comptés en quantité, mais ne sont pas à l'actif du bilan. Effet de bord
// d'import (comme balanceExtensions).

export type NotOwnedBatchProvider = (db: Database) => Promise<number[]>;

const providers = new Map<string, NotOwnedBatchProvider>();

export function registerNotOwnedBatches(moduleId: string, provider: NotOwnedBatchProvider): void {
  providers.set(moduleId, provider);
}

export async function getNotOwnedBatches(db: Database): Promise<Set<number>> {
  const ids = new Set<number>();
  for (const provider of providers.values()) for (const id of await provider(db)) ids.add(id);
  return ids;
}

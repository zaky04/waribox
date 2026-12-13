import type { Database } from "@gestion-boutique/database";

// Ce qu'un module ajoute au ticket d'une vente déjà enregistrée (frais, consignes, vides reprises, échange…). Tout est
// relu dans la base : une réimpression, d'où qu'elle vienne, donne le même ticket. Un module qui n'est pas concerné
// par la vente renvoie un objet vide. Le cœur ne connaît aucun métier.

export interface ReceiptExtraLine {
  label: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

export interface ReceiptExtras {
  /** Lignes comprises dans le total de la vente mais absentes de `sale_items` (frais de livraison). */
  lines: ReceiptExtraLine[];
  /** Lignes d'information imprimées sous le paiement, hors total. */
  notes: string[];
}

export type ReceiptExtrasProvider = (db: Database, saleId: number) => Promise<Partial<ReceiptExtras>>;

const providers = new Map<string, ReceiptExtrasProvider>();

export function registerReceiptExtras(moduleId: string, provider: ReceiptExtrasProvider): void {
  providers.set(moduleId, provider);
}

export async function getReceiptExtras(db: Database, saleId: number): Promise<ReceiptExtras> {
  const extras: ReceiptExtras = { lines: [], notes: [] };
  for (const provider of providers.values()) {
    const part = await provider(db, saleId);
    extras.lines.push(...(part.lines ?? []));
    extras.notes.push(...(part.notes ?? []));
  }
  return extras;
}

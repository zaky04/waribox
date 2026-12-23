import type { Database } from "@gestion-boutique/database";

// Point d'extension neutre : un module qui porte ses propres codes-barres (conditionnements) refuse ici qu'un produit
// les reprenne. La vérification lève elle-même son erreur.
type BarcodeCheck = (db: Database, barcode: string) => Promise<void>;

const checks = new Map<string, BarcodeCheck>();

export function registerBarcodeCheck(id: string, check: BarcodeCheck): void {
  checks.set(id, check);
}

export async function assertBarcodeAvailable(db: Database, barcode: string | null | undefined): Promise<void> {
  if (!barcode) return;
  for (const check of checks.values()) await check(db, barcode);
}

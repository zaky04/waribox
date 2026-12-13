import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { formatAmountPlain, t } from "@gestion-boutique/i18n";
import { and, eq } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerReceiptExtras } from "../../services/receiptExtensions";

// Ce que le ticket de vente ne montre pas seul pour une vente de gaz. Tout reste lu dans les grands livres du module :
// rien n'est recopié, donc un ticket réimprimé donne le même résultat que le premier.
export interface GasReceiptExtras {
  /** Frais de livraison : déjà compris dans le total de la vente (recette), jamais une consigne. 0 = aucun. */
  deliveryFee: number;
  /** Bouteilles vides reprises à l'échange (entrées en stock par cette vente). */
  emptiesTaken: number;
  /** Bouteilles consignées par cette vente. */
  depositBottles: number;
  /** Consigne encaissée à part : hors chiffre d'affaires, hors total du ticket. */
  depositAmount: number;
}

/** Lit les éléments gaz d'une vente (zéros pour une vente sans gaz). */
export async function getGasReceiptExtras(db: Database, saleId: number): Promise<GasReceiptExtras> {
  const delivery = await db
    .select({ fee: schema.gasDeliveries.deliveryFee })
    .from(schema.gasDeliveries)
    .where(eq(schema.gasDeliveries.saleId, saleId))
    .get();
  const empties = await db
    .select({ quantity: schema.gasEmptyMovements.quantityDelta })
    .from(schema.gasEmptyMovements)
    .where(and(eq(schema.gasEmptyMovements.referenceType, "sale"), eq(schema.gasEmptyMovements.referenceId, saleId), eq(schema.gasEmptyMovements.movementType, "exchange")));
  const deposits = await db
    .select({ bottles: schema.gasDepositMovements.bottlesDelta, amount: schema.gasDepositMovements.amountDelta })
    .from(schema.gasDepositMovements)
    .where(and(eq(schema.gasDepositMovements.referenceType, "sale"), eq(schema.gasDepositMovements.referenceId, saleId), eq(schema.gasDepositMovements.movementType, "deposit_sale")));
  return {
    deliveryFee: delivery?.fee ?? 0,
    emptiesTaken: empties.reduce((n, r) => n + r.quantity, 0),
    depositBottles: deposits.reduce((n, r) => n + r.bottles, 0),
    depositAmount: roundMoney(deposits.reduce((n, r) => n + r.amount, 0)),
  };
}

/** Lignes imprimées sous le paiement : vides reprises et consigne (hors total). */
export function gasReceiptNotes(extras: GasReceiptExtras): string[] {
  const notes: string[] = [];
  if (extras.emptiesTaken > 0) notes.push(t("gas.receipt.emptiesTaken", { count: extras.emptiesTaken }));
  if (extras.depositAmount > 0) {
    notes.push(t("gas.receipt.deposit", { count: extras.depositBottles, amount: formatAmountPlain(extras.depositAmount) }));
  }
  return notes;
}

// Ticket commun (historique des ventes, réimpression) : frais de livraison en ligne, vides et consigne en mentions.
registerReceiptExtras("gaz", async (db, saleId) => {
  const extras = await getGasReceiptExtras(db, saleId);
  const fee = extras.deliveryFee;
  return {
    lines: fee > 0 ? [{ label: t("gas.receipt.deliveryFee"), quantity: 1, unitPrice: fee, total: fee }] : [],
    notes: gasReceiptNotes(extras),
  };
});

// Règles pures du Mobile Money (aucune base), partagées entre l'écran et le service.
//
// - dépôt : le client remet des espèces, l'agent lui envoie de l'argent électronique (solde -, caisse +) ;
// - retrait : le client envoie de l'argent électronique, l'agent lui remet des espèces (solde +, caisse -) ;
// - approvisionnement : l'agent achète du solde (solde +, caisse ou banque -) ;
// - déstockage : l'agent revend du solde (solde -, caisse ou banque +) ;
// - commission : versée par l'opérateur sur le solde (solde +, revenu) ;
// - solde de départ : saisi une fois (solde +) ;
// - contrôle : écart entre le solde du téléphone et celui de l'application.
//
// Un compte « crédit » (recharges et forfaits) se tient en valeur faciale : on l'achète (approvisionnement, au prix
// payé), on le vend au client (solde -, caisse +). La marge est le prix encaissé moins le coût moyen du crédit sorti.

export const CLIENT_OPERATIONS = ["deposit", "withdrawal"] as const;
export const FLOAT_OPERATIONS = ["supply", "cashout", "commission", "opening"] as const;

export type AccountKind = "money" | "airtime";
export const AIRTIME_SALE = "airtime_sale";
/** Ce qu'on peut faire d'un compte de crédit en dehors de la vente. */
export const AIRTIME_FLOAT_OPERATIONS = ["supply", "opening"] as const;

export type ClientOperationType = (typeof CLIENT_OPERATIONS)[number];
export type FloatOperationType = (typeof FLOAT_OPERATIONS)[number];
export type MobileMoneyOperationType = ClientOperationType | FloatOperationType | "count" | typeof AIRTIME_SALE;

/** Effet sur le solde électronique : +1 le fait monter, -1 le fait baisser. */
export const FLOAT_SIGN: Record<ClientOperationType | FloatOperationType | typeof AIRTIME_SALE, 1 | -1> = {
  airtime_sale: -1,
  deposit: -1,
  withdrawal: 1,
  supply: 1,
  cashout: -1,
  commission: 1,
  opening: 1,
};

/** Effet du montant sur la caisse (ou la banque) ; 0 = aucun argent ne bouge hors du solde électronique. */
export const CASH_SIGN: Record<MobileMoneyOperationType, 1 | -1 | 0> = {
  airtime_sale: 1,
  deposit: 1,
  withdrawal: -1,
  supply: -1,
  cashout: 1,
  commission: 0,
  opening: 0,
  count: 0,
};

/** Argent (caisse ou banque) qu'une opération fait entrer (+) ou sortir (-), hors frais. L'approvisionnement coûte le
 *  prix payé, qui est aussi la valeur entrée au compte (égale au montant pour l'argent électronique). */
export function cashMovement(operation: { type: string; amount: number; valueDelta: number }): number {
  if (operation.type === "supply") return -operation.valueDelta;
  return CASH_SIGN[operation.type as MobileMoneyOperationType] * operation.amount;
}

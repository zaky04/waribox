// Règles pures du Mobile Money (aucune base), partagées entre l'écran et le service.
//
// - dépôt : le client remet des espèces, l'agent lui envoie de l'argent électronique (solde -, caisse +) ;
// - retrait : le client envoie de l'argent électronique, l'agent lui remet des espèces (solde +, caisse -) ;
// - approvisionnement : l'agent achète du solde (solde +, caisse ou banque -) ;
// - déstockage : l'agent revend du solde (solde -, caisse ou banque +) ;
// - commission : versée par l'opérateur sur le solde (solde +, revenu) ;
// - solde de départ : saisi une fois (solde +) ;
// - contrôle : écart entre le solde du téléphone et celui de l'application.

export const CLIENT_OPERATIONS = ["deposit", "withdrawal"] as const;
export const FLOAT_OPERATIONS = ["supply", "cashout", "commission", "opening"] as const;

export type ClientOperationType = (typeof CLIENT_OPERATIONS)[number];
export type FloatOperationType = (typeof FLOAT_OPERATIONS)[number];
export type MobileMoneyOperationType = ClientOperationType | FloatOperationType | "count";

/** Effet sur le solde électronique : +1 le fait monter, -1 le fait baisser. */
export const FLOAT_SIGN: Record<ClientOperationType | FloatOperationType, 1 | -1> = {
  deposit: -1,
  withdrawal: 1,
  supply: 1,
  cashout: -1,
  commission: 1,
  opening: 1,
};

/** Effet du montant sur la caisse (ou la banque) ; 0 = aucun argent ne bouge hors du solde électronique. */
export const CASH_SIGN: Record<MobileMoneyOperationType, 1 | -1 | 0> = {
  deposit: 1,
  withdrawal: -1,
  supply: -1,
  cashout: 1,
  commission: 0,
  opening: 0,
  count: 0,
};

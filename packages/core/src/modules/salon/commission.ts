// Calcul pur d'une commission : un pourcentage du prix payé (TTC, remises déduites) ou un montant par prestation.

export type CommissionKind = "percent" | "amount";

export interface CommissionRate {
  kind: CommissionKind;
  value: number;
}

/** `decimals` : décimales de la devise (une commission en francs CFA est un nombre entier). */
export function commissionFor(rate: CommissionRate, base: number, quantity: number, decimals: number): number {
  const factor = 10 ** decimals;
  const raw = rate.kind === "percent" ? (base * rate.value) / 100 : rate.value * quantity;
  return Math.round((raw + Number.EPSILON) * factor) / factor;
}

export function isValidRate(rate: CommissionRate): boolean {
  if (rate.kind !== "percent" && rate.kind !== "amount") return false;
  if (!Number.isFinite(rate.value) || rate.value < 0) return false;
  return rate.kind !== "percent" || rate.value <= 100;
}

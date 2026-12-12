// Calculs purs des boissons, partagés entre l'écran de vente et le contrôle de la vente. Le stock est tenu en
// bouteilles ; un casier = `bottlesPerCrate` bouteilles.

export interface CrateInfo {
  bottlesPerCrate: number;
  cratePrice: number;
}

/** Nombre entier de casiers (≥ 1) que contient `quantity`, ou 0 si la quantité n'est pas un compte rond. */
export function wholeCrates(quantity: number, bottlesPerCrate: number): number {
  if (bottlesPerCrate <= 0) return 0;
  const crates = quantity / bottlesPerCrate;
  return Number.isInteger(crates) && crates >= 1 ? crates : 0;
}

/** Prix d'un casier : son prix propre, sinon le prix unitaire × contenance. */
export function cratePriceOf(profile: CrateInfo, unitPrice: number): number {
  return profile.cratePrice > 0 ? profile.cratePrice : unitPrice * profile.bottlesPerCrate;
}

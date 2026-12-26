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

/** Prix d'une bouteille : au frais, le prix « frais » s'il est plus haut que le prix ambiant (0 = pas de prix frais). */
export function bottlePriceOf(profile: { coldPrice?: number }, unitPrice: number, cold: boolean): number {
  return cold ? Math.max(profile.coldPrice ?? 0, unitPrice) : unitPrice;
}

/** Casiers panachés possibles entre boissons : même type de casier et même contenance (null = pas de panaché). */
export function mixKeyOf(profile: { crateContainerId: number | null; bottlesPerCrate: number }): string | null {
  return profile.crateContainerId == null || profile.bottlesPerCrate <= 0 ? null : `${profile.crateContainerId}:${profile.bottlesPerCrate}`;
}

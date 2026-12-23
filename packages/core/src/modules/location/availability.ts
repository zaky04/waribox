// Disponibilité du matériel loué, jour par jour. Pur : aucune base. Les jours sont des jours locaux « AAAA-MM-JJ ».

export interface Commitment {
  variantId: number;
  from: string;
  to: string; // inclus
  quantity: number;
}

const DAY = 86_400_000;
const at = (day: string) => Date.parse(`${day}T12:00:00Z`);

export function isDay(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(at(value)) && new Date(at(value)).toISOString().slice(0, 10) === value;
}

export function daysBetween(from: string, to: string): number {
  return Math.round((at(to) - at(from)) / DAY);
}

/** Jours facturés par défaut : sorti samedi, rendu dimanche = 1 jour ; rendu le jour même = 1 jour. */
export function billedDays(start: string, end: string): number {
  return Math.max(1, daysBetween(start, end));
}

/** Plus grande quantité engagée un même jour de la période (deux réservations qui se suivent ne s'additionnent pas). */
export function peakCommitted(commitments: Commitment[], variantId: number, from: string, to: string): number {
  const own = commitments.filter((c) => c.variantId === variantId && c.from <= to && c.to >= from);
  // Le pic est forcément atteint au début de la période ou au début d'un engagement qui commence dedans.
  const days = [from, ...own.map((c) => c.from).filter((d) => d > from)];
  return Math.max(0, ...days.map((day) => own.filter((c) => c.from <= day && c.to >= day).reduce((sum, c) => sum + c.quantity, 0)));
}

// Calculs purs de l'élevage : tout vient du carnet de la bande.

export type FlockOperationType = "chicks" | "feed" | "care" | "mortality" | "eggs" | "birds" | "expense";

export interface FlockEntry {
  type: string;
  day: string;
  heads: number;
  eggs: number;
  broken: number;
  quantity: number;
  cost: number;
}

export interface FlockIndicators {
  /** Sujets vivants. */
  headcount: number;
  dead: number;
  mortalityPercent: number;
  soldHeads: number;
  feedQuantity: number;
  feedCost: number;
  /** Poussins + aliment + soins. */
  inputCost: number;
  /** Coût encore porté par la bande (ni passé aux œufs et volailles, ni mis en perte). */
  capital: number;
  /** Coût par sujet vivant (null sans sujet). */
  costPerHead: number | null;
  goodEggs: number;
  brokenEggs: number;
  /** Coût de revient d'un œuf bon (null avant la première ponte). */
  costPerEgg: number | null;
  /** Coût de revient d'un sujet sorti pour la vente (null avant la première sortie). */
  costPerSoldHead: number | null;
  /** Taux de ponte des 7 derniers jours de ponte saisis : œufs ramassés / (effectif x jours), en %. */
  layingRatePercent: number | null;
  /** Dépenses rattachées (électricité, main-d'œuvre…) : hors coût du stock. */
  attachedExpenses: number;
  /** Coût de revient complet : intrants + dépenses rattachées. */
  fullCost: number;
}

const sum = <T>(items: T[], value: (item: T) => number) => items.reduce((n, i) => n + value(i), 0);

export function computeFlockIndicators(initialCount: number, writtenOffCost: number, entries: FlockEntry[]): FlockIndicators {
  const of = (...types: FlockOperationType[]) => entries.filter((e) => (types as string[]).includes(e.type));
  const dead = sum(of("mortality"), (e) => e.heads);
  const soldHeads = sum(of("birds"), (e) => e.heads);
  const headcount = initialCount - dead - soldHeads;
  const inputCost = sum(of("chicks", "feed", "care"), (e) => e.cost);
  const eggs = of("eggs");
  const goodEggs = sum(eggs, (e) => e.eggs - e.broken);
  const birds = of("birds");
  const capital = inputCost - sum(of("eggs", "birds"), (e) => e.cost) - writtenOffCost;
  const attachedExpenses = sum(of("expense"), (e) => e.cost);

  // Effectif de chaque jour de ponte : initial moins les morts jusqu'à ce jour et les sorties des jours
  // précédents (un sujet sorti pour la vente le jour même a pu pondre avant de partir).
  const layingDays = [...new Set(eggs.map((e) => e.day))].sort().slice(-7);
  const aliveOn = (day: string) =>
    initialCount - sum(of("mortality", "birds").filter((e) => e.day < day || (e.day === day && e.type === "mortality")), (e) => e.heads);
  const henDays = sum(layingDays, aliveOn);
  const laid = sum(eggs.filter((e) => layingDays.includes(e.day)), (e) => e.eggs);

  return {
    headcount,
    dead,
    mortalityPercent: initialCount > 0 ? Math.round((dead / initialCount) * 1000) / 10 : 0,
    soldHeads,
    feedQuantity: sum(of("feed"), (e) => e.quantity),
    feedCost: sum(of("feed"), (e) => e.cost),
    inputCost,
    capital: Math.abs(capital) < 1e-6 ? 0 : capital,
    costPerHead: headcount > 0 ? capital / headcount : null,
    goodEggs,
    brokenEggs: sum(eggs, (e) => e.broken),
    costPerEgg: goodEggs > 0 ? sum(eggs, (e) => e.cost) / goodEggs : null,
    costPerSoldHead: soldHeads > 0 ? sum(birds, (e) => e.cost) / soldHeads : null,
    layingRatePercent: henDays > 0 ? Math.round((laid / henDays) * 1000) / 10 : null,
    attachedExpenses,
    fullCost: inputCost + attachedExpenses,
  };
}

/** Âge en jours à la date donnée, jour d'arrivée = jour 1. */
export function flockAgeDays(arrivalDate: string, day: string): number {
  return Math.floor((Date.parse(day) - Date.parse(arrivalDate)) / 86_400_000) + 1;
}

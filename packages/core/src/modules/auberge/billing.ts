import { utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";

// Décompte d'un séjour, sans base ni interface (l'écran et le service en partagent le résultat).

export type StayKind = "night" | "passage";

/** Un passage dépassé de moins que cela n'en compte pas un de plus. */
export const PASSAGE_GRACE_MINUTES = 15;

const parseUtc = (utc: string) => Date.parse(`${utc.replace(" ", "T")}Z`);
const dayNumber = (isoDay: string) => Math.round(Date.parse(`${isoDay}T00:00:00Z`) / 86_400_000);

/**
 * Nuits (changements de jour LOCAL) ou passages (tranches de `passageHours`) écoulés depuis l'arrivée, au moins 1. Ne
 * pas confondre avec ce qui est prévu : un client parti plus tôt peut être compté moins que prévu, mais jamais moins
 * qu'écoulé sans l'accord d'un responsable.
 */
export function elapsedUnits(kind: StayKind, checkInAt: string, passageHours: number, now: Date = new Date()): number {
  if (kind === "night") {
    const today = utcToLocalDay(now.toISOString().replace("T", " ").slice(0, 19));
    return Math.max(1, dayNumber(today) - dayNumber(utcToLocalDay(checkInAt)));
  }
  const minutes = (now.getTime() - parseUtc(checkInAt)) / 60_000 - PASSAGE_GRACE_MINUTES;
  return Math.max(1, Math.ceil(minutes / (Math.max(1, passageHours) * 60)));
}

/** Jour « AAAA-MM-JJ » décalé de `days` jours. */
export function shiftDay(day: string, days: number): string {
  return new Date((dayNumber(day) + days) * 86_400_000).toISOString().slice(0, 10);
}

/** Nuits entre deux jours. */
export const nightsBetween = (from: string, to: string) => dayNumber(to) - dayNumber(from);

/**
 * Départ tardif d'une nuitée : on est un autre jour que l'arrivée et l'heure de départ (locale, « HH:MM ») est passée.
 * Sans heure de départ réglée, et pour un passage, jamais.
 */
export function isLateDeparture(kind: StayKind, checkInAt: string, checkoutTime: string | null | undefined, now: Date = new Date()): boolean {
  if (kind !== "night" || !checkoutTime) return false;
  const today = utcToLocalDay(now.toISOString().replace("T", " ").slice(0, 19));
  if (today <= utcToLocalDay(checkInAt)) return false;
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}` > checkoutTime;
}

/** Taxe de séjour : par personne et par nuit ; rien sur un passage. */
export function touristTaxTotal(kind: StayKind, rate: number, guests: number, units: number): number {
  return kind === "night" ? roundMoney(guests * units * rate) : 0;
}

/** Total TTC de la note : le même arrondi par ligne que la vente. */
export function stayTotal(units: number, unitPrice: number, items: { quantity: number; unitPrice: number }[]): number {
  return roundMoney(items.reduce((sum, l) => sum + roundMoney(l.quantity * l.unitPrice), roundMoney(units * unitPrice)));
}

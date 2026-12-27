// Numéros de série et IMEI, garantie : calculs purs, partagés entre les écrans et les services.

export const MIN_SERIAL_LENGTH = 4;

/** Forme canonique d'un numéro : majuscules, sans espaces, tirets, points ni barres obliques. */
export function normalizeSerial(raw: string): string {
  return raw.replace(/[\s\-./]/g, "").toUpperCase();
}

/** Découpe une saisie (une ligne, une virgule ou un point-virgule par appareil) en numéros normalisés. */
export function parseSerialList(text: string): string[] {
  return text
    .split(/[\n,;]+/)
    .map(normalizeSerial)
    .filter(Boolean);
}

/** « IMEI1+IMEI2 » (double SIM) → les numéros de l'appareil ; une saisie simple n'en donne qu'un. */
export function splitDualSerial(serial: string): string[] {
  return serial.split("+").filter(Boolean);
}

/** Affichage des numéros d'un appareil. */
export function joinSerials(serial: string, serial2: string | null): string {
  return serial2 ? `${serial} / ${serial2}` : serial;
}

/** Vrai pour 15 chiffres dont la clé de Luhn est juste. */
export function isValidImei(serial: string): boolean {
  if (!/^\d{15}$/.test(serial)) return false;
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    const digit = Number(serial[i]) * (i % 2 === 1 ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

/** 15 chiffres à la clé fausse : sans doute un IMEI mal saisi. Sert à signaler, jamais à refuser. */
export function looksLikeMistypedImei(serial: string): boolean {
  return /^\d{15}$/.test(serial) && !isValidImei(serial);
}

/**
 * Dernier jour (inclus) de la garantie : le même quantième `months` mois plus tard, ramené au dernier jour du mois
 * quand il n'existe pas (31 janvier + 1 mois = 28 ou 29 février). null = pas de garantie.
 */
export function warrantyEndDate(saleDay: string, months: number): string | null {
  if (!(months > 0)) return null;
  const [year, month, day] = saleDay.split("-").map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(year, month - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, lastDay))).toISOString().slice(0, 10);
}

/** Dernier jour (inclus) d'une garantie comptée en jours. null = pas de garantie. */
export function warrantyEndAfterDays(day: string, days: number): string | null {
  if (!(days > 0)) return null;
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, date + days)).toISOString().slice(0, 10);
}

import type { Database } from "@gestion-boutique/database";

// Point d'extension neutre : un module qui clôture des journées (ex. gaz : contrôle du soir validé) interdit d'y
// ajouter, corriger ou supprimer une dépense. Renvoie le message à afficher, ou null si le jour est ouvert.
export type DayLock = (db: Database, input: { day: string; storeId: number | null }) => Promise<string | null>;

const locks = new Map<string, DayLock>();

export function registerDayLock(moduleId: string, lock: DayLock): void {
  locks.set(moduleId, lock);
}

export async function assertDayOpen(db: Database, day: string, storeId: number | null | undefined): Promise<void> {
  for (const lock of locks.values()) {
    const message = await lock(db, { day: day.slice(0, 10), storeId: storeId ?? null });
    if (message) throw new Error(message);
  }
}

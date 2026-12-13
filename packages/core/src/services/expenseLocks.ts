import type { Database } from "@gestion-boutique/database";

// Point d'extension neutre : un module dont une opération s'adosse à une dépense (ex. commission versée) interdit de la
// corriger ou de la supprimer depuis la page Dépenses — sinon les deux divergeraient. Renvoie le message à afficher, ou
// null si la dépense ne le concerne pas. Enregistrement par effet de bord d'import (comme saleExtensions).
export type ExpenseLock = (db: Database, expenseId: number) => Promise<string | null>;

const locks = new Map<string, ExpenseLock>();

export function registerExpenseLock(moduleId: string, lock: ExpenseLock): void {
  locks.set(moduleId, lock);
}

export async function assertExpenseNotLocked(db: Database, expenseId: number): Promise<void> {
  for (const lock of locks.values()) {
    const message = await lock(db, expenseId);
    if (message) throw new Error(message);
  }
}

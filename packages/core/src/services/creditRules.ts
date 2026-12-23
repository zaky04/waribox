import type { Database } from "@gestion-boutique/database";

// Point d'extension neutre : un module peut retirer à un client tout droit au crédit sans approbation (ex. grossiste :
// une facture en retard). La vente ou le ticket reste possible avec l'accord d'un responsable.
export type CreditBlockRule = (db: Database, customerId: number) => Promise<boolean>;

const rules = new Map<string, CreditBlockRule>();

export function registerCreditBlockRule(moduleId: string, rule: CreditBlockRule): void {
  rules.set(moduleId, rule);
}

export async function isCreditBlocked(db: Database, customerId: number): Promise<boolean> {
  for (const rule of rules.values()) if (await rule(db, customerId)) return true;
  return false;
}

// Échéance d'une créance à sa création : un module peut la fixer (délai du client). null = aucune, comme avant.
export type CreditDueRule = (db: Database, customerId: number, createdAt?: string) => Promise<string | null>;

const dueRules = new Map<string, CreditDueRule>();

export function registerCreditDueRule(moduleId: string, rule: CreditDueRule): void {
  dueRules.set(moduleId, rule);
}

export async function creditDueDate(db: Database, customerId: number, createdAt?: string): Promise<string | undefined> {
  for (const rule of dueRules.values()) {
    const due = await rule(db, customerId, createdAt);
    if (due) return due;
  }
  return undefined;
}

import type { Database } from "@gestion-boutique/database";
// Registre des types de paiement propres à un module d'activité.
//
// Un paiement porte un `referenceType` (« sale », « purchase », « gas_deposit »…). Le cœur connaît les siens
// (ventes, achats, dépenses, remboursements, tickets de service). Un module qui encaisse ou décaisse de l'argent
// sans que ce soit une vente (consigne, acompte…) déclare ici ses types : le tiroir-caisse (CashSessionService) et
// la trésorerie (ReportsService.getCashFlow) les lisent, sans connaître aucun métier.
//
// L'enregistrement est un effet de bord d'import (comme saleExtensions) : le fichier du module qui crée ces
// paiements doit importer sa déclaration ; dans un test, importer explicitement le fichier du module.

export interface PaymentKind {
  referenceType: string;
  /** Effet sur le tiroir-caisse (espèces) : +1 entre, -1 sort, 0 aucun. */
  drawer: 1 | -1 | 0;
  /** Effet sur le flux de trésorerie : entrée, sortie ou rien (ex. remise d'espèces déjà comptées ailleurs). */
  cashFlow: "in" | "out" | "none";
}

const kinds = new Map<string, PaymentKind>();

export function registerPaymentKind(kind: PaymentKind): void {
  kinds.set(kind.referenceType, kind);
}

export function getPaymentKind(referenceType: string | null | undefined): PaymentKind | undefined {
  return referenceType ? kinds.get(referenceType) : undefined;
}

export function listPaymentKinds(): PaymentKind[] {
  return [...kinds.values()];
}

// Espèces enregistrées au nom d'une personne mais qu'elle ne détient pas dans son tiroir (ex. : vente d'une livraison,
// encaissée dehors et comptée à la remise du livreur). Le module rend les identifiants des paiements à écarter.
export type DrawerExclusion = (db: Database, payments: { id: number; referenceType: string; referenceId: number }[]) => Promise<number[]>;

const drawerExclusions = new Map<string, DrawerExclusion>();

export function registerDrawerExclusion(moduleId: string, exclusion: DrawerExclusion): void {
  drawerExclusions.set(moduleId, exclusion);
}

export async function getDrawerExcludedPayments(db: Database, payments: Parameters<DrawerExclusion>[1]): Promise<Set<number>> {
  const excluded = new Set<number>();
  for (const exclusion of drawerExclusions.values()) for (const id of await exclusion(db, payments)) excluded.add(id);
  return excluded;
}

// Même principe pour les règlements de créances, lus dans leur propre table (ex. dette encaissée par un livreur).
export type RepaymentDrawerExclusion = (db: Database, repaymentIds: number[]) => Promise<number[]>;

const repaymentExclusions = new Map<string, RepaymentDrawerExclusion>();

export function registerRepaymentDrawerExclusion(moduleId: string, exclusion: RepaymentDrawerExclusion): void {
  repaymentExclusions.set(moduleId, exclusion);
}

export async function getDrawerExcludedRepayments(db: Database, repaymentIds: number[]): Promise<Set<number>> {
  const excluded = new Set<number>();
  for (const exclusion of repaymentExclusions.values()) for (const id of await exclusion(db, repaymentIds)) excluded.add(id);
  return excluded;
}

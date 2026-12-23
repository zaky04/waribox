import { schema, type Database } from "@gestion-boutique/database";
import { isNotNull } from "drizzle-orm";

// Point d'extension des charges « à payer » : un module d'activité déclare des charges comptées quand elles sont GAGNÉES
// (ex. commissions d'un salon) et les dépenses qui ne font que les RÉGLER plus tard. Le compte de résultat compte la
// charge gagnée et ignore le règlement (sinon elle serait comptée deux fois) ; le journal SYSCOHADA fait passer les deux
// par un compte de dette. La dette restante se déclare à part (balanceExtensions). Effet de bord d'import.

export interface AccruedChargeContext {
  db: Database;
  utcFrom: string;
  utcTo: string;
  storeId?: number;
}

export interface AccruedCharge {
  /** Référence de la pièce, unique pour le module. */
  piece: string;
  /** Horodatage UTC auquel la charge est acquise. */
  at: string;
  /** Négative pour une reprise (remboursement). */
  amount: number;
  label: string;
  /** Catégorie de charge (celle des dépenses, pour le compte de résultat et le compte SYSCOHADA). */
  category: string;
  /** Comptes propres à cette charge, à la place de la correspondance par catégorie et du compte du module. */
  chargeAccount?: PayableAccount;
  account?: PayableAccount;
}

export interface PayableAccount {
  code: string;
  label: string;
}

export interface AccruedChargeProvider {
  charges: (ctx: AccruedChargeContext) => Promise<AccruedCharge[]>;
  /** Dépenses qui règlent ces charges. */
  settlingExpenseIds: (db: Database) => Promise<number[]>;
  /** Compte de la dette (lu à l'usage, pour suivre la langue). */
  payableAccount: () => PayableAccount;
}

const providers = new Map<string, AccruedChargeProvider>();

export function registerAccruedCharges(moduleId: string, provider: AccruedChargeProvider): void {
  providers.set(moduleId, provider);
}

export async function getAccruedCharges(ctx: AccruedChargeContext): Promise<(AccruedCharge & { account: PayableAccount })[]> {
  const charges: (AccruedCharge & { account: PayableAccount })[] = [];
  for (const provider of providers.values()) {
    const account = provider.payableAccount();
    charges.push(...(await provider.charges(ctx)).map((c) => ({ ...c, account: c.account ?? account })));
  }
  return charges;
}

/** Dépense → compte de dette qu'elle solde. */
export async function getSettlingExpenses(db: Database): Promise<Map<number, PayableAccount>> {
  const settlements = new Map<number, PayableAccount>();
  for (const provider of providers.values()) {
    const account = provider.payableAccount();
    for (const id of await provider.settlingExpenseIds(db)) settlements.set(id, account);
  }
  // La contre-passation d'un règlement annulé en est un aussi : elle rouvre la dette, elle ne réduit pas les charges.
  const reversals = await db
    .select({ id: schema.expenses.id, of: schema.expenses.reversesExpenseId })
    .from(schema.expenses)
    .where(isNotNull(schema.expenses.reversesExpenseId));
  for (const r of reversals) {
    const account = settlements.get(r.of!);
    if (account) settlements.set(r.id, account);
  }
  return settlements;
}

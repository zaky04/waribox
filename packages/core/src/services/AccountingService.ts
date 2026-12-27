import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, gte, inArray, isNull, lte, ne } from "drizzle-orm";
import { roundMoney } from "../domain/money";
import { inChunks, byId } from "../domain/periodReads";
import { localDayEndUtc, localDayStartUtc } from "../domain/localDay";
import { listExpenses } from "./ExpensesService";
import { getStockLosses } from "./LossesService";
import { getModuleAssets, getModuleLiabilities, getOtherIncome, type BalanceLiability, type OtherIncomeLine } from "./balanceExtensions";
import { getAccruedCharges, getSettlingExpenses } from "./accruedChargeExtensions";
import { getServiceOrdersDueTotal } from "./ServiceOrdersService";
import { getServiceCompensationsTotal } from "./ServiceIncidentsService";
import { computeMargins, getCashFlow, getTaxCollected, type DateRange } from "./ReportsService";
import { getStockValueAtCost } from "./StockValuationService";
import { getVatPosition } from "./VatPaymentsService";
import { getOwnerWithdrawalsTotal } from "./OwnerWithdrawalsService";

export interface IncomeStatement {
  from: string;
  to: string;
  salesRevenue: number;
  serviceRevenue: number;
  revenue: number;
  cogs: number;
  // Pertes de stock au coût (casse, invendus, périmés, vol, écarts d'inventaire), voir LossesService.
  lossesTotal: number;
  lossesByReason: { reason: string; amount: number }[];
  expensesTotal: number;
  expensesByCategory: { category: string; amount: number }[];
  // Revenus hors ventes déclarés par un module (commissions Mobile Money…), déjà compris dans netIncome ; absents quand il n'y en a pas.
  otherIncome?: OtherIncomeLine[];
  otherIncomeTotal?: number;
  netIncome: number;
}

// Compte de résultat simplifié : pas de plan comptable, pas de débit/crédit —
// une simple agrégation revenu - coût des ventes - pertes de stock - charges, dans l'esprit de
// getCashFlow/computeMargins déjà existants.
export async function getIncomeStatement(db: Database, range: DateRange): Promise<IncomeStatement> {
  const from10 = range.from.slice(0, 10);
  const to10 = range.to.slice(0, 10);

  const [margins, tax, serviceOrders, allExpenses, losses, compensationsTotal, accrued, settlements, otherIncome] = await Promise.all([
    computeMargins(db, range),
    getTaxCollected(db, range),
    // Tickets non annulés de la période, en jours locaux (comme les ventes).
    db
      .select()
      .from(schema.serviceOrders)
      .where(and(isNull(schema.serviceOrders.cancelledAt), gte(schema.serviceOrders.createdAt, localDayStartUtc(from10)), lte(schema.serviceOrders.createdAt, localDayEndUtc(to10))))
      .then(byId),
    listExpenses(db, { from: from10, to: to10 }),
    getStockLosses(db, { from: from10, to: to10 }),
    // Dédommagements de pièces perdues ou abîmées (pressing) : une charge (comptée dans les charges), jamais une baisse de chiffre d'affaires.
    getServiceCompensationsTotal(db, { from: from10, to: to10 }),
    // Charges des modules comptées quand elles sont gagnées (commissions…) et les dépenses qui ne font que les régler.
    getAccruedCharges({ db, utcFrom: localDayStartUtc(from10), utcTo: localDayEndUtc(to10) }),
    getSettlingExpenses(db),
    getOtherIncome({ db, utcFrom: localDayStartUtc(from10), utcTo: localDayEndUtc(to10) }),
  ]);
  const expenseRows = allExpenses.filter((e) => !settlements.has(e.id));

  // Prix TTC partout : margins.revenueTtc et serviceOrders.total contiennent la TVA. Le compte de résultat est hors
  // taxe : on la retire des ventes (nette des avoirs) comme des tickets de service.
  //
  // Les tickets de service n'ont par ailleurs aucun coût de revient
  // traçable : leurs articles sont saisis en texte libre
  // (service_order_items.description), sans lien avec le catalogue Produits
  // — ils contribuent donc au revenu mais jamais au COGS. Approximation
  // volontaire assumée, documentée plutôt que masquée (comme
  // getMarginsSummary le fait déjà pour purchasePrice).
  const serviceRevenue = serviceOrders.reduce((sum, so) => sum + (so.total - so.taxTotal), 0);

  // La TVA des tickets est déjà retirée dans serviceRevenue : ne retirer ici que celle des ventes (nette des avoirs).
  const salesRevenue = margins.revenueTtc - (tax.salesTaxTotal - tax.refundsTaxTotal);
  const revenue = salesRevenue + serviceRevenue;
  const cogs = margins.summary.cost;

  const byCategory = new Map<string, number>();
  for (const e of expenseRows) byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + e.amount);
  // Les dédommagements sont une charge : listés comme telle, sinon le résultat net ne se retrouve pas à l'écran.
  if (compensationsTotal > 0) byCategory.set(t("accounting.compensationsCategory"), compensationsTotal);
  for (const charge of accrued) byCategory.set(charge.category, (byCategory.get(charge.category) ?? 0) + charge.amount);
  const accruedTotal = accrued.reduce((sum, c) => sum + c.amount, 0);
  const expensesByCategory = Array.from(byCategory.entries()).filter(([, amount]) => Math.abs(amount) > 0.005).map(([category, amount]) => ({
    category,
    amount,
  }));
  const expensesTotal = expenseRows.reduce((sum, e) => sum + e.amount, 0) + compensationsTotal + accruedTotal;

  const otherIncomeTotal = otherIncome.reduce((sum, l) => sum + l.amount, 0);
  const netIncome = revenue + otherIncomeTotal - cogs - losses.total - expensesTotal;

  return {
    from: range.from,
    to: range.to,
    salesRevenue,
    serviceRevenue,
    revenue,
    cogs,
    lossesTotal: losses.total,
    lossesByReason: losses.byReason,
    expensesTotal,
    expensesByCategory,
    ...(otherIncome.length > 0 ? { otherIncome, otherIncomeTotal } : {}),
    netIncome,
  };
}

export interface BalanceSheet {
  asOfDate: string;
  cash: number;
  stockValue: number;
  // Créances clients : ventes et tickets à crédit, plus les tickets de service pas encore encaissés.
  receivables: number;
  ticketReceivables: number;
  // Part déjà payée des commandes fournisseurs pas encore reçues.
  supplierAdvances: number;
  actifTotal: number;
  payables: number;
  // TVA collectée depuis l'origine (ventes et tickets de service, avoirs déduits), moins les versements à l'État.
  // Négative = trop-versé (crédit sur l'État).
  vatCollected: number;
  vatPaid: number;
  vatDue: number;
  // Créances propres aux modules d'activité (ex. assureurs en pharmacie) ; absent quand il n'y en a pas.
  // Dettes propres aux modules d'activité (voir balanceExtensions), ex. les consignes de gaz à rendre.
  /** Créances propres à un métier (consignes versées aux fournisseurs). */
  moduleAssets: (BalanceLiability & { id: string })[];
  moduleLiabilities: (BalanceLiability & { id: string })[];
  passifTotal: number;
  equity: number;
  // Résultat net depuis l'origine et écart avec les capitaux propres (voir l'explication à l'écran).
  cumulativeResult: number;
  ownerWithdrawals: number;
  equityGap: number;
}

// Bilan simplifié — vue managériale, pas un bilan certifié. Seule la
// trésorerie, la TVA et les dettes des modules sont reconstituées "à la date" ; le
// stock, les créances et les dettes fournisseurs sont des soldes VIVANTS (aucun mécanisme
// d'historisation dans le schéma actuel), donc ces trois postes reflètent
// toujours l'état courant, même si asOfDate est une date passée. C'est
// pourquoi AccountingPage n'expose pas de sélecteur de date sur l'onglet
// Bilan — pour éviter une fausse précision.
// Argent versé pour ces commandes jusqu'à `utcTo` : le paiement à la commande et les règlements de leur dette.
async function getAdvancesPaid(db: Database, purchaseIds: number[], utcTo: string): Promise<number> {
  const atOrder = await inChunks(purchaseIds, (ids) =>
    db
      .select({ amount: schema.payments.amount })
      .from(schema.payments)
      .where(and(eq(schema.payments.referenceType, "purchase"), inArray(schema.payments.referenceId, ids), lte(schema.payments.createdAt, utcTo))),
  );
  const debts = await inChunks(purchaseIds, (ids) =>
    db.select({ id: schema.supplierDebts.id }).from(schema.supplierDebts).where(inArray(schema.supplierDebts.purchaseId, ids)),
  );
  const repaid = await inChunks(
    debts.map((d) => d.id),
    (ids) =>
      db
        .select({ amount: schema.supplierDebtPayments.amount })
        .from(schema.supplierDebtPayments)
        .where(and(inArray(schema.supplierDebtPayments.debtId, ids), lte(schema.supplierDebtPayments.paidAt, utcTo))),
  );
  return roundMoney([...atOrder, ...repaid].reduce((sum, p) => sum + p.amount, 0));
}

export async function getBalanceSheet(db: Database, asOfDate: string): Promise<BalanceSheet> {
  const [cashFlowSinceOrigin, stockValue, credits, ticketReceivables, debts, orders, vat, moduleLiabilities, sinceOrigin] = await Promise.all([
    getCashFlow(db, { from: "1970-01-01", to: asOfDate }),
    getStockValueAtCost(db),
    // Seules les créances et dettes encore ouvertes comptent : les soldées ne sont pas relues.
    db.select().from(schema.customerCredits).where(ne(schema.customerCredits.status, "settled")).then(byId),
    getServiceOrdersDueTotal(db),
    db.select().from(schema.supplierDebts).where(ne(schema.supplierDebts.status, "settled")).then(byId),
    db.select({ id: schema.purchases.id }).from(schema.purchases).where(eq(schema.purchases.status, "ordered")),
    getVatPosition(db, asOfDate),
    getModuleLiabilities({ db, utcTo: localDayEndUtc(asOfDate.slice(0, 10)) }),
    getIncomeStatement(db, { from: "1970-01-01", to: asOfDate.slice(0, 10) }),
  ]);

  // Trésorerie approximée par le cumul net de tous les flux de paiement
  // enregistrés depuis l'origine — ne tient pas compte d'un premier fonds de
  // caisse injecté par le propriétaire hors du système (jamais un "payment").
  const cash = cashFlowSinceOrigin.byMonth.reduce((sum, m) => sum + m.net, 0);

  const receivables = roundMoney(credits.reduce((sum, c) => sum + c.remainingBalance, 0) + ticketReceivables);
  // Commande pas encore reçue : rien n'est dû pour une marchandise qu'on n'a pas. L'argent réellement versé (à la commande,
  // puis en réglant sa dette) est une avance au fournisseur, comptée à la date du bilan comme la trésorerie ; le reste de
  // sa dette n'entre au passif qu'à la réception.
  const orderIds = orders.map((o) => o.id);
  const ordered = new Set(orderIds);
  const payables = debts.filter((d) => d.purchaseId == null || !ordered.has(d.purchaseId)).reduce((sum, d) => sum + d.remainingBalance, 0);
  const supplierAdvances = await getAdvancesPaid(db, orderIds, localDayEndUtc(asOfDate.slice(0, 10)));

  const vatDue = vat.due;
  const moduleAssets = await getModuleAssets({ db, utcTo: localDayEndUtc(asOfDate.slice(0, 10)) });
  const actifTotal = cash + stockValue + receivables + supplierAdvances + moduleAssets.reduce((sum, a) => sum + a.amount, 0);
  const passifTotal = payables + vatDue + moduleLiabilities.reduce((sum, l) => sum + l.amount, 0);
  const equity = actifTotal - passifTotal; // résiduel, pas un compte de capitaux propres suivi
  const cumulativeResult = sinceOrigin.netIncome;
  // Ce que le propriétaire a pris pour lui a quitté les capitaux propres sans être une charge.
  const ownerWithdrawals = await getOwnerWithdrawalsTotal(db, asOfDate);
  const equityGap = roundMoney(equity - cumulativeResult + ownerWithdrawals);

  return { asOfDate, cash, stockValue, receivables, ticketReceivables, supplierAdvances, moduleAssets, actifTotal, payables, vatCollected: vat.collected, vatPaid: vat.paid, vatDue, moduleLiabilities, passifTotal, equity, cumulativeResult, ownerWithdrawals, equityGap };
}

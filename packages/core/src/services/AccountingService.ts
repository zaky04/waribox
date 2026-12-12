import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, gte, isNull, lte, ne, notInArray, sql } from "drizzle-orm";
import { roundMoney } from "../domain/money";
import { byId } from "../domain/periodReads";
import { localDayEndUtc, localDayStartUtc } from "../domain/localDay";
import { listExpenses } from "./ExpensesService";
import { getStockLosses } from "./LossesService";
import { listAllVariants, listProducts } from "./ProductsService";
import { computeMargins, getCashFlow, getTaxCollected, type DateRange } from "./ReportsService";
import { getStockLevels } from "./StockService";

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
  netIncome: number;
}

// Compte de résultat simplifié : pas de plan comptable, pas de débit/crédit —
// une simple agrégation revenu - coût des ventes - pertes de stock - charges, dans l'esprit de
// getCashFlow/computeMargins déjà existants.
export async function getIncomeStatement(db: Database, range: DateRange): Promise<IncomeStatement> {
  const from10 = range.from.slice(0, 10);
  const to10 = range.to.slice(0, 10);

  const [margins, tax, serviceOrders, expenseRows, losses] = await Promise.all([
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
  ]);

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

  const salesRevenue = margins.revenueTtc - tax.totalTaxCollected;
  const revenue = salesRevenue + serviceRevenue;
  const cogs = margins.summary.cost;

  const byCategory = new Map<string, number>();
  for (const e of expenseRows) byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + e.amount);
  const expensesByCategory = Array.from(byCategory.entries()).map(([category, amount]) => ({
    category,
    amount,
  }));
  const expensesTotal = expenseRows.reduce((sum, e) => sum + e.amount, 0);

  const netIncome = revenue - cogs - losses.total - expensesTotal;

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
    netIncome,
  };
}

export interface BalanceSheet {
  asOfDate: string;
  cash: number;
  stockValue: number;
  receivables: number;
  actifTotal: number;
  payables: number;
  // TVA collectée depuis l'origine (ventes et tickets de service, avoirs déduits), à reverser à l'État.
  vatDue: number;
  passifTotal: number;
  equity: number;
  // Résultat net depuis l'origine et écart avec les capitaux propres (voir l'explication à l'écran).
  cumulativeResult: number;
  equityGap: number;
}

// TVA collectée et non reversée à la date : WariBox ne suit pas les versements à l'État, la totalité reste due.
// Mêmes pièces que les journaux SYSCOHADA (comptes 443x).
async function getVatDue(db: Database, asOfDate: string): Promise<number> {
  const end = localDayEndUtc(asOfDate.slice(0, 10));
  const [sales, orders, refunds] = await Promise.all([
    db
      .select({ tax: sql<number>`COALESCE(SUM(${schema.sales.taxTotal}), 0)` })
      .from(schema.sales)
      .where(and(lte(schema.sales.createdAt, end), notInArray(schema.sales.status, ["cancelled", "draft"])))
      .get(),
    db
      .select({ tax: sql<number>`COALESCE(SUM(${schema.serviceOrders.taxTotal}), 0)` })
      .from(schema.serviceOrders)
      .where(and(lte(schema.serviceOrders.createdAt, end), isNull(schema.serviceOrders.cancelledAt)))
      .get(),
    db
      .select({ tax: sql<number>`COALESCE(SUM(${schema.refunds.taxTotal}), 0)` })
      .from(schema.refunds)
      .where(lte(schema.refunds.createdAt, end))
      .get(),
  ]);
  return roundMoney((sales?.tax ?? 0) + (orders?.tax ?? 0) - (refunds?.tax ?? 0));
}

// Bilan simplifié — vue managériale, pas un bilan certifié. Seule la
// trésorerie est réellement reconstituée "à la date" (cumul des flux) ; le
// stock, les créances et les dettes sont des soldes VIVANTS (aucun mécanisme
// d'historisation dans le schéma actuel), donc ces trois postes reflètent
// toujours l'état courant, même si asOfDate est une date passée. C'est
// pourquoi AccountingPage n'expose pas de sélecteur de date sur l'onglet
// Bilan — pour éviter une fausse précision.
export async function getBalanceSheet(db: Database, asOfDate: string): Promise<BalanceSheet> {
  const [cashFlowSinceOrigin, levels, variants, products, credits, debts, vatDue, sinceOrigin] = await Promise.all([
    getCashFlow(db, { from: "1970-01-01", to: asOfDate }),
    getStockLevels(db),
    listAllVariants(db),
    listProducts(db),
    // Seules les créances et dettes encore ouvertes comptent : les soldées ne sont pas relues.
    db.select().from(schema.customerCredits).where(ne(schema.customerCredits.status, "settled")).then(byId),
    db.select().from(schema.supplierDebts).where(ne(schema.supplierDebts.status, "settled")).then(byId),
    getVatDue(db, asOfDate),
    getIncomeStatement(db, { from: "1970-01-01", to: asOfDate.slice(0, 10) }),
  ]);

  // Trésorerie approximée par le cumul net de tous les flux de paiement
  // enregistrés depuis l'origine — ne tient pas compte d'un premier fonds de
  // caisse injecté par le propriétaire hors du système (jamais un "payment").
  const cash = cashFlowSinceOrigin.byMonth.reduce((sum, m) => sum + m.net, 0);

  const variantById = new Map(variants.map((v) => [v.id, v] as const));
  const productById = new Map(products.map((p) => [p.id, p] as const));
  const stockValue = levels.reduce((sum, level) => {
    const variant = variantById.get(level.variantId);
    const product = variant ? productById.get(variant.productId) : undefined;
    return sum + (product ? level.quantity * product.purchasePrice : 0);
  }, 0);

  const receivables = credits.reduce((sum, c) => sum + c.remainingBalance, 0);
  const payables = debts.reduce((sum, d) => sum + d.remainingBalance, 0);

  const actifTotal = cash + stockValue + receivables;
  const passifTotal = payables + vatDue;
  const equity = actifTotal - passifTotal; // résiduel, pas un compte de capitaux propres suivi
  const cumulativeResult = sinceOrigin.netIncome;
  const equityGap = roundMoney(equity - cumulativeResult);

  return { asOfDate, cash, stockValue, receivables, actifTotal, payables, vatDue, passifTotal, equity, cumulativeResult, equityGap };
}

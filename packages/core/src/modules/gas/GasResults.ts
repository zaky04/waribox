import { schema, type Database } from "@gestion-boutique/database";
import { and, eq } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { hasPermission, requirePermission, type PermissionSet } from "../../domain/permissions";
import { getTwoCashView, type TwoCashView } from "./GasTreasuryService";

// Résultats : les six derniers mois (ventes, marge, charges, pertes, résultat) et le seuil d'équilibre. Une LECTURE du
// compte de résultat existant ; rien n'est stocké. Les salaires n'entrent dans le seuil qu'avec le droit de paie.

export interface MonthResult extends TwoCashView {
  period: string;
}

export interface GasResults {
  months: MonthResult[];
  breakEven: {
    /** Charges fixes mensuelles (et salaires de base avec le droit de paie). */
    fixedMonthly: number;
    includesSalaries: boolean;
    /** Marge brute en part des ventes sur les trois derniers mois ; null sans vente. */
    marginRate: number | null;
    /** Ventes du mois à atteindre ; null sans charges ou sans marge. */
    revenueNeeded: number | null;
  };
}

export function previousPeriods(current: string, count: number): string[] {
  const [y, m] = current.split("-").map(Number) as [number, number];
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(y, m - 1 - (count - 1 - i), 1)).toISOString().slice(0, 7));
}

export async function getGasResults(db: Database, input: { storeId: number; period?: string }, permissions: PermissionSet): Promise<GasResults> {
  requirePermission(permissions, "view_reports");
  const months: MonthResult[] = [];
  for (const period of previousPeriods(input.period ?? todayISO().slice(0, 7), 6)) {
    const [y, m] = period.split("-").map(Number) as [number, number];
    const to = `${period}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
    months.push({ period, ...(await getTwoCashView(db, { storeId: input.storeId, from: `${period}-01`, to })) });
  }
  const includesSalaries = hasPermission(permissions, "manage_payroll");
  const charges = await db
    .select({ amount: schema.gasFixedCharges.monthlyAmount })
    .from(schema.gasFixedCharges)
    .where(and(eq(schema.gasFixedCharges.storeId, input.storeId), eq(schema.gasFixedCharges.active, 1)));
  const staff = includesSalaries
    ? await db
        .select({ amount: schema.gasPayrollStaff.baseSalary })
        .from(schema.gasPayrollStaff)
        .where(and(eq(schema.gasPayrollStaff.storeId, input.storeId), eq(schema.gasPayrollStaff.active, 1)))
    : [];
  const fixedMonthly = roundMoney([...charges, ...staff].reduce((n, r) => n + r.amount, 0));
  const recent = months.slice(-3);
  const revenue = recent.reduce((n, r) => n + r.revenue, 0);
  const marginRate = revenue > 0 ? recent.reduce((n, r) => n + r.grossMargin, 0) / revenue : null;
  return {
    months,
    breakEven: {
      fixedMonthly,
      includesSalaries,
      marginRate,
      revenueNeeded: marginRate !== null && marginRate > 0 && fixedMonthly > 0 ? roundMoney(fixedMonthly / marginRate) : null,
    },
  };
}

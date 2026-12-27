import { getGasResults, type GasResults } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, pageStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

// Résultats : ce mois comparé au précédent, six mois, seuil d'équilibre. Lecture seule.
export function GasResultsPage() {
  const { t, i18n } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [data, setData] = useState<GasResults | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (currentStoreId == null) return;
    getGasResults(db, { storeId: currentStoreId }, user?.permissions ?? {}).then(setData, (err) => setError(err instanceof Error ? err.message : String(err)));
  }, [db, currentStoreId, user]);

  if (error) return <div style={pageStyle}><p role="alert">{error}</p></div>;
  if (!data) return <div style={pageStyle}>…</div>;
  const current = data.months.at(-1)!;
  const previous = data.months.at(-2)!;
  const monthName = (period: string) => new Date(`${period}-15T12:00:00`).toLocaleDateString(i18n.language, { month: "long", year: "numeric" });
  const change = (now: number, before: number) => (before === 0 ? "" : `${now >= before ? "▲" : "▼"} ${Math.abs(Math.round(((now - before) / Math.abs(before)) * 100))} %`);
  const figures = [
    ["gas.results.revenue", current.revenue, previous.revenue],
    ["gas.results.margin", current.grossMargin, previous.grossMargin],
    ["gas.results.expenses", current.expensesTotal, previous.expensesTotal],
    ["gas.results.net", current.netIncome, previous.netIncome],
  ] as const;
  const { breakEven } = data;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.results.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.results.hint")}</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 10, marginBottom: 12 }}>
        {figures.map(([label, now, before]) => (
          <div key={label} style={{ ...cardStyle, flexDirection: "column", alignItems: "flex-start" }}>
            <span style={{ fontSize: 13 }}>{t(label)}</span>
            <strong style={{ fontSize: 20 }}>{formatMoney(now)}</strong>
            <small style={{ color: "var(--color-text-muted)" }}>{change(now, before)} {t("gas.results.previous", { amount: formatMoney(before) })}</small>
          </div>
        ))}
      </div>
      <div style={{ ...cardStyle, flexDirection: "column", alignItems: "flex-start", gap: 4, marginBottom: 12 }}>
        <strong>{t("gas.results.breakEven")}</strong>
        {breakEven.revenueNeeded === null ? (
          <span>{t("gas.results.breakEvenUnknown")}</span>
        ) : (
          <>
            <span>{t(current.revenue >= breakEven.revenueNeeded ? "gas.results.reached" : "gas.results.toReach", { needed: formatMoney(breakEven.revenueNeeded), sold: formatMoney(current.revenue) })}</span>
            <progress max={breakEven.revenueNeeded} value={Math.min(current.revenue, breakEven.revenueNeeded)} style={{ width: "100%" }} />
          </>
        )}
        <small style={{ color: "var(--color-text-muted)" }}>
          {t(breakEven.includesSalaries ? "gas.results.fixedWithSalaries" : "gas.results.fixedOnly", { amount: formatMoney(breakEven.fixedMonthly) })}
          {breakEven.marginRate !== null ? ` · ${t("gas.results.marginRate", { percent: Math.round(breakEven.marginRate * 100) })}` : ""}
        </small>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("gas.results.month")}</th>
              <th style={thStyle}>{t("gas.results.revenue")}</th>
              <th style={thStyle}>{t("gas.results.margin")}</th>
              <th style={thStyle}>{t("gas.results.expenses")}</th>
              <th style={thStyle}>{t("gas.results.losses")}</th>
              <th style={thStyle}>{t("gas.results.net")}</th>
            </tr>
          </thead>
          <tbody>
            {[...data.months].reverse().map((m) => (
              <tr key={m.period}>
                <td style={tdStyle}>{monthName(m.period)}</td>
                <td style={tdStyle}>{formatMoney(m.revenue)}</td>
                <td style={tdStyle}>{formatMoney(m.grossMargin)}</td>
                <td style={tdStyle}>{formatMoney(m.expensesTotal)}</td>
                <td style={tdStyle}>{formatMoney(m.lossesTotal)}</td>
                <td style={{ ...tdStyle, fontWeight: 700, color: m.netIncome < 0 ? "var(--color-danger, #b00020)" : undefined }}>{formatMoney(m.netIncome)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

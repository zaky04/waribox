import { formatAmount } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import {
  buildBalanceSheetReportExcel,
  buildBalanceSheetReportPdf,
  buildIncomeStatementReportExcel,
  buildIncomeStatementReportPdf,
  buildSyscohadaBalanceExcel,
  buildSyscohadaBalancePdf,
  buildSyscohadaJournalExcel,
  buildSyscohadaJournalPdf,
} from "@gestion-boutique/reports";
import {
  getBalanceGenerale,
  getBalanceSheet,
  getIncomeStatement,
  hasPermission,
  getJournalAchats,
  getJournalOperationsDiverses,
  getJournalTresorerie,
  getJournalVentes,
  getSettings,
  type BalanceSheet,
  type IncomeStatement,
  type SyscohadaBalanceRow,
  type SyscohadaJournalLine,
  getExpenseCategoryDisplayName,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { saveGeneratedFile } from "../../lib/saveFile";
import { AccountantExportCard } from "./AccountantExportCard";
import { VatPaymentsPanel } from "./VatPaymentsPanel";
import { OwnerWithdrawalsPanel } from "./OwnerWithdrawalsPanel";

type SubTab = "income" | "balance" | "vat" | "withdrawals" | "syscohada";
type SyscohadaView = "ventes" | "achats" | "tresorerie" | "diverses" | "balance";

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

const secondaryButtonStyle = {
  ...primaryButtonStyle,
  background: "transparent",
  border: "1px solid var(--color-border)",
  color: "var(--color-text)",
  padding: "8px 14px",
  fontSize: 14,
};

export function AccountingPage() {
  const db = useDatabase();
  const { t, i18n } = useTranslation();
  const { user: authUser } = useAuth();
  const canExport = hasPermission(authUser?.permissions ?? {}, "export_reports");
  const canWithdraw = hasPermission(authUser?.permissions ?? {}, "manage_owner_withdrawals");

  const [subTab, setSubTab] = useState<SubTab>("income");

  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const [fromDate, setFromDate] = useState(isoDate(thirtyDaysAgo));
  const [toDate, setToDate] = useState(isoDate(new Date()));

  const [incomeStatement, setIncomeStatement] = useState<IncomeStatement | null>(null);
  const [balanceSheet, setBalanceSheet] = useState<BalanceSheet | null>(null);
  const [syscohadaEnabled, setSyscohadaEnabled] = useState(false);

  const [syscohadaView, setSyscohadaView] = useState<SyscohadaView>("ventes");
  const [syscohadaLines, setSyscohadaLines] = useState<SyscohadaJournalLine[]>([]);
  const [syscohadaBalance, setSyscohadaBalance] = useState<SyscohadaBalanceRow[]>([]);

  const range = { from: fromDate, to: toDate };

  const refresh = useCallback(async () => {
    const [income, settings] = await Promise.all([getIncomeStatement(db, range), getSettings(db)]);
    setIncomeStatement(income);
    setSyscohadaEnabled(settings.enableSyscohada);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, fromDate, toDate]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Le bilan relit tout l'historique : calculé seulement quand son onglet est ouvert.
  useEffect(() => {
    // La langue : les libellés des dettes des modules sont traduits au moment du calcul.
    if (subTab === "balance") getBalanceSheet(db, isoDate(new Date())).then(setBalanceSheet);
  }, [db, subTab, i18n.language]);

  const refreshSyscohada = useCallback(async () => {
    if (syscohadaView === "balance") {
      setSyscohadaBalance(await getBalanceGenerale(db, range));
      return;
    }
    const fetcher = {
      ventes: getJournalVentes,
      achats: getJournalAchats,
      tresorerie: getJournalTresorerie,
      diverses: getJournalOperationsDiverses,
    }[syscohadaView];
    setSyscohadaLines(await fetcher(db, range));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, fromDate, toDate, syscohadaView]);

  useEffect(() => {
    if (subTab === "syscohada" && syscohadaEnabled) refreshSyscohada();
  }, [subTab, syscohadaEnabled, refreshSyscohada]);

  const exportIncomePdf = async () => {
    if (!incomeStatement) return;
    const blob = buildIncomeStatementReportPdf(incomeStatement);
    await saveGeneratedFile(blob, `compte-de-resultat-${fromDate}-${toDate}.pdf`);
  };

  const exportIncomeExcel = async () => {
    if (!incomeStatement) return;
    const blob = buildIncomeStatementReportExcel(incomeStatement);
    await saveGeneratedFile(blob, `compte-de-resultat-${fromDate}-${toDate}.xlsx`);
  };

  const exportBalancePdf = async () => {
    if (!balanceSheet) return;
    const blob = buildBalanceSheetReportPdf(balanceSheet);
    await saveGeneratedFile(blob, `bilan-${balanceSheet.asOfDate}.pdf`);
  };

  const exportBalanceExcel = async () => {
    if (!balanceSheet) return;
    const blob = buildBalanceSheetReportExcel(balanceSheet);
    await saveGeneratedFile(blob, `bilan-${balanceSheet.asOfDate}.xlsx`);
  };

  const SYSCOHADA_TITLES: Record<Exclude<SyscohadaView, "balance">, string> = {
    ventes: t("accounting.titles.ventes"),
    achats: t("accounting.titles.achats"),
    tresorerie: t("accounting.titles.tresorerie"),
    diverses: t("accounting.titles.diverses"),
  };

  const exportSyscohadaPdf = async () => {
    if (syscohadaView === "balance") {
      const blob = buildSyscohadaBalancePdf({ from: fromDate, to: toDate, rows: syscohadaBalance });
      await saveGeneratedFile(blob, `balance-generale-${fromDate}-${toDate}.pdf`);
      return;
    }
    const blob = buildSyscohadaJournalPdf({
      title: SYSCOHADA_TITLES[syscohadaView],
      from: fromDate,
      to: toDate,
      lines: syscohadaLines,
    });
    await saveGeneratedFile(blob, `journal-${syscohadaView}-${fromDate}-${toDate}.pdf`);
  };

  const exportSyscohadaExcel = async () => {
    if (syscohadaView === "balance") {
      const blob = buildSyscohadaBalanceExcel({ from: fromDate, to: toDate, rows: syscohadaBalance });
      await saveGeneratedFile(blob, `balance-generale-${fromDate}-${toDate}.xlsx`);
      return;
    }
    const blob = buildSyscohadaJournalExcel({
      title: SYSCOHADA_TITLES[syscohadaView],
      from: fromDate,
      to: toDate,
      lines: syscohadaLines,
    });
    await saveGeneratedFile(blob, `journal-${syscohadaView}-${fromDate}-${toDate}.xlsx`);
  };

  const subTabs: { key: SubTab; label: string }[] = [
    { key: "income", label: t("accounting.tabs.income") },
    { key: "balance", label: t("accounting.tabs.balance") },
    { key: "vat", label: t("accounting.tabs.vat") },
    ...(canWithdraw ? [{ key: "withdrawals" as const, label: t("accounting.tabs.withdrawals") }] : []),
    ...(syscohadaEnabled ? [{ key: "syscohada" as const, label: t("accounting.tabs.syscohada") }] : []),
  ];

  return (
    <main style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h1>{t("accounting.title")}</h1>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {subTabs.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setSubTab(tab.key)}
              style={{
                ...primaryButtonStyle,
                background: subTab === tab.key ? "var(--gradient-accent)" : "transparent",
                color: subTab === tab.key ? "var(--color-on-accent)" : "var(--color-text)",
                border: subTab === tab.key ? "none" : "1px solid var(--color-border)",
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("accounting.hint")}</p>

      <AccountantExportCard />

      {subTab === "income" && (
        <>
          <div style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", gap: 16, alignItems: "flex-end" }}>
            <label>
              {t("accounting.from")}
              <input
                style={inputStyle}
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
              />
            </label>
            <label>
              {t("accounting.to")}
              <input style={inputStyle} type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            </label>
          </div>

          {incomeStatement && (
            <>
              <div style={{ display: "flex", gap: 16, marginTop: 24, flexWrap: "wrap" }}>
                <div style={cardStyle}>
                  <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.revenue")}</span>
                  <strong style={{ fontSize: 22 }}>{formatAmount(incomeStatement.revenue)}</strong>
                </div>
                <div style={cardStyle}>
                  <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.cogs")}</span>
                  <strong style={{ fontSize: 22 }}>{formatAmount(incomeStatement.cogs)}</strong>
                </div>
                <div style={cardStyle}>
                  <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.losses")}</span>
                  <strong style={{ fontSize: 22 }}>{formatAmount(incomeStatement.lossesTotal)}</strong>
                </div>
                <div style={cardStyle}>
                  <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.expenses")}</span>
                  <strong style={{ fontSize: 22 }}>{formatAmount(incomeStatement.expensesTotal)}</strong>
                </div>
                <div style={cardStyle}>
                  <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.netIncome")}</span>
                  <strong
                    style={{ fontSize: 22, color: incomeStatement.netIncome >= 0 ? "var(--color-success)" : "var(--color-danger)" }}
                  >
                    {formatAmount(incomeStatement.netIncome)}
                  </strong>
                </div>
              </div>

              {incomeStatement.otherIncome && (
                <>
                  <strong style={{ display: "block", marginTop: 24 }}>{t("accounting.otherIncome")}</strong>
                  <div className="table-scroll">
                    <table style={tableStyle}>
                      <tbody>
                        {incomeStatement.otherIncome.map((l) => (
                          <tr key={l.label}>
                            <td style={tdStyle}>{l.label}</td>
                            <td style={tdStyle}>{formatAmount(l.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              {incomeStatement.lossesByReason.length > 0 && (
                <>
                  <strong style={{ display: "block", marginTop: 24 }}>{t("accounting.lossesByReason")}</strong>
                  <div className="table-scroll">
                    <table style={tableStyle}>
                      <thead>
                        <tr>
                          <th style={thStyle}>{t("accounting.lossReason")}</th>
                          <th style={thStyle}>{t("accounting.amount")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {incomeStatement.lossesByReason.map((l) => (
                          <tr key={l.reason}>
                            <td style={tdStyle}>{t(`journals.lossReasons.${l.reason}`, { defaultValue: l.reason })}</td>
                            <td style={tdStyle}>{formatAmount(l.amount)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 24, flexWrap: "wrap", gap: 8 }}>
                <strong>{t("accounting.expensesByCategory")}</strong>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  <button disabled={!canExport} style={secondaryButtonStyle} onClick={exportIncomePdf}>
                    {t("accounting.exportPdf")}
                  </button>
                  <button disabled={!canExport} style={secondaryButtonStyle} onClick={exportIncomeExcel}>
                    {t("accounting.exportExcel")}
                  </button>
                </div>
              </div>
              <div className="table-scroll">
                <table style={tableStyle}>
                  <thead>
                    <tr>
                      <th style={thStyle}>{t("accounting.category")}</th>
                      <th style={thStyle}>{t("accounting.amount")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {incomeStatement.expensesByCategory.map((e) => (
                      <tr key={e.category}>
                        <td style={tdStyle}>{getExpenseCategoryDisplayName(e.category)}</td>
                        <td style={tdStyle}>{formatAmount(e.amount)}</td>
                      </tr>
                    ))}
                    {incomeStatement.expensesByCategory.length === 0 && (
                      <tr>
                        <td style={tdStyle} colSpan={2}>
                          {t("accounting.noExpenses")}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}

      {subTab === "balance" && balanceSheet && (
        <>
          <div style={{ display: "flex", gap: 16, marginTop: 24, flexWrap: "wrap" }}>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.cash")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.cash)}</strong>
            </div>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.stockValue")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.stockValue)}</strong>
            </div>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.receivables")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.receivables)}</strong>
              {balanceSheet.ticketReceivables > 0 && (
                <span style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
                  {t("accounting.ticketReceivables", { amount: formatAmount(balanceSheet.ticketReceivables) })}
                </span>
              )}
            </div>
            {balanceSheet.supplierAdvances > 0 && (
              <div style={cardStyle}>
                <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.supplierAdvances")}</span>
                <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.supplierAdvances)}</strong>
              </div>
            )}
            {balanceSheet.moduleAssets.map((a) => (
              <div key={a.id} style={cardStyle}>
                <span style={{ color: "var(--color-text-muted)" }}>{a.label}</span>
                <strong style={{ fontSize: 22 }}>{formatAmount(a.amount)}</strong>
              </div>
            ))}
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.totalAssets")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.actifTotal)}</strong>
            </div>
          </div>

          <div style={{ display: "flex", gap: 16, marginTop: 16, flexWrap: "wrap" }}>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.payables")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.payables)}</strong>
            </div>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.vatDue")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.vatDue)}</strong>
            </div>
            {balanceSheet.ownerWithdrawals !== 0 && (
              <div style={cardStyle}>
                <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.ownerWithdrawals")}</span>
                <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.ownerWithdrawals)}</strong>
              </div>
            )}
            {balanceSheet.moduleLiabilities.map((l) => (
              <div key={l.id} style={cardStyle}>
                <span style={{ color: "var(--color-text-muted)" }}>{l.label}</span>
                <strong style={{ fontSize: 22 }}>{formatAmount(l.amount)}</strong>
              </div>
            ))}
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.totalLiabilities")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.passifTotal)}</strong>
            </div>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.equity")}</span>
              <strong style={{ fontSize: 22, color: balanceSheet.equity >= 0 ? "var(--color-success)" : "var(--color-danger)" }}>
                {formatAmount(balanceSheet.equity)}
              </strong>
            </div>
          </div>

          <div style={{ display: "flex", gap: 16, marginTop: 16, flexWrap: "wrap" }}>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.cumulativeResult")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.cumulativeResult)}</strong>
            </div>
            <div style={cardStyle}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.equityGap")}</span>
              <strong style={{ fontSize: 22 }}>{formatAmount(balanceSheet.equityGap)}</strong>
            </div>
          </div>
          <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("accounting.balanceExplanation")}</p>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
            <button disabled={!canExport} style={secondaryButtonStyle} onClick={exportBalancePdf}>
              {t("accounting.exportPdf")}
            </button>
            <button disabled={!canExport} style={secondaryButtonStyle} onClick={exportBalanceExcel}>
              {t("accounting.exportExcel")}
            </button>
          </div>
        </>
      )}

      {subTab === "vat" && <VatPaymentsPanel />}

      {subTab === "withdrawals" && <OwnerWithdrawalsPanel />}

      {subTab === "syscohada" && syscohadaEnabled && (
        <>
          <div
            style={{
              borderLeft: "3px solid #f59e0b",
              background: "rgba(245, 158, 11, 0.08)",
              padding: "10px 14px",
              borderRadius: 6,
              marginTop: 16,
              fontSize: 13,
              color: "var(--color-text)",
            }}
          >
            {t("accounting.syscohadaWarning")}
          </div>

          <div style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", gap: 16, alignItems: "flex-end", marginTop: 16 }}>
            <label>
              {t("accounting.from")}
              <input
                style={inputStyle}
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
              />
            </label>
            <label>
              {t("accounting.to")}
              <input style={inputStyle} type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            </label>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 16, flexWrap: "wrap", gap: 8 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {(
                [
                  { key: "ventes", label: t("accounting.views.ventes") },
                  { key: "achats", label: t("accounting.views.achats") },
                  { key: "tresorerie", label: t("accounting.views.tresorerie") },
                  { key: "diverses", label: t("accounting.views.diverses") },
                  { key: "balance", label: t("accounting.views.balance") },
                ] as { key: SyscohadaView; label: string }[]
              ).map((v) => (
                <button
                  key={v.key}
                  onClick={() => setSyscohadaView(v.key)}
                  style={{
                    ...secondaryButtonStyle,
                    background: syscohadaView === v.key ? "var(--gradient-accent)" : "transparent",
                    color: syscohadaView === v.key ? "var(--color-on-accent)" : "var(--color-text)",
                    border: syscohadaView === v.key ? "none" : "1px solid var(--color-border)",
                  }}
                >
                  {v.label}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button disabled={!canExport} style={secondaryButtonStyle} onClick={exportSyscohadaPdf}>
                {t("accounting.exportPdf")}
              </button>
              <button disabled={!canExport} style={secondaryButtonStyle} onClick={exportSyscohadaExcel}>
                {t("accounting.exportExcel")}
              </button>
            </div>
          </div>

          {syscohadaView !== "balance" ? (
            <div className="table-scroll" style={{ marginTop: 16 }}>
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>{t("accounting.date")}</th>
                    <th style={thStyle}>{t("accounting.piece")}</th>
                    <th style={thStyle}>{t("accounting.account")}</th>
                    <th style={thStyle}>{t("accounting.label")}</th>
                    <th style={thStyle}>{t("accounting.narration")}</th>
                    <th style={thStyle}>{t("accounting.debit")}</th>
                    <th style={thStyle}>{t("accounting.credit")}</th>
                  </tr>
                </thead>
                <tbody>
                  {syscohadaLines.map((l, i) => (
                    <tr key={i}>
                      <td style={tdStyle}>{l.date}</td>
                      <td style={tdStyle}>{l.piece}</td>
                      <td style={tdStyle}>{l.compte}</td>
                      <td style={tdStyle}>{l.intitule}</td>
                      <td style={tdStyle}>{l.libelle}</td>
                      <td style={tdStyle}>{l.debit > 0 ? formatAmount(l.debit) : ""}</td>
                      <td style={tdStyle}>{l.credit > 0 ? formatAmount(l.credit) : ""}</td>
                    </tr>
                  ))}
                  {syscohadaLines.length === 0 && (
                    <tr>
                      <td style={tdStyle} colSpan={7}>
                        {t("accounting.noMovements")}
                      </td>
                    </tr>
                  )}
                </tbody>
                {syscohadaLines.length > 0 && (
                  <tfoot>
                    <tr>
                      <td style={tdStyle} colSpan={5}>
                        <strong>{t("accounting.total")}</strong>
                      </td>
                      <td style={tdStyle}>
                        <strong>{formatAmount(syscohadaLines.reduce((sum, l) => sum + l.debit, 0))}</strong>
                      </td>
                      <td style={tdStyle}>
                        <strong>{formatAmount(syscohadaLines.reduce((sum, l) => sum + l.credit, 0))}</strong>
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          ) : (
            <div className="table-scroll" style={{ marginTop: 16 }}>
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>{t("accounting.account")}</th>
                    <th style={thStyle}>{t("accounting.label")}</th>
                    <th style={thStyle}>{t("accounting.debit")}</th>
                    <th style={thStyle}>{t("accounting.credit")}</th>
                    <th style={thStyle}>{t("accounting.balanceColumn")}</th>
                  </tr>
                </thead>
                <tbody>
                  {syscohadaBalance.map((r) => (
                    <tr key={r.compte}>
                      <td style={tdStyle}>{r.compte}</td>
                      <td style={tdStyle}>{r.intitule}</td>
                      <td style={tdStyle}>{formatAmount(r.debit)}</td>
                      <td style={tdStyle}>{formatAmount(r.credit)}</td>
                      <td style={tdStyle}>{formatAmount(r.solde)}</td>
                    </tr>
                  ))}
                  {syscohadaBalance.length === 0 && (
                    <tr>
                      <td style={tdStyle} colSpan={5}>
                        {t("accounting.noMovements")}
                      </td>
                    </tr>
                  )}
                </tbody>
                {syscohadaBalance.length > 0 && (
                  <tfoot>
                    <tr>
                      <td style={tdStyle} colSpan={2}>
                        <strong>{t("accounting.total")}</strong>
                      </td>
                      <td style={tdStyle}>
                        <strong>{formatAmount(syscohadaBalance.reduce((sum, r) => sum + r.debit, 0))}</strong>
                      </td>
                      <td style={tdStyle}>
                        <strong>{formatAmount(syscohadaBalance.reduce((sum, r) => sum + r.credit, 0))}</strong>
                      </td>
                      <td style={tdStyle} />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </>
      )}
    </main>
  );
}

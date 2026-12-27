import {
  getDepositLiability,
  listCustomerHoldings,
  listCustomerLoans,
  listGasStock,
  payLoanedBottles,
  recordCustomerReturn,
  returnLoanedBottles,
  type CustomerHoldingRow,
  type CustomerLoanRow,
  type GasDepositMethod,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { formatDateTime } from "../../lib/dateTime";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

type LoanAction = { kind: "return" | "pay"; row: CustomerLoanRow };

// Consignes : qui détient quelle bouteille, combien de consigne lui est due, et enregistrement d'un retour. En dessous,
// les bouteilles prêtées (sans consigne) jusqu'au retour d'une vide ou au paiement de la consigne.
export function GasDepositsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<CustomerHoldingRow[]>([]);
  const [liability, setLiability] = useState({ bottles: 0, amount: 0 });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [active, setActive] = useState<CustomerHoldingRow | null>(null);
  const [qty, setQty] = useState("1");
  const [loans, setLoans] = useState<CustomerLoanRow[]>([]);
  const [unitDeposit, setUnitDeposit] = useState<Map<number, number>>(new Map());
  const [loanAction, setLoanAction] = useState<LoanAction | null>(null);
  const [method, setMethod] = useState<GasDepositMethod>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const { session, open } = useCashSession(currentStoreId);

  const refresh = useCallback(async () => {
    const [holdings, total, lent, stock] = await Promise.all([
      listCustomerHoldings(db),
      getDepositLiability(db),
      listCustomerLoans(db),
      currentStoreId == null ? Promise.resolve([]) : listGasStock(db, currentStoreId),
    ]);
    setRows(holdings);
    setLiability(total);
    setLoans(lent);
    setUnitDeposit(new Map(stock.map((r) => [r.productId, r.depositAmount])));
  }, [db, currentStoreId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const submit = async () => {
    if (!active || currentStoreId == null || !user) return;
    setError(null);
    try {
      const { refundAmount } = await recordCustomerReturn(
        db,
        { customerId: active.customerId, productId: active.productId, storeId: currentStoreId, quantity: Number(qty), userId: user.id },
        user?.permissions ?? {},
      );
      setNotice(t("gas.deposits.returned", { customer: active.customerName, amount: refundAmount }));
      setActive(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitLoan = async () => {
    if (!loanAction || currentStoreId == null || !user) return;
    setError(null);
    const { kind, row } = loanAction;
    const input = { customerId: row.customerId, productId: row.productId, storeId: currentStoreId, quantity: Number(qty), userId: user.id };
    try {
      if (kind === "return") {
        await returnLoanedBottles(db, input, user.permissions);
        setNotice(t("gas.deposits.loanReturned", { customer: row.customerName }));
      } else {
        const { depositAmount } = await payLoanedBottles(db, { ...input, method, mobile: toMobileChannel(method, mobileChannel) }, user.permissions);
        setNotice(t("gas.deposits.loanPaid", { customer: row.customerName, amount: depositAmount }));
      }
      setLoanAction(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // La consigne rendue ou encaissée passe par le tiroir : il faut une caisse ouverte.
  if ((active || loanAction?.kind === "pay") && session === null) {
    return (
      <>
        <div style={{ padding: "16px 16px 0" }}>
          <button type="button" style={secondaryButton} onClick={() => { setActive(null); setLoanAction(null); }}>{t("gas.common.cancel")}</button>
        </div>
        <OpenCashSessionScreen onOpen={open} />
      </>
    );
  }

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.deposits.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.deposits.hint")}</p>
      <div style={{ ...cardStyle, flexDirection: "column", alignItems: "flex-start", marginBottom: 12 }}>
        <strong>{t("gas.deposits.liability", { amount: liability.amount })}</strong>
        <span style={{ color: "var(--color-text-muted)" }}>{t("gas.deposits.bottlesOut", { count: liability.bottles })}</span>
      </div>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}
      {notice && <p>{notice}</p>}

      {rows.length === 0 ? (
        <p>{t("gas.deposits.empty")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("gas.deposits.customer")}</th>
                <th style={thStyle}>{t("gas.deposits.model")}</th>
                <th style={thStyle}>{t("gas.deposits.bottles")}</th>
                <th style={thStyle}>{t("gas.deposits.amount")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.customerId}-${r.productId}`}>
                  <td style={tdStyle}>{r.customerName}</td>
                  <td style={tdStyle}>{r.productName}</td>
                  <td style={tdStyle}>{r.bottles}</td>
                  <td style={tdStyle}>{r.deposit}</td>
                  <td style={tdStyle}>
                    <button type="button" style={secondaryButton} onClick={() => { setActive(r); setLoanAction(null); setQty("1"); setNotice(null); }}>{t("gas.deposits.recordReturn")}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {active && (
        <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginTop: 12 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <strong>{t("gas.deposits.returnTitle", { customer: active.customerName, product: active.productName })}</strong>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.common.bottles")}
            <input style={inputStyle} type="number" min="1" max={active.bottles} step="1" value={qty} onChange={(e) => setQty(e.target.value)} required />
          </label>
          <small style={{ color: "var(--color-text-muted)" }}>{t("gas.deposits.refundHint", { amount: Math.round((active.deposit / active.bottles) * (Number(qty) || 0)) })}</small>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setActive(null)}>{t("gas.common.cancel")}</button>
          </div>
        </form>
      )}

      <h3 style={{ marginBottom: 4 }}>{t("gas.deposits.loansTitle")}</h3>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.deposits.loansHint")}</p>
      {loans.length === 0 ? (
        <p>{t("gas.deposits.loansEmpty")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("gas.deposits.customer")}</th>
                <th style={thStyle}>{t("gas.deposits.model")}</th>
                <th style={thStyle}>{t("gas.deposits.bottles")}</th>
                <th style={thStyle}>{t("gas.deposits.since")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {loans.map((r) => (
                <tr key={`${r.customerId}-${r.productId}`}>
                  <td style={tdStyle}>{r.customerName}</td>
                  <td style={tdStyle}>{r.productName}</td>
                  <td style={tdStyle}>{r.bottles}</td>
                  <td style={tdStyle}>{formatDateTime(r.since)}</td>
                  <td style={{ ...tdStyle, whiteSpace: "nowrap" }}>
                    {(["return", "pay"] as const).map((kind) => (
                      <button key={kind} type="button" style={{ ...secondaryButton, marginRight: 6 }} onClick={() => { setLoanAction({ kind, row: r }); setActive(null); setQty("1"); setMethod("cash"); setNotice(null); }}>
                        {t(kind === "return" ? "gas.deposits.loanReturn" : "gas.deposits.loanPay")}
                      </button>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {loanAction && (
        <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginTop: 12 }} onSubmit={(e) => { e.preventDefault(); void submitLoan(); }}>
          <strong>{t(loanAction.kind === "return" ? "gas.deposits.loanReturnTitle" : "gas.deposits.loanPayTitle", { customer: loanAction.row.customerName, product: loanAction.row.productName })}</strong>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.common.bottles")}
            <input style={inputStyle} type="number" min="1" max={loanAction.row.bottles} step="1" value={qty} onChange={(e) => setQty(e.target.value)} required />
          </label>
          {loanAction.kind === "pay" && (
            <>
              <select style={inputStyle} aria-label={t("gas.receive.depositMethod")} value={method} onChange={(e) => setMethod(e.target.value as GasDepositMethod)}>
                <option value="cash">{t("gas.sale.cash")}</option>
                <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
                <option value="card">{t("gas.sale.card")}</option>
              </select>
              <MobileAccountField method={method} value={mobileChannel} onChange={setMobileChannel} />
              <small style={{ color: "var(--color-text-muted)" }}>{t("gas.deposits.loanPayHint", { amount: (unitDeposit.get(loanAction.row.productId) ?? 0) * (Number(qty) || 0) })}</small>
            </>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setLoanAction(null)}>{t("gas.common.cancel")}</button>
          </div>
        </form>
      )}
    </div>
  );
}

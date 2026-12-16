import { getDepositLiability, listCustomerHoldings, recordCustomerReturn, type CustomerHoldingRow } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Consignes : qui détient quelle bouteille, combien de consigne lui est due, et enregistrement d'un retour.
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
  const { session, open } = useCashSession(currentStoreId);

  const refresh = useCallback(async () => {
    const [holdings, total] = await Promise.all([listCustomerHoldings(db), getDepositLiability(db)]);
    setRows(holdings);
    setLiability(total);
  }, [db]);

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

  // La consigne rendue sort du tiroir : il faut une caisse ouverte.
  if (active && session === null) {
    return (
      <>
        <div style={{ padding: "16px 16px 0" }}>
          <button type="button" style={secondaryButton} onClick={() => setActive(null)}>{t("gas.common.cancel")}</button>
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
                    <button type="button" style={secondaryButton} onClick={() => { setActive(r); setQty("1"); setNotice(null); }}>{t("gas.deposits.recordReturn")}</button>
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
    </div>
  );
}

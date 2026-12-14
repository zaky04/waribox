import { listBoissonHoldings, listBoissonSupplierHoldings, recordContainerReturn, type BoissonHoldingRow, type BoissonSupplierHoldingRow } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { count, ErrorText, errorMessage, hintStyle, secondaryButton } from "./common";

// Soldes par client : qui détient quels emballages, la consigne à lui rendre, et l'enregistrement d'un retour.
export function BoissonsDepositsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<BoissonHoldingRow[]>([]);
  const [supplierRows, setSupplierRows] = useState<BoissonSupplierHoldingRow[]>([]);
  const [active, setActive] = useState<BoissonHoldingRow | null>(null);
  const [qty, setQty] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setRows(await listBoissonHoldings(db));
    setSupplierRows(await listBoissonSupplierHoldings(db));
  }, [db]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const liability = rows.reduce((n, r) => n + r.deposit, 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!active || currentStoreId == null || !user) return;
    setError(null);
    try {
      const { refundAmount } = await recordContainerReturn(
        db,
        { customerId: active.customerId, containerId: active.containerId, storeId: currentStoreId, quantity: count(qty), userId: user.id },
        user.permissions,
      );
      setNotice(t("boissons.deposits.returned", { customer: active.customerName, amount: formatMoney(refundAmount) }));
      setActive(null);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("boissons.deposits.title")}</h2>
      <p style={hintStyle}>{t("boissons.deposits.hint")}</p>
      <div style={{ ...cardStyle, marginBottom: 12 }}>
        <strong>{t("boissons.deposits.liability", { amount: formatMoney(liability) })}</strong>
      </div>
      <ErrorText>{error}</ErrorText>
      {notice && <p>{notice}</p>}

      {rows.length === 0 ? (
        <p>{t("boissons.deposits.empty")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("boissons.deposits.customer")}</th>
                <th style={thStyle}>{t("boissons.deposits.container")}</th>
                <th style={thStyle}>{t("boissons.deposits.quantity")}</th>
                <th style={thStyle}>{t("boissons.deposits.amount")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.customerId}-${r.containerId}`}>
                  <td style={tdStyle}>{r.customerName}</td>
                  <td style={tdStyle}>{r.containerName}</td>
                  <td style={tdStyle}>{r.quantity}</td>
                  <td style={tdStyle}>{formatMoney(r.deposit)}</td>
                  <td style={tdStyle}>
                    <button type="button" style={secondaryButton} onClick={() => { setActive(r); setQty("1"); setNotice(null); setError(null); }}>
                      {t("boissons.deposits.recordReturn")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {supplierRows.length > 0 && (
        <>
          <h3>{t("boissons.deposits.suppliersTitle")}</h3>
          <p style={hintStyle}>{t("boissons.deposits.suppliersHint")}</p>
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("boissons.deposits.supplier")}</th>
                  <th style={thStyle}>{t("boissons.deposits.container")}</th>
                  <th style={thStyle}>{t("boissons.deposits.quantity")}</th>
                  <th style={thStyle}>{t("boissons.deposits.amount")}</th>
                </tr>
              </thead>
              <tbody>
                {supplierRows.map((r) => (
                  <tr key={`${r.supplierId}-${r.containerId}`}>
                    <td style={tdStyle}>{r.supplierName}</td>
                    <td style={tdStyle}>{r.containerName}</td>
                    <td style={tdStyle}>{r.quantity}</td>
                    <td style={tdStyle}>{formatMoney(r.deposit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {active && (
        <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginTop: 12 }} onSubmit={(e) => void submit(e)}>
          <strong>{t("boissons.deposits.returnTitle", { customer: active.customerName, container: active.containerName })}</strong>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("boissons.deposits.returnQty")}
            <input style={inputStyle} type="number" min="1" max={active.quantity} step="1" value={qty} onChange={(e) => setQty(e.target.value)} required />
          </label>
          <small style={hintStyle}>{t("boissons.deposits.refundHint", { amount: formatMoney((active.deposit / active.quantity) * count(qty)) })}</small>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("boissons.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setActive(null)}>{t("boissons.common.cancel")}</button>
          </div>
        </form>
      )}
    </div>
  );
}

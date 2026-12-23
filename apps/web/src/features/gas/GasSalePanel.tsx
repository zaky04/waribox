import { listGasStock, type GasSaleData, type GasStockRow } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import type { SalePanelProps } from "../../modules/salePanel";
import { EMPTY_MOBILE, MobilePaymentFields, toMobileData, type MobileFieldsValue } from "./MobilePaymentFields";

const hintStyle = { color: "var(--color-text-muted)", fontSize: 13 } as const;

// Bouteilles sur l'écran Ventes : échange par défaut (le client rapporte une vide), sauf les bouteilles consignées ou
// prêtées. Le troc entre marques se fait sur Vente gaz (son supplément change le prix).
export function GasSalePanel({ storeId, paymentMethod, lines, clientPicker, onChange }: SalePanelProps) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [rows, setRows] = useState<GasStockRow[]>([]);
  const [deposits, setDeposits] = useState<Record<number, string>>({});
  const [loans, setLoans] = useState<Record<number, string>>({});
  const [mobile, setMobile] = useState<MobileFieldsValue>(EMPTY_MOBILE);

  useEffect(() => {
    void listGasStock(db, storeId).then(setRows);
  }, [db, storeId]);

  const bottles = rows.flatMap((row) => {
    const variantId = row.variantId;
    if (variantId == null) return [];
    const quantity = lines.filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
    if (quantity <= 0) return [];
    const count = (value: string | undefined, max: number) => Math.min(Math.max(0, Math.floor(Number(value ?? "0") || 0)), max);
    const deposited = count(deposits[variantId], Math.floor(quantity));
    const lent = count(loans[variantId], Math.floor(quantity) - deposited);
    return [{ row, variantId, quantity, deposited, lent, deposit: row.depositAmount * deposited }];
  });

  const data: GasSaleData = {
    lines: bottles.map((b) => ({ variantId: b.variantId, mode: b.deposited > 0 ? "deposit" : b.lent > 0 ? "loan" : "exchange", deposits: b.deposited, loans: b.lent })),
    mobile: toMobileData(paymentMethod ?? "", mobile),
  };
  const key = JSON.stringify(data);
  useEffect(() => {
    // Liste pas encore chargée : rien à joindre, la vente compte un échange.
    onChange(rows.length > 0 ? data : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, rows.length]);

  if (bottles.length === 0) return null;
  const total = bottles.reduce((n, b) => n + b.deposit, 0);
  const needsCustomer = bottles.some((b) => b.deposited > 0 || b.lent > 0);

  return (
    <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
      <legend>{t("gas.panel.title")}</legend>
      {bottles.map((b) => (
        <div key={b.variantId} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ flex: "1 1 140px" }}>{`${b.row.name} × ${b.quantity}`}</span>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: "0 1 170px" }}>
            {t("gas.panel.deposits")}
            <input
              style={inputStyle}
              type="number"
              min="0"
              max={b.quantity}
              step="1"
              value={deposits[b.variantId] ?? "0"}
              onChange={(e) => setDeposits({ ...deposits, [b.variantId]: e.target.value })}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: "0 1 170px" }}>
            {t("gas.panel.loans")}
            <input
              style={inputStyle}
              type="number"
              min="0"
              max={b.quantity - b.deposited}
              step="1"
              value={loans[b.variantId] ?? "0"}
              onChange={(e) => setLoans({ ...loans, [b.variantId]: e.target.value })}
            />
          </label>
          <span style={hintStyle}>{t("gas.panel.summary", { empties: b.quantity - b.deposited - b.lent, loans: b.lent, amount: formatMoney(b.deposit) })}</span>
        </div>
      ))}
      {paymentMethod === "mobile_money" && <MobilePaymentFields value={mobile} onChange={setMobile} />}
      {needsCustomer && (
        <>
          {total > 0 && <strong>{t("gas.panel.toCollect", { amount: formatMoney(total) })}</strong>}
          <small style={hintStyle}>{t("gas.panel.customerNeeded")}</small>
          {clientPicker && (
            <select style={inputStyle} aria-label={t("gas.sale.customerRequired")} value={clientPicker.value} onChange={(e) => clientPicker.onChange(e.target.value)}>
              <option value="">{t("gas.sale.customerRequired")}</option>
              {clientPicker.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
        </>
      )}
    </fieldset>
  );
}

import {
  CASH_DENOMINATIONS,
  denominationsTotal,
  getSettings,
  isRelayDevice,
  MOBILE_OPERATORS,
  type GasCashCloseData,
  type MobileOperatorId,
} from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";

interface CloseCashSessionPanelProps {
  onClose: (closingAmount: number, extensions?: Record<string, unknown>) => Promise<void>;
  onCancel: () => void;
}

// Clôture EN AVEUGLE : le montant attendu n'est jamais affiché avant la
// validation — le caissier doit réellement compter le tiroir au lieu de
// recopier le chiffre du système. L'écart est calculé (côté service) et montré
// après la clôture. Au dépôt de gaz, on saisit aussi le total reçu par opérateur mobile.
export function CloseCashSessionPanel({ onClose, onCancel }: CloseCashSessionPanelProps) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [gas, setGas] = useState<boolean | null>(null);
  const [counted, setCounted] = useState("");
  const [bills, setBills] = useState<Record<string, string>>({});
  const [showBills, setShowBills] = useState(false);
  const [mobile, setMobile] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    getSettings(db).then((s) => setGas(s.sectorType === "gaz" && !isRelayDevice()));
  }, [db]);

  const denominations = Object.fromEntries(Object.entries(bills).filter(([, n]) => Number(n) > 0).map(([v, n]) => [v, Math.floor(Number(n))]));
  const fromBills = Object.keys(denominations).length > 0;
  const amount = fromBills ? String(denominationsTotal(denominations)) : counted;
  const mobileMissing = gas === true && MOBILE_OPERATORS.some((op) => (mobile[op] ?? "") === "" || Number(mobile[op]) < 0);

  const handleClose = async () => {
    setError(null);
    setLoading(true);
    try {
      let extensions: Record<string, unknown> | undefined;
      if (gas) {
        const data: GasCashCloseData = {
          mobile: Object.fromEntries(MOBILE_OPERATORS.map((op) => [op, Number(mobile[op])])) as Record<MobileOperatorId, number>,
          denominations: fromBills ? denominations : undefined,
        };
        extensions = { gaz: data };
      }
      await onClose(Number(amount), extensions);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("sales.closeSession.error"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={cardStyle}>
      <strong>{t("sales.closeSession.title")}</strong>
      <p style={{ color: "var(--color-text-muted)", margin: 0, fontSize: 13 }}>{t("sales.closeSession.blindHint")}</p>
      <label>
        {t("sales.closeSession.countedAmount")}
        <input style={inputStyle} type="number" step="any" min={0} value={amount} readOnly={fromBills} onChange={(e) => setCounted(e.target.value)} autoFocus />
      </label>
      {gas && (
        <>
          <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} aria-expanded={showBills} onClick={() => setShowBills((v) => !v)}>
            {t("gas.cashClose.bills")}
          </button>
          {showBills && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(110px, 1fr))", gap: 8 }}>
              {CASH_DENOMINATIONS.map((value) => (
                <label key={value}>
                  {value}
                  <input
                    style={inputStyle}
                    type="number"
                    min={0}
                    step={1}
                    inputMode="numeric"
                    value={bills[value] ?? ""}
                    onChange={(e) => setBills((b) => ({ ...b, [value]: e.target.value }))}
                  />
                </label>
              ))}
            </div>
          )}
          <span style={{ fontSize: 13, color: "var(--color-text-muted)" }}>{t("gas.cashClose.mobileHint")}</span>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
            {MOBILE_OPERATORS.map((op) => (
              <label key={op}>
                {t(`gas.treasury.operator.${op}`)}
                <input style={inputStyle} type="number" min={0} step="any" inputMode="decimal" value={mobile[op] ?? ""} onChange={(e) => setMobile((m) => ({ ...m, [op]: e.target.value }))} />
              </label>
            ))}
          </div>
        </>
      )}
      {error && <p style={{ color: "var(--color-danger)", fontSize: 13, margin: 0 }}>{error}</p>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
        <button style={primaryButtonStyle} onClick={handleClose} disabled={loading || gas === null || amount === "" || Number(amount) < 0 || mobileMissing}>
          {loading ? t("sales.closeSession.closing") : t("sales.closeSession.confirm")}
        </button>
        <button onClick={onCancel} style={secondaryButtonStyle}>
          {t("sales.closeSession.cancel")}
        </button>
      </div>
    </div>
  );
}

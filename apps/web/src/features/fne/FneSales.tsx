import { listOpenFneSales, onFneQueued, recordFneSaleReference, retryFneCertification, type OpenFneSale } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatAmount } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

// Factures de vente refusées ou « incertaines » (Paramètres → Facturation électronique).
export function FneSales() {
  const db = useDatabase();
  const { t } = useTranslation();
  const { user } = useAuth();
  const [sales, setSales] = useState<OpenFneSale[]>([]);
  const [enteringId, setEnteringId] = useState<number | null>(null);
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => setSales(await listOpenFneSales(db)), [db]);

  useEffect(() => {
    void refresh();
    // La file tourne en arrière-plan : on relit après qu'elle a eu le temps d'agir.
    const unsubscribe = onFneQueued(() => setTimeout(() => void refresh(), 3000));
    return unsubscribe;
  }, [refresh]);

  if (!user || sales.length === 0) return null;

  const run = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
      setEnteringId(null);
      setReference("");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.fne.sales.failure"));
    }
    await refresh();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <strong>{t("settings.fne.sales.heading")}</strong>
      {sales.map((sale) => (
        <div key={sale.saleId} style={{ border: "1px solid var(--color-border)", borderRadius: 8, padding: 10, fontSize: 13 }}>
          <div>
            {sale.saleNumber} · {formatAmount(sale.total)} · {formatDateTime(sale.createdAt)}
          </div>
          <div style={{ color: "var(--color-danger)" }}>
            {t(`settings.fne.sales.status.${sale.status}`)}
            {sale.error ? ` (${sale.error})` : ""}
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6, alignItems: "center" }}>
            <button style={secondaryButtonStyle} onClick={() => run(() => retryFneCertification(db, sale.saleId, user.id, user.permissions))}>
              {sale.status === "uncertain" ? t("settings.fne.sales.resendChecked") : t("settings.fne.sales.resend")}
            </button>
            {enteringId === sale.saleId ? (
              <>
                <input
                  style={{ ...inputStyle, maxWidth: 240 }}
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                  placeholder={t("settings.fne.sales.referencePlaceholder")}
                />
                <button
                  style={secondaryButtonStyle}
                  onClick={() => run(() => recordFneSaleReference(db, sale.saleId, reference, user.id, user.permissions))}
                >
                  {t("settings.fne.sales.validate")}
                </button>
                <button style={secondaryButtonStyle} onClick={() => setEnteringId(null)}>
                  {t("settings.fne.sales.cancel")}
                </button>
              </>
            ) : (
              <button
                style={secondaryButtonStyle}
                onClick={() => {
                  setEnteringId(sale.saleId);
                  setReference("");
                }}
              >
                {t("settings.fne.sales.alreadyDone")}
              </button>
            )}
          </div>
        </div>
      ))}
      {error && <p style={{ color: "var(--color-danger)", fontSize: 13, margin: 0 }}>{error}</p>}
    </div>
  );
}

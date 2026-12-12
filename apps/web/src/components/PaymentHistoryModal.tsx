import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime } from "../lib/dateTime";
import { formatAmount } from "../lib/format";
import { cardStyle, secondaryButtonStyle } from "./sharedStyles";

export interface PaymentHistory {
  payments: { id: number; paidAt: string; amount: number; method: string | null; userName: string | null }[];
  reducedWithoutPayment: number;
}

// Historique en lecture seule des règlements d'une dette fournisseur ("paid") ou d'une créance client
// ("received").
export function PaymentHistoryModal({
  name,
  direction,
  load,
  onClose,
}: {
  name: string;
  direction: "paid" | "received";
  load: () => Promise<PaymentHistory>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [history, setHistory] = useState<PaymentHistory | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setHistory(null);
    setError(null);
    load()
      .then((result) => {
        if (!cancelled) setHistory(result);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : t("paymentHistory.loadFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, [load, t]);

  // Sur les créances, les modes reprennent les libellés du sélecteur d'encaissement de l'écran.
  const methodLabel = (method: string | null) => {
    // Créance sans mode : comptée en espèces dans le tiroir (CashSessionService), on le dit. Dette sans
    // mode : règlement ancien, jamais compté dans le tiroir.
    if (!method) return t(direction === "received" ? "paymentHistory.unspecifiedCash" : "paymentHistory.unknownMethod");
    if (direction === "received") {
      if (method === "cash") return t("creditsControls.cash");
      if (method === "card") return t("creditsControls.card");
      if (method === "mobile_money") return t("creditsControls.mobile");
    }
    return t(`expenses.paymentMethods.${method}`, { defaultValue: method });
  };

  const total = history?.payments.reduce((sum, p) => sum + p.amount, 0) ?? 0;
  const lineStyle = { display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, margin: 0 } as const;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0, 0, 0, 0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: 16,
      }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("paymentHistory.title", { name })}
        style={{ ...cardStyle, width: "min(560px, 100%)", maxHeight: "85vh", overflowY: "auto", marginTop: 0 }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 style={{ margin: 0 }}>{t("paymentHistory.title", { name })}</h2>

        {error ? (
          <p style={{ color: "var(--color-danger)" }}>{error}</p>
        ) : !history ? (
          <p>{t("paymentHistory.loading")}</p>
        ) : (
          <>
            {history.payments.length === 0 ? (
              <p style={{ margin: 0 }}>{t("paymentHistory.none")}</p>
            ) : (
              <>
                <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
                  {history.payments.map((p) => (
                    <li key={p.id} style={{ borderBottom: "1px dashed var(--color-rule-strong)", padding: "8px 0" }}>
                      <div style={lineStyle}>
                        <span>{formatDateTime(p.paidAt)}</span>
                        <strong>{formatAmount(p.amount)}</strong>
                      </div>
                      <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
                        {methodLabel(p.method)} ·{" "}
                        {t(direction === "paid" ? "paymentHistory.paidBy" : "paymentHistory.receivedBy", {
                          name: p.userName ?? t("paymentHistory.unknownUser"),
                        })}
                      </div>
                    </li>
                  ))}
                </ul>
                <p style={lineStyle}>
                  <span>{t("paymentHistory.total")}</span>
                  <strong>{formatAmount(total)}</strong>
                </p>
              </>
            )}
            {history.reducedWithoutPayment > 0 && (
              <p style={lineStyle}>
                <span>{t("paymentHistory.reducedWithoutPayment")}</span>
                <strong>{formatAmount(history.reducedWithoutPayment)}</strong>
              </p>
            )}
          </>
        )}

        <button onClick={onClose} style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }}>
          {t("paymentHistory.close")}
        </button>
      </div>
    </div>
  );
}

import { applyMarkdown, getMarkdownSuggestions, type MarkdownSuggestion } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { errorStyle, okStyle } from "./common";

// Démarque : produits dont la péremption approche, avec une remise suggérée par palier.
export function SupermarcheMarkdownPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const [rows, setRows] = useState<MarkdownSuggestion[]>([]);
  const [percent, setPercent] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    setRows(await getMarkdownSuggestions(db, storeId));
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const apply = async (row: MarkdownSuggestion) => {
    if (storeId === undefined) return;
    setError(null);
    setInfo(null);
    try {
      const custom = percent[row.productId];
      await applyMarkdown(db, { productId: row.productId, storeId, percent: custom ? Number(custom) : undefined, userId: user?.id }, permissions);
      setInfo(t("supermarche.markdown.applied", { product: row.productName }));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("supermarche.markdown.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("supermarche.markdown.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}
      {rows.length === 0 ? (
        <p>{t("supermarche.markdown.empty")}</p>
      ) : (
        <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("supermarche.markdown.product")}</th>
                <th style={thStyle}>{t("supermarche.markdown.expiry")}</th>
                <th style={thStyle}>{t("supermarche.markdown.quantity")}</th>
                <th style={thStyle}>{t("supermarche.markdown.percent")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.productId}>
                  <td style={tdStyle}>{r.productName}<br /><small style={{ color: "var(--color-text-muted)" }}>{formatMoney(r.unitPrice)}</small></td>
                  <td style={tdStyle}>
                    {r.expiryDate}{" "}
                    <span style={badgeStyle(r.daysLeft <= 1 ? "danger" : "warning")}>{t("supermarche.markdown.daysLeft", { count: r.daysLeft })}</span>
                  </td>
                  <td style={tdStyle}>{r.expiringQuantity} / {r.totalQuantity}</td>
                  <td style={tdStyle}>
                    <input style={{ ...inputStyle, width: 80, marginTop: 0 }} type="number" min="1" max="90" step="any" aria-label={t("supermarche.markdown.percent")} placeholder={String(r.suggestedPercent)} value={percent[r.productId] ?? ""} onChange={(e) => setPercent((m) => ({ ...m, [r.productId]: e.target.value }))} disabled={!r.canApply} />
                  </td>
                  <td style={tdStyle}>
                    {r.alreadyMarkedDown ? (
                      <span style={badgeStyle("ok")}>{t("supermarche.markdown.active")}</span>
                    ) : r.canApply ? (
                      <button type="button" style={primaryButtonStyle} onClick={() => void apply(r)}>{t("supermarche.markdown.apply")}</button>
                    ) : (
                      <small style={{ color: "var(--color-text-muted)" }}>{t("supermarche.markdown.mixed")}</small>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

import { getEndOfDay, recordUnsold, type EndOfDayRow } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle, inputStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Fin de journée : fait / vendu / reste par produit, et sortie des invendus du stock.
export function BakeryEndOfDayPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<EndOfDayRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [qty, setQty] = useState<Record<number, string>>({});
  // Une sortie à la fois : sans cela un double clic enregistrait la même perte deux fois.
  const [busy, setBusy] = useState(false);

  const storeId = currentStoreId ?? undefined;
  const permissions = user?.permissions ?? {};

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    setRows(await getEndOfDay(db, storeId));
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const remove = async (row: EndOfDayRow, quantity: number) => {
    if (storeId === undefined || !(quantity > 0)) return;
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      await recordUnsold(db, { variantId: row.variantId, storeId, quantity, userId: user?.id, note: t("bakery.endOfDay.note") }, permissions);
      setQty((m) => ({ ...m, [row.variantId]: "" }));
      setInfo(t("bakery.endOfDay.removed", { count: quantity }));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const totalLoss = rows.reduce((n, r) => n + Math.max(0, r.remaining) * r.unitCost, 0);

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("bakery.endOfDay.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("bakery.endOfDay.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}
      {info && <p role="status" style={{ color: "var(--color-success, #1b7f3b)" }}>{info}</p>}
      {rows.length === 0 ? (
        <p>{t("bakery.endOfDay.empty")}</p>
      ) : (
        <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("bakery.endOfDay.product")}</th>
                <th style={thStyle}>{t("bakery.endOfDay.produced")}</th>
                <th style={thStyle}>{t("bakery.endOfDay.sold")}</th>
                <th style={thStyle}>{t("bakery.endOfDay.remaining")}</th>
                <th style={thStyle}>{t("bakery.endOfDay.lossValue")}</th>
                <th style={thStyle}>{t("bakery.endOfDay.removeQty")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.variantId}>
                  <td style={tdStyle}>{r.name}</td>
                  <td style={tdStyle}>{r.produced}</td>
                  <td style={tdStyle}>{r.sold}</td>
                  <td style={tdStyle}><strong>{r.remaining}</strong></td>
                  <td style={tdStyle}>{formatMoney(Math.max(0, r.remaining) * r.unitCost)}</td>
                  <td style={tdStyle}>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <input style={{ ...inputStyle, width: 80, marginTop: 0 }} type="number" min="0" step="any" aria-label={t("bakery.endOfDay.removeQty")} value={qty[r.variantId] ?? ""} onChange={(e) => setQty((m) => ({ ...m, [r.variantId]: e.target.value }))} />
                      <button type="button" style={primaryButtonStyle} disabled={busy || !(Number(qty[r.variantId]) > 0)} onClick={() => void remove(r, Number(qty[r.variantId]))}>{t("bakery.endOfDay.remove")}</button>
                      <button type="button" style={secondaryButton} disabled={busy || !(r.remaining > 0)} onClick={() => void remove(r, r.remaining)}>{t("bakery.endOfDay.removeAll")}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.endOfDay.totalLoss", { amount: formatMoney(totalLoss) })}</small>
        </div>
      )}
    </div>
  );
}

import { getFreshness, recordUnsold, writeOffExpiredBatches, type FreshDayRow, type FreshLot } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { errorStyle, okStyle, secondaryButton } from "../supermarche/common";

// Fraîcheur : dates limites des lots, bilan du jour (découpé, vendu, jeté, reste), sortie des périmés et des invendus.
export function ButcherFreshnessPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const [lots, setLots] = useState<FreshLot[]>([]);
  const [rows, setRows] = useState<FreshDayRow[]>([]);
  const [qty, setQty] = useState<Record<number, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  // Une sortie à la fois : sans cela un double clic enregistrait la même perte deux fois.
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const fresh = await getFreshness(db, storeId);
    setLots(fresh.lots);
    setRows(fresh.rows);
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const act = async (action: () => Promise<string>) => {
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      setInfo(await action());
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const expired = lots.filter((l) => l.daysLeft < 0);
  const writeOff = () =>
    act(async () => {
      const done = await approval.run((a) => writeOffExpiredBatches(db, { storeId, batchIds: expired.map((l) => l.batchId), userId: user?.id, approval: a }, permissions));
      return t("boucherie.freshness.writtenOff", { quantity: Math.round(done.units * 1000) / 1000, value: formatMoney(done.value) });
    });

  const removeUnsold = (row: FreshDayRow) =>
    act(async () => {
      if (storeId !== undefined) {
        await approval.run((a) =>
          recordUnsold(db, { variantId: row.variantId, storeId, quantity: Number(qty[row.variantId]), userId: user?.id, note: t("boucherie.freshness.note"), approval: a }, permissions),
        );
      }
      setQty((m) => ({ ...m, [row.variantId]: "" }));
      return t("boucherie.freshness.removed");
    });

  const left = (days: number) =>
    days < 0 ? t("boucherie.freshness.expired") : days === 0 ? t("boucherie.freshness.today") : t("boucherie.freshness.daysLeft", { count: days });

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("boucherie.freshness.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("boucherie.freshness.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}

      <div style={{ ...cardStyle, overflowX: "auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <strong>{t("boucherie.freshness.lots")}</strong>
          {expired.length > 0 && <button type="button" style={primaryButtonStyle} disabled={busy} onClick={() => void writeOff()}>{t("boucherie.freshness.writeOff")}</button>}
        </div>
        {lots.length === 0 ? (
          <p>{t("boucherie.freshness.noLots")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("boucherie.freshness.product")}</th>
                <th style={thStyle}>{t("boucherie.freshness.lot")}</th>
                <th style={thStyle}>{t("boucherie.freshness.expiry")}</th>
                <th style={thStyle}>{t("boucherie.freshness.left")}</th>
                <th style={thStyle}>{t("boucherie.freshness.quantity")}</th>
                <th style={thStyle}>{t("boucherie.freshness.value")}</th>
              </tr>
            </thead>
            <tbody>
              {lots.map((l) => (
                <tr key={l.batchId}>
                  <td style={tdStyle}>{l.name}</td>
                  <td style={tdStyle}>{l.lotNumber ?? "—"}</td>
                  <td style={tdStyle}>{l.expiryDate}</td>
                  <td style={{ ...tdStyle, ...(l.daysLeft < 0 ? errorStyle : {}), fontWeight: l.daysLeft <= 1 ? 700 : 400 }}>{left(l.daysLeft)}</td>
                  <td style={tdStyle}>{l.remaining}</td>
                  <td style={tdStyle}>{formatMoney(l.value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
        <strong>{t("boucherie.freshness.day")}</strong>
        <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("boucherie.freshness.unsoldHint")}</p>
        {rows.length === 0 ? (
          <p>{t("boucherie.freshness.noRows")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("boucherie.freshness.product")}</th>
                <th style={thStyle}>{t("boucherie.freshness.cut")}</th>
                <th style={thStyle}>{t("boucherie.freshness.sold")}</th>
                <th style={thStyle}>{t("boucherie.freshness.lost")}</th>
                <th style={thStyle}>{t("boucherie.freshness.remaining")}</th>
                <th style={thStyle}>{t("boucherie.freshness.unsold")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.variantId}>
                  <td style={tdStyle}>{r.name}</td>
                  <td style={tdStyle}>{r.cut}</td>
                  <td style={tdStyle}>{r.sold}</td>
                  <td style={tdStyle}>{r.lost}</td>
                  <td style={tdStyle}><strong>{r.remaining}</strong></td>
                  <td style={tdStyle}>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <input style={{ ...inputStyle, width: 80, marginTop: 0 }} type="number" min="0" step="any" aria-label={t("boucherie.freshness.unsold")} value={qty[r.variantId] ?? ""} onChange={(e) => setQty((m) => ({ ...m, [r.variantId]: e.target.value }))} />
                      <button type="button" style={secondaryButton} disabled={busy || !(Number(qty[r.variantId]) > 0)} onClick={() => void removeUnsold(r)}>{t("boucherie.freshness.remove")}</button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

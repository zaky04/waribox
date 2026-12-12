import { listShelfLabelCandidates, type ShelfLabelCandidate } from "@gestion-boutique/core";
import { buildShelfLabelsPdf } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { useNavigation } from "../../app/NavigationContext";
import { badgeStyle, cardStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { unitLabel } from "../../lib/unitLabel";
import { errorStyle, okStyle, secondaryButton } from "./common";

// Étiquettes de rayon : une planche A4 pour une sélection de produits, ou pour ceux dont le prix a changé depuis une date.
const TODAY_ISO = (offsetDays = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

function stamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function SupermarcheShelfLabelsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { goTo } = useNavigation();
  const [mode, setMode] = useState<"select" | "changed">("select");
  const [since, setSince] = useState(TODAY_ISO(-7));
  const [items, setItems] = useState<ShelfLabelCandidate[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const load = useCallback(async () => {
    const list = await listShelfLabelCandidates(db, mode === "changed" ? { changedSince: since } : {});
    setItems(list);
    if (mode === "changed") setSelected(new Set(list.filter((i) => i.changed).map((i) => i.variantId)));
  }, [db, mode, since]);

  useEffect(() => {
    load().catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [load]);

  const visible = mode === "changed" ? items.filter((i) => i.changed) : items;

  const toggle = (variantId: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(variantId)) next.delete(variantId);
      else next.add(variantId);
      return next;
    });

  const generate = async () => {
    setError(null);
    setInfo(null);
    const chosen = visible.filter((i) => selected.has(i.variantId));
    if (chosen.length === 0) {
      setError(t("supermarche.labels.nothingSelected"));
      return;
    }
    try {
      const blob = buildShelfLabelsPdf(
        chosen.map((i) => ({
          name: i.name,
          unit: i.unit && i.unit !== "unite" ? unitLabel(i.unit) : undefined,
          price: i.price,
          barcode: i.barcode,
          markdownPercent: i.markdown?.percent,
          markdownPrice: i.markdown?.markdownPrice,
        })),
      );
      await saveGeneratedFile(blob, `etiquettes-rayon-${stamp()}.pdf`);
      setInfo(t("supermarche.labels.generated", { count: chosen.length }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>{t("supermarche.labels.title")}</h2>
        <button type="button" style={secondaryButton} onClick={() => goTo("dashboard")}>{t("supermarche.labels.close")}</button>
      </div>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("supermarche.labels.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}

      <div style={{ ...cardStyle, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <button type="button" style={mode === "select" ? primaryButtonStyle : secondaryButton} onClick={() => { setMode("select"); setSelected(new Set()); }}>
          {t("supermarche.labels.modeSelect")}
        </button>
        <button type="button" style={mode === "changed" ? primaryButtonStyle : secondaryButton} onClick={() => setMode("changed")}>
          {t("supermarche.labels.modeChanged")}
        </button>
        {mode === "changed" && (
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 14 }}>
            {t("supermarche.labels.since")}
            <input type="date" value={since} onChange={(e) => setSince(e.target.value)} />
          </label>
        )}
      </div>

      <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>{t("supermarche.labels.selectedCount", { count: visible.filter((i) => selected.has(i.variantId)).length })}</span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" style={secondaryButton} onClick={() => setSelected(new Set(visible.map((i) => i.variantId)))}>{t("supermarche.labels.selectAll")}</button>
            <button type="button" style={secondaryButton} onClick={() => setSelected(new Set())}>{t("supermarche.labels.clearAll")}</button>
            <button type="button" style={primaryButtonStyle} onClick={() => void generate()}>{t("supermarche.labels.generate")}</button>
          </div>
        </div>
        {visible.length === 0 ? (
          <p>{t("supermarche.labels.empty")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle} />
                <th style={thStyle}>{t("supermarche.labels.product")}</th>
                <th style={thStyle}>{t("supermarche.labels.price")}</th>
                <th style={thStyle}>{t("supermarche.labels.markdown")}</th>
                <th style={thStyle}>{t("supermarche.labels.barcode")}</th>
                {mode === "changed" && <th style={thStyle}>{t("supermarche.labels.changedOn")}</th>}
              </tr>
            </thead>
            <tbody>
              {visible.map((i) => (
                <tr key={i.variantId}>
                  <td style={tdStyle}>
                    <input type="checkbox" checked={selected.has(i.variantId)} onChange={() => toggle(i.variantId)} aria-label={i.name} />
                  </td>
                  <td style={tdStyle}>{i.name}</td>
                  <td style={tdStyle}>{formatMoney(i.price)}</td>
                  <td style={tdStyle}>
                    {i.markdown ? (
                      <span>
                        <span style={badgeStyle("warning")}>{t("documents.shelfLabel.markdown", { percent: i.markdown.percent })}</span>{" "}
                        <strong>{formatMoney(i.markdown.markdownPrice)}</strong>
                      </span>
                    ) : null}
                  </td>
                  <td style={tdStyle}>{i.barcode ? t("supermarche.labels.withBarcode") : t("supermarche.labels.noBarcode")}</td>
                  {mode === "changed" && <td style={tdStyle}>{i.changedOn}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

import { listGasCounts, listGasStock, submitGasCount, type GasCountResult, type GasStockRow } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { useAuth } from "../auth/useAuth";

type Field = "full" | "empty" | "defective";
const FIELDS: Field[] = ["full", "empty", "defective"];
const FIELD_KEYS = { full: "gas.stock.full", empty: "gas.stock.emptyCol", defective: "gas.stock.defectiveCol" } as const;

// Comptage du soir « à l'aveugle » : rien de théorique n'est affiché avant la validation.
export function GasCountPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const storeId = currentStoreId ?? undefined;
  const [models, setModels] = useState<GasStockRow[]>([]);
  const [history, setHistory] = useState<GasCountResult[]>([]);
  const [values, setValues] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [result, setResult] = useState<GasCountResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [stock, counts] = await Promise.all([listGasStock(db, storeId), listGasCounts(db, storeId)]);
    setModels(stock);
    setHistory(counts);
  }, [db, storeId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const submit = async () => {
    if (storeId === undefined || !user) return;
    setError(null);
    try {
      const value = (productId: number, field: Field) => Number(values[`${productId}:${field}`] ?? "");
      const saved = await submitGasCount(
        db,
        { storeId, note, userId: user.id, lines: models.map((m) => ({ productId: m.productId, full: value(m.productId, "full"), empty: value(m.productId, "empty"), defective: value(m.productId, "defective") })) },
        user.permissions,
      );
      setResult(saved);
      setValues({});
      setNote("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const verdict = (count: GasCountResult) => {
    if (count.missing > 0) return { tone: "warning" as const, text: t("gas.count.resultMissing", { count: count.missing, value: count.missingValue }) };
    if (count.lines.some((l) => l.missing < 0)) return { tone: "warning" as const, text: t("gas.count.resultExtra") };
    if (count.lines.some((l) => FIELDS.some((f) => l.expected[f] !== l.counted[f]))) return { tone: "warning" as const, text: t("gas.count.resultMix") };
    return { tone: "ok" as const, text: t("gas.count.resultOk") };
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.count.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.count.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      {result ? (
        <div style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8 }}>
          <strong><span style={badgeStyle(verdict(result).tone)}>{verdict(result).text}</span></strong>
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("gas.stock.product")}</th>
                  {FIELDS.map((f) => <th key={f} style={thStyle}>{t(FIELD_KEYS[f])}</th>)}
                  <th style={thStyle}>{t("gas.count.atCustomers")}</th>
                  <th style={thStyle}>{t("gas.count.park")}</th>
                </tr>
              </thead>
              <tbody>
                {result.lines.map((l) => (
                  <tr key={l.productId}>
                    <td style={tdStyle}>{l.name}</td>
                    {FIELDS.map((f) => (
                      <td key={f} style={tdStyle}>
                        <span style={l.expected[f] === l.counted[f] ? undefined : badgeStyle("warning")}>{l.expected[f]} / {l.counted[f]}</span>
                      </td>
                    ))}
                    {/* Absent des comptages d'avant le prêt de bouteilles. */}
                    <td style={tdStyle}>{l.lent === undefined ? "—" : `${l.atCustomers} / ${l.lent}`}</td>
                    <td style={tdStyle}>{l.lent === undefined ? "—" : l.counted.full + l.counted.empty + l.counted.defective + l.atCustomers! + l.lent}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <small style={{ color: "var(--color-text-muted)" }}>{t("gas.count.expectedCounted")}</small>
          <button type="button" style={primaryButtonStyle} onClick={() => setResult(null)}>{t("gas.count.again")}</button>
        </div>
      ) : models.length === 0 ? (
        <p>{t("gas.count.empty")}</p>
      ) : (
        <form
          style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {models.map((m) => (
            <fieldset key={m.productId} style={{ border: "1px solid var(--color-border)", borderRadius: 6, display: "flex", gap: 8, flexWrap: "wrap" }}>
              <legend>{m.brand || m.name} · {m.sizeKg} kg</legend>
              {FIELDS.map((f) => (
                <label key={f} style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13, flex: 1, minWidth: 90 }}>
                  {t(FIELD_KEYS[f])}
                  <input
                    style={inputStyle}
                    type="number"
                    inputMode="numeric"
                    min="0"
                    step="1"
                    required
                    value={values[`${m.productId}:${f}`] ?? ""}
                    onChange={(e) => setValues((v) => ({ ...v, [`${m.productId}:${f}`]: e.target.value }))}
                  />
                </label>
              ))}
            </fieldset>
          ))}
          <input style={inputStyle} aria-label={t("gas.count.note")} placeholder={t("gas.count.note")} value={note} onChange={(e) => setNote(e.target.value)} />
          <button type="submit" style={primaryButtonStyle}>{t("gas.count.submit")}</button>
        </form>
      )}

      {history.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 15 }}>{t("gas.count.history")}</h3>
          <ul style={{ listStyle: "none", padding: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            {history.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => setResult(c)}
                  style={{ ...cardStyle, width: "100%", justifyContent: "space-between", cursor: "pointer", color: "var(--color-text)" }}
                >
                  <span>{formatDateTime(c.createdAt)}{c.note ? ` · ${c.note}` : ""}</span>
                  <span style={badgeStyle(verdict(c).tone)}>{c.missing > 0 ? t("gas.count.missing", { count: c.missing }) : t(verdict(c).tone === "ok" ? "gas.count.noGap" : "gas.count.gap")}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

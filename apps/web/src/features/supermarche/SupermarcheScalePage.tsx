import { listAllVariants, listPlu, listProducts, parseScaleBarcode, removePlu, resolveScaleBarcode, setPlu, type PluRow, type ScaleLine } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { errorStyle, okStyle, secondaryButton, variantLabel, type Product, type Variant } from "./common";
import { getScaleMode, setScaleMode } from "./scaleMode";
import { unitLabel } from "../../lib/unitLabel";

// Balance : codes PLU des produits vendus au poids, et essai d'une étiquette de balance.
export function SupermarcheScalePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const permissions = user?.permissions ?? {};
  const [rows, setRows] = useState<PluRow[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variantId, setVariantId] = useState("");
  const [plu, setPluValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [mode, setMode] = useState(getScaleMode());
  const [testCode, setTestCode] = useState("");
  const [testResult, setTestResult] = useState<ScaleLine | null | undefined>(undefined);

  const refresh = useCallback(async () => {
    const [r, v, p] = await Promise.all([listPlu(db), listAllVariants(db), listProducts(db)]);
    setRows(r);
    setVariants(v.filter((x) => x.isActive));
    setProducts(p);
  }, [db]);
  useEffect(() => { void refresh(); }, [refresh]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    try {
      await setPlu(db, { variantId: Number(variantId), plu: Number(plu) }, permissions);
      setVariantId("");
      setPluValue("");
      setInfo(t("supermarche.scale.saved"));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const remove = async (row: PluRow) => {
    setError(null);
    try {
      await removePlu(db, row.variantId, permissions);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runTest = async () => {
    const code = testCode.trim();
    if (!parseScaleBarcode(code)) {
      setTestResult(null);
      return;
    }
    setTestResult(await resolveScaleBarcode(db, code, mode));
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("supermarche.scale.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("supermarche.scale.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}

      <form onSubmit={save} style={{ ...cardStyle, display: "flex", flexDirection: "row", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <select style={{ ...inputStyle, flex: "2 1 200px", marginTop: 0 }} value={variantId} onChange={(e) => setVariantId(e.target.value)} aria-label={t("supermarche.scale.pickProduct")} required>
          <option value="">{t("supermarche.scale.pickProduct")}</option>
          {variants.map((v) => <option key={v.id} value={v.id}>{variantLabel(v, products)}</option>)}
        </select>
        <input style={{ ...inputStyle, flex: "1 1 100px", marginTop: 0 }} type="number" min="1" max="99999" step="1" placeholder={t("supermarche.scale.plu")} value={plu} onChange={(e) => setPluValue(e.target.value)} required />
        <button type="submit" style={primaryButtonStyle}>{t("supermarche.scale.save")}</button>
      </form>

      <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
        {rows.length === 0 ? (
          <p>{t("supermarche.scale.empty")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("supermarche.scale.plu")}</th>
                <th style={thStyle}>{t("supermarche.scale.product")}</th>
                <th style={thStyle}>{t("supermarche.scale.unitPrice")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.variantId}>
                  <td style={tdStyle}><strong>{r.plu}</strong></td>
                  <td style={tdStyle}>{r.productName}</td>
                  <td style={tdStyle}>{formatMoney(r.unitPrice)} / {unitLabel(r.unit)}</td>
                  <td style={tdStyle}><button type="button" style={secondaryButton} onClick={() => void remove(r)}>{t("supermarche.scale.remove")}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div style={{ ...cardStyle, marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
        <strong>{t("supermarche.scale.testTitle")}</strong>
        <label style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          {t("supermarche.scale.mode")}
          <select style={{ ...inputStyle, width: "auto", marginTop: 0 }} value={mode} onChange={(e) => { const m = e.target.value === "price" ? "price" : "weight"; setMode(m); setScaleMode(m); setTestResult(undefined); }}>
            <option value="weight">{t("supermarche.scale.modeWeight")}</option>
            <option value="price">{t("supermarche.scale.modePrice")}</option>
          </select>
        </label>
        <small style={{ color: "var(--color-text-muted)" }}>{t("supermarche.scale.modeHint")}</small>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input style={{ ...inputStyle, flex: "1 1 220px", marginTop: 0 }} inputMode="numeric" placeholder={t("supermarche.scale.testPlaceholder")} value={testCode} onChange={(e) => { setTestCode(e.target.value); setTestResult(undefined); }} />
          <button type="button" style={secondaryButton} onClick={() => void runTest()} disabled={!testCode.trim()}>{t("supermarche.scale.test")}</button>
        </div>
        {testResult === null && <p role="status">{t("supermarche.scale.testUnknown")}</p>}
        {testResult && (
          <p role="status" style={okStyle}>
            {t("supermarche.scale.testResult", { product: testResult.productName, quantity: testResult.quantity, amount: formatMoney(testResult.amount) })}
          </p>
        )}
      </div>
    </div>
  );
}

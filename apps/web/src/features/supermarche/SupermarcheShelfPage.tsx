import { getReplenishmentPlan, listAllVariants, listProducts, listShelfRules, removeShelfRule, replenish, setShelfRule, type ReplenishmentLine, type ShelfRuleRow } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";
import { errorStyle, okStyle, secondaryButton, variantLabel, type Product, type Variant } from "./common";

// Réassort du rayon : seuils par produit, et remontée de la réserve vers la surface de vente.
export function SupermarcheShelfPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const [plan, setPlan] = useState<ReplenishmentLine[]>([]);
  const [rules, setRules] = useState<ShelfRuleRow[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variantId, setVariantId] = useState("");
  const [min, setMin] = useState("");
  const [target, setTarget] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [p, r, v, pr] = await Promise.all([getReplenishmentPlan(db, storeId), listShelfRules(db), listAllVariants(db), listProducts(db)]);
    setPlan(p);
    setRules(r);
    setVariants(v.filter((x) => x.isActive));
    setProducts(pr);
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setInfo(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await refresh();
    }
  };

  const saveRule = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await setShelfRule(db, { variantId: Number(variantId), minQuantity: Number(min), targetQuantity: Number(target) }, permissions);
      setVariantId(""); setMin(""); setTarget("");
      setInfo(t("supermarche.shelf.ruleSaved"));
    });
  };

  const moveLines = (lines: ReplenishmentLine[]) =>
    void run(async () => {
      if (storeId === undefined) return;
      const res = await replenish(db, { storeId, userId: user?.id, lines: lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })) }, permissions);
      setInfo(t("supermarche.shelf.moved", { count: res.moved.length }));
    });

  const movable = plan.filter((l) => l.quantity > 0);

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("supermarche.shelf.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("supermarche.shelf.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}

      <div style={{ ...cardStyle, overflowX: "auto" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong>{t("supermarche.shelf.planTitle")}</strong>
          <button type="button" style={primaryButtonStyle} disabled={movable.length === 0} onClick={() => moveLines(movable)}>{t("supermarche.shelf.moveAll")}</button>
        </div>
        {plan.length === 0 ? (
          <p>{t("supermarche.shelf.planEmpty")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("supermarche.shelf.product")}</th>
                <th style={thStyle}>{t("supermarche.shelf.onShelf")}</th>
                <th style={thStyle}>{t("supermarche.shelf.inReserve")}</th>
                <th style={thStyle}>{t("supermarche.shelf.toMove")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {plan.map((l) => (
                <tr key={l.variantId}>
                  <td style={tdStyle}>{l.productName}</td>
                  <td style={tdStyle}>{l.shelfQuantity} / {l.targetQuantity}</td>
                  <td style={tdStyle}>{l.reserveAvailable}</td>
                  <td style={tdStyle}>
                    <strong>{l.quantity}</strong>
                    {l.short && <span style={{ ...errorStyle, marginLeft: 6, fontSize: 12 }}>{t("supermarche.shelf.short")}</span>}
                  </td>
                  <td style={tdStyle}><button type="button" style={secondaryButton} disabled={l.quantity <= 0} onClick={() => moveLines([l])}>{t("supermarche.shelf.move")}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <form onSubmit={saveRule} style={{ ...cardStyle, marginTop: 12, display: "flex", flexDirection: "row", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <select style={{ ...inputStyle, flex: "2 1 200px", marginTop: 0 }} value={variantId} onChange={(e) => setVariantId(e.target.value)} aria-label={t("supermarche.shelf.pickProduct")} required>
          <option value="">{t("supermarche.shelf.pickProduct")}</option>
          {variants.map((v) => <option key={v.id} value={v.id}>{variantLabel(v, products)}</option>)}
        </select>
        <input style={{ ...inputStyle, flex: "1 1 90px", marginTop: 0 }} type="number" min="0" step="any" placeholder={t("supermarche.shelf.min")} value={min} onChange={(e) => setMin(e.target.value)} required />
        <input style={{ ...inputStyle, flex: "1 1 90px", marginTop: 0 }} type="number" min="0" step="any" placeholder={t("supermarche.shelf.target")} value={target} onChange={(e) => setTarget(e.target.value)} required />
        <button type="submit" style={primaryButtonStyle}>{t("supermarche.shelf.saveRule")}</button>
      </form>

      <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
        <strong>{t("supermarche.shelf.rulesTitle")}</strong>
        {rules.length === 0 ? (
          <p>{t("supermarche.shelf.rulesEmpty")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("supermarche.shelf.product")}</th>
                <th style={thStyle}>{t("supermarche.shelf.min")}</th>
                <th style={thStyle}>{t("supermarche.shelf.target")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.variantId}>
                  <td style={tdStyle}>{r.productName}</td>
                  <td style={tdStyle}>{r.minQuantity}</td>
                  <td style={tdStyle}>{r.targetQuantity}</td>
                  <td style={tdStyle}><button type="button" style={secondaryButton} onClick={() => void run(() => removeShelfRule(db, r.variantId, permissions))}>{t("supermarche.shelf.removeRule")}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

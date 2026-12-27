import { listAllVariants, listDishes, listProducts, removeDishSheet, setDishOptions, setDishSheet, type DishView } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { unitLabel } from "../../lib/unitLabel";

type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;
interface Line { variantId: string; quantity: string }

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Fiches techniques : un plat (produit du catalogue) et ses ingrédients pour UNE portion.
export function RestaurantDishesPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const permissions = user?.permissions ?? {};
  const [dishes, setDishes] = useState<DishView[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [dishId, setDishId] = useState("");
  const [isPreparation, setIsPreparation] = useState(false);
  const [yieldQty, setYieldQty] = useState("");
  const [isMenu, setIsMenu] = useState(false);
  const [options, setOptions] = useState<number[]>([]);
  const [lines, setLines] = useState<Line[]>([{ variantId: "", quantity: "" }]);

  const refresh = useCallback(async () => {
    const [d, p, v] = await Promise.all([listDishes(db), listProducts(db), listAllVariants(db)]);
    setDishes(d);
    setProducts(p);
    setVariants(v.filter((x) => x.isActive));
  }, [db]);
  useEffect(() => { void refresh(); }, [refresh]);

  const label = (v: Variant) => products.find((p) => p.id === v.productId)?.name ?? `#${v.id}`;
  const unitOf = (v?: Variant) => products.find((p) => p.id === v?.productId)?.unit ?? "";

  const open = (d?: DishView) => {
    setError(null);
    setEditing(true);
    setDishId(d ? String(d.dishVariantId) : "");
    setIsPreparation(d?.preparationYield != null);
    setIsMenu(d?.isMenu ?? false);
    setOptions(d?.options ?? []);
    setYieldQty(d?.preparationYield != null ? String(d.preparationYield) : "");
    setLines(d ? d.ingredients.map((i) => ({ variantId: String(i.ingredientVariantId), quantity: String(i.quantity) })) : [{ variantId: "", quantity: "" }]);
  };

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await setDishSheet(
        db,
        { dishVariantId: Number(dishId), items: lines.filter((l) => l.variantId).map((l) => ({ ingredientVariantId: Number(l.variantId), quantity: Number(l.quantity) })), preparationYield: isPreparation ? Number(yieldQty) : null, isMenu, userId: user?.id },
        permissions,
      );
      await setDishOptions(db, { dishVariantId: Number(dishId), optionVariantIds: isPreparation ? [] : options, userId: user?.id }, permissions);
      setEditing(false);
    });
  };

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));

  return (
    <div style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>{t("restaurant.dishes.title")}</h2>
        {!editing && <button type="button" style={primaryButtonStyle} onClick={() => open()}>{t("restaurant.dishes.add")}</button>}
      </div>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("restaurant.dishes.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      {editing && (
        <form style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginBottom: 12 }} onSubmit={save}>
          <select style={inputStyle} value={dishId} onChange={(e) => setDishId(e.target.value)} required aria-label={t("restaurant.dishes.pickDish")}>
            <option value="">{t("restaurant.dishes.pickDish")}</option>
            {variants.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}
          </select>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={isPreparation} onChange={(e) => { setIsPreparation(e.target.checked); if (e.target.checked) setIsMenu(false); }} />
            {t("restaurant.dishes.preparation")}
          </label>
          <small style={{ color: "var(--color-text-muted)" }}>{t("restaurant.dishes.preparationHint")}</small>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={isMenu} onChange={(e) => { setIsMenu(e.target.checked); if (e.target.checked) setIsPreparation(false); }} />
            {t("restaurant.dishes.menu")}
          </label>
          {isMenu && <small style={{ color: "var(--color-text-muted)" }}>{t("restaurant.dishes.menuHint")}</small>}
          {isPreparation && (
            <label style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {t("restaurant.dishes.yield")}
              <input style={{ ...inputStyle, width: 120, marginTop: 0 }} type="number" min="0" step="any" value={yieldQty} onChange={(e) => setYieldQty(e.target.value)} required />
              <span style={{ color: "var(--color-text-muted)" }}>{unitLabel(unitOf(variants.find((x) => String(x.id) === dishId)))}</span>
            </label>
          )}
          <strong>{isMenu ? t("restaurant.dishes.menuIngredients") : isPreparation ? t("restaurant.dishes.preparationIngredients") : t("restaurant.dishes.ingredients")}</strong>
          {lines.map((l, i) => (
            <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <select style={{ ...inputStyle, flex: "2 1 160px", marginTop: 0 }} value={l.variantId} onChange={(e) => setLine(i, { variantId: e.target.value })} aria-label={t("restaurant.dishes.pickIngredient")}>
                <option value="">{t("restaurant.dishes.pickIngredient")}</option>
                {variants.filter((x) => String(x.id) !== dishId).map((x) => <option key={x.id} value={x.id}>{label(x)}</option>)}
              </select>
              <input style={{ ...inputStyle, flex: "1 1 90px", marginTop: 0 }} type="number" min="0" step="any" placeholder={t("restaurant.dishes.qty")} value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />
              <span style={{ minWidth: 40, color: "var(--color-text-muted)" }}>{unitLabel(unitOf(variants.find((x) => String(x.id) === l.variantId)))}</span>
              <button type="button" style={secondaryButton} onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, k) => k !== i) : ls))}>{t("restaurant.dishes.remove")}</button>
            </div>
          ))}
          <div><button type="button" style={secondaryButton} onClick={() => setLines((ls) => [...ls, { variantId: "", quantity: "" }])}>{t("restaurant.dishes.addIngredient")}</button></div>
          {!isPreparation && (
            <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}>
              <legend>{t("restaurant.dishes.options")}</legend>
              <small style={{ color: "var(--color-text-muted)" }}>{t("restaurant.dishes.optionsHint")}</small>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 8, maxHeight: 220, overflowY: "auto", marginTop: 8 }}>
                {variants.filter((v) => String(v.id) !== dishId).map((v) => (
                  <label key={v.id} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input type="checkbox" checked={options.includes(v.id)} onChange={(e) => setOptions((ids) => (e.target.checked ? [...ids, v.id] : ids.filter((id) => id !== v.id)))} />
                    {label(v)}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("restaurant.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setEditing(false)}>{t("restaurant.common.cancel")}</button>
          </div>
        </form>
      )}

      {dishes.length === 0 ? (
        <p>{t("restaurant.dishes.empty")}</p>
      ) : (
        dishes.map((d) => (
          <div key={d.dishVariantId} style={{ ...cardStyle, marginTop: 12 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong>
                {d.name}
                {d.isMenu && <span style={{ ...badgeStyle("info"), marginLeft: 8 }}>{t("restaurant.dishes.menuBadge")}</span>}
                {d.preparationYield != null && <span style={{ ...badgeStyle("info"), marginLeft: 8 }}>{t("restaurant.dishes.preparationBadge", { quantity: d.preparationYield, unit: unitLabel(d.unit) })}</span>}
              </strong>
              <span style={{ display: "flex", gap: 8 }}>
                <button type="button" style={secondaryButton} onClick={() => open(d)}>{t("restaurant.dishes.edit")}</button>
                <button type="button" style={secondaryButton} onClick={() => void run(() => removeDishSheet(db, d.dishVariantId, user?.id, permissions))}>{t("restaurant.dishes.delete")}</button>
              </span>
            </div>
            <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
              {d.ingredients.map((i) => `${i.name} ${i.quantity} ${unitLabel(i.unit)}${i.isPreparation ? ` (${t("restaurant.dishes.subSheet")})` : ""}`).join(" · ")}
            </div>
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 14 }}>
              <span>{d.preparationYield != null ? t("restaurant.dishes.costUnit", { unit: unitLabel(d.unit) }) : t("restaurant.dishes.cost")} : <strong>{formatMoney(d.costPerPortion)}</strong></span>
              {(d.preparationYield == null || d.salePrice > 0) && (
                <>
                  <span>{t("restaurant.dishes.price")} : <strong>{formatMoney(d.salePrice)}</strong></span>
                  <span>{t("restaurant.dishes.margin")} : <strong>{formatMoney(d.marginPerPortion)} ({d.marginPercent} %)</strong></span>
                </>
              )}
            </div>
          </div>
        ))
      )}
      {dishes.length > 0 && <small style={{ color: "var(--color-text-muted)" }}>{t("restaurant.dishes.estimateHint")}</small>}
    </div>
  );
}

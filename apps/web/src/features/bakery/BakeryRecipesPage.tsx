import { createRecipe, gridLabel, listAllVariants, listProducts, listRecipes, setRecipeActive, updateRecipe, type RecipeView } from "@gestion-boutique/core";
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

// Recettes : un produit fini, ses ingrédients pour UNE fournée, le nombre de pièces obtenues.
export function BakeryRecipesPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [recipes, setRecipes] = useState<RecipeView[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<number | "new" | null>(null);

  const [name, setName] = useState("");
  const [outputId, setOutputId] = useState("");
  const [yieldQty, setYieldQty] = useState("1");
  const [shelfLife, setShelfLife] = useState("");
  const [notes, setNotes] = useState("");
  const [isIntermediate, setIsIntermediate] = useState(false);
  const [sizes, setSizes] = useState<Line[]>([]);
  const [lines, setLines] = useState<Line[]>([{ variantId: "", quantity: "" }]);

  const permissions = user?.permissions ?? {};

  const refresh = useCallback(async () => {
    const [r, p, v] = await Promise.all([listRecipes(db), listProducts(db), listAllVariants(db)]);
    setRecipes(r);
    setProducts(p);
    setVariants(v);
  }, [db]);
  useEffect(() => { void refresh(); }, [refresh]);

  const productName = new Map(products.map((p) => [p.id, p.name] as const));
  const unitOf = new Map(products.map((p) => [p.id, p.unit] as const));
  const variantLabel = (v: Variant) => {
    const name = productName.get(v.productId) ?? `#${v.id}`;
    const grid = gridLabel(v.attributes);
    return grid ? `${name} (${grid})` : name;
  };
  const activeVariants = variants.filter((v) => v.isActive);

  const open = (recipe?: RecipeView) => {
    setError(null);
    if (recipe) {
      setEditing(recipe.id);
      setName(recipe.name);
      setOutputId(String(recipe.outputVariantId));
      setYieldQty(String(recipe.yieldQuantity));
      setShelfLife(recipe.shelfLifeDays == null ? "" : String(recipe.shelfLifeDays));
      setNotes(recipe.notes ?? "");
      setIsIntermediate(recipe.isIntermediate);
      setSizes(recipe.sizes.map((z) => ({ variantId: String(z.outputVariantId), quantity: String(z.yieldQuantity) })));
      setLines(recipe.ingredients.map((i) => ({ variantId: String(i.ingredientVariantId), quantity: String(i.quantity) })));
    } else {
      setEditing("new");
      setName(""); setOutputId(""); setYieldQty("1"); setShelfLife(""); setNotes(""); setIsIntermediate(false); setSizes([]);
      setLines([{ variantId: "", quantity: "" }]);
    }
  };

  const save = async () => {
    setError(null);
    try {
      const input = {
        name,
        outputVariantId: Number(outputId),
        yieldQuantity: Number(yieldQty),
        shelfLifeDays: shelfLife.trim() === "" ? null : Number(shelfLife),
        notes,
        isIntermediate,
        sizes: isIntermediate ? [] : sizes.filter((z) => z.variantId).map((z) => ({ outputVariantId: Number(z.variantId), yieldQuantity: Number(z.quantity) })),
        items: lines.filter((l) => l.variantId).map((l) => ({ ingredientVariantId: Number(l.variantId), quantity: Number(l.quantity) })),
        userId: user?.id,
      };
      if (editing === "new") await createRecipe(db, input, permissions);
      else if (typeof editing === "number") await updateRecipe(db, editing, input, permissions);
      setEditing(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const toggle = async (r: RecipeView) => {
    setError(null);
    try {
      await setRecipeActive(db, r.id, !r.isActive, user?.id, permissions);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...patch } : l)));

  return (
    <div style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>{t("bakery.recipes.title")}</h2>
        <button type="button" style={primaryButtonStyle} onClick={() => (editing ? setEditing(null) : open())}>
          {editing ? t("bakery.common.close") : t("bakery.recipes.add")}
        </button>
      </div>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("bakery.recipes.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      {editing && (
        <form style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginBottom: 12 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <input style={inputStyle} placeholder={t("bakery.recipes.name")} value={name} onChange={(e) => setName(e.target.value)} required />
          <select style={inputStyle} value={outputId} onChange={(e) => setOutputId(e.target.value)} required aria-label={t("bakery.recipes.output")}>
            <option value="">{t("bakery.recipes.pickProduct")}</option>
            {activeVariants.map((v) => <option key={v.id} value={v.id}>{variantLabel(v)}</option>)}
          </select>
          {/* Libellé visible : le champ est prérempli à 1, le texte indicatif n'apparaîtrait jamais. */}
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {t("bakery.recipes.yield")}
            <input style={{ ...inputStyle, marginTop: 0 }} type="number" min="0" step="any" value={yieldQty} onChange={(e) => setYieldQty(e.target.value)} required />
          </label>
          <input style={inputStyle} type="number" min="0" max="365" step="1" placeholder={t("bakery.recipes.shelfLife")} value={shelfLife} onChange={(e) => setShelfLife(e.target.value)} />
          <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.recipes.shelfLifeHint")}</small>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={isIntermediate} onChange={(e) => setIsIntermediate(e.target.checked)} />
            {t("bakery.recipes.intermediate")}
          </label>
          <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.recipes.intermediateHint")}</small>
          {!isIntermediate && (
            <>
              <strong>{t("bakery.recipes.sizes")}</strong>
              <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.recipes.sizesHint")}</small>
              {sizes.map((z, i) => (
                <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <select style={{ ...inputStyle, flex: "2 1 160px", marginTop: 0 }} value={z.variantId} onChange={(e) => setSizes((all) => all.map((x, k) => (k === i ? { ...x, variantId: e.target.value } : x)))} aria-label={t("bakery.recipes.pickProduct")}>
                    <option value="">{t("bakery.recipes.pickProduct")}</option>
                    {activeVariants.filter((x) => String(x.id) !== outputId).map((x) => <option key={x.id} value={x.id}>{variantLabel(x)}</option>)}
                  </select>
                  <input style={{ ...inputStyle, flex: "1 1 90px", marginTop: 0 }} type="number" min="0" step="any" placeholder={t("bakery.recipes.yield")} aria-label={t("bakery.recipes.yield")} value={z.quantity} onChange={(e) => setSizes((all) => all.map((x, k) => (k === i ? { ...x, quantity: e.target.value } : x)))} />
                  <button type="button" style={secondaryButton} onClick={() => setSizes((all) => all.filter((_, k) => k !== i))}>{t("bakery.recipes.remove")}</button>
                </div>
              ))}
              <div><button type="button" style={secondaryButton} onClick={() => setSizes((all) => [...all, { variantId: "", quantity: "" }])}>{t("bakery.recipes.addSize")}</button></div>
            </>
          )}
          <strong>{t("bakery.recipes.ingredients")}</strong>
          {lines.map((l, i) => {
            const v = variants.find((x) => String(x.id) === l.variantId);
            return (
              <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <select style={{ ...inputStyle, flex: "2 1 160px", marginTop: 0 }} value={l.variantId} onChange={(e) => setLine(i, { variantId: e.target.value })} aria-label={t("bakery.recipes.pickIngredient")}>
                  <option value="">{t("bakery.recipes.pickIngredient")}</option>
                  {activeVariants.filter((x) => String(x.id) !== outputId).map((x) => <option key={x.id} value={x.id}>{variantLabel(x)}</option>)}
                </select>
                <input style={{ ...inputStyle, flex: "1 1 90px", marginTop: 0 }} type="number" min="0" step="any" placeholder={t("bakery.recipes.qty")} value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />
                <span style={{ minWidth: 40, color: "var(--color-text-muted)" }}>{v ? unitLabel(unitOf.get(v.productId) ?? "") : ""}</span>
                <button type="button" style={secondaryButton} onClick={() => setLines((ls) => (ls.length > 1 ? ls.filter((_, k) => k !== i) : ls))}>{t("bakery.recipes.remove")}</button>
              </div>
            );
          })}
          <div><button type="button" style={secondaryButton} onClick={() => setLines((ls) => [...ls, { variantId: "", quantity: "" }])}>{t("bakery.recipes.addIngredient")}</button></div>
          <input style={inputStyle} placeholder={t("bakery.recipes.notes")} value={notes} onChange={(e) => setNotes(e.target.value)} />
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("bakery.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setEditing(null)}>{t("bakery.common.cancel")}</button>
          </div>
        </form>
      )}

      {recipes.length === 0 ? (
        <p>{t("bakery.recipes.empty")}</p>
      ) : (
        recipes.map((r) => (
          <div key={r.id} style={{ ...cardStyle, marginTop: 12, opacity: r.isActive ? 1 : 0.6 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong>
                {r.name} → {r.outputName} ({r.yieldQuantity}){" "}
                {r.isIntermediate && <span style={badgeStyle("info")}>{t("bakery.recipes.intermediateBadge")}</span>}{" "}
                {!r.isActive && <span style={badgeStyle("warning")}>{t("bakery.recipes.inactive")}</span>}
              </strong>
              <span style={{ display: "flex", gap: 8 }}>
                <button type="button" style={secondaryButton} onClick={() => open(r)}>{t("bakery.recipes.edit")}</button>
                <button type="button" style={secondaryButton} onClick={() => void toggle(r)}>{r.isActive ? t("bakery.recipes.disable") : t("bakery.recipes.enable")}</button>
              </span>
            </div>
            <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
              {r.ingredients.map((i) => `${i.name} ${i.quantity} ${unitLabel(i.unit)}${i.isSubRecipe ? ` (${t("bakery.recipes.subRecipeBadge")})` : ""}`).join(" · ")}
            </div>
            {r.sizes.map((z) => (
              <div key={z.outputVariantId} style={{ fontSize: 13 }}>
                {t("bakery.recipes.sizeLine", { name: z.outputName, quantity: z.yieldQuantity, cost: formatMoney(z.costPerUnit), margin: formatMoney(z.marginPerUnit) })}
              </div>
            ))}
            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 14 }}>
              <span>{t("bakery.recipes.costBatch")} : <strong>{formatMoney(r.costPerBatch)}</strong></span>
              <span>{t("bakery.recipes.costUnit")} : <strong>{formatMoney(r.costPerUnit)}</strong></span>
              {!r.isIntermediate && <span>{t("bakery.recipes.price")} : <strong>{formatMoney(r.salePrice)}</strong></span>}
              {!r.isIntermediate && <span>{t("bakery.recipes.margin")} : <strong>{formatMoney(r.marginPerUnit)} ({r.marginPercent} %)</strong></span>}
            </div>
          </div>
        ))
      )}
      {recipes.length > 0 && <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.recipes.estimateHint")}</small>}
    </div>
  );
}

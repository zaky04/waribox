import { cancelProduction, completeProduction, listProductions, listRecipes, planProduction, type ProductionView, type RecipeView } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const today = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

// Fournées : planifier, puis valider une fois faite (sort les ingrédients, entre le produit fini au coût réel).
export function BakeryProductionPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [recipes, setRecipes] = useState<RecipeView[]>([]);
  const [productions, setProductions] = useState<ProductionView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [recipeId, setRecipeId] = useState("");
  const [batches, setBatches] = useState("1");
  const [plannedFor, setPlannedFor] = useState(today());
  const [produced, setProduced] = useState<Record<number, string>>({});

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [r, p] = await Promise.all([listRecipes(db, { activeOnly: true }), listProductions(db, { storeId })]);
    setRecipes(r);
    setProductions(p);
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const selected = recipes.find((r) => String(r.id) === recipeId);
  const n = Number(batches);
  const planned = productions.filter((p) => p.status === "planned");
  const history = productions.filter((p) => p.status !== "planned");
  const statusBadge = (s: string) => badgeStyle(s === "done" ? "ok" : s === "cancelled" ? "danger" : "info");

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("bakery.production.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("bakery.production.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      <form
        style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginBottom: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (storeId === undefined) return;
          void run(async () => {
            await planProduction(db, { recipeId: Number(recipeId), storeId, batches: n, plannedFor, userId: user?.id }, permissions);
            setRecipeId("");
            setBatches("1");
          });
        }}
      >
        <select style={inputStyle} value={recipeId} onChange={(e) => setRecipeId(e.target.value)} required aria-label={t("bakery.production.recipe")}>
          <option value="">{t("bakery.production.pickRecipe")}</option>
          {recipes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input style={{ ...inputStyle, flex: "1 1 120px", marginTop: 0 }} type="number" min="0" step="any" placeholder={t("bakery.production.batches")} value={batches} onChange={(e) => setBatches(e.target.value)} required />
          <input style={{ ...inputStyle, flex: "1 1 150px", marginTop: 0 }} type="date" aria-label={t("bakery.production.plannedFor")} value={plannedFor} onChange={(e) => setPlannedFor(e.target.value)} />
        </div>
        {selected && n > 0 && (
          <small style={{ color: "var(--color-text-muted)" }}>
            {t("bakery.production.willMake", { count: Math.round(selected.yieldQuantity * n * 1000) / 1000 })} — {t("bakery.production.needs")} :{" "}
            {selected.ingredients.map((i) => `${i.name} ${Math.round(i.quantity * n * 1000) / 1000} ${i.unit}`).join(" · ")}
          </small>
        )}
        <div><button type="submit" style={primaryButtonStyle}>{t("bakery.production.plan")}</button></div>
      </form>

      {planned.length === 0 && history.length === 0 && <p>{t("bakery.production.empty")}</p>}

      {planned.map((p) => (
        <div key={p.id} style={{ ...cardStyle, marginTop: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong>{p.recipeName} × {p.batches} <span style={badgeStyle("info")}>{t("bakery.production.planned")}</span></strong>
            <span style={{ color: "var(--color-text-muted)" }}>{p.plannedFor} · {t("bakery.production.expected", { count: p.plannedQuantity })}</span>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              style={{ ...inputStyle, width: 140, marginTop: 0 }}
              type="number" min="0" step="any"
              aria-label={t("bakery.production.producedQty")}
              placeholder={t("bakery.production.producedQty")}
              value={produced[p.id] ?? String(p.plannedQuantity)}
              onChange={(e) => setProduced((m) => ({ ...m, [p.id]: e.target.value }))}
            />
            <button type="button" style={primaryButtonStyle} onClick={() => void run(() => completeProduction(db, { productionId: p.id, producedQuantity: Number(produced[p.id] ?? p.plannedQuantity), userId: user?.id }, permissions))}>
              {t("bakery.production.complete")}
            </button>
            <button type="button" style={secondaryButton} onClick={() => void run(() => cancelProduction(db, p.id, user?.id, permissions))}>
              {t("bakery.production.cancel")}
            </button>
          </div>
        </div>
      ))}

      {history.length > 0 && (
        <>
          <h3 style={{ marginTop: 24 }}>{t("bakery.production.history")}</h3>
          {history.map((p) => (
            <div key={p.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
              <span>
                {p.recipeName} × {p.batches} <span style={statusBadge(p.status)}>{t(`bakery.production.${p.status}`)}</span>
              </span>
              <span style={{ color: "var(--color-text-muted)" }}>
                {p.status === "done" && p.producedQuantity != null
                  ? `${t("bakery.production.obtained", { count: p.producedQuantity })} · ${t("bakery.production.cost", { cost: formatMoney(p.ingredientCost ?? 0), unit: formatMoney(p.unitCost ?? 0) })}`
                  : p.plannedFor}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

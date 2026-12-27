import { ExpiredIngredientsError, cancelDoneProduction, cancelProduction, completeProduction, getSuggestedPlan, listProductions, listRecipes, planProduction, type ProductionView, type RecipeView, type SuggestedPlanRow } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { unitLabel } from "../../lib/unitLabel";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const today = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

// Fournées : planifier, puis valider une fois faite (sort les ingrédients, entre le produit fini au coût réel).
export function BakeryProductionPage() {
  const { t, i18n } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [recipes, setRecipes] = useState<RecipeView[]>([]);
  const [productions, setProductions] = useState<ProductionView[]>([]);
  const [suggestions, setSuggestions] = useState<SuggestedPlanRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const approval = useApproval();
  // Fournée bloquée faute d'ingrédients frais : ce qui manque, à compléter avec du périmé sur accord.
  const [expired, setExpired] = useState<{ id: number; message: string } | null>(null);
  const [undo, setUndo] = useState<{ id: number; replan: boolean } | null>(null);
  const [reason, setReason] = useState("");
  const [recipeId, setRecipeId] = useState("");
  const [batches, setBatches] = useState("1");
  const [plannedFor, setPlannedFor] = useState(today());
  const [produced, setProduced] = useState<Record<number, string>>({});
  const [sizeId, setSizeId] = useState("");
  // Fêtes : la demande monte avant Tabaski, l'Aïd, Noël... (voir domain/seasonality.ts). Désactivable, comme aux achats.
  const [useSeasons, setUseSeasons] = useState(true);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [r, p, s] = await Promise.all([listRecipes(db, { activeOnly: true }), listProductions(db, { storeId }), getSuggestedPlan(db, storeId, undefined, { useSeasons })]);
    setRecipes(r);
    setProductions(p);
    setSuggestions(s);
  }, [db, storeId, useSeasons]);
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

  const complete = (p: ProductionView, useExpired: boolean) => run(async () => {
    setExpired(null);
    const input = { productionId: p.id, producedQuantity: Number(produced[p.id] ?? p.plannedQuantity), userId: user?.id, useExpired };
    try {
      await approval.run((granted) => completeProduction(db, { ...input, approval: granted }, permissions));
    } catch (err) {
      if (!(err instanceof ExpiredIngredientsError)) throw err;
      setExpired({ id: p.id, message: err.message });
    }
  });
  const openUndo = (id: number, replan: boolean) => {
    setError(null);
    setReason("");
    setUndo({ id, replan });
  };

  const selected = recipes.find((r) => String(r.id) === recipeId);
  const n = Number(batches);
  const selectedYield = selected?.sizes.find((z) => String(z.outputVariantId) === sizeId)?.yieldQuantity ?? selected?.yieldQuantity ?? 0;
  const season = suggestions[0];
  const planned = productions.filter((p) => p.status === "planned");
  const history = productions.filter((p) => p.status !== "planned");
  const statusBadge = (s: string) => badgeStyle(s === "done" ? "ok" : s === "cancelled" ? "danger" : "info");

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("bakery.production.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("bakery.production.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      {suggestions.length > 0 && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 10, marginBottom: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <strong>{t("bakery.production.suggestTitle")}</strong>
            {suggestions.some((s) => s.suggestedBatches > 0) && (
              <button
                type="button"
                style={secondaryButton}
                onClick={() => storeId !== undefined && void run(async () => {
                  for (const s of suggestions.filter((x) => x.suggestedBatches > 0)) {
                    await planProduction(db, { recipeId: s.recipeId, outputVariantId: s.variantId, storeId, batches: s.suggestedBatches, plannedFor: today(), userId: user?.id }, permissions);
                  }
                })}
              >
                {t("bakery.production.suggestPlanAll")}
              </button>
            )}
          </div>
          <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.production.suggestHint")}</small>
          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input type="checkbox" checked={useSeasons} onChange={(e) => setUseSeasons(e.target.checked)} />
            {t("bakery.production.useSeasons")}
          </label>
          {season && season.seasonEvents.length > 0 && (
            <small>
              <strong>{t("seasons.title", { factor: String(season.seasonFactor).replace(".", ",") })}</strong>{" — "}
              {season.seasonEvents.map((e) => t("seasons.upcoming", { name: t(`seasons.events.${e.key}`), days: e.daysUntil })).join(" · ")}
            </small>
          )}
          {suggestions.map((s) => (
            <div key={s.variantId} style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <strong>{s.name}</strong>
                {s.suggestedBatches > 0 && (
                  <button
                    type="button"
                    style={primaryButtonStyle}
                    onClick={() => storeId !== undefined && void run(() => planProduction(db, { recipeId: s.recipeId, outputVariantId: s.variantId, storeId, batches: s.suggestedBatches, plannedFor: today(), userId: user?.id }, permissions))}
                  >
                    {t("bakery.production.suggestPlan", { batches: s.suggestedBatches })}
                  </button>
                )}
              </div>
              {s.basis === "none" ? (
                <small>{t("bakery.production.suggestNone")}</small>
              ) : (
                <>
                  <small>{t("bakery.production.suggestLine", { expected: s.expectedSales, stock: s.inStock, planned: s.alreadyPlanned, todo: s.toMake })}</small>
                  <small style={{ color: "var(--color-text-muted)" }}>
                    {s.basis === "weekday"
                      ? t("bakery.production.suggestWeekday", { count: s.daysUsed, day: new Intl.DateTimeFormat(i18n.language, { weekday: "long" }).format(new Date()) })
                      : t("bakery.production.suggestAll", { count: s.daysUsed })}
                  </small>
                  {s.suggestedBatches === 0 && <small>{t("bakery.production.suggestEnough")}</small>}
                  {s.unsoldAverage > 0 && (
                    <small style={{ color: "var(--color-text-muted)" }}>
                      {t(s.roundedDown ? "bakery.production.suggestUnsoldDown" : "bakery.production.suggestUnsold", { quantity: Math.round(s.unsoldAverage * 10) / 10 })}
                    </small>
                  )}
                </>
              )}
              {s.shortages.length > 0 && (
                <small role="alert" style={{ color: "var(--color-danger, #b00020)" }}>
                  {t("bakery.production.suggestShort", { lines: s.shortages.map((x) => `${x.name} (${x.needed} / ${x.available})`).join(", ") })}
                </small>
              )}
            </div>
          ))}
        </div>
      )}

      <form
        style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginBottom: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (storeId === undefined) return;
          void run(async () => {
            await planProduction(db, { recipeId: Number(recipeId), outputVariantId: sizeId ? Number(sizeId) : undefined, storeId, batches: n, plannedFor, userId: user?.id }, permissions);
            setRecipeId("");
            setSizeId("");
            setBatches("1");
          });
        }}
      >
        <select style={inputStyle} value={recipeId} onChange={(e) => { setRecipeId(e.target.value); setSizeId(""); }} required aria-label={t("bakery.production.recipe")}>
          <option value="">{t("bakery.production.pickRecipe")}</option>
          {recipes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        {selected && selected.sizes.length > 0 && (
          <select style={inputStyle} value={sizeId} onChange={(e) => setSizeId(e.target.value)} aria-label={t("bakery.production.size")}>
            <option value="">{`${selected.outputName} (${selected.yieldQuantity})`}</option>
            {selected.sizes.map((z) => <option key={z.outputVariantId} value={z.outputVariantId}>{`${z.outputName} (${z.yieldQuantity})`}</option>)}
          </select>
        )}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {/* Libellés visibles : les deux champs sont préremplis, un texte indicatif n'apparaîtrait jamais. */}
          <label style={{ flex: "1 1 120px", display: "flex", flexDirection: "column", gap: 4 }}>
            {t("bakery.production.batches")}
            <input style={{ ...inputStyle, marginTop: 0 }} type="number" min="0" step="any" value={batches} onChange={(e) => setBatches(e.target.value)} required />
          </label>
          <label style={{ flex: "1 1 150px", display: "flex", flexDirection: "column", gap: 4 }}>
            {t("bakery.production.plannedFor")}
            <input style={{ ...inputStyle, marginTop: 0 }} type="date" value={plannedFor} onChange={(e) => setPlannedFor(e.target.value)} />
          </label>
        </div>
        {selected && n > 0 && (
          <small style={{ color: "var(--color-text-muted)" }}>
            {t("bakery.production.willMake", { count: Math.round(selectedYield * n * 1000) / 1000 })} — {t("bakery.production.needs")} :{" "}
            {selected.ingredients.map((i) => `${i.name} ${Math.round(i.quantity * n * 1000) / 1000} ${unitLabel(i.unit)}`).join(" · ")}
          </small>
        )}
        <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.production.autoHint")}</small>
        <div><button type="submit" style={primaryButtonStyle}>{t("bakery.production.plan")}</button></div>
      </form>

      {planned.length === 0 && history.length === 0 && <p>{t("bakery.production.empty")}</p>}

      {planned.map((p) => (
        <div key={p.id} style={{ ...cardStyle, marginTop: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong>{p.recipeName}{p.sizeName ? ` — ${p.sizeName}` : ""} × {p.batches} <span style={badgeStyle("info")}>{t("bakery.production.planned")}</span></strong>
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
            <button type="button" style={primaryButtonStyle} onClick={() => void complete(p, false)}>
              {t("bakery.production.complete")}
            </button>
            <button type="button" style={secondaryButton} onClick={() => void run(() => cancelProduction(db, p.id, user?.id, permissions))}>
              {t("bakery.production.cancel")}
            </button>
          </div>
          {expired?.id === p.id && (
            <div role="alert" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <span style={{ color: "var(--color-danger, #b00020)" }}>{expired.message}</span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" style={secondaryButton} onClick={() => void complete(p, true)}>{t("bakery.production.useExpired")}</button>
                <button type="button" style={secondaryButton} onClick={() => setExpired(null)}>{t("bakery.common.cancel")}</button>
              </div>
            </div>
          )}
        </div>
      ))}

      {history.length > 0 && (
        <>
          <h3 style={{ marginTop: 24 }}>{t("bakery.production.history")}</h3>
          {history.map((p) => (
            <div key={p.id}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
              <span style={{ paddingLeft: p.parentProductionId != null ? 16 : 0 }}>
                {p.parentProductionId != null && "↳ "}
                {p.recipeName}{p.sizeName ? ` — ${p.sizeName}` : ""} × {p.batches} <span style={statusBadge(p.status)}>{t(`bakery.production.${p.status}`)}</span>
                {p.parentProductionId != null && (
                  <small style={{ color: "var(--color-text-muted)" }}> {t("bakery.production.subBatch", { parent: history.find((h) => h.id === p.parentProductionId)?.recipeName ?? "" })}</small>
                )}
              </span>
              <span style={{ color: "var(--color-text-muted)" }}>
                {p.status === "done" && p.producedQuantity != null
                  ? `${t("bakery.production.obtained", { count: p.producedQuantity })} · ${t("bakery.production.cost", { cost: formatMoney(p.ingredientCost ?? 0), unit: formatMoney(p.unitCost ?? 0) })}`
                  : p.plannedFor}
                {p.cancelReason && ` · ${p.cancelReason}`}
              </span>
              {p.status === "done" && undo?.id !== p.id && (
                <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="button" style={secondaryButton} onClick={() => openUndo(p.id, true)}>{t("bakery.production.fixDone")}</button>
                  <button type="button" style={secondaryButton} onClick={() => openUndo(p.id, false)}>{t("bakery.production.cancelDone")}</button>
                </span>
              )}
            </div>
            {undo?.id === p.id && (
              <form
                style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginTop: 8 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    await approval.run((granted) => cancelDoneProduction(db, { productionId: p.id, reason, replan: undo.replan, userId: user?.id, approval: granted }, permissions));
                    setUndo(null);
                  });
                }}
              >
                <small>{t(undo.replan ? "bakery.production.fixHint" : "bakery.production.cancelDoneHint")}</small>
                <input style={{ ...inputStyle, marginTop: 0 }} aria-label={t("bakery.production.cancelReason")} placeholder={t("bakery.production.cancelReason")} value={reason} onChange={(e) => setReason(e.target.value)} required />
                {error && <span role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</span>}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="submit" style={primaryButtonStyle}>{t("bakery.production.confirmCancel")}</button>
                  <button type="button" style={secondaryButton} onClick={() => { setError(null); setUndo(null); }}>{t("bakery.common.close")}</button>
                </div>
              </form>
            )}
            </div>
          ))}
        </>
      )}
    </div>
  );
}

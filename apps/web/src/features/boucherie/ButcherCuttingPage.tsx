import { cancelCutting, cutPiece, ensureLocationsForStore, getPieceYield, getSellableQuantity, listAllVariants, listCuttings, listProducts, setPieceLossPercent, type CutLocation, type CuttingView, type PieceYield } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { unitLabel } from "../../lib/unitLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { errorStyle, okStyle, secondaryButton, variantLabel, type Product, type Variant } from "../supermarche/common";

interface Line {
  variantId: string;
  weight: string;
  days: string;
  to: CutLocation;
}

const emptyLine: Line = { variantId: "", weight: "", days: "", to: "reserve" };
const round3 = (n: number) => Math.round(n * 1000) / 1000;

// Découpe : une pièce pesée devient des morceaux pesés ; le coût suit la valeur de vente, le manque de poids est une perte.
export function ButcherCuttingPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;

  const [variants, setVariants] = useState<Variant[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [history, setHistory] = useState<CuttingView[]>([]);
  const [mode, setMode] = useState<"cutting" | "slaughter">("cutting");
  const [liveWeight, setLiveWeight] = useState("");
  const [source, setSource] = useState("");
  const [from, setFrom] = useState<CutLocation>("reserve");
  const [inputWeight, setInputWeight] = useState("");
  const [note, setNote] = useState("");
  const [lines, setLines] = useState<Line[]>([emptyLine]);
  const [available, setAvailable] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [usual, setUsual] = useState<PieceYield | null>(null);
  const [tolerance, setTolerance] = useState("");
  const [cancelling, setCancelling] = useState<number | null>(null);
  const [reason, setReason] = useState("");

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [v, p, h] = await Promise.all([listAllVariants(db), listProducts(db), listCuttings(db, storeId)]);
    setVariants(v.filter((x) => x.isActive));
    setProducts(p);
    setHistory(h);
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (storeId === undefined || !source) {
      setAvailable(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const locations = await ensureLocationsForStore(db, storeId);
      const stock = await getSellableQuantity(db, Number(source), locations[from]);
      if (!cancelled) setAvailable(round3(stock.sellable));
    })();
    return () => { cancelled = true; };
  }, [db, storeId, source, from, history]);

  const slaughter = mode === "slaughter";

  useEffect(() => {
    if (!source || slaughter) {
      setUsual(null);
      return;
    }
    let cancelled = false;
    void getPieceYield(db, Number(source)).then((y) => {
      if (cancelled) return;
      setUsual(y);
      setTolerance(y.lossPercent == null ? "" : String(y.lossPercent));
    });
    return () => { cancelled = true; };
  }, [db, source, history, slaughter]);

  const unitOf = (v: Variant) => products.find((p) => p.id === v.productId)?.unit;
  const perKg = variants.filter((v) => unitOf(v) === "kg");
  // Un animal s'achète à la tête ou au kg vif.
  const sources = slaughter ? variants.filter((v) => unitOf(v) === "unite" || unitOf(v) === "kg") : perKg;
  const sourceIsHeads = slaughter && sources.some((v) => String(v.id) === source && unitOf(v) === "unite");
  const total = round3(lines.reduce((n, l) => n + (Number(l.weight) || 0), 0));
  const piece = Number(inputWeight) || 0;
  const loss = slaughter ? 0 : round3(piece - total);
  // Poids vif connu : saisi (animal à la tête) ou quantité prise (animal au kg).
  const live = sourceIsHeads ? Number(liveWeight) || 0 : piece;
  const filled = lines.filter((l) => l.variantId && Number(l.weight) > 0);
  const lastOfSource = history.find((c) => c.sourceVariantId === Number(source));

  // Poids habituel en indication seulement : jamais rempli d'avance, le morceau se pèse.
  const expectedWeight = (variantId: string) => {
    const usualOutput = usual?.outputs.find((o) => o.variantId === Number(variantId));
    return usualOutput && piece > 0 ? t("boucherie.cutting.usualWeight", { weight: round3(usualOutput.weightPerUnit * piece) }) : undefined;
  };

  const setLine = (index: number, patch: Partial<Line>) => setLines((all) => all.map((l, i) => (i === index ? { ...l, ...patch } : l)));

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setError(null);
    setInfo(null);
    setSaving(true);
    try {
      await fn();
      setInfo(done);
      await refresh();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const saveTolerance = () =>
    void run(() => setPieceLossPercent(db, Number(source), tolerance.trim() === "" ? null : Number(tolerance), user?.id, permissions), t("boucherie.cutting.toleranceSaved"));

  const cancel = async (cuttingId: number) => {
    const ok = await run(() => approval.run((a) => cancelCutting(db, { cuttingId, reason, userId: user?.id, approval: a }, permissions)), t("boucherie.cutting.cancelled"));
    if (ok) {
      setCancelling(null);
      setReason("");
    }
  };

  const changeMode = (next: "cutting" | "slaughter") => {
    setMode(next);
    reset();
    setError(null);
    setInfo(null);
  };

  const reset = () => {
    setLiveWeight("");
    setSource("");
    setInputWeight("");
    setNote("");
    setLines([emptyLine]);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (storeId === undefined) return;
    setError(null);
    setInfo(null);
    setSaving(true);
    try {
      await approval.run((a) =>
        cutPiece(
          db,
          {
            sourceVariantId: Number(source),
            storeId,
            inputWeight: piece,
            from,
            outputs: filled.map((l) => ({ variantId: Number(l.variantId), weight: Number(l.weight), shelfLifeDays: l.days.trim() === "" ? null : Number(l.days), to: l.to })),
            slaughter: slaughter ? { liveWeight: sourceIsHeads && liveWeight.trim() !== "" ? Number(liveWeight) : null } : undefined,
            note,
            userId: user?.id,
            approval: a,
          },
          permissions,
        ),
      );
      reset();
      setInfo(t(slaughter ? "boucherie.slaughter.done" : "boucherie.cutting.done"));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("boucherie.cutting.title")}</h2>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "8px 0" }} role="group" aria-label={t("boucherie.slaughter.mode")}>
        <button type="button" aria-pressed={!slaughter} style={slaughter ? secondaryButton : primaryButtonStyle} onClick={() => changeMode("cutting")}>{t("boucherie.cutting.title")}</button>
        <button type="button" aria-pressed={slaughter} style={slaughter ? primaryButtonStyle : secondaryButton} onClick={() => changeMode("slaughter")}>{t("boucherie.slaughter.title")}</button>
      </div>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t(slaughter ? "boucherie.slaughter.hint" : "boucherie.cutting.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}
      {products.length > 0 && perKg.length === 0 && <p>{t("boucherie.cutting.noKg")}</p>}

      <form onSubmit={save} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
          <label style={{ flex: "2 1 200px" }}>
            {t(slaughter ? "boucherie.slaughter.animal" : "boucherie.cutting.source")}
            <select style={inputStyle} value={source} onChange={(e) => setSource(e.target.value)} required>
              <option value="">{t(slaughter ? "boucherie.slaughter.pickAnimal" : "boucherie.cutting.pickSource")}</option>
              {sources.map((v) => <option key={v.id} value={v.id}>{variantLabel(v, products)}</option>)}
            </select>
          </label>
          <label style={{ flex: "1 1 120px" }}>
            {t("boucherie.cutting.from")}
            <select style={inputStyle} value={from} onChange={(e) => setFrom(e.target.value === "surface_vente" ? "surface_vente" : "reserve")}>
              <option value="reserve">{t("boucherie.cutting.reserve")}</option>
              <option value="surface_vente">{t("boucherie.cutting.surface")}</option>
            </select>
          </label>
          <label style={{ flex: "1 1 120px" }}>
            {t(!slaughter ? "boucherie.cutting.inputWeight" : sourceIsHeads ? "boucherie.slaughter.heads" : "boucherie.slaughter.liveWeight")}
            <input style={inputStyle} type="number" min="0" step={sourceIsHeads ? "1" : "any"} inputMode="decimal" value={inputWeight} onChange={(e) => setInputWeight(e.target.value)} required />
          </label>
          {sourceIsHeads && (
            <label style={{ flex: "1 1 120px" }}>
              {t("boucherie.slaughter.liveWeightOptional")}
              <input style={inputStyle} type="number" min="0" step="any" inputMode="decimal" value={liveWeight} onChange={(e) => setLiveWeight(e.target.value)} />
            </label>
          )}
        </div>
        {available !== null && <small style={{ color: "var(--color-text-muted)" }}>{t(sourceIsHeads ? "boucherie.slaughter.availableHeads" : "boucherie.cutting.available", { quantity: available })}</small>}
        {usual && (
          <small style={{ color: "var(--color-text-muted)" }}>
            {usual.averageLossPercent == null
              ? t("boucherie.cutting.usualNone", { percent: usual.toleratedPercent })
              : t("boucherie.cutting.usual", { loss: usual.averageLossPercent, yield: Math.round((100 - usual.averageLossPercent) * 10) / 10, count: usual.count, percent: usual.toleratedPercent })}
          </small>
        )}
        {usual && permissions.manage_settings && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ flex: "1 1 180px" }}>
              {t("boucherie.cutting.tolerance")}
              <input style={inputStyle} type="number" min="0" max="100" step="any" inputMode="decimal" value={tolerance} onChange={(e) => setTolerance(e.target.value)} placeholder={t("boucherie.cutting.toleranceGeneral")} />
            </label>
            <button type="button" style={secondaryButton} disabled={saving} onClick={saveTolerance}>{t("boucherie.cutting.toleranceSave")}</button>
          </div>
        )}

        {lines.map((line, i) => (
          <div key={i} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <select style={{ ...inputStyle, flex: "2 1 200px", marginTop: 0 }} aria-label={t("boucherie.cutting.piece")} value={line.variantId} onChange={(e) => {
              const variantId = e.target.value;
              // La durée de vente de la dernière fois est proposée d'office.
              const previous = history.flatMap((c) => c.outputs).find((o) => o.variantId === Number(variantId));
              setLine(i, { variantId, days: previous?.shelfLifeDays != null ? String(previous.shelfLifeDays) : line.days });
            }}>
              <option value="">{t("boucherie.cutting.pickPiece")}</option>
              {perKg.filter((v) => String(v.id) !== source).map((v) => <option key={v.id} value={v.id}>{variantLabel(v, products)}</option>)}
            </select>
            <input style={{ ...inputStyle, flex: "1 1 100px", marginTop: 0 }} type="number" min="0" step="any" inputMode="decimal" aria-label={t("boucherie.cutting.weight")} placeholder={expectedWeight(line.variantId) ?? t("boucherie.cutting.weight")} value={line.weight} onChange={(e) => setLine(i, { weight: e.target.value })} />
            <input style={{ ...inputStyle, flex: "1 1 100px", marginTop: 0 }} type="number" min="0" max="365" step="1" aria-label={t("boucherie.cutting.days")} placeholder={t("boucherie.cutting.days")} value={line.days} onChange={(e) => setLine(i, { days: e.target.value })} />
            {slaughter && (
              <select style={{ ...inputStyle, flex: "1 1 120px", marginTop: 0 }} aria-label={t("boucherie.slaughter.to")} value={line.to} onChange={(e) => setLine(i, { to: e.target.value === "surface_vente" ? "surface_vente" : "reserve" })}>
                <option value="reserve">{t("boucherie.cutting.reserve")}</option>
                <option value="surface_vente">{t("boucherie.cutting.surface")}</option>
              </select>
            )}
            <button type="button" style={secondaryButton} disabled={lines.length === 1} onClick={() => setLines((all) => all.filter((_, j) => j !== i))}>{t("boucherie.cutting.removeLine")}</button>
          </div>
        ))}

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" style={secondaryButton} onClick={() => setLines((all) => [...all, emptyLine])}>{t("boucherie.cutting.addLine")}</button>
          {lastOfSource && (
            <button type="button" style={secondaryButton} onClick={() => setLines(lastOfSource.outputs.map((o) => ({ variantId: String(o.variantId), weight: "", days: o.shelfLifeDays != null ? String(o.shelfLifeDays) : "", to: "reserve" })))}>
              {t("boucherie.cutting.reuse")}
            </button>
          )}
        </div>

        {slaughter && live > 0 && total > 0 && total <= live && <strong>{t("boucherie.slaughter.yield", { percent: Math.round((total / live) * 1000) / 10 })}</strong>}
        {slaughter && live > 0 && total > live && <strong style={errorStyle}>{t("boucherie.cutting.over", { weight: round3(total - live) })}</strong>}
        {!slaughter && piece > 0 && loss >= 0 && <strong>{t("boucherie.cutting.loss", { weight: loss, percent: Math.round((loss / piece) * 1000) / 10 })}</strong>}
        {usual && piece > 0 && loss >= 0 && (loss / piece) * 100 > usual.toleratedPercent + 1e-9 && (
          <strong style={errorStyle}>{t("boucherie.cutting.overTolerance", { percent: usual.toleratedPercent })}</strong>
        )}
        {piece > 0 && loss < 0 && <strong style={errorStyle}>{t("boucherie.cutting.over", { weight: -loss })}</strong>}
        <input style={{ ...inputStyle, marginTop: 0 }} placeholder={t("boucherie.cutting.note")} aria-label={t("boucherie.cutting.note")} value={note} onChange={(e) => setNote(e.target.value)} />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="submit" style={primaryButtonStyle} disabled={saving || !source || !(piece > 0) || filled.length === 0 || loss < 0 || (slaughter && live > 0 && total > live)}>{t(slaughter ? "boucherie.slaughter.save" : "boucherie.cutting.save")}</button>
          <button type="button" style={secondaryButton} onClick={reset}>{t("boucherie.cutting.clear")}</button>
        </div>
      </form>

      <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
        <strong>{t("boucherie.cutting.history")}</strong>
        {history.length === 0 ? (
          <p>{t("boucherie.cutting.empty")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("boucherie.cutting.date")}</th>
                <th style={thStyle}>{t("boucherie.cutting.source")}</th>
                <th style={thStyle}>{t("boucherie.cutting.pieces")}</th>
                <th style={thStyle}>{t("boucherie.cutting.cost")}</th>
                <th style={thStyle}>{t("boucherie.cutting.lossCost")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {history.map((c) => (
                <tr key={c.id}>
                  <td style={tdStyle}>{formatDateTime(c.createdAt)}</td>
                  <td style={tdStyle}>
                    {c.sourceName} — {c.inputWeight} {unitLabel(c.sourceUnit)}
                    {c.kind === "slaughter" && (
                      <div><small>{t("boucherie.slaughter.badge")}{c.sourceUnit !== "kg" && c.liveWeight ? ` · ${c.liveWeight} kg` : ""}</small></div>
                    )}
                  </td>
                  <td style={tdStyle}>{c.outputs.map((o) => <div key={o.variantId}>{o.name} : {o.weight} kg × {formatMoney(o.unitCost)}</div>)}</td>
                  <td style={tdStyle}>{formatMoney(c.inputCost)}</td>
                  <td style={tdStyle}>{c.kind === "slaughter" ? "—" : `${c.lossWeight} kg · ${formatMoney(c.lossCost)}`}</td>
                  <td style={tdStyle}>
                    {c.cancelledAt ? (
                      <small>{t("boucherie.cutting.cancelledBadge", { date: formatDateTime(c.cancelledAt), reason: c.cancelReason ?? "" })}</small>
                    ) : cancelling === c.id ? (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <input style={{ ...inputStyle, width: 180, marginTop: 0 }} aria-label={t("boucherie.cutting.reason")} placeholder={t("boucherie.cutting.reason")} value={reason} onChange={(e) => setReason(e.target.value)} />
                        <button type="button" style={primaryButtonStyle} disabled={saving || !reason.trim()} onClick={() => void cancel(c.id)}>{t("boucherie.cutting.confirmCancel")}</button>
                        <button type="button" style={secondaryButton} onClick={() => setCancelling(null)}>{t("boucherie.cutting.back")}</button>
                      </div>
                    ) : (
                      <button type="button" style={secondaryButton} onClick={() => { setCancelling(c.id); setReason(""); }}>{t("boucherie.cutting.cancel")}</button>
                    )}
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

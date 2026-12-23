import {
  attachExpense,
  cancelOperation,
  closeFlock,
  createFlock,
  listAllVariants,
  listAttachedExpenseIds,
  listExpenses,
  listFlockOperations,
  listFlocks,
  listProducts,
  recordEggs,
  recordFlockInput,
  recordMortality,
  todayISO,
  transferBirds,
  type FlockKind,
  type FlockView,
  type OperationView,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { errorStyle, okStyle, secondaryButton, variantLabel, type Product, type Variant } from "../supermarche/common";

type Action = "feed" | "care" | "mortality" | "eggs" | "birds" | "expense";
type Expense = Awaited<ReturnType<typeof listExpenses>>[number];

const round = (n: number) => Math.round(n * 1000) / 1000;
const muted = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const field = { flex: "1 1 160px" } as const;

const emptyFlock = { name: "", kind: "broiler" as FlockKind, breed: "", building: "", arrivalDate: "", count: "", chick: "", egg: "", eggsPerUnit: "1", shelfDays: "21", bird: "" };
const emptyEntry = { variantId: "", quantity: "", heads: "", eggs: "", broken: "", expenseId: "", note: "" };

export function FlocksPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;

  const [flocks, setFlocks] = useState<FlockView[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [operations, setOperations] = useState<OperationView[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [attached, setAttached] = useState<number[]>([]);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(emptyFlock);
  const [action, setAction] = useState<Action>("feed");
  const [entry, setEntry] = useState(emptyEntry);
  const [day, setDay] = useState(todayISO());
  const [cancelling, setCancelling] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [f, v, p, o, x, a] = await Promise.all([
      listFlocks(db, storeId),
      listAllVariants(db),
      listProducts(db),
      selected === null ? Promise.resolve([]) : listFlockOperations(db, selected),
      permissions.manage_expenses && selected !== null ? listExpenses(db, { storeId }) : Promise.resolve([]),
      listAttachedExpenseIds(db),
    ]);
    setFlocks(f);
    setVariants(v.filter((item) => item.isActive));
    setProducts(p);
    setOperations(o);
    setExpenses(x);
    setAttached(a);
  }, [db, storeId, selected, permissions.manage_expenses]);
  useEffect(() => { void refresh(); }, [refresh]);

  const flock = flocks.find((f) => f.id === selected) ?? null;

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setError(null);
    setInfo(null);
    setSaving(true);
    try {
      await fn();
      await refresh();
      setInfo(done);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const open = (id: number | null) => {
    setSelected(id);
    setAction("feed");
    setEntry(emptyEntry);
    setDay(todayISO());
    setCancelling(null);
    setClosing(false);
    setError(null);
    setInfo(null);
  };

  const variantSelect = (label: string, value: string, onChange: (value: string) => void, required = false) => (
    <label style={field}>
      {label}
      <select style={inputStyle} value={value} onChange={(e) => onChange(e.target.value)} required={required}>
        <option value="">{t("volaille.pickProduct")}</option>
        {variants.map((v) => <option key={v.id} value={v.id}>{variantLabel(v, products)}</option>)}
      </select>
    </label>
  );

  const numberField = (label: string, value: string, onChange: (value: string) => void, step = "1", required = true) => (
    <label style={field}>
      {label}
      <input style={inputStyle} type="number" min="0" step={step} inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} required={required} />
    </label>
  );

  const saveFlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (storeId === undefined) return;
    const ok = await run(
      () =>
        createFlock(
          db,
          {
            storeId,
            name: form.name,
            kind: form.kind,
            breed: form.breed,
            building: form.building,
            arrivalDate: form.arrivalDate || todayISO(),
            initialCount: Number(form.count),
            chickVariantId: form.chick ? Number(form.chick) : null,
            eggVariantId: form.kind === "layer" && form.egg ? Number(form.egg) : null,
            eggsPerUnit: Number(form.eggsPerUnit),
            eggShelfDays: form.kind === "layer" ? Number(form.shelfDays || 0) : null,
            birdVariantId: form.bird ? Number(form.bird) : null,
            userId: user?.id,
          },
          permissions,
        ),
      t("volaille.created"),
    );
    if (ok) {
      setCreating(false);
      setForm(emptyFlock);
    }
  };

  const saveEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!flock) return;
    const common = { flockId: flock.id, day, note: entry.note, userId: user?.id };
    const ok = await run(() => {
      if (action === "feed" || action === "care") return recordFlockInput(db, { ...common, type: action, variantId: Number(entry.variantId), quantity: Number(entry.quantity) }, permissions);
      if (action === "mortality") return recordMortality(db, { ...common, heads: Number(entry.heads) }, permissions);
      if (action === "eggs") return recordEggs(db, { ...common, eggs: Number(entry.eggs), broken: Number(entry.broken || 0) }, permissions);
      if (action === "birds") return transferBirds(db, { ...common, heads: Number(entry.heads), quantity: Number(entry.quantity) }, permissions);
      return attachExpense(db, { flockId: flock.id, expenseId: Number(entry.expenseId), userId: user?.id }, permissions);
    }, t("volaille.saved"));
    // Le produit d'aliment reste choisi pour la saisie suivante.
    if (ok) setEntry({ ...emptyEntry, variantId: entry.variantId });
  };

  const describe = (o: OperationView) => {
    if (o.type === "mortality") return t("volaille.lines.mortality", { heads: o.heads });
    if (o.type === "eggs") return t("volaille.lines.eggs", { eggs: o.eggs, broken: o.broken });
    if (o.type === "birds") return t("volaille.lines.birds", { heads: o.heads, quantity: round(o.quantity), product: o.productName ?? "" });
    if (o.type === "expense") return o.expenseDeleted ? t("volaille.expenseDeleted") : (o.note ?? "");
    return `${o.productName ?? ""} × ${round(o.quantity)}`;
  };

  const header = (
    <>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}
    </>
  );

  if (flock) {
    const i = flock.indicators;
    const r = flock.result;
    const actions: Action[] = ["feed", "care", "mortality", ...(flock.kind === "layer" ? (["eggs"] as const) : []), "birds", ...(permissions.manage_expenses ? (["expense"] as const) : [])];
    const money = (n: number | null) => (n === null ? "—" : formatMoney(n));
    const tiles: Array<[string, string]> = [
      [t("volaille.indicators.headcount"), `${i.headcount} / ${flock.initialCount}`],
      [t("volaille.indicators.mortality"), `${i.mortalityPercent} % (${i.dead})`],
      [t("volaille.indicators.age"), t("volaille.days", { count: flock.ageDays })],
      [t("volaille.indicators.feed"), `${round(i.feedQuantity)} · ${formatMoney(i.feedCost)}`],
      [t("volaille.indicators.capital"), formatMoney(i.capital)],
      [t("volaille.indicators.costPerHead"), money(i.costPerHead)],
      ...(flock.kind === "layer"
        ? ([
            [t("volaille.indicators.eggs"), `${i.goodEggs} (+ ${i.brokenEggs} ${t("volaille.indicators.broken")})`],
            [t("volaille.indicators.layingRate"), i.layingRatePercent === null ? "—" : `${i.layingRatePercent} %`],
            [t("volaille.indicators.costPerEgg"), money(i.costPerEgg)],
          ] as Array<[string, string]>)
        : []),
      [t("volaille.indicators.costPerSoldHead"), money(i.costPerSoldHead)],
      [t("volaille.indicators.fullCost"), formatMoney(i.fullCost)],
      [t("volaille.indicators.revenue"), formatMoney(r.revenue)],
      [t("volaille.indicators.soldMargin"), formatMoney(r.revenue - r.soldCost)],
      [t("volaille.indicators.unsold"), formatMoney(r.unsoldCost)],
      [t("volaille.indicators.result"), formatMoney(r.revenue - i.fullCost)],
    ];
    const linked = new Set(attached);

    return (
      <div style={pageStyle}>
        <button type="button" style={{ ...secondaryButton, alignSelf: "flex-start" }} onClick={() => open(null)}>{t("volaille.back")}</button>
        <h2 style={{ margin: 0 }}>{flock.name}</h2>
        <p style={muted}>
          {[t(`volaille.kind.${flock.kind}`), flock.breed, flock.building, t("volaille.arrivedOn", { date: flock.arrivalDate })].filter(Boolean).join(" · ")}
          {flock.closedAt && ` · ${t("volaille.closedOn", { date: flock.closedAt.slice(0, 10), cost: formatMoney(flock.writtenOffCost) })}`}
        </p>
        {header}
        <p style={muted}>{t("volaille.resultHint")}</p>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: 8 }}>
          {tiles.map(([label, value]) => (
            <div key={label} style={cardStyle}>
              <div style={muted}>{label}</div>
              <strong>{value}</strong>
            </div>
          ))}
        </div>

        {!flock.closedAt && (
          <form onSubmit={saveEntry} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 10, marginTop: 12 }}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {actions.map((a) => (
                <button key={a} type="button" aria-pressed={action === a} style={action === a ? primaryButtonStyle : secondaryButton} onClick={() => { setAction(a); setEntry(emptyEntry); }}>
                  {t(`volaille.actions.${a}`)}
                </button>
              ))}
            </div>
            <p style={muted}>{t(`volaille.hints.${action}`)}</p>
            <div style={row}>
              {(action === "feed" || action === "care") && variantSelect(t("volaille.product"), entry.variantId, (variantId) => setEntry({ ...entry, variantId }), true)}
              {(action === "feed" || action === "care") && numberField(t("volaille.quantity"), entry.quantity, (quantity) => setEntry({ ...entry, quantity }), "any")}
              {(action === "mortality" || action === "birds") && numberField(t("volaille.heads"), entry.heads, (heads) => setEntry({ ...entry, heads }))}
              {action === "birds" && numberField(t("volaille.stockQuantity"), entry.quantity, (quantity) => setEntry({ ...entry, quantity }), "any")}
              {action === "eggs" && numberField(t("volaille.eggs"), entry.eggs, (eggs) => setEntry({ ...entry, eggs }))}
              {action === "eggs" && numberField(t("volaille.broken"), entry.broken, (broken) => setEntry({ ...entry, broken }), "1", false)}
              {action === "expense" && (
                <label style={field}>
                  {t("volaille.actions.expense")}
                  <select style={inputStyle} value={entry.expenseId} onChange={(e) => setEntry({ ...entry, expenseId: e.target.value })} required>
                    <option value="">{t("volaille.pickExpense")}</option>
                    {expenses.filter((x) => !linked.has(x.id)).map((x) => <option key={x.id} value={x.id}>{`${x.expenseDate.slice(0, 10)} · ${x.category} · ${formatMoney(x.amount)}`}</option>)}
                  </select>
                </label>
              )}
              {action !== "expense" && (
                <label style={field}>
                  {t("volaille.day")}
                  <input style={inputStyle} type="date" min={flock.arrivalDate} max={todayISO()} value={day} onChange={(e) => setDay(e.target.value)} required />
                </label>
              )}
              {action !== "expense" && (
                <label style={field}>
                  {t(action === "mortality" ? "volaille.cause" : "volaille.note")}
                  <input style={inputStyle} value={entry.note} onChange={(e) => setEntry({ ...entry, note: e.target.value })} />
                </label>
              )}
            </div>
            <div style={row}>
              <button type="submit" style={primaryButtonStyle} disabled={saving}>{t("volaille.save")}</button>
              {i.headcount === 0 && !closing && <button type="button" style={secondaryButton} onClick={() => setClosing(true)}>{t("volaille.close")}</button>}
            </div>
            {closing && (
              <div style={row}>
                <span>{t("volaille.closeConfirm", { cost: formatMoney(i.capital) })}</span>
                <button type="button" style={primaryButtonStyle} disabled={saving} onClick={() => void run(() => closeFlock(db, { flockId: flock.id, userId: user?.id }, permissions), t("volaille.closed")).then(() => setClosing(false))}>{t("volaille.confirmClose")}</button>
                <button type="button" style={secondaryButton} onClick={() => setClosing(false)}>{t("volaille.cancelAction")}</button>
              </div>
            )}
          </form>
        )}

        <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
          <strong>{t("volaille.history")}</strong>
          {operations.length === 0 ? (
            <p>{t("volaille.noEntry")}</p>
          ) : (
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("volaille.day")}</th>
                  <th style={thStyle}>{t("volaille.entry")}</th>
                  <th style={thStyle}>{t("volaille.cost")}</th>
                  <th style={thStyle} />
                </tr>
              </thead>
              <tbody>
                {operations.map((o) => (
                  <tr key={o.id} style={o.cancelledAt ? { opacity: 0.55 } : undefined}>
                    <td style={tdStyle}>{o.day}</td>
                    <td style={tdStyle}>
                      <strong>{t(`volaille.actions.${o.type}`)}</strong>
                      <div>{describe(o)}</div>
                      {o.note && o.type !== "expense" && <small style={muted}>{o.note}</small>}
                    </td>
                    <td style={tdStyle}>{o.type === "mortality" ? "—" : formatMoney(o.cost)}</td>
                    <td style={tdStyle}>
                      {o.cancelledAt ? (
                        <small>{t("volaille.cancelledBadge", { reason: o.cancelReason ?? "" })}</small>
                      ) : flock.closedAt || o.type === "chicks" ? null : cancelling === o.id ? (
                        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                          <input style={{ ...inputStyle, width: 160, marginTop: 0 }} aria-label={t("volaille.reason")} placeholder={t("volaille.reason")} value={reason} onChange={(e) => setReason(e.target.value)} />
                          <button type="button" style={primaryButtonStyle} disabled={saving || !reason.trim()} onClick={() => void run(() => cancelOperation(db, { operationId: o.id, reason, userId: user?.id }, permissions), t("volaille.cancelled")).then((ok) => ok && setCancelling(null))}>{t("volaille.confirmCancel")}</button>
                          <button type="button" style={secondaryButton} onClick={() => setCancelling(null)}>{t("volaille.back2")}</button>
                        </div>
                      ) : (
                        <button type="button" style={secondaryButton} onClick={() => { setCancelling(o.id); setReason(""); }}>{t("volaille.cancelEntry")}</button>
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

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("volaille.title")}</h2>
      <p style={muted}>{t("volaille.hint")}</p>
      {header}
      {!creating && <button type="button" style={{ ...primaryButtonStyle, alignSelf: "flex-start" }} onClick={() => { setCreating(true); setInfo(null); }}>{t("volaille.newFlock")}</button>}
      {creating && (
        <form onSubmit={saveFlock} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 10 }}>
          <strong>{t("volaille.newFlock")}</strong>
          <div style={row}>
            <label style={field}>
              {t("volaille.name")}
              <input style={inputStyle} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
            </label>
            <label style={field}>
              {t("volaille.kindLabel")}
              <select style={inputStyle} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value === "layer" ? "layer" : "broiler" })}>
                <option value="broiler">{t("volaille.kind.broiler")}</option>
                <option value="layer">{t("volaille.kind.layer")}</option>
              </select>
            </label>
            <label style={field}>
              {t("volaille.breed")}
              <input style={inputStyle} value={form.breed} onChange={(e) => setForm({ ...form, breed: e.target.value })} />
            </label>
            <label style={field}>
              {t("volaille.building")}
              <input style={inputStyle} value={form.building} onChange={(e) => setForm({ ...form, building: e.target.value })} />
            </label>
          </div>
          <div style={row}>
            <label style={field}>
              {t("volaille.arrivalDate")}
              <input style={inputStyle} type="date" max={todayISO()} value={form.arrivalDate || todayISO()} onChange={(e) => setForm({ ...form, arrivalDate: e.target.value })} required />
            </label>
            {numberField(t("volaille.initialCount"), form.count, (count) => setForm({ ...form, count }))}
            {variantSelect(t("volaille.chickProduct"), form.chick, (chick) => setForm({ ...form, chick }))}
          </div>
          <p style={muted}>{t("volaille.chickHint")}</p>
          <div style={row}>
            {form.kind === "layer" && variantSelect(t("volaille.eggProduct"), form.egg, (egg) => setForm({ ...form, egg }), true)}
            {form.kind === "layer" && numberField(t("volaille.eggsPerUnit"), form.eggsPerUnit, (eggsPerUnit) => setForm({ ...form, eggsPerUnit }))}
            {form.kind === "layer" && numberField(t("volaille.eggShelfDays"), form.shelfDays, (shelfDays) => setForm({ ...form, shelfDays }), "1", false)}
            {variantSelect(t("volaille.birdProduct"), form.bird, (bird) => setForm({ ...form, bird }), form.kind === "broiler")}
          </div>
          {form.kind === "layer" && <p style={muted}>{t("volaille.eggHint")}</p>}
          <div style={row}>
            <button type="submit" style={primaryButtonStyle} disabled={saving}>{t("volaille.createFlock")}</button>
            <button type="button" style={secondaryButton} onClick={() => setCreating(false)}>{t("volaille.cancelAction")}</button>
          </div>
        </form>
      )}

      {flocks.length === 0 && !creating && <p>{t("volaille.empty")}</p>}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(240px, 1fr))", gap: 8, marginTop: 12 }}>
        {flocks.map((f) => (
          <button key={f.id} type="button" onClick={() => open(f.id)} style={{ ...cardStyle, textAlign: "left", cursor: "pointer", color: "inherit", opacity: f.closedAt ? 0.6 : 1 }}>
            <strong>{f.name}</strong>
            <div style={muted}>{t(`volaille.kind.${f.kind}`)} · {t("volaille.days", { count: f.ageDays })}{f.closedAt ? ` · ${t("volaille.closedBadge")}` : ""}</div>
            <div>{t("volaille.card", { headcount: f.indicators.headcount, mortality: f.indicators.mortalityPercent })}</div>
            <div style={muted}>{t("volaille.indicators.capital")} : {formatMoney(f.indicators.capital)}</div>
            <div style={muted}>{t("volaille.indicators.result")} : {formatMoney(f.result.revenue - f.indicators.fullCost)}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

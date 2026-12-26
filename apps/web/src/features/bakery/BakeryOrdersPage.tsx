import {
  addBakeryOrderDeposit,
  cancelBakeryOrder,
  completeBakeryOrder,
  createBakeryOrder,
  getSettings,
  hasPermission,
  isRelayDevice,
  listAllVariants,
  listBakeryOrderIngredients,
  listBakeryOrders,
  listCustomers,
  listProducts,
  listRecipes,
  pickupUrgency,
  todayISO,
  updateBakeryOrder,
  type BakeryOrder,
  type BakeryOrderIngredient,
  type BakeryOrderList,
  type BakeryPaymentMethod,
  type RecipeView,
} from "@gestion-boutique/core";
import { buildBakeryOrderTicket, buildBakeryOrderTicketPdf, type BakeryOrderTicketData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { unitLabel } from "../../lib/unitLabel";
import { variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const METHODS: BakeryPaymentMethod[] = ["cash", "card", "mobile_money"];
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;

type Panel =
  | { kind: "create" }
  | { kind: "edit" | "deliver" | "cancel" | "deposit"; order: BakeryOrder }
  | { kind: "created"; order: BakeryOrder }
  | null;

const emptyForm = () => ({ customerId: "", customerName: "", phone: "", description: "", pickupDate: todayISO(), pickupTime: "12:00", price: "", deposit: "0", method: "cash" as BakeryPaymentMethod, lines: [] as { variantId: string; quantity: string }[] });

export function BakeryOrdersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const printer = usePrinter();
  const [list, setList] = useState<BakeryOrderList>({ pending: [], closed: [] });
  const [customers, setCustomers] = useState<{ id: number; fullName: string }[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [form, setForm] = useState(emptyForm);
  const [method, setMethod] = useState<BakeryPaymentMethod>("cash");
  // Aucun choix d'acompte n'est coché d'avance : l'annulation doit dire explicitement ce que devient l'argent.
  const [outcome, setOutcome] = useState<"refund" | "keep" | "">("");
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [amount, setAmount] = useState("");
  const [ingredients, setIngredients] = useState<Map<number, BakeryOrderIngredient[]>>(new Map());
  const [recipes, setRecipes] = useState<RecipeView[]>([]);
  const [articles, setArticles] = useState<{ id: number; label: string; unit: string }[]>([]);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canRefund = hasPermission(permissions, "manage_refunds");

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [orders, rows, s, r, products, variants] = await Promise.all([listBakeryOrders(db, storeId), listCustomers(db), getSettings(db), listRecipes(db, { activeOnly: true }), listProducts(db), listAllVariants(db)]);
    setIngredients(await listBakeryOrderIngredients(db, orders.pending.map((o) => o.id)));
    setRecipes(r);
    const productById = new Map(products.filter((x) => x.isActive).map((x) => [x.id, x] as const));
    setArticles(variants.filter((v) => v.isActive && productById.has(v.productId)).map((v) => ({ id: v.id, label: variantDisplayName(v, productById.get(v.productId)!.name), unit: productById.get(v.productId)!.unit })));
    setList(orders);
    setCustomers(rows);
    setSettings(s);
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const open = (next: Panel) => {
    setError(null);
    setOutcome("");
    setMethod("cash");
    setReason("");
    setAmount("");
    if (next?.kind === "create") setForm(emptyForm());
    if (next?.kind === "edit") {
      const o = next.order;
      setForm({ ...emptyForm(), description: o.description, pickupDate: o.pickupDate, pickupTime: o.pickupTime, price: String(o.price), deposit: String(o.deposit), lines: (ingredients.get(o.id) ?? []).map((i) => ({ variantId: String(i.variantId), quantity: String(i.quantity) })) });
    }
    setPanel(next);
  };

  const run = async (fn: () => Promise<Panel | void>) => {
    setError(null);
    setBusy(true);
    try {
      const next = await fn();
      await refresh();
      setPanel(next ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const ticketData = (o: BakeryOrder): BakeryOrderTicketData => ({
    businessName: settings?.businessName ?? undefined,
    businessAddress: settings?.address ?? undefined,
    businessPhone: settings?.phone ?? undefined,
    columns: settings?.receiptColumns,
    orderNumber: o.number,
    date: formatDateTime(o.createdAt),
    customerName: o.customerName,
    customerPhone: o.customerPhone ?? undefined,
    description: o.description,
    pickupDate: o.pickupDate,
    pickupTime: o.pickupTime,
    price: o.price,
    deposit: o.deposit,
  });

  const ticketButtons = (o: BakeryOrder) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButton} onClick={() => void printer.print(buildBakeryOrderTicket(ticketData(o))).catch((err) => setError(String(err.message ?? err)))}>
          {t("bakery.orders.ticketPrint")}
        </button>
      )}
      <button type="button" style={secondaryButton} onClick={() => void saveGeneratedFile(buildBakeryOrderTicketPdf(ticketData(o)), `commande-${o.number}.pdf`)}>
        {t("bakery.orders.ticketPdf")}
      </button>
    </>
  );

  const methodSelect = (value: BakeryPaymentMethod, onChange: (m: BakeryPaymentMethod) => void) => (
    <select style={{ ...inputStyle, width: "auto", marginTop: 0 }} aria-label={t("bakery.orders.method")} value={value} onChange={(e) => onChange(e.target.value as BakeryPaymentMethod)}>
      {METHODS.map((m) => <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>)}
    </select>
  );

  const set = (patch: Partial<ReturnType<typeof emptyForm>>) => setForm((f) => ({ ...f, ...patch }));
  const field = (label: string, control: React.ReactNode, basis = "1 1 150px") => (
    <label style={{ flex: basis, display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>{label}{control}</label>
  );

  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>;

  // Ce que le gâteau consomme : sorti du stock à la remise, et compté dans la marge.
  const setLine = (index: number, patch: { variantId?: string; quantity?: string }) => set({ lines: form.lines.map((l, i) => (i === index ? { ...l, ...patch } : l)) });
  const ingredientsField = (
    <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
      <legend>{t("bakery.orders.ingredients")}</legend>
      <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.orders.ingredientsHint")}</small>
      {recipes.length > 0 && (
        <select
          style={{ ...inputStyle, marginTop: 0 }}
          aria-label={t("bakery.orders.fromRecipe")}
          value=""
          onChange={(e) => {
            const recipe = recipes.find((r) => String(r.id) === e.target.value);
            if (recipe) set({ lines: recipe.ingredients.map((i) => ({ variantId: String(i.ingredientVariantId), quantity: String(i.quantity) })) });
          }}
        >
          <option value="">{t("bakery.orders.fromRecipe")}</option>
          {recipes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      )}
      {form.lines.map((line, index) => (
        <div key={index} style={rowStyle}>
          <select style={{ ...inputStyle, marginTop: 0, flex: "2 1 160px", width: "auto" }} aria-label={t("bakery.recipes.pickIngredient")} value={line.variantId} onChange={(e) => setLine(index, { variantId: e.target.value })} required>
            <option value="">{t("bakery.recipes.pickIngredient")}</option>
            {articles.map((a) => <option key={a.id} value={a.id}>{`${a.label} (${unitLabel(a.unit)})`}</option>)}
          </select>
          <input style={{ ...inputStyle, marginTop: 0, flex: "1 1 80px", width: "auto" }} type="number" min="0" step="any" aria-label={t("bakery.recipes.qty")} placeholder={t("bakery.recipes.qty")} value={line.quantity} onChange={(e) => setLine(index, { quantity: e.target.value })} required />
          <button type="button" style={secondaryButton} onClick={() => set({ lines: form.lines.filter((_, i) => i !== index) })}>{t("bakery.recipes.remove")}</button>
        </div>
      ))}
      <div><button type="button" style={secondaryButton} onClick={() => set({ lines: [...form.lines, { variantId: "", quantity: "" }] })}>{t("bakery.recipes.addIngredient")}</button></div>
    </fieldset>
  );

  const orderForm = (editing: BakeryOrder | null) => (
    <form
      style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (storeId === undefined || !user) return;
        void run(async () => {
          const common = { description: form.description, pickupDate: form.pickupDate, pickupTime: form.pickupTime, price: Number(form.price), userId: user.id, ingredients: form.lines.map((l) => ({ variantId: Number(l.variantId), quantity: Number(l.quantity) })) };
          if (editing) {
            await approval.run((granted) => updateBakeryOrder(db, { ...common, orderId: editing.id, approval: granted }, permissions));
            return;
          }
          const order = await createBakeryOrder(
            db,
            {
              ...common,
              storeId,
              customerId: form.customerId ? Number(form.customerId) : undefined,
              customerName: form.customerId ? undefined : form.customerName,
              customerPhone: form.phone,
              deposit: Number(form.deposit || 0),
              depositMethod: form.method,
            },
            permissions,
          );
          return { kind: "created", order };
        });
      }}
    >
      <strong>{editing ? `${editing.number} — ${editing.customerName}` : t("bakery.orders.new")}</strong>
      {!editing && (
        <div style={rowStyle}>
          {field(t("bakery.orders.customer"), (
            <select style={{ ...inputStyle, marginTop: 0 }} value={form.customerId} onChange={(e) => set({ customerId: e.target.value })}>
              <option value="">{t("bakery.orders.newCustomer")}</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
            </select>
          ))}
          {!form.customerId && field(t("bakery.orders.customerName"), <input style={{ ...inputStyle, marginTop: 0 }} value={form.customerName} onChange={(e) => set({ customerName: e.target.value })} required />)}
          {field(t("bakery.orders.phone"), <input style={{ ...inputStyle, marginTop: 0 }} type="tel" value={form.phone} onChange={(e) => set({ phone: e.target.value })} />)}
        </div>
      )}
      {field(t("bakery.orders.description"), <textarea style={{ ...inputStyle, marginTop: 0 }} rows={3} value={form.description} onChange={(e) => set({ description: e.target.value })} required />, "none")}
      <div style={rowStyle}>
        {field(t("bakery.orders.pickupDate"), <input style={{ ...inputStyle, marginTop: 0 }} type="date" value={form.pickupDate} onChange={(e) => set({ pickupDate: e.target.value })} required />)}
        {field(t("bakery.orders.pickupTime"), <input style={{ ...inputStyle, marginTop: 0 }} type="time" value={form.pickupTime} onChange={(e) => set({ pickupTime: e.target.value })} required />)}
        {field(t("bakery.orders.price"), <input style={{ ...inputStyle, marginTop: 0 }} type="number" min="0" step="any" value={form.price} onChange={(e) => set({ price: e.target.value })} required />)}
        {!editing && field(t("bakery.orders.deposit"), <input style={{ ...inputStyle, marginTop: 0 }} type="number" min="0" step="any" value={form.deposit} onChange={(e) => set({ deposit: e.target.value })} />)}
        {!editing && Number(form.deposit) > 0 && field(t("bakery.orders.method"), methodSelect(form.method, (m) => set({ method: m })))}
      </div>
      {editing && Number(form.price) < editing.price && <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.orders.priceHint")}</small>}
      {ingredientsField}
      {errorLine}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("bakery.orders.save")}</button>
        <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("bakery.common.cancel")}</button>
      </div>
    </form>
  );

  const actionPanel = (o: BakeryOrder) => {
    if (panel?.kind === "deposit") {
      return (
        <form
          style={{ ...rowStyle, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (user) void run(async () => { await addBakeryOrderDeposit(db, { orderId: o.id, amount: Number(amount), method, userId: user.id }, permissions); });
          }}
        >
          <input style={{ ...inputStyle, width: 160, marginTop: 0 }} type="number" min="0" step="any" max={o.price - o.deposit} aria-label={t("bakery.orders.depositAmount")} placeholder={t("bakery.orders.depositAmount")} value={amount} onChange={(e) => setAmount(e.target.value)} required />
          {methodSelect(method, setMethod)}
          <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("bakery.orders.addDepositConfirm")}</button>
          <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("bakery.orders.back")}</button>
          {errorLine}
        </form>
      );
    }
    if (panel?.kind === "deliver") {
      const balance = o.price - o.deposit;
      return (
        <div style={{ ...rowStyle, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
          <strong>{t("bakery.orders.deliverTitle", { balance: formatMoney(balance) })}</strong>
          {balance > 0 && methodSelect(method, setMethod)}
          <button type="button" style={primaryButtonStyle} disabled={busy} onClick={() => user && void run(async () => { await completeBakeryOrder(db, { orderId: o.id, paymentMethod: method, userId: user.id }, permissions); })}>
            {t("bakery.orders.deliverConfirm")}
          </button>
          <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("bakery.orders.back")}</button>
          {errorLine}
        </div>
      );
    }
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
        <strong>{t("bakery.orders.cancelTitle", { number: o.number })}</strong>
        {o.deposit > 0 ? (
          <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            <legend>{t("bakery.orders.cancelChoose", { amount: formatMoney(o.deposit) })}</legend>
            <label><input type="radio" name="deposit" disabled={!canRefund} checked={outcome === "refund"} onChange={() => setOutcome("refund")} /> {t("bakery.orders.cancelRefund")}</label>
            {!canRefund && <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.orders.cancelNoRefundRight")}</small>}
            <label><input type="radio" name="deposit" checked={outcome === "keep"} onChange={() => setOutcome("keep")} /> {t("bakery.orders.cancelKeep")}</label>
            {outcome === "refund" && <div>{methodSelect(method, setMethod)}</div>}
          </fieldset>
        ) : (
          <span>{t("bakery.orders.cancelNoDeposit")}</span>
        )}
        {field(t("bakery.orders.reason"), <input style={{ ...inputStyle, marginTop: 0 }} value={reason} onChange={(e) => setReason(e.target.value)} />, "none")}
        {errorLine}
        <div style={rowStyle}>
          <button
            type="button"
            style={primaryButtonStyle}
            disabled={busy || !reason.trim() || (o.deposit > 0 && !outcome)}
            onClick={() => user && void run(async () => {
              await approval.run((granted) => cancelBakeryOrder(db, { orderId: o.id, reason, deposit: outcome || undefined, refundMethod: method, userId: user.id, approval: granted }, permissions));
            })}
          >
            {t("bakery.orders.cancelConfirm")}
          </button>
          <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("bakery.orders.back")}</button>
        </div>
      </div>
    );
  };

  const late = list.pending.filter((o) => pickupUrgency(o.pickupDate) === "late").length;
  const today = list.pending.filter((o) => pickupUrgency(o.pickupDate) === "today").length;
  const dates = [...new Set(list.pending.map((o) => o.pickupDate))];

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("bakery.orders.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t(relay ? "bakery.orders.relay" : "bakery.orders.hint")}</p>
      {(late > 0 || today > 0) && (
        <p role="alert" style={{ ...rowStyle, fontWeight: 600 }}>
          {today > 0 && <span style={badgeStyle("info")}>{t("bakery.orders.alertToday", { count: today })}</span>}
          {late > 0 && <span style={badgeStyle("danger")}>{t("bakery.orders.alertLate", { count: late })}</span>}
        </p>
      )}

      {!relay && panel === null && <div><button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "create" })}>{t("bakery.orders.new")}</button></div>}
      {panel?.kind === "create" && orderForm(null)}
      {panel?.kind === "created" && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <strong>{t("bakery.orders.saved", { number: panel.order.number })}</strong>
          {!printer.connected && <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.orders.printerRequired")}</small>}
          {errorLine}
          <div style={rowStyle}>
            {ticketButtons(panel.order)}
            <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>{t("bakery.orders.close")}</button>
          </div>
        </div>
      )}

      {list.pending.length === 0 && <p>{t("bakery.orders.empty")}</p>}
      {dates.map((date) => {
        const urgency = pickupUrgency(date);
        return (
          <section key={date}>
            <h3 style={{ marginBottom: 4 }}>
              {date} {urgency !== "upcoming" && <span style={badgeStyle(urgency === "late" ? "danger" : "info")}>{t(`bakery.orders.${urgency}`)}</span>}
            </h3>
            {list.pending.filter((o) => o.pickupDate === date).map((o) =>
              panel?.kind === "edit" && panel.order.id === o.id ? (
                <div key={o.id}>{orderForm(o)}</div>
              ) : (
                <div key={o.id} style={{ ...cardStyle, alignItems: "stretch", gap: 6, marginTop: 8 }}>
                  <div style={{ ...rowStyle, justifyContent: "space-between" }}>
                    <strong>{o.pickupTime} — {o.customerName}</strong>
                    <span style={{ color: "var(--color-text-muted)" }}>{o.number}{o.customerPhone ? ` · ${o.customerPhone}` : ""}</span>
                  </div>
                  <div style={{ whiteSpace: "pre-wrap" }}>{o.description}</div>
                  <small>{t("bakery.orders.summary", { price: formatMoney(o.price), deposit: formatMoney(o.deposit), balance: formatMoney(o.price - o.deposit) })}</small>
                  {!relay && (ingredients.get(o.id)?.length ?? 0) === 0 && <small style={{ color: "var(--color-text-muted)" }}>{t("bakery.orders.noIngredients")}</small>}
                  {panel && (panel.kind === "deliver" || panel.kind === "cancel" || panel.kind === "deposit") && panel.order.id === o.id ? (
                    actionPanel(o)
                  ) : (
                    <div style={rowStyle}>
                      {!relay && <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "deliver", order: o })}>{t("bakery.orders.deliver")}</button>}
                      {!relay && o.deposit < o.price && <button type="button" style={secondaryButton} onClick={() => open({ kind: "deposit", order: o })}>{t("bakery.orders.addDeposit")}</button>}
                      {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "edit", order: o })}>{t("bakery.orders.edit")}</button>}
                      {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "cancel", order: o })}>{t("bakery.orders.cancelOrder")}</button>}
                      {ticketButtons(o)}
                    </div>
                  )}
                </div>
              ),
            )}
          </section>
        );
      })}

      {list.closed.length > 0 && (
        <>
          <h3 style={{ marginTop: 24 }}>{t("bakery.orders.history")}</h3>
          {list.closed.map((o) => (
            <div key={o.id} style={{ ...rowStyle, justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
              <span>
                {o.pickupDate} · {o.customerName} · {o.number}{" "}
                <span style={badgeStyle(o.status === "delivered" ? "ok" : "danger")}>{t(`bakery.orders.${o.status}`)}</span>
              </span>
              <span style={{ color: "var(--color-text-muted)" }}>
                {formatMoney(o.price)}
                {o.depositOutcome ? ` · ${t(`bakery.orders.${o.depositOutcome}`)} (${formatMoney(o.deposit)})` : ""}
                {o.cancelReason ? ` · ${o.cancelReason}` : ""}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

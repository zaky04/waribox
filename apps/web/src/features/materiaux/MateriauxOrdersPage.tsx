import {
  cancelMateriauxOrder,
  createMateriauxOrder,
  getSettings,
  hasPermission,
  isRelayDevice,
  listAllVariants,
  listCustomers,
  listMateriauxOrders,
  listProducts,
  serveMateriauxOrder,
  todayISO,
  type MateriauxOrderView,
  type MateriauxPaymentMethod,
} from "@gestion-boutique/core";
import { buildMateriauxOrderSlip, buildMateriauxOrderSlipPdf, type MateriauxOrderSlipData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { variantFullName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";

const METHODS: MateriauxPaymentMethod[] = ["cash", "card", "mobile_money"];
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const fieldInput = { ...inputStyle, marginTop: 0 } as const;

interface Article {
  variantId: number;
  name: string;
  price: number;
}
type Line = { variantId: string; quantity: string; unitPrice: string };
type Panel = { kind: "create" } | { kind: "serve" | "cancel"; order: MateriauxOrderView } | null;

const emptyLine = (): Line => ({ variantId: "", quantity: "", unitPrice: "" });
const emptyForm = () => ({ customerId: "", customerName: "", phone: "", expectedDate: "", note: "", deposit: "0", method: "cash" as MateriauxPaymentMethod, lines: [emptyLine()] });

function Field({ label, children, basis = "1 1 150px" }: { label: string; children: ReactNode; basis?: string }) {
  return (
    <label style={{ flex: basis, display: "flex", flexDirection: "column", gap: 2, fontSize: 13, minWidth: 0 }}>
      {label}
      {children}
    </label>
  );
}

// Commandes avant arrivage : une avance, puis la vente quand la marchandise est là.
export function MateriauxOrdersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const printer = usePrinter();
  const { session, open: openCash } = useCashSession(currentStoreId);
  const [list, setList] = useState<{ pending: MateriauxOrderView[]; closed: MateriauxOrderView[] }>({ pending: [], closed: [] });
  const [customers, setCustomers] = useState<{ id: number; fullName: string }[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [form, setForm] = useState(emptyForm);
  const [method, setMethod] = useState<MateriauxPaymentMethod | "credit">("cash");
  const [later, setLater] = useState(true);
  // Aucun choix d'avance coché d'avance : l'annulation doit dire ce que devient l'argent.
  const [outcome, setOutcome] = useState<"refund" | "keep" | "">("");
  const [notice, setNotice] = useState<{ text: string; order?: MateriauxOrderView; saleId?: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canRefund = hasPermission(permissions, "manage_refunds");

  const refresh = useCallback(async () => {
    if (storeId === undefined || relay) return;
    const [orders, people, products, variants, s] = await Promise.all([listMateriauxOrders(db, storeId), listCustomers(db), listProducts(db), listAllVariants(db), getSettings(db)]);
    const byId = new Map(products.filter((p) => p.isActive).map((p) => [p.id, p]));
    setList(orders);
    setCustomers(people);
    setArticles(
      variants
        .flatMap((v) => {
          const product = byId.get(v.productId);
          return product ? [{ variantId: v.id, name: variantFullName(v, product.name), price: v.priceOverride ?? product.salePrice }] : [];
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
    setSettings(s);
  }, [db, storeId, relay]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const open = (next: Panel) => {
    setError(null);
    setNotice(null);
    setOutcome("");
    setMethod("cash");
    setLater(true);
    if (next?.kind === "create") setForm(emptyForm());
    setPanel(next);
  };

  const run = async (fn: () => Promise<typeof notice | void>) => {
    setError(null);
    setBusy(true);
    try {
      const next = await fn();
      await refresh();
      setPanel(null);
      setNotice(next ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const slipData = (o: MateriauxOrderView): MateriauxOrderSlipData => ({
    businessName: settings?.businessName ?? undefined,
    businessAddress: settings?.address ?? undefined,
    businessPhone: settings?.phone ?? undefined,
    columns: settings?.receiptColumns,
    orderNumber: o.number,
    date: formatDateTime(o.createdAt),
    customerName: o.customerName,
    customerPhone: o.customerPhone ?? undefined,
    expectedDate: o.expectedDate ?? undefined,
    lines: o.lines.map((l) => ({ name: l.label, quantity: l.quantity, unitPrice: l.unitPrice })),
    total: o.total,
    deposit: o.deposit,
  });

  const slipButtons = (o: MateriauxOrderView) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButtonStyle} onClick={() => void printer.print(buildMateriauxOrderSlip(slipData(o))).catch((err) => setError(String(err.message ?? err)))}>
          {t("materiaux.orders.slipPrint")}
        </button>
      )}
      <button type="button" style={secondaryButtonStyle} onClick={() => void saveGeneratedFile(buildMateriauxOrderSlipPdf(slipData(o)), `commande-${o.number}.pdf`)}>
        {t("materiaux.orders.slipPdf")}
      </button>
    </>
  );

  const methodSelect = (value: string, onChange: (m: MateriauxPaymentMethod | "credit") => void, withCredit = false) => (
    <select style={fieldInput} value={value} onChange={(e) => onChange(e.target.value as MateriauxPaymentMethod | "credit")}>
      {[...METHODS, ...(withCredit ? (["credit"] as const) : [])].map((m) => (
        <option key={m} value={m}>
          {t(`sales.paymentMethods.${m}`)}
        </option>
      ))}
    </select>
  );

  const set = (patch: Partial<ReturnType<typeof emptyForm>>) => setForm((f) => ({ ...f, ...patch }));
  const setLine = (index: number, patch: Partial<Line>) => set({ lines: form.lines.map((l, i) => (i === index ? { ...l, ...patch } : l)) });
  const total = form.lines.reduce((n, l) => n + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0);
  const errorLine = error && (
    <p role="alert" style={{ color: "var(--color-danger)" }}>
      {error}
    </p>
  );

  const createForm = (
    <form
      style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (storeId === undefined || !user) return;
        void run(async () => {
          const order = await createMateriauxOrder(
            db,
            {
              storeId,
              customerId: form.customerId ? Number(form.customerId) : undefined,
              customerName: form.customerId ? undefined : form.customerName,
              customerPhone: form.phone,
              lines: form.lines.map((l) => ({ variantId: Number(l.variantId), quantity: Number(l.quantity), unitPrice: Number(l.unitPrice) })),
              deposit: Number(form.deposit || 0),
              depositMethod: form.method,
              expectedDate: form.expectedDate || undefined,
              note: form.note,
              userId: user.id,
            },
            permissions,
          );
          const view = (await listMateriauxOrders(db, storeId)).pending.find((o) => o.id === order.id);
          return { text: t("materiaux.orders.saved", { number: order.number }), order: view };
        });
      }}
    >
      <strong>{t("materiaux.orders.new")}</strong>
      <div style={rowStyle}>
        <Field label={t("materiaux.orders.customer")}>
          <select style={fieldInput} value={form.customerId} onChange={(e) => set({ customerId: e.target.value })}>
            <option value="">{t("materiaux.orders.newCustomer")}</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.fullName}
              </option>
            ))}
          </select>
        </Field>
        {!form.customerId && (
          <Field label={t("materiaux.orders.customerName")}>
            <input style={fieldInput} value={form.customerName} onChange={(e) => set({ customerName: e.target.value })} required />
          </Field>
        )}
        <Field label={t("materiaux.orders.phone")}>
          <input style={fieldInput} type="tel" value={form.phone} onChange={(e) => set({ phone: e.target.value })} />
        </Field>
      </div>
      {form.lines.map((line, index) => (
        <div key={index} style={rowStyle}>
          <Field label={t("materiaux.orders.article")} basis="2 1 200px">
            <select
              style={fieldInput}
              value={line.variantId}
              required
              onChange={(e) => setLine(index, { variantId: e.target.value, unitPrice: String(articles.find((a) => String(a.variantId) === e.target.value)?.price ?? "") })}
            >
              <option value="">{t("materiaux.orders.chooseArticle")}</option>
              {articles.map((a) => (
                <option key={a.variantId} value={a.variantId}>
                  {a.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("materiaux.orders.quantity")} basis="1 1 90px">
            <input style={fieldInput} type="number" min="0" step="any" value={line.quantity} onChange={(e) => setLine(index, { quantity: e.target.value })} required />
          </Field>
          <Field label={t("materiaux.orders.unitPrice")} basis="1 1 110px">
            <input style={fieldInput} type="number" min="0" step="any" value={line.unitPrice} onChange={(e) => setLine(index, { unitPrice: e.target.value })} required />
          </Field>
          {form.lines.length > 1 && (
            <button type="button" style={secondaryButtonStyle} onClick={() => set({ lines: form.lines.filter((_, i) => i !== index) })}>
              {t("materiaux.orders.removeLine")}
            </button>
          )}
        </div>
      ))}
      <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => set({ lines: [...form.lines, emptyLine()] })}>
        {t("materiaux.orders.addLine")}
      </button>
      <strong>{t("materiaux.orders.total", { amount: formatMoney(total) })}</strong>
      <div style={rowStyle}>
        <Field label={t("materiaux.orders.deposit")}>
          <input style={fieldInput} type="number" min="0" step="any" value={form.deposit} onChange={(e) => set({ deposit: e.target.value })} />
        </Field>
        {Number(form.deposit) > 0 && <Field label={t("materiaux.orders.method")}>{methodSelect(form.method, (m) => set({ method: m as MateriauxPaymentMethod }))}</Field>}
        <Field label={t("materiaux.orders.expectedDate")}>
          <input style={fieldInput} type="date" min={todayISO()} value={form.expectedDate} onChange={(e) => set({ expectedDate: e.target.value })} />
        </Field>
        <Field label={t("materiaux.orders.note")}>
          <input style={fieldInput} value={form.note} onChange={(e) => set({ note: e.target.value })} />
        </Field>
      </div>
      {errorLine}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>
          {t("materiaux.orders.save")}
        </button>
        <button type="button" style={secondaryButtonStyle} onClick={() => open(null)}>
          {t("materiaux.orders.cancel")}
        </button>
      </div>
    </form>
  );

  const actionPanel = (o: MateriauxOrderView) =>
    panel?.kind === "serve" ? (
      <div style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
        <strong>{t("materiaux.orders.serveTitle", { balance: formatMoney(o.total - o.deposit) })}</strong>
        {o.total > o.deposit && <Field label={t("materiaux.orders.method")} basis="none">{methodSelect(method, setMethod, true)}</Field>}
        <label style={{ display: "flex", gap: 8 }}>
          <input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} />
          {t("materiaux.orders.later")}
        </label>
        {errorLine}
        <div style={rowStyle}>
          <button
            type="button"
            style={primaryButtonStyle}
            disabled={busy}
            onClick={() =>
              user &&
              void run(async () => {
                const sale = await approval.run((granted) => serveMateriauxOrder(db, { orderId: o.id, paymentMethod: method, later, userId: user.id, approval: granted }, permissions));
                return { text: t("materiaux.orders.served", { number: sale.number }), saleId: sale.id };
              })
            }
          >
            {t("materiaux.orders.serveConfirm")}
          </button>
          <button type="button" style={secondaryButtonStyle} onClick={() => open(null)}>
            {t("materiaux.orders.back")}
          </button>
        </div>
      </div>
    ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
        <strong>{t("materiaux.orders.cancelTitle", { number: o.number })}</strong>
        {o.deposit > 0 ? (
          <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            <legend>{t("materiaux.orders.cancelChoose", { amount: formatMoney(o.deposit) })}</legend>
            <label>
              <input type="radio" name="outcome" disabled={!canRefund} checked={outcome === "refund"} onChange={() => setOutcome("refund")} /> {t("materiaux.orders.cancelRefund")}
            </label>
            {!canRefund && <small style={hint}>{t("materiaux.orders.cancelNoRefundRight")}</small>}
            <label>
              <input type="radio" name="outcome" checked={outcome === "keep"} onChange={() => setOutcome("keep")} /> {t("materiaux.orders.cancelKeep")}
            </label>
            {outcome === "refund" && <Field label={t("materiaux.orders.method")} basis="none">{methodSelect(method, setMethod)}</Field>}
          </fieldset>
        ) : (
          <span>{t("materiaux.orders.cancelNoDeposit")}</span>
        )}
        {errorLine}
        <div style={rowStyle}>
          <button
            type="button"
            style={primaryButtonStyle}
            disabled={busy || (o.deposit > 0 && !outcome)}
            onClick={() =>
              user &&
              void run(async () => {
                await approval.run((granted) =>
                  cancelMateriauxOrder(db, { orderId: o.id, deposit: outcome || undefined, refundMethod: method === "credit" ? "cash" : method, userId: user.id, approval: granted }, permissions),
                );
              })
            }
          >
            {t("materiaux.orders.cancelConfirm")}
          </button>
          <button type="button" style={secondaryButtonStyle} onClick={() => open(null)}>
            {t("materiaux.orders.back")}
          </button>
        </div>
      </div>
    );

  if (!relay && session === undefined) return <div style={{ padding: 24 }}>{t("sales.loading")}</div>;
  // Avances et soldes passent par le tiroir.
  if (!relay && !session) return <OpenCashSessionScreen onOpen={openCash} />;

  return (
    <main style={pageStyle}>
      <h1>{t("materiaux.orders.title")}</h1>
      <p style={hint}>{t(relay ? "materiaux.orders.relay" : "materiaux.orders.hint")}</p>
      {notice && (
        <div style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }} role="status">
          <span>{notice.text}</span>
          {notice.order && slipButtons(notice.order)}
          {notice.saleId !== undefined && <SaleReceiptButtons saleId={notice.saleId} />}
          <button type="button" style={secondaryButtonStyle} onClick={() => setNotice(null)}>
            {t("materiaux.orders.close")}
          </button>
        </div>
      )}
      {!relay && panel === null && (
        <button type="button" style={{ ...primaryButtonStyle, alignSelf: "flex-start", margin: "8px 0" }} onClick={() => open({ kind: "create" })}>
          {t("materiaux.orders.new")}
        </button>
      )}
      {panel?.kind === "create" && createForm}
      {!relay && list.pending.length === 0 && <p style={hint}>{t("materiaux.orders.empty")}</p>}
      {list.pending.map((o) => (
        <section key={o.id} style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <strong>
              {o.customerName}
              {o.customerPhone ? ` · ${o.customerPhone}` : ""}
            </strong>
            <span style={hint}>
              {o.number} · {formatDateTime(o.createdAt)}
            </span>
          </div>
          <span>
            <span style={badgeStyle(o.ready ? "ok" : "info")}>{t(o.ready ? "materiaux.orders.ready" : "materiaux.orders.waiting")}</span>
            {o.expectedDate && !o.ready ? <span style={hint}> {t("materiaux.orders.expected", { date: o.expectedDate })}</span> : null}
          </span>
          {o.lines.map((l) => (
            <div key={l.variantId}>{t("materiaux.orders.lineStock", { name: l.label, quantity: l.quantity, available: l.available })}</div>
          ))}
          {o.note && <span style={hint}>{o.note}</span>}
          <small>{t("materiaux.orders.summary", { total: formatMoney(o.total), deposit: formatMoney(o.deposit), balance: formatMoney(o.total - o.deposit) })}</small>
          {panel && panel.kind !== "create" && panel.order.id === o.id ? (
            actionPanel(o)
          ) : (
            <div style={rowStyle}>
              <button type="button" style={primaryButtonStyle} disabled={!o.ready} onClick={() => open({ kind: "serve", order: o })}>
                {t("materiaux.orders.serve")}
              </button>
              <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "cancel", order: o })}>
                {t("materiaux.orders.cancelOrder")}
              </button>
              {slipButtons(o)}
            </div>
          )}
        </section>
      ))}
      {list.closed.length > 0 && (
        <>
          <h3>{t("materiaux.orders.history")}</h3>
          {list.closed.map((o) => (
            <div key={o.id} style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8, padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
              <span>
                {o.number} · {o.customerName} <span style={badgeStyle(o.status === "served" ? "ok" : "danger")}>{t(`materiaux.orders.status.${o.status}`)}</span>
              </span>
              <span style={hint}>
                {formatMoney(o.total)}
                {o.depositOutcome ? ` · ${t(`materiaux.orders.outcome.${o.depositOutcome}`)} (${formatMoney(o.deposit)})` : ""}
              </span>
              {o.saleId != null && <SaleReceiptButtons saleId={o.saleId} />}
            </div>
          ))}
        </>
      )}
    </main>
  );
}

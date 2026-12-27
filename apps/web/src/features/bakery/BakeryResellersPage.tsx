import {
  collectResellerPayment,
  deliverToReseller,
  hasPermission,
  isRelayDevice,
  listCustomers,
  listRecipes,
  listResellerDeliveries,
  listResellerProducts,
  listResellers,
  returnResellerUnsold,
  saveReseller,
  setResellerActive,
  type ResellerDelivery,
  type ResellerPaymentMethod,
  type ResellerProduct,
  type ResellerView,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;
const lineStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" } as const;
const muted = { color: "var(--color-text-muted)" } as const;
const METHODS: ResellerPaymentMethod[] = ["cash", "card", "mobile_money"];
const numberInput = { ...inputStyle, width: 120, marginTop: 0 } as const;

type Panel = { kind: "form"; reseller: ResellerView | null } | { kind: "deliver" | "collect" | "history"; reseller: ResellerView } | null;

// Revendeurs et dépôts de pain : livrer à crédit, reprendre les invendus, encaisser.
export function BakeryResellersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [resellers, setResellers] = useState<ResellerView[]>([]);
  const [customers, setCustomers] = useState<{ id: number; fullName: string }[]>([]);
  const [catalog, setCatalog] = useState<{ variantId: number; name: string; price: number }[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [products, setProducts] = useState<ResellerProduct[]>([]);
  const [deliveries, setDeliveries] = useState<ResellerDelivery[]>([]);
  // Saisies du panneau ouvert, par article (variante) ou ligne de vente.
  const [values, setValues] = useState<Record<number, string>>({});
  const [customerId, setCustomerId] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [discount, setDiscount] = useState("0");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<ResellerPaymentMethod>("cash");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; saleId?: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canPrice = hasPermission(permissions, "edit_product_prices");

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [rows, people, recipes] = await Promise.all([listResellers(db, storeId), listCustomers(db), listRecipes(db, { activeOnly: true })]);
    setResellers(rows);
    setCustomers(people);
    setCatalog(
      recipes
        .filter((r) => !r.isIntermediate)
        .flatMap((r) => [{ variantId: r.outputVariantId, name: r.outputName, price: r.salePrice }, ...r.sizes.map((z) => ({ variantId: z.outputVariantId, name: z.outputName, price: z.salePrice }))]),
    );
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const open = async (next: Panel) => {
    setError(null);
    setNotice(null);
    setValues({});
    setAmount("");
    setMethod("cash");
    setProducts([]);
    setDeliveries([]);
    setPanel(next);
    if (!next) return;
    if (next.kind === "form") {
      const r = next.reseller;
      setCustomerId("");
      setName("");
      setPhone("");
      setDiscount(String(r?.discountPercent ?? 0));
      setValues(Object.fromEntries((r?.prices ?? []).map((p) => [p.variantId, String(p.price)])));
    } else if (next.kind === "deliver") {
      setProducts(await listResellerProducts(db, next.reseller.id));
    } else if (next.kind === "collect") {
      setAmount(String(next.reseller.due));
    } else if (storeId !== undefined) {
      setDeliveries(await listResellerDeliveries(db, next.reseller.id, storeId));
    }
  };

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const setValue = (key: number, value: string) => setValues((v) => ({ ...v, [key]: value }));
  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger, #b00020)", margin: 0 }}>{error}</p>;
  const methodSelect = (
    <select style={{ ...inputStyle, width: "auto", marginTop: 0 }} aria-label={t("bakery.resellers.method")} value={method} onChange={(e) => setMethod(e.target.value as ResellerPaymentMethod)}>
      {METHODS.map((m) => <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>)}
    </select>
  );
  const closeButton = <button type="button" style={secondaryButton} onClick={() => void open(null)}>{t("bakery.common.close")}</button>;
  const panelStyle = { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 } as const;

  const form = (reseller: ResellerView | null) => (
    <form
      style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await saveReseller(
            db,
            {
              id: reseller?.id,
              customerId: customerId ? Number(customerId) : undefined,
              customerName: customerId ? undefined : name,
              customerPhone: phone,
              discountPercent: Number(discount || 0),
              prices: Object.entries(values).filter(([, v]) => v.trim() !== "").map(([variantId, v]) => ({ variantId: Number(variantId), price: Number(v) })),
              userId: user?.id,
            },
            permissions,
          );
          await open(null);
        });
      }}
    >
      <strong>{reseller ? reseller.name : t("bakery.resellers.add")}</strong>
      {!reseller && (
        <div style={rowStyle}>
          <select style={{ ...inputStyle, marginTop: 0, flex: "1 1 180px", width: "auto" }} aria-label={t("bakery.resellers.customer")} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">{t("bakery.resellers.newCustomer")}</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
          </select>
          {!customerId && <input style={{ ...inputStyle, marginTop: 0, flex: "1 1 160px", width: "auto" }} aria-label={t("bakery.resellers.name")} placeholder={t("bakery.resellers.name")} value={name} onChange={(e) => setName(e.target.value)} required />}
          {!customerId && <input style={{ ...inputStyle, marginTop: 0, flex: "1 1 140px", width: "auto" }} type="tel" aria-label={t("bakery.resellers.phone")} placeholder={t("bakery.resellers.phone")} value={phone} onChange={(e) => setPhone(e.target.value)} />}
        </div>
      )}
      <label style={lineStyle}>
        {t("bakery.resellers.discount")}
        <input style={numberInput} type="number" min="0" max="99" step="any" value={discount} onChange={(e) => setDiscount(e.target.value)} />
      </label>
      <small style={muted}>{t("bakery.resellers.prices")}</small>
      {catalog.length === 0 && <small>{t("bakery.resellers.noProducts")}</small>}
      {catalog.map((p) => (
        <label key={p.variantId} style={lineStyle}>
          <span>{t("bakery.resellers.priceLine", { name: p.name, price: formatMoney(p.price) })}</span>
          <input style={numberInput} type="number" min="0" step="any" value={values[p.variantId] ?? ""} onChange={(e) => setValue(p.variantId, e.target.value)} />
        </label>
      ))}
      {errorLine}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("bakery.resellers.save")}</button>
        <button type="button" style={secondaryButton} onClick={() => void open(null)}>{t("bakery.common.cancel")}</button>
      </div>
    </form>
  );

  const deliverPanel = (reseller: ResellerView) => {
    const lines = products.map((p) => ({ variantId: p.variantId, quantity: Number(values[p.variantId] || 0), price: p.price }));
    const total = lines.reduce((sum, l) => sum + l.quantity * l.price, 0);
    return (
      <form
        style={panelStyle}
        onSubmit={(e) => {
          e.preventDefault();
          if (storeId === undefined || !user) return;
          void run(async () => {
            const sale = await approval.run((granted) =>
              deliverToReseller(db, { resellerId: reseller.id, storeId, lines, amountPaid: Number(amount || 0), paymentMethod: method, userId: user.id, approval: granted }, permissions),
            );
            await open(null);
            setNotice({ text: t("bakery.resellers.delivered", { number: sale.number }), saleId: sale.id });
          });
        }}
      >
        {products.length === 0 && <small>{t("bakery.resellers.noProducts")}</small>}
        {products.map((p) => (
          <label key={p.variantId} style={lineStyle}>
            <span>{t("bakery.resellers.deliverLine", { name: p.name, price: formatMoney(p.price) })}</span>
            <input style={numberInput} type="number" min="0" step="any" value={values[p.variantId] ?? ""} onChange={(e) => setValue(p.variantId, e.target.value)} />
          </label>
        ))}
        <strong>{t("bakery.resellers.total", { amount: formatMoney(total) })}</strong>
        <label style={lineStyle}>
          {t("bakery.resellers.paidNow")}
          <input style={numberInput} type="number" min="0" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        {Number(amount) > 0 && <div>{methodSelect}</div>}
        {errorLine}
        <div style={rowStyle}>
          <button type="submit" style={primaryButtonStyle} disabled={busy || total <= 0}>{t("bakery.resellers.deliverConfirm")}</button>
          {closeButton}
        </div>
      </form>
    );
  };

  const collectPanel = (reseller: ResellerView) => (
    <form
      style={panelStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (storeId === undefined || !user) return;
        void run(async () => {
          await collectResellerPayment(db, { resellerId: reseller.id, storeId, amount: Number(amount), method, userId: user.id }, permissions);
          await open(null);
        });
      }}
    >
      <div style={rowStyle}>
        <input style={numberInput} type="number" min="0" step="any" aria-label={t("bakery.resellers.amount")} value={amount} onChange={(e) => setAmount(e.target.value)} required />
        {methodSelect}
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("bakery.resellers.collectConfirm")}</button>
        {closeButton}
      </div>
      {errorLine}
    </form>
  );

  const historyPanel = (reseller: ResellerView) => (
    <div style={panelStyle}>
      <small style={muted}>{t("bakery.resellers.returnHint")}</small>
      {deliveries.length === 0 && <span>{t("bakery.resellers.noDelivery")}</span>}
      {deliveries.map((d) => (
        <form
          key={d.saleId}
          style={{ display: "flex", flexDirection: "column", gap: 6, borderBottom: "1px solid var(--color-border)", paddingBottom: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            void run(async () => {
              const lines = d.lines.map((l) => ({ saleItemId: l.saleItemId, quantity: Number(values[l.saleItemId] || 0) }));
              await approval.run((granted) => returnResellerUnsold(db, { resellerId: reseller.id, saleId: d.saleId, lines, userId: user.id, approval: granted }, permissions));
              setValues({});
              setDeliveries(await listResellerDeliveries(db, reseller.id, storeId!));
              setNotice({ text: t("bakery.resellers.returned") });
            });
          }}
        >
          <strong>
            {d.number} · {formatDateTime(d.createdAt)} · {formatMoney(d.total)}
            {d.due > 0 && <span style={{ ...badgeStyle("danger"), marginLeft: 8 }}>{t("bakery.resellers.owes", { amount: formatMoney(d.due) })}</span>}
          </strong>
          {d.lines.map((l) => (
            <div key={l.saleItemId} style={lineStyle}>
              <span>{t("bakery.resellers.lineSummary", { name: l.name, quantity: l.quantity, price: formatMoney(l.unitPrice), returned: l.returned })}</span>
              {hasPermission(permissions, "manage_refunds") && l.quantity > l.returned && (
                <input style={{ ...numberInput, width: 170 }} type="number" min="0" max={l.quantity - l.returned} step="any" aria-label={t("bakery.resellers.returnQty")} placeholder={t("bakery.resellers.returnQty")} value={values[l.saleItemId] ?? ""} onChange={(e) => setValue(l.saleItemId, e.target.value)} />
              )}
            </div>
          ))}
          <div style={rowStyle}>
            {d.lines.some((l) => Number(values[l.saleItemId]) > 0) && <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("bakery.resellers.returnConfirm")}</button>}
            <SaleReceiptButtons saleId={d.saleId} />
          </div>
        </form>
      ))}
      {errorLine}
      <div>{closeButton}</div>
    </div>
  );

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("bakery.resellers.title")}</h2>
      <p style={{ ...muted, fontSize: 13 }}>{t(relay ? "bakery.resellers.relay" : "bakery.resellers.hint")}</p>

      {notice && (
        <div role="status" style={{ ...rowStyle, marginBottom: 8 }}>
          <strong>{notice.text}</strong>
          {notice.saleId != null && <SaleReceiptButtons saleId={notice.saleId} />}
        </div>
      )}
      {!relay && canPrice && panel === null && <div><button type="button" style={primaryButtonStyle} onClick={() => void open({ kind: "form", reseller: null })}>{t("bakery.resellers.add")}</button></div>}
      {panel?.kind === "form" && panel.reseller === null && form(null)}
      {resellers.length === 0 && <p>{t("bakery.resellers.empty")}</p>}

      {!relay && resellers.map((r) =>
        panel?.kind === "form" && panel.reseller?.id === r.id ? (
          <div key={r.id}>{form(r)}</div>
        ) : (
          <div key={r.id} style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginTop: 12 }}>
            <div style={lineStyle}>
              <strong>
                {r.name} {!r.isActive && <span style={badgeStyle("danger")}>{t("bakery.resellers.inactive")}</span>}
              </strong>
              <span style={muted}>{[r.phone, t("bakery.resellers.discountShort", { percent: r.discountPercent })].filter(Boolean).join(" · ")}</span>
            </div>
            <span>{r.due > 0 ? t("bakery.resellers.due", { amount: formatMoney(r.due) }) : t("bakery.resellers.nothingDue")}</span>
            {panel && panel.kind !== "form" && panel.reseller.id === r.id ? (
              panel.kind === "deliver" ? deliverPanel(r) : panel.kind === "collect" ? collectPanel(r) : historyPanel(r)
            ) : (
              <div style={rowStyle}>
                {r.isActive && <button type="button" style={primaryButtonStyle} onClick={() => void open({ kind: "deliver", reseller: r })}>{t("bakery.resellers.deliver")}</button>}
                {r.due > 0 && <button type="button" style={secondaryButton} onClick={() => void open({ kind: "collect", reseller: r })}>{t("bakery.resellers.collect")}</button>}
                <button type="button" style={secondaryButton} onClick={() => void open({ kind: "history", reseller: r })}>{t("bakery.resellers.history")}</button>
                {canPrice && <button type="button" style={secondaryButton} onClick={() => void open({ kind: "form", reseller: r })}>{t("bakery.resellers.edit")}</button>}
                {canPrice && (
                  <button type="button" style={secondaryButton} onClick={() => void run(() => setResellerActive(db, r.id, !r.isActive, user?.id, permissions))}>
                    {t(r.isActive ? "bakery.resellers.disable" : "bakery.resellers.enable")}
                  </button>
                )}
              </div>
            )}
          </div>
        ),
      )}
    </div>
  );
}

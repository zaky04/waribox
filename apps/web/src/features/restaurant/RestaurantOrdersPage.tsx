import {
  addOrderLine,
  cancelOrder,
  listAllVariants,
  listOpenOrders,
  listProducts,
  openOrder,
  payOrder,
  removeOrderLine,
  sendToKitchen,
  type KitchenTicket,
  type OrderView,
  type PaymentMethod,
} from "@gestion-boutique/core";
import type { schema } from "@gestion-boutique/database";
import { buildKitchenTicket } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";

type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Commandes par table : ouvrir, ajouter des plats, envoyer en cuisine (ticket), encaisser.
export function RestaurantOrdersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const printer = usePrinter();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const [orders, setOrders] = useState<OrderView[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [tableLabel, setTableLabel] = useState("");
  const [variantId, setVariantId] = useState("");
  const [qty, setQty] = useState("1");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [ticket, setTicket] = useState<KitchenTicket | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [o, p, v] = await Promise.all([listOpenOrders(db, storeId), listProducts(db), listAllVariants(db)]);
    setOrders(o);
    setProducts(p);
    setVariants(v.filter((x) => x.isActive));
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const current = orders.find((o) => o.id === selected) ?? null;
  const label = (v: Variant) => products.find((p) => p.id === v.productId)?.name ?? `#${v.id}`;

  // Les ingrédients bruts (sans prix de vente) ne se commandent pas à table.
  const orderable = variants.filter((v) => (v.priceOverride ?? products.find((p) => p.id === v.productId)?.salePrice ?? 0) > 0);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const open = (e: React.FormEvent) => {
    e.preventDefault();
    if (storeId === undefined || !user) return;
    void run(async () => {
      const order = await openOrder(db, { storeId, tableLabel, userId: user.id }, permissions);
      setTableLabel("");
      setSelected(order.id);
    });
  };

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    if (!current) return;
    void run(async () => {
      await addOrderLine(db, { orderId: current.id, variantId: Number(variantId), quantity: Number(qty), note }, permissions);
      setNote("");
      setQty("1");
    });
  };

  const pay = (method: PaymentMethod) => {
    if (!current || !user) return;
    void run(async () => {
      const sale = await payOrder(db, { orderId: current.id, userId: user.id, paymentMethod: method }, permissions);
      setInfo(t("restaurant.orders.paid", { number: sale.number }));
      setSelected(null);
      setTicket(null);
    });
  };

  const print = async (tk: KitchenTicket) => {
    setError(null);
    try {
      await printer.print(buildKitchenTicket({ tableLabel: tk.tableLabel, date: new Date(tk.at).toLocaleString(), lines: tk.lines }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const hasUnsent = current?.lines.some((l) => !l.sent) ?? false;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("restaurant.orders.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("restaurant.orders.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}
      {info && <p role="status" style={{ color: "var(--color-success, #1b7f3b)" }}>{info}</p>}

      <form style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }} onSubmit={open}>
        <input style={{ ...inputStyle, flex: "1 1 180px", marginTop: 0 }} placeholder={t("restaurant.orders.tablePlaceholder")} value={tableLabel} onChange={(e) => setTableLabel(e.target.value)} required />
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("restaurant.orders.open")}</button>
      </form>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}>
        {orders.length === 0 && <span>{t("restaurant.orders.noOpen")}</span>}
        {orders.map((o) => (
          <button key={o.id} type="button" style={o.id === selected ? primaryButtonStyle : secondaryButton} onClick={() => setSelected(o.id)}>
            {t("restaurant.orders.table", { table: o.tableLabel })} · {formatMoney(o.total)}
          </button>
        ))}
      </div>

      {ticket && (
        <div style={{ ...cardStyle, marginBottom: 12, alignItems: "stretch", gap: 4 }}>
          <strong>{t("restaurant.orders.kitchenTitle", { table: ticket.tableLabel })}</strong>
          {ticket.lines.map((l, i) => (
            <div key={i}>{l.quantity} × {l.name}{l.note ? ` — ${l.note}` : ""}</div>
          ))}
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" style={primaryButtonStyle} disabled={!printer.connected} onClick={() => void print(ticket)}>{t("restaurant.orders.print")}</button>
            <button type="button" style={secondaryButton} onClick={() => setTicket(null)}>{t("restaurant.common.close")}</button>
            {!printer.connected && <small style={{ color: "var(--color-text-muted)" }}>{t("restaurant.orders.printerRequired")}</small>}
          </div>
        </div>
      )}

      {current && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <strong>{t("restaurant.orders.table", { table: current.tableLabel })}</strong>
          <form style={{ display: "flex", gap: 8, flexWrap: "wrap" }} onSubmit={add}>
            <select style={{ ...inputStyle, flex: "2 1 160px", marginTop: 0 }} value={variantId} onChange={(e) => setVariantId(e.target.value)} required aria-label={t("restaurant.orders.pickProduct")}>
              <option value="">{t("restaurant.orders.pickProduct")}</option>
              {orderable.map((v) => <option key={v.id} value={v.id}>{label(v)}</option>)}
            </select>
            <input style={{ ...inputStyle, flex: "0 1 80px", marginTop: 0 }} type="number" min="0" step="any" aria-label={t("restaurant.orders.qty")} value={qty} onChange={(e) => setQty(e.target.value)} required />
            <input style={{ ...inputStyle, flex: "2 1 140px", marginTop: 0 }} placeholder={t("restaurant.orders.note")} value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("restaurant.orders.addLine")}</button>
          </form>

          {current.lines.length === 0 ? (
            <span>{t("restaurant.orders.empty")}</span>
          ) : (
            current.lines.map((l) => (
              <div key={l.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span>
                  {l.quantity} × {l.name}{l.note ? ` — ${l.note}` : ""}{" "}
                  <span style={badgeStyle(l.sent ? "ok" : "warning")}>{l.sent ? t("restaurant.orders.sent") : t("restaurant.orders.toSend")}</span>
                </span>
                <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {formatMoney(l.total)}
                  {!l.sent && <button type="button" style={secondaryButton} onClick={() => void run(() => removeOrderLine(db, l.id, permissions))}>{t("restaurant.orders.removeLine")}</button>}
                </span>
              </div>
            ))
          )}
          <div><strong>{t("restaurant.orders.total")} : {formatMoney(current.total)}</strong></div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" style={primaryButtonStyle} disabled={busy || !hasUnsent} onClick={() => void run(async () => setTicket(await sendToKitchen(db, current.id, user?.id, permissions)))}>{t("restaurant.orders.sendKitchen")}</button>
            <button type="button" style={primaryButtonStyle} disabled={busy || current.lines.length === 0} onClick={() => pay("cash")}>{t("restaurant.orders.pay")} — {t("restaurant.orders.payCash")}</button>
            <button type="button" style={secondaryButton} disabled={busy || current.lines.length === 0} onClick={() => pay("mobile_money")}>{t("restaurant.orders.payMobile")}</button>
            <button type="button" style={secondaryButton} disabled={busy || current.lines.length === 0} onClick={() => pay("card")}>{t("restaurant.orders.payCard")}</button>
            <button type="button" style={secondaryButton} disabled={busy} onClick={() => void run(async () => { await cancelOrder(db, current.id, user?.id, permissions); setSelected(null); setTicket(null); })}>{t("restaurant.orders.cancelOrder")}</button>
            <button type="button" style={secondaryButton} onClick={() => setSelected(null)}>{t("restaurant.common.close")}</button>
          </div>
        </div>
      )}
    </div>
  );
}

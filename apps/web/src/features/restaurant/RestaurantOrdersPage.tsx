import {
  addOrderLine,
  assignServer,
  cancelOrder,
  correctSentLine,
  listAllVariants,
  listDishOptions,
  listServers,
  listShortDishes,
  listUnavailable,
  setUnavailable,
  listOpenOrders,
  listProducts,
  listRestaurantTables,
  mergeOrders,
  openOrder,
  payOrder,
  removeOrderLine,
  sendToKitchen,
  transferOrder,
  type KitchenTicket,
  type OrderSplit,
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
import { AvailabilityPanel, MergePanel, ReversalPanel, SplitPanel, TransferPanel } from "./OrderPanels";
import { unitLabel } from "../../lib/unitLabel";
import { formatQuantity } from "./quantity";
import { FloorGrid, TableManager } from "./RestaurantFloor";
import { secondaryButton } from "./styles";

type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;

// Commandes par table : plan de salle, ajout de plats, envoi en cuisine (ticket), transfert, fusion, encaissement
// (entier ou partagé).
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
  const [tables, setTables] = useState<(typeof schema.restaurantTables.$inferSelect)[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [panel, setPanel] = useState<"transfer" | "merge" | "split" | "cancel" | null>(null);
  const [correcting, setCorrecting] = useState<number | null>(null);
  const [showAvailability, setShowAvailability] = useState(false);
  const [unavailable, setUnavailableSet] = useState<Set<number>>(new Set());
  const [shortDishes, setShortDishes] = useState<Set<number>>(new Set());
  const [dishOptions, setDishOptions] = useState<Map<number, number[]>>(new Map());
  const [servers, setServers] = useState<{ id: number; fullName: string }[]>([]);
  const [chosenOptions, setChosenOptions] = useState<number[]>([]);
  const [managing, setManaging] = useState(false);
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
    const [o, p, v, tb] = await Promise.all([listOpenOrders(db, storeId), listProducts(db), listAllVariants(db), listRestaurantTables(db, storeId)]);
    const [off, short, opts, srv] = await Promise.all([listUnavailable(db, storeId), listShortDishes(db, storeId), listDishOptions(db), listServers(db, storeId)]);
    setUnavailableSet(new Set(off));
    setShortDishes(new Set(short));
    setDishOptions(opts);
    setServers(srv);
    setTables(tb);
    setOrders(o);
    setProducts(p);
    setVariants(v.filter((x) => x.isActive));
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const current = orders.find((o) => o.id === selected) ?? null;
  const label = (v: Variant) => products.find((p) => p.id === v.productId)?.name ?? `#${v.id}`;

  // Les ingrédients bruts (sans prix de vente) ne se commandent pas à table.
  const orderable = variants.filter((v) => (v.priceOverride ?? products.find((p) => p.id === v.productId)?.salePrice ?? 0) > 0);

  // « Poulet — indisponible » : signalé à la main, ou stock frais insuffisant pour une portion (simple avertissement).
  const menuLabel = (v: Variant) => {
    const tag = unavailable.has(v.id) ? t("restaurant.orders.unavailableTag") : shortDishes.has(v.id) ? t("restaurant.orders.shortTag") : null;
    return tag ? `${label(v)} — ${tag}` : label(v);
  };
  const offered = (dishOptions.get(Number(variantId)) ?? []).map((id) => variants.find((v) => v.id === id)).filter((v): v is Variant => !!v);
  const priceOfVariant = (v: Variant) => v.priceOverride ?? products.find((p) => p.id === v.productId)?.salePrice ?? 0;
  const canApprove = !!permissions.approve_actions;
  const correctingLine = current?.lines.find((l) => l.id === correcting) ?? null;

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

  const select = (orderId: number | null) => {
    setSelected(orderId);
    setPanel(null);
    setCorrecting(null);
    setChosenOptions([]);
  };

  const openTable = (name: string) => {
    if (storeId === undefined || !user) return;
    void run(async () => {
      const order = await openOrder(db, { storeId, tableLabel: name, userId: user.id }, permissions);
      setTableLabel("");
      select(order.id);
    });
  };

  const open = (e: React.FormEvent) => {
    e.preventDefault();
    openTable(tableLabel);
  };

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    if (!current) return;
    void run(async () => {
      const options = chosenOptions.filter((id) => offered.some((v) => v.id === id));
      await addOrderLine(db, { orderId: current.id, variantId: Number(variantId), quantity: Number(qty), note, options }, permissions);
      setChosenOptions([]);
      setNote("");
      setQty("1");
    });
  };

  const pay = (method: PaymentMethod, split?: OrderSplit) => {
    if (!current || !user) return;
    void run(async () => {
      const sale = await payOrder(db, { orderId: current.id, userId: user.id, paymentMethod: method, split }, permissions);
      const left = (await listOpenOrders(db, current.storeId)).some((o) => o.id === current.id);
      setInfo(left ? t("restaurant.split.paidPart", { number: sale.number, amount: formatMoney(sale.total) }) : t("restaurant.orders.paid", { number: sale.number }));
      select(left ? current.id : null);
      setTicket(null);
    });
  };

  const transfer = (label: string) => {
    if (!current) return;
    void run(async () => {
      await transferOrder(db, { orderId: current.id, tableLabel: label, userId: user?.id }, permissions);
      setPanel(null);
      setTicket(null);
    });
  };

  const merge = (targetId: number) => {
    if (!current) return;
    void run(async () => {
      await mergeOrders(db, { sourceId: current.id, targetId, userId: user?.id }, permissions);
      select(targetId);
      setTicket(null);
    });
  };

  const print = async (tk: KitchenTicket) => {
    setError(null);
    try {
      await printer.print(buildKitchenTicket({ tableLabel: tk.tableLabel, serverName: tk.serverName, date: new Date(tk.at).toLocaleString(), lines: tk.lines }));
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
        <button type="button" style={secondaryButton} onClick={() => setShowAvailability((s) => !s)}>{t("restaurant.orders.availability")}</button>
        {permissions.manage_products && <button type="button" style={secondaryButton} onClick={() => setManaging((m) => !m)}>{t("restaurant.floor.manage")}</button>}
      </form>

      {managing && storeId !== undefined && <TableManager tables={tables} storeId={storeId} onChange={refresh} onClose={() => setManaging(false)} />}

      {showAvailability && storeId !== undefined && (
        <AvailabilityPanel
          products={orderable.map((v) => ({ id: v.id, name: label(v) }))}
          unavailable={unavailable}
          busy={busy}
          onToggle={(id, value) => void run(() => setUnavailable(db, { storeId, variantId: id, unavailable: value, userId: user?.id }, permissions))}
          onClose={() => setShowAvailability(false)}
        />
      )}

      {orders.length === 0 && <p style={{ margin: "0 0 8px" }}>{t("restaurant.orders.noOpen")}</p>}
      <FloorGrid tables={tables} orders={orders} selected={selected} busy={busy} onOpen={openTable} onSelect={select} />

      {ticket && (
        <div style={{ ...cardStyle, marginBottom: 12, alignItems: "stretch", gap: 4 }}>
          <strong>{t("restaurant.orders.kitchenTitle", { table: ticket.tableLabel })}</strong>
          {ticket.lines.map((l, i) => (
            <div key={i}>{formatQuantity(l.quantity)} × {l.name}{l.note ? ` — ${l.note}` : ""}</div>
          ))}
          {ticket.warnings.map((w) => (
            <div key={w.variantId} role="alert" style={{ color: "var(--color-danger, #b00020)" }}>
              {w.expired > 0 && <div>{t("restaurant.orders.warnExpired", { name: w.name, quantity: formatQuantity(w.expired), unit: unitLabel(w.unit) })}</div>}
              {w.missing > 0 && <div>{t("restaurant.orders.warnMissing", { name: w.name, quantity: formatQuantity(w.missing), unit: unitLabel(w.unit) })}</div>}
            </div>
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
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <strong>{t("restaurant.orders.table", { table: current.tableLabel })}</strong>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              {t("restaurant.orders.server")}
              <select
                style={{ ...inputStyle, marginTop: 0, width: "auto" }}
                value={current.serverId ?? ""}
                disabled={busy}
                onChange={(e) => void run(() => assignServer(db, { orderId: current.id, serverId: Number(e.target.value), userId: user?.id }, permissions))}
              >
                {current.serverId == null && <option value="">—</option>}
                {current.serverId != null && !servers.some((s) => s.id === current.serverId) && <option value={current.serverId}>{current.serverName}</option>}
                {servers.map((s) => <option key={s.id} value={s.id}>{s.fullName}</option>)}
              </select>
            </label>
          </div>
          <form style={{ display: "flex", gap: 8, flexWrap: "wrap" }} onSubmit={add}>
            <select style={{ ...inputStyle, flex: "2 1 160px", marginTop: 0 }} value={variantId} onChange={(e) => { setVariantId(e.target.value); setChosenOptions([]); }} required aria-label={t("restaurant.orders.pickProduct")}>
              <option value="">{t("restaurant.orders.pickProduct")}</option>
              {orderable.map((v) => <option key={v.id} value={v.id} disabled={unavailable.has(v.id)}>{menuLabel(v)}</option>)}
            </select>
            <input style={{ ...inputStyle, flex: "0 1 80px", marginTop: 0 }} type="number" min="0" step="any" aria-label={t("restaurant.orders.qty")} value={qty} onChange={(e) => setQty(e.target.value)} required />
            <input style={{ ...inputStyle, flex: "2 1 140px", marginTop: 0 }} placeholder={t("restaurant.orders.note")} value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("restaurant.orders.addLine")}</button>
            {offered.length > 0 && (
              <fieldset style={{ flexBasis: "100%", border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", display: "flex", gap: 12, flexWrap: "wrap" }}>
                <legend>{t("restaurant.orders.accompaniments")}</legend>
                {offered.map((v) => (
                  <label key={v.id} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      disabled={unavailable.has(v.id)}
                      checked={chosenOptions.includes(v.id) && !unavailable.has(v.id)}
                      onChange={(e) => setChosenOptions((ids) => (e.target.checked ? [...ids, v.id] : ids.filter((id) => id !== v.id)))}
                    />
                    {menuLabel(v)} ({priceOfVariant(v) > 0 ? `+${formatMoney(priceOfVariant(v))}` : t("restaurant.orders.free")})
                  </label>
                ))}
              </fieldset>
            )}
          </form>

          {current.lines.length === 0 ? (
            <span>{t("restaurant.orders.empty")}</span>
          ) : (
            current.lines.map((l) => (
              <div key={l.id} style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span>
                  {formatQuantity(l.quantity)} × {l.name}{l.note ? ` — ${l.note}` : ""}{" "}
                  <span style={badgeStyle(l.sent ? "ok" : "warning")}>{l.sent ? t("restaurant.orders.sent") : t("restaurant.orders.toSend")}</span>
                </span>
                <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {formatMoney(l.total)}
                  {l.sent ? (
                    <button type="button" style={secondaryButton} onClick={() => { setPanel(null); setCorrecting(l.id); }}>{t("restaurant.orders.correct")}</button>
                  ) : (
                    <button type="button" style={secondaryButton} onClick={() => void run(() => removeOrderLine(db, l.id, permissions))}>{t("restaurant.orders.removeLine")}</button>
                  )}
                </span>
              </div>
            ))
          )}
          {correctingLine && (
            <ReversalPanel
              key={`${correctingLine.id}:${correctingLine.quantity}`}
              title={t("restaurant.orders.correctTitle", { name: correctingLine.name })}
              confirmLabel={t("restaurant.orders.confirmCorrect")}
              lossHint
              needsManager={!canApprove}
              maxQuantity={correctingLine.quantity}
              busy={busy}
              onConfirm={({ reason, quantity, approval }) =>
                void run(async () => {
                  await correctSentLine(db, { lineId: correctingLine.id, quantity, reason, approval, userId: user?.id }, permissions);
                  setCorrecting(null);
                  setTicket(null);
                })
              }
              onCancel={() => setCorrecting(null)}
            />
          )}
          <div><strong>{t("restaurant.orders.total")} : {formatMoney(current.total)}</strong></div>
          {current.sharesLeft ? <small>{t("restaurant.split.sharesLeft", { count: current.sharesLeft })}</small> : null}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" style={primaryButtonStyle} disabled={busy || !hasUnsent} onClick={() => void run(async () => setTicket(await sendToKitchen(db, current.id, user?.id, permissions)))}>{t("restaurant.orders.sendKitchen")}</button>
            <button type="button" style={primaryButtonStyle} disabled={busy || current.lines.length === 0} onClick={() => pay("cash")}>{t("restaurant.orders.pay")} — {t("restaurant.orders.payCash")}</button>
            <button type="button" style={secondaryButton} disabled={busy || current.lines.length === 0} onClick={() => pay("mobile_money")}>{t("restaurant.orders.payMobile")}</button>
            <button type="button" style={secondaryButton} disabled={busy || current.lines.length === 0} onClick={() => pay("card")}>{t("restaurant.orders.payCard")}</button>
            <button type="button" style={secondaryButton} disabled={busy} onClick={() => { setCorrecting(null); setPanel("cancel"); }}>{t("restaurant.orders.cancelOrder")}</button>
            <button type="button" style={secondaryButton} onClick={() => select(null)}>{t("restaurant.common.close")}</button>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" style={secondaryButton} disabled={busy} onClick={() => { setCorrecting(null); setPanel("transfer"); }}>{t("restaurant.split.transfer")}</button>
            <button type="button" style={secondaryButton} disabled={busy || orders.length < 2} onClick={() => setPanel("merge")}>{t("restaurant.split.merge")}</button>
            <button type="button" style={secondaryButton} disabled={busy || current.lines.length === 0} onClick={() => setPanel("split")}>{t("restaurant.split.open")}</button>
          </div>
          {panel === "cancel" && (
            <ReversalPanel
              key={current.id}
              title={t("restaurant.orders.cancelTitle", { table: current.tableLabel })}
              confirmLabel={t("restaurant.orders.confirmCancel")}
              lossHint={current.lines.some((l) => l.sent)}
              needsManager={!canApprove && current.lines.some((l) => l.sent)}
              busy={busy}
              onConfirm={({ reason, approval }) =>
                void run(async () => {
                  await cancelOrder(db, { orderId: current.id, reason, approval, userId: user?.id }, permissions);
                  select(null);
                  setTicket(null);
                })
              }
              onCancel={() => setPanel(null)}
            />
          )}
          {panel === "transfer" && <TransferPanel key={current.id} order={current} orders={orders} tables={tables} busy={busy} onConfirm={transfer} onCancel={() => setPanel(null)} />}
          {panel === "merge" && <MergePanel key={current.id} order={current} orders={orders} busy={busy} onConfirm={merge} onCancel={() => setPanel(null)} />}
          {panel === "split" && <SplitPanel key={`${current.id}:${current.total}`} order={current} busy={busy} onPay={(split, method) => pay(method, split)} onCancel={() => setPanel(null)} />}
        </div>
      )}
    </div>
  );
}

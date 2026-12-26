import {
  closeTruckTour,
  collectDebtOnTour,
  getHardwarePricing,
  listDriverDebts,
  orderLineKey,
  type DriverDebt,
  listCollectableDebts,
  type CollectableDebt,
  getTruckTourDetail,
  listArticles,
  listClientAccounts,
  listClientOrders,
  listTruckTours,
  listUsers,
  releaseClientOrder,
  sellOnTour,
  startTruckTour,
  type ClientAccount,
  type OrderRow,
  type PaymentMethod,
  type SellableArticle,
  type TourDetail,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";
import { DeliveryNoteButtons } from "./DeliveryNoteButtons";
import { DriverDebts } from "./DriverDebts";
import { ItemsEditor, lineLabel, linesTotal, pricedLines, type Line, type Pricing } from "./ItemsEditor";
import { useGrossisteAction } from "./useGrossisteAction";

const METHODS: PaymentMethod[] = ["cash", "mobile_money", "card", "credit"];

interface SaleForm {
  /** Commande livrée ; absent = vente en route. */
  order?: OrderRow;
  customerId: string;
  /** Commande : quantités livrées, par ligne (en cartons pour une ligne carton). */
  quantities: Record<string, string>;
  lines: Line[];
  method: PaymentMethod;
  paid: string;
}

// Tournées : chargement (commandes et marchandises en plus), livraisons et ventes en route, retour du camion.
export function ToursPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId } = useAuth();
  const storeId = currentStoreId ?? undefined;
  const { session, open } = useCashSession(currentStoreId);
  const permissions = user?.permissions ?? {};

  const [tours, setTours] = useState<Awaited<ReturnType<typeof listTruckTours>>>([]);
  const [waiting, setWaiting] = useState<OrderRow[]>([]);
  const [articles, setArticles] = useState<SellableArticle[]>([]);
  const [accounts, setAccounts] = useState<ClientAccount[]>([]);
  const [drivers, setDrivers] = useState<{ id: number; fullName: string }[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<TourDetail | null>(null);
  const [start, setStart] = useState<{ driverId: string; orderIds: number[]; extra: Line[] } | null>(null);
  const [sale, setSale] = useState<SaleForm | null>(null);
  const [closing, setClosing] = useState<{ returned: Record<number, string>; counted: string } | null>(null);
  const [debts, setDebts] = useState<CollectableDebt[]>([]);
  const [collect, setCollect] = useState<{ creditId: string; amount: string; method: "cash" | "mobile_money" | "card" } | null>(null);
  const [lastSale, setLastSale] = useState<number | null>(null);
  const [pricing, setPricing] = useState<Pricing>({ packagings: [], wholesale: [] });
  const [owed, setOwed] = useState<DriverDebt[]>([]);
  const [needCash, setNeedCash] = useState(false);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [list, pending, stock, clients, users, open_] = await Promise.all([
      listTruckTours(db, storeId),
      listClientOrders(db, storeId, { status: "pending" }),
      listArticles(db, storeId),
      listClientAccounts(db),
      listUsers(db),
      listCollectableDebts(db, storeId),
    ]);
    setPricing(await getHardwarePricing(db));
    setOwed(await listDriverDebts(db, storeId));
    setDebts(open_);
    setTours(list);
    setWaiting(pending.filter((o) => o.tourId == null));
    setArticles(stock);
    setAccounts(clients);
    setDrivers(users.filter((u) => u.isActive).map((u) => ({ id: u.id, fullName: u.fullName })));
    setDetail(selected == null ? null : await getTruckTourDetail(db, selected));
  }, [db, storeId, selected]);
  const { act, error, notice, saving, setError } = useGrossisteAction(refresh);
  useEffect(() => {
    refresh().catch((err) => setError(String(err)));
  }, [refresh, setError]);

  // Les espèces remises entrent dans le tiroir : il faut une caisse ouverte pour recevoir le retour d'un livreur qui en détient.
  if ((needCash || (closing && detail && detail.cashDue > 0)) && session === null) {
    return (
      <>
        <div style={{ padding: "16px 16px 0" }}>
          <button type="button" style={secondaryButtonStyle} onClick={() => { setClosing(null); setNeedCash(false); }}>
            {t("grossiste.common.cancel")}
          </button>
        </div>
        <OpenCashSessionScreen onOpen={open} />
      </>
    );
  }

  const busy = new Set(tours.filter((x) => x.status === "open").map((x) => x.driverId));
  const name = (variantId: number) => articles.find((a) => a.variantId === variantId)?.name ?? "";
  const saleLines = (form: SaleForm): Line[] =>
    form.order
      ? form.order.items.map((i) => {
          const typed = form.quantities[orderLineKey(i)];
          return { variantId: i.variantId, packagingId: i.packagingId, quantity: typed === undefined ? i.quantity : Number(typed) * (i.pack?.factor ?? 1) };
        })
      : form.lines;
  // Commande : prix convenus. Vente en route : prix du jour (cartons et gros compris).
  const saleTotal = (form: SaleForm) =>
    form.order
      ? linesTotal(saleLines(form).map((l) => ({ quantity: l.quantity, unitPrice: form.order!.items.find((i) => orderLineKey(i) === orderLineKey(l))!.unitPrice })))
      : linesTotal(pricedLines(pricing, onTruck, form.lines) ?? []);
  // Vente en route : seul ce qui est à bord et libre se vend.
  const onTruck: SellableArticle[] = (detail?.lines ?? []).filter((l) => l.free > 0).map((l) => ({ variantId: l.variantId, name: l.name, price: l.price, taxRate: 0, available: l.free }));

  const submitSale = (form: SaleForm) => {
    if (!user || !detail) return;
    void act(async () => {
      const done = await approval.run((a) =>
        sellOnTour(
          db,
          {
            tourId: detail.tour.id,
            orderId: form.order?.id,
            customerId: form.order ? undefined : form.customerId ? Number(form.customerId) : null,
            items: saleLines(form),
            paymentMethod: form.method,
            amountPaid: form.method === "credit" || form.paid.trim() === "" ? undefined : Number(form.paid),
            userId: user.id,
            approval: a,
          },
          permissions,
        ),
      );
      if (done) setLastSale(done.id);
      setSale(null);
    }, t("grossiste.tours.sold"));
  };

  return (
    <main style={pageStyle}>
      <h2>{t("grossiste.tours.title")}</h2>
      {notice && <p style={{ color: "var(--color-success)" }}>{notice}</p>}
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
      {lastSale != null && (
        <div>
          <SaleReceiptButtons saleId={lastSale} />
        </div>
      )}

      {start === null ? (
        <button type="button" style={primaryButtonStyle} onClick={() => setStart({ driverId: "", orderIds: [], extra: [] })}>
          {t("grossiste.tours.new")}
        </button>
      ) : (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user || storeId === undefined) return;
            void act(async () => {
              const tour = await startTruckTour(db, { storeId, driverId: Number(start.driverId), orderIds: start.orderIds, extra: start.extra, userId: user.id }, permissions);
              setStart(null);
              setSelected(tour.id);
            }, t("grossiste.tours.started"));
          }}
        >
          <label>
            {t("grossiste.tours.driver")}
            <select style={inputStyle} required value={start.driverId} onChange={(e) => setStart({ ...start, driverId: e.target.value })}>
              <option value="">{t("grossiste.tours.pickDriver")}</option>
              {drivers.map((d) => (
                <option key={d.id} value={d.id} disabled={busy.has(d.id)}>
                  {d.fullName}
                  {busy.has(d.id) ? ` — ${t("grossiste.tours.status.open")}` : ""}
                </option>
              ))}
            </select>
          </label>
          <span style={{ fontSize: 13 }}>{t("grossiste.tours.orders")}</span>
          {waiting.length === 0 && <small>{t("grossiste.tours.noOrders")}</small>}
          {waiting.map((o) => (
            <label key={o.id} style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input
                type="checkbox"
                checked={start.orderIds.includes(o.id)}
                onChange={(e) => setStart({ ...start, orderIds: e.target.checked ? [...start.orderIds, o.id] : start.orderIds.filter((id) => id !== o.id) })}
              />
              <span>
                {o.customerName} — {o.items.map((i) => lineLabel(i, name(i.variantId), t)).join(", ")}
                {o.customerAddress ? ` (${o.customerAddress})` : ""}
              </span>
            </label>
          ))}
          <ItemsEditor articles={articles} pricing={pricing} lines={start.extra} onChange={(extra) => setStart({ ...start, extra })} label={t("grossiste.tours.extra")} />
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving || (start.orderIds.length === 0 && start.extra.length === 0)}>
              {t("grossiste.tours.start")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setStart(null)}>
              {t("grossiste.common.cancel")}
            </button>
          </div>
        </form>
      )}

      {detail && (
        <div style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <h3 style={{ margin: 0 }}>{t("grossiste.tours.heading", { id: detail.tour.id, driver: detail.driverName })}</h3>
            <button
              type="button"
              style={secondaryButtonStyle}
              onClick={() => {
                setSelected(null);
                setSale(null);
                setClosing(null);
                setCollect(null);
              }}
            >
              {t("grossiste.common.close")}
            </button>
          </div>

          {detail.tour.status === "closed" ? (
            <>
              {(detail.tour.closing ?? []).map((l) => (
                <span key={l.variantId}>
                  {name(l.variantId)} : {t("grossiste.tours.returnedOf", { returned: l.returned ?? 0, expected: l.expected })}
                </span>
              ))}
              {detail.tour.missingUnits > 0 && <span style={badgeStyle("danger")}>{t("grossiste.tours.missing", { count: detail.tour.missingUnits })}</span>}
            </>
          ) : (
            <>
              <strong>{t("grossiste.tours.onBoard")}</strong>
              {detail.lines.map((l) => (
                <span key={l.variantId}>
                  {l.name} : {t("grossiste.tours.onBoardLine", { onBoard: l.onBoard, free: l.free })}
                </span>
              ))}
              <strong>{t("grossiste.tours.cashDue", { amount: formatMoney(detail.cashDue) })}</strong>
            </>
          )}

          {detail.collected.length > 0 && (
            <>
              <strong>{t("grossiste.tours.collected")}</strong>
              {detail.collected.map((c) => (
                <span key={c.id}>
                  {c.customerName} — {formatMoney(c.amount)} ({t(`grossiste.methods.${c.method}`)})
                </span>
              ))}
            </>
          )}

          {detail.orders.map((o) => (
            <div key={o.id} style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
              <span>
                <strong>{o.customerName}</strong>
                {o.customerAddress ? ` — ${o.customerAddress}` : ""} · {formatMoney(o.total)}
              </span>
              <span>{o.items.map((i) => lineLabel(i, name(i.variantId), t)).join(", ")}</span>
              {o.saleId != null && <SaleReceiptButtons saleId={o.saleId} />}
              {o.status === "pending" && <DeliveryNoteButtons order={o} articles={articles} driverName={detail.driverName} />}
              {o.status === "pending" && detail.tour.status === "open" && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button type="button" style={primaryButtonStyle} onClick={() => setSale({ order: o, customerId: String(o.customerId), quantities: {}, lines: [], method: "cash", paid: "" })}>
                    {t("grossiste.tours.deliver")}
                  </button>
                  <button
                    type="button"
                    style={secondaryButtonStyle}
                    disabled={saving}
                    onClick={() => user && void act(() => releaseClientOrder(db, { orderId: o.id, userId: user.id }, permissions))}
                  >
                    {t("grossiste.tours.postpone")}
                  </button>
                </div>
              )}
            </div>
          ))}

          {detail.tour.status === "open" && !sale && !closing && !collect && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" style={secondaryButtonStyle} disabled={onTruck.length === 0} onClick={() => setSale({ customerId: "", quantities: {}, lines: [], method: "cash", paid: "" })}>
                {t("grossiste.tours.roadSale")}
              </button>
              <button type="button" style={secondaryButtonStyle} disabled={debts.length === 0} onClick={() => setCollect({ creditId: "", amount: "", method: "cash" })}>
                {t("grossiste.tours.collect")}
              </button>
              <button type="button" style={primaryButtonStyle} onClick={() => setClosing({ returned: {}, counted: "" })}>
                {t("grossiste.tours.return")}
              </button>
            </div>
          )}

          {collect && (
            <form
              style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!user) return;
                void act(async () => {
                  await collectDebtOnTour(
                    db,
                    { tourId: detail.tour.id, creditId: Number(collect.creditId), amount: Number(collect.amount), method: collect.method, userId: user.id },
                    permissions,
                  );
                  setCollect(null);
                }, t("grossiste.tours.collectedDone"));
              }}
            >
              <strong>{t("grossiste.tours.collect")}</strong>
              <label>
                {t("grossiste.tours.debt")}
                <select
                  style={inputStyle}
                  required
                  value={collect.creditId}
                  onChange={(e) => setCollect({ ...collect, creditId: e.target.value, amount: String(debts.find((d) => String(d.creditId) === e.target.value)?.remaining ?? "") })}
                >
                  <option value="">{t("grossiste.tours.pickDebt")}</option>
                  {debts.map((d) => (
                    <option key={d.creditId} value={d.creditId}>
                      {d.customerName} — {d.reference} — {formatMoney(d.remaining)}
                      {d.dueDate ? ` — ${t("grossiste.tours.dueOn", { date: d.dueDate })}` : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {t("grossiste.tours.collectAmount")}
                <input type="number" min="0" step="any" required style={inputStyle} value={collect.amount} onChange={(e) => setCollect({ ...collect, amount: e.target.value })} />
              </label>
              <label>
                {t("grossiste.tours.method")}
                <select style={inputStyle} value={collect.method} onChange={(e) => setCollect({ ...collect, method: e.target.value as "cash" | "mobile_money" | "card" })}>
                  {METHODS.filter((m) => m !== "credit").map((m) => (
                    <option key={m} value={m}>
                      {t(`grossiste.methods.${m}`)}
                    </option>
                  ))}
                </select>
              </label>
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" style={primaryButtonStyle} disabled={saving}>
                  {t("grossiste.tours.confirmCollect")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setCollect(null)}>
                  {t("grossiste.common.cancel")}
                </button>
              </div>
            </form>
          )}

          {sale && (
            <form
              style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}
              onSubmit={(e) => {
                e.preventDefault();
                submitSale(sale);
              }}
            >
              <strong>{sale.order ? t("grossiste.tours.deliverTo", { name: sale.order.customerName }) : t("grossiste.tours.roadSale")}</strong>
              {sale.order ? (
                sale.order.items.map((i) => {
                  const key = orderLineKey(i);
                  const count = i.quantity / (i.pack?.factor ?? 1);
                  return (
                    <label key={key}>
                      {name(i.variantId)}
                      {i.pack ? ` — ${t("grossiste.common.pack", { ...i.pack })}` : ""} — {t("grossiste.tours.ordered", { count })}
                      <input
                        type="number"
                        min="0"
                        step="any"
                        style={inputStyle}
                        value={sale.quantities[key] ?? String(count)}
                        onChange={(e) => setSale({ ...sale, quantities: { ...sale.quantities, [key]: e.target.value } })}
                      />
                    </label>
                  );
                })
              ) : (
                <>
                  <label>
                    {t("grossiste.common.customer")}
                    <select style={inputStyle} value={sale.customerId} onChange={(e) => setSale({ ...sale, customerId: e.target.value })}>
                      <option value="">{t("grossiste.tours.walkIn")}</option>
                      {accounts.map((a) => (
                        <option key={a.customerId} value={a.customerId}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <ItemsEditor articles={onTruck} pricing={pricing} lines={sale.lines} onChange={(lines) => setSale({ ...sale, lines })} label={t("grossiste.common.articles")} />
                </>
              )}
              <strong>{t("grossiste.common.total", { amount: formatMoney(saleTotal(sale)) })}</strong>
              <label>
                {t("grossiste.tours.method")}
                <select style={inputStyle} value={sale.method} onChange={(e) => setSale({ ...sale, method: e.target.value as PaymentMethod })}>
                  {METHODS.map((m) => (
                    <option key={m} value={m}>
                      {t(`grossiste.methods.${m}`)}
                    </option>
                  ))}
                </select>
              </label>
              {sale.method !== "credit" && (
                <label>
                  {t("grossiste.tours.paid")}
                  <input type="number" min="0" step="any" style={inputStyle} placeholder={String(saleTotal(sale))} value={sale.paid} onChange={(e) => setSale({ ...sale, paid: e.target.value })} />
                </label>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" style={primaryButtonStyle} disabled={saving || saleTotal(sale) <= 0}>
                  {t("grossiste.tours.confirmSale")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setSale(null)}>
                  {t("grossiste.common.cancel")}
                </button>
              </div>
            </form>
          )}

          {closing && (
            <form
              style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!user) return;
                void act(async () => {
                  await closeTruckTour(
                    db,
                    {
                      tourId: detail.tour.id,
                      returned: detail.lines.map((l) => ({ variantId: l.variantId, quantity: Number(closing.returned[l.variantId] ?? "") || 0 })),
                      counted: detail.cashDue > 0 ? Number(closing.counted) : undefined,
                      userId: user.id,
                    },
                    permissions,
                  );
                  setClosing(null);
                }, t("grossiste.tours.closed"));
              }}
            >
              <strong>{t("grossiste.tours.return")}</strong>
              {detail.lines
                .filter((l) => l.onBoard > 0)
                .map((l) => (
                  <label key={l.variantId}>
                    {l.name} — {t("grossiste.tours.expected", { count: l.onBoard })}
                    <input
                      type="number"
                      min="0"
                      step="any"
                      required
                      style={inputStyle}
                      value={closing.returned[l.variantId] ?? ""}
                      onChange={(e) => setClosing({ ...closing, returned: { ...closing.returned, [l.variantId]: e.target.value } })}
                    />
                  </label>
                ))}
              {detail.cashDue > 0 && (
                <label>
                  {t("grossiste.tours.counted", { amount: formatMoney(detail.cashDue) })}
                  <input type="number" min="0" step="any" required style={inputStyle} value={closing.counted} onChange={(e) => setClosing({ ...closing, counted: e.target.value })} />
                </label>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" style={primaryButtonStyle} disabled={saving}>
                  {t("grossiste.tours.confirmReturn")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setClosing(null)}>
                  {t("grossiste.common.cancel")}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {user && storeId !== undefined && <DriverDebts debts={owed} storeId={storeId} userId={user.id} permissions={permissions} saving={saving} act={act} cashReady={() => (session ? true : (setNeedCash(true), false))} />}

      {tours.length === 0 && <p style={{ color: "var(--color-text-muted)" }}>{t("grossiste.tours.empty")}</p>}
      {tours.map((tour) => (
        <button
          key={tour.id}
          type="button"
          style={{ ...secondaryButtonStyle, display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 8, textAlign: "left" }}
          onClick={() => {
            setSelected(tour.id);
            setSale(null);
            setClosing(null);
                setCollect(null);
          }}
        >
          <span>
            {t("grossiste.tours.heading", { id: tour.id, driver: tour.driverName })} · {formatDateTime(tour.createdAt)}
          </span>
          <span style={badgeStyle(tour.status === "open" ? "info" : tour.missingUnits > 0 ? "danger" : "ok")}>{t(`grossiste.tours.status.${tour.status}`)}</span>
        </button>
      ))}
    </main>
  );
}

import {
  abandonTour, addDeliveryToTour, cancelDriverPayout, closeTour, completeDelivery, createDelivery, failDelivery, getTourExpectation, hasPermission, listCustomers,
  listDeliveries, listDriverCommissions, listDriverPayouts, listGasStock, listTours, listUsers, payDriverCommission, saveDriverRate, startTour,
  type DriverCommissionPayout, type DriverCommissionRow, type GasDelivery, type GasStockRow, type TourExpectation, type TourListRow,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";
import { askMobilePayment } from "./MobilePaymentFields";

type Customer = typeof schema.customers.$inferSelect;
type DeliveryRow = GasDelivery & { customerName: string; driverName: string | null };
type Driver = { id: number; fullName: string };

const secondary = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const stack = { ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 16 } as const;
const label = { display: "flex", flexDirection: "column", gap: 4, fontSize: 13 } as const;

// Tournées des livreurs : départ à plusieurs commandes (PIN du livreur), retour avec comptage des pleines, des vides
// et des espèces, commissions des livreurs.
export function GasToursPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId } = useAuth();
  const storeId = currentStoreId ?? undefined;
  const { session, open } = useCashSession(currentStoreId);
  const perms = user?.permissions ?? {};
  const canCommissions = hasPermission(perms, "manage_expenses");

  const [tours, setTours] = useState<TourListRow[]>([]);
  const [deliveries, setDeliveries] = useState<DeliveryRow[]>([]);
  const [stock, setStock] = useState<GasStockRow[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [commissions, setCommissions] = useState<DriverCommissionRow[]>([]);
  const [payouts, setPayouts] = useState<DriverCommissionPayout[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Départ
  const [driverId, setDriverId] = useState("");
  const [picked, setPicked] = useState<number[]>([]);
  const [extra, setExtra] = useState<{ productId: number; quantity: number }[]>([]);
  const [extraProduct, setExtraProduct] = useState("");
  const [extraQty, setExtraQty] = useState("1");
  const [pin, setPin] = useState("");

  // Retour
  const [closing, setClosing] = useState<{ tour: TourListRow; expectation: TourExpectation } | null>(null);
  const [returned, setReturned] = useState<Record<string, string>>({});
  const [counted, setCounted] = useState("");
  const [closePin, setClosePin] = useState("");
  // Commande ajoutée en route
  const [quick, setQuick] = useState<{ tourId: number; customerId: string; productId: string; qty: string } | null>(null);
  // Commissions
  const [rates, setRates] = useState<Record<number, { perBottle: string; feePercent: string }>>({});
  const [pay, setPay] = useState<{ driverId: number; amount: string; method: "cash" | "mobile_money" | "card" } | null>(null);
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [tourRows, list, gas, users, people] = await Promise.all([listTours(db, storeId), listDeliveries(db, storeId), listGasStock(db, storeId), listUsers(db), listCustomers(db)]);
    setTours(tourRows);
    setDeliveries(list);
    setStock(gas);
    setDrivers(users.filter((u) => u.isActive).map((u) => ({ id: u.id, fullName: u.fullName })));
    setCustomers(people);
    if (user && hasPermission(user.permissions, "manage_expenses")) {
      const [rows, paid] = await Promise.all([listDriverCommissions(db, storeId, user.permissions), listDriverPayouts(db, storeId, user.permissions)]);
      setCommissions(rows);
      setPayouts(paid);
      setRates(Object.fromEntries(rows.map((r) => [r.driverId, { perBottle: String(r.perBottle), feePercent: String(r.feePercent) }])));
    }
  }, [db, storeId, user]);
  useEffect(() => { void refresh(); }, [refresh]);

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const model = (id: number) => { const r = stock.find((s) => s.productId === id); return r ? `${r.brand || r.name} ${r.sizeKg} kg` : String(id); };
  const driverName = (id: number) => drivers.find((d) => d.id === id)?.fullName ?? String(id);
  const openTours = tours.filter((x) => x.status === "open");
  const waiting = deliveries.filter((d) => d.status === "pending" && d.tourId == null);
  const busy = new Set(openTours.map((x) => x.driverId));

  // Les espèces remises entrent dans le tiroir : il faut une caisse ouverte pour recevoir le retour d'un livreur qui en détient.
  if (closing && closing.expectation.cashDue > 0 && session === null) {
    return (
      <>
        <div style={{ padding: "16px 16px 0" }}>
          <button type="button" style={secondary} onClick={() => setClosing(null)}>{t("gas.common.cancel")}</button>
        </div>
        <OpenCashSessionScreen onOpen={open} />
      </>
    );
  }

  const startForm = (
    <form
      style={stack}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user || storeId === undefined) return;
        void act(async () => {
          await startTour(db, { storeId, driverId: Number(driverId), deliveryIds: picked, extra, pin, userId: user.id }, perms);
          setDriverId(""); setPicked([]); setExtra([]); setPin("");
        }, t("gas.tours.started"));
      }}
    >
      <strong>{t("gas.tours.newTitle")}</strong>
      <select style={inputStyle} aria-label={t("gas.tours.driver")} value={driverId} onChange={(e) => setDriverId(e.target.value)} required>
        <option value="">{t("gas.tours.pickDriver")}</option>
        {drivers.map((d) => <option key={d.id} value={d.id} disabled={busy.has(d.id)}>{d.fullName}{busy.has(d.id) ? ` — ${t("gas.tours.badge.open")}` : ""}</option>)}
      </select>
      <span style={{ fontSize: 13 }}>{t("gas.tours.orders")}</span>
      {waiting.length === 0 ? <small>{t("gas.tours.noOrders")}</small> : waiting.map((d) => (
        <label key={d.id} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13 }}>
          <input type="checkbox" checked={picked.includes(d.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, d.id] : picked.filter((x) => x !== d.id))} />
          <span>{d.customerName} — {d.items.map((i) => `${i.quantity} × ${model(i.productId)}`).join(", ")}{d.address ? ` (${d.address})` : ""}</span>
        </label>
      ))}
      <span style={{ fontSize: 13 }}>{t("gas.tours.extra")}</span>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <select style={{ ...inputStyle, flex: 1, minWidth: 140 }} aria-label={t("gas.tours.extra")} value={extraProduct} onChange={(e) => setExtraProduct(e.target.value)}>
          <option value="">{t("gas.sale.pickBottle")}</option>
          {stock.map((r) => <option key={r.productId} value={r.productId}>{model(r.productId)}</option>)}
        </select>
        <input style={{ ...inputStyle, width: 80 }} type="number" min="1" step="1" aria-label={t("gas.common.bottles")} value={extraQty} onChange={(e) => setExtraQty(e.target.value)} />
        <button type="button" style={secondary} onClick={() => { if (extraProduct) { setExtra([...extra, { productId: Number(extraProduct), quantity: Number(extraQty) || 1 }]); setExtraProduct(""); setExtraQty("1"); } }}>{t("gas.tours.extraAdd")}</button>
      </div>
      {extra.map((x, i) => (
        <span key={i} style={{ fontSize: 13 }}>
          {x.quantity} × {model(x.productId)}{" "}
          <button type="button" style={secondary} onClick={() => setExtra(extra.filter((_, j) => j !== i))}>{t("gas.common.remove")}</button>
        </span>
      ))}
      <label style={label}>
        {t("gas.tours.pin")}
        <input style={inputStyle} type="password" inputMode="numeric" autoComplete="off" value={pin} onChange={(e) => setPin(e.target.value)} required />
      </label>
      <button type="submit" style={primaryButtonStyle}>{t("gas.tours.start")}</button>
    </form>
  );

  const closeForm = closing && (
    <form
      style={stack}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        const n = (key: string) => Number(returned[key] ?? "");
        void act(async () => {
          const { tour } = await closeTour(
            db,
            {
              tourId: closing.tour.id,
              lines: closing.expectation.lines.map((l) => ({ productId: l.productId, fullReturned: n(`${l.productId}:full`), emptiesReturned: n(`${l.productId}:empty`) })),
              pin: closePin,
              counted: closing.expectation.cashDue > 0 ? Number(counted) : undefined,
              userId: user.id,
            },
            perms,
          );
          setClosing(null);
          setNotice(tour.gapFull > 0 || tour.gapEmpty > 0 ? t("gas.tours.closedGap", { full: tour.gapFull, empty: tour.gapEmpty }) : t("gas.tours.closedOk"));
        });
      }}
    >
      <strong>{t("gas.tours.closeTitle", { name: driverName(closing.tour.driverId) })}</strong>
      <small>{t("gas.tours.closeHint")}</small>
      <div style={{ overflowX: "auto" }}>
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("gas.tours.model")}</th>
              <th style={thStyle}>{t("gas.tours.fullExpected")}</th><th style={thStyle}>{t("gas.tours.fullReturned")}</th>
              <th style={thStyle}>{t("gas.tours.emptyExpected")}</th><th style={thStyle}>{t("gas.tours.emptyReturned")}</th>
            </tr>
          </thead>
          <tbody>
            {closing.expectation.lines.map((l) => (
              <tr key={l.productId}>
                <td style={tdStyle}>{model(l.productId)}</td>
                <td style={tdStyle}>{l.expectedFull}</td>
                <td style={tdStyle}><input style={{ ...inputStyle, width: 72 }} type="number" min="0" step="1" aria-label={`${model(l.productId)} ${t("gas.tours.fullReturned")}`} value={returned[`${l.productId}:full`] ?? ""} onChange={(e) => setReturned({ ...returned, [`${l.productId}:full`]: e.target.value })} required /></td>
                <td style={tdStyle}>{l.expectedEmpty}</td>
                <td style={tdStyle}><input style={{ ...inputStyle, width: 72 }} type="number" min="0" step="1" aria-label={`${model(l.productId)} ${t("gas.tours.emptyReturned")}`} value={returned[`${l.productId}:empty`] ?? ""} onChange={(e) => setReturned({ ...returned, [`${l.productId}:empty`]: e.target.value })} required /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {closing.expectation.cashDue > 0 && (
        <label style={label}>
          {t("gas.tours.cashDue", { amount: closing.expectation.cashDue })}
          <input style={inputStyle} type="number" min="0" aria-label={t("gas.tours.counted")} placeholder={t("gas.tours.counted")} value={counted} onChange={(e) => setCounted(e.target.value)} required />
        </label>
      )}
      <label style={label}>
        {t("gas.tours.pin")}
        <input style={inputStyle} type="password" inputMode="numeric" autoComplete="off" value={closePin} onChange={(e) => setClosePin(e.target.value)} required />
      </label>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="submit" style={primaryButtonStyle}>{t("gas.tours.close")}</button>
        <button type="button" style={secondary} onClick={() => setClosing(null)}>{t("gas.common.cancel")}</button>
        {hasPermission(perms, "approve_actions") && (
          <button
            type="button"
            style={secondary}
            onClick={() => {
              const reason = window.prompt(t("gas.tours.abandonReason"));
              if (reason && user) void act(async () => { await abandonTour(db, { tourId: closing.tour.id, reason, userId: user.id }, perms); setClosing(null); setNotice(t("gas.tours.abandoned")); });
            }}
          >
            {t("gas.tours.abandon")}
          </button>
        )}
      </div>
    </form>
  );

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.tours.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.tours.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}
      {notice && <p>{notice}</p>}

      {closeForm ?? startForm}

      <h3 style={{ marginBottom: 8 }}>{t("gas.tours.open")}</h3>
      {openTours.length === 0 && <p>{t("gas.tours.none")}</p>}
      {openTours.map((tour) => {
        const mine = deliveries.filter((d) => d.tourId === tour.id);
        return (
          <div key={tour.id} style={stack}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <strong>{tour.driverName}</strong>
              <span style={badgeStyle("warning")}>{t("gas.tours.badge.open")}</span>
              <small>{formatDateTime(tour.createdAt)} · {t("gas.tours.orderCount", { done: tour.delivered, count: tour.deliveries })}</small>
            </div>
            <small>{t("gas.tours.loaded")} : {tour.loaded.map((l) => `${l.quantity} × ${model(l.productId)}`).join(", ")}</small>
            {mine.map((d) => (
              <div key={d.id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
                <span style={{ flex: 1, minWidth: 160 }}>{d.customerName} — {d.items.map((i) => `${i.quantity} × ${model(i.productId)}`).join(", ")}</span>
                <span style={badgeStyle(d.status === "delivered" ? "ok" : d.status === "failed" ? "danger" : "warning")}>{t(`gas.deliveries.state.${d.status}`)}</span>
                {d.status === "pending" && user && (
                  <>
                    <button type="button" style={primaryButtonStyle} onClick={() => { const mobileData = d.paymentMethod === "mobile_money" ? askMobilePayment(t) : undefined; if (mobileData === null) return; void act(() => completeDelivery(db, { deliveryId: d.id, userId: user.id, mobile: mobileData }, perms), t("gas.deliveries.completed")); }}>{t("gas.deliveries.complete")}</button>
                    <button type="button" style={secondary} onClick={() => { const reason = window.prompt(t("gas.deliveries.failReason")); if (reason) void act(() => failDelivery(db, d.id, reason, user.id, perms)); }}>{t("gas.deliveries.fail")}</button>
                  </>
                )}
              </div>
            ))}
            {waiting.length > 0 && user && (
              <select style={inputStyle} aria-label={t("gas.tours.addOrder")} value="" onChange={(e) => { if (e.target.value) void act(() => addDeliveryToTour(db, { deliveryId: Number(e.target.value), tourId: tour.id, userId: user.id }, perms), t("gas.tours.orderAdded")); }}>
                <option value="">{t("gas.tours.addOrder")}</option>
                {waiting.map((d) => <option key={d.id} value={d.id}>{d.customerName} — {d.items.map((i) => `${i.quantity} × ${model(i.productId)}`).join(", ")}</option>)}
              </select>
            )}
            {quick?.tourId === tour.id ? (
              <form
                style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!user || storeId === undefined) return;
                  void act(async () => {
                    await createDelivery(db, { storeId, customerId: Number(quick.customerId), items: [{ productId: Number(quick.productId), quantity: Number(quick.qty) }], mode: "exchange", paymentMethod: "cash", tourId: tour.id, userId: user.id }, perms);
                    setQuick(null);
                  });
                }}
              >
                <select style={{ ...inputStyle, flex: 1, minWidth: 140 }} aria-label={t("gas.deliveries.pickCustomer")} value={quick.customerId} onChange={(e) => setQuick({ ...quick, customerId: e.target.value })} required>
                  <option value="">{t("gas.deliveries.pickCustomer")}</option>
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
                </select>
                <select style={{ ...inputStyle, flex: 1, minWidth: 140 }} aria-label={t("gas.sale.pickBottle")} value={quick.productId} onChange={(e) => setQuick({ ...quick, productId: e.target.value })} required>
                  <option value="">{t("gas.sale.pickBottle")}</option>
                  {tour.loaded.map((l) => <option key={l.productId} value={l.productId}>{model(l.productId)}</option>)}
                </select>
                <input style={{ ...inputStyle, width: 80 }} type="number" min="1" step="1" aria-label={t("gas.common.bottles")} value={quick.qty} onChange={(e) => setQuick({ ...quick, qty: e.target.value })} required />
                <button type="submit" style={primaryButtonStyle}>{t("gas.deliveries.create")}</button>
                <button type="button" style={secondary} onClick={() => setQuick(null)}>{t("gas.common.cancel")}</button>
              </form>
            ) : (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" style={primaryButtonStyle} onClick={() => void act(async () => { const expectation = await getTourExpectation(db, tour.id); if (expectation) { setReturned({}); setCounted(""); setClosePin(""); setClosing({ tour, expectation }); } })}>{t("gas.tours.closeButton")}</button>
                <button type="button" style={secondary} onClick={() => setQuick({ tourId: tour.id, customerId: "", productId: "", qty: "1" })}>{t("gas.tours.newOrder")}</button>
              </div>
            )}
          </div>
        );
      })}

      <h3 style={{ marginBottom: 8 }}>{t("gas.tours.closed")}</h3>
      {tours.filter((x) => x.status === "closed").length === 0 ? <p>{t("gas.tours.none")}</p> : (
        <div style={{ overflowX: "auto", marginBottom: 16 }}>
          <table style={tableStyle}>
            <tbody>
              {tours.filter((x) => x.status === "closed").slice(0, 10).map((x) => (
                <tr key={x.id}>
                  <td style={tdStyle}>{x.driverName}<div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>{x.closedAt ? formatDateTime(x.closedAt) : ""}{x.note ? ` · ${x.note}` : ""}</div></td>
                  <td style={tdStyle}>{t("gas.tours.orderCount", { done: x.delivered, count: x.deliveries })}</td>
                  <td style={tdStyle}><span style={badgeStyle(x.gapFull > 0 || x.gapEmpty > 0 ? "danger" : "ok")}>{x.gapFull > 0 || x.gapEmpty > 0 ? t("gas.tours.gap", { full: x.gapFull, empty: x.gapEmpty }) : t("gas.tours.noGap")}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canCommissions && (
        <div style={stack}>
          <strong>{t("gas.commissions.title")}</strong>
          <small>{t("gas.commissions.hint")}</small>
          {drivers.map((d) => {
            const row = commissions.find((c) => c.driverId === d.id);
            const rate = rates[d.id] ?? { perBottle: "0", feePercent: "0" };
            return (
              <div key={d.id} style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap", borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
                <strong style={{ minWidth: 110 }}>{d.fullName}</strong>
                <label style={label}>{t("gas.commissions.perBottle")}<input style={{ ...inputStyle, width: 90 }} type="number" min="0" step="any" value={rate.perBottle} onChange={(e) => setRates({ ...rates, [d.id]: { ...rate, perBottle: e.target.value } })} /></label>
                <label style={label}>{t("gas.commissions.feePercent")}<input style={{ ...inputStyle, width: 90 }} type="number" min="0" max="100" step="any" value={rate.feePercent} onChange={(e) => setRates({ ...rates, [d.id]: { ...rate, feePercent: e.target.value } })} /></label>
                <button type="button" style={secondary} onClick={() => user && void act(() => saveDriverRate(db, { driverId: d.id, perBottle: Number(rate.perBottle) || 0, feePercent: Number(rate.feePercent) || 0, userId: user.id }, perms), t("gas.commissions.rateSaved"))}>{t("gas.commissions.saveRate")}</button>
                {row && (
                  <>
                    <span style={{ fontSize: 13 }}>{t("gas.commissions.earned")} {row.earned} · {t("gas.commissions.paid")} {row.paid} · <strong>{t("gas.commissions.due")} {row.due}</strong></span>
                    {row.due > 0 && <button type="button" style={primaryButtonStyle} onClick={() => setPay({ driverId: d.id, amount: String(row.due), method: "cash" })}>{t("gas.commissions.pay")}</button>}
                  </>
                )}
              </div>
            );
          })}
          {pay && (
            <form
              style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!user || storeId === undefined) return;
                void act(async () => {
                  await approval.run((a) => payDriverCommission(db, { driverId: pay.driverId, storeId, amount: Number(pay.amount), method: pay.method, mobile: toMobileChannel(pay.method, mobileChannel), userId: user.id, approval: a }, perms));
                  setPay(null);
                }, t("gas.commissions.paid_ok"));
              }}
            >
              <strong>{t("gas.commissions.payTitle", { name: driverName(pay.driverId) })}</strong>
              <label style={label}>{t("gas.commissions.amount")}<input style={{ ...inputStyle, width: 120 }} type="number" min="0" step="any" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} required /></label>
              <select style={inputStyle} aria-label={t("gas.sale.cash")} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value as typeof pay.method })}>
                <option value="cash">{t("gas.sale.cash")}</option>
                <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
                <option value="card">{t("gas.sale.card")}</option>
              </select>
              <MobileAccountField method={pay.method} value={mobileChannel} onChange={setMobileChannel} />
              <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
              <button type="button" style={secondary} onClick={() => setPay(null)}>{t("gas.common.cancel")}</button>
            </form>
          )}
          {commissions.length === 0 && <small>{t("gas.commissions.empty")}</small>}
          {payouts.length > 0 && (
            <>
              <strong style={{ fontSize: 13 }}>{t("gas.commissions.payouts")}</strong>
              {payouts.map((p) => (
                <div key={p.id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
                  <span>{formatDateTime(p.createdAt)} · {driverName(p.driverId)} · {p.amount}{p.cancelledAt ? ` · ${t("gas.commissions.cancelled", { reason: p.cancelReason ?? "" })}` : ""}</span>
                  {!p.cancelledAt && user && hasPermission(perms, "delete_expenses") && (
                    <button type="button" style={secondary} onClick={() => { const reason = window.prompt(t("gas.commissions.cancelReason")); if (reason) void act(() => approval.run((a) => cancelDriverPayout(db, { payoutId: p.id, reason, userId: user.id, approval: a }, perms))); }}>{t("gas.commissions.cancel")}</button>
                  )}
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

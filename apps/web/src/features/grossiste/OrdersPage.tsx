import {
  cancelClientOrder,
  createClientOrder,
  getHardwarePricing,
  listArticles,
  listClientAccounts,
  listClientOrders,
  listReps,
  type ClientAccount,
  type GrossisteRep,
  type OrderRow,
  type SellableArticle,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { DeliveryNoteButtons } from "./DeliveryNoteButtons";
import { ItemsEditor, lineLabel, linesTotal, pricedLines, type Line, type Pricing } from "./ItemsEditor";
import { useGrossisteAction } from "./useGrossisteAction";

// Commandes des clients : prises par les commerciaux, livrées ensuite en tournée.
export function OrdersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId: storeId } = useAuth();
  const permissions = user?.permissions ?? {};
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [accounts, setAccounts] = useState<ClientAccount[]>([]);
  const [reps, setReps] = useState<GrossisteRep[]>([]);
  const [articles, setArticles] = useState<SellableArticle[]>([]);
  const [pricing, setPricing] = useState<Pricing>({ packagings: [], wholesale: [] });
  const [form, setForm] = useState<{ customerId: string; repId: string; note: string; lines: Line[] } | null>(null);
  const [cancelling, setCancelling] = useState<{ id: number; reason: string } | null>(null);

  const refresh = useCallback(async () => {
    if (!storeId) return;
    const [list, clients, repList, stock, prices] = await Promise.all([listClientOrders(db, storeId), listClientAccounts(db), listReps(db, storeId), listArticles(db, storeId), getHardwarePricing(db)]);
    setPricing(prices);
    setOrders(list);
    setAccounts(clients);
    setReps(repList);
    setArticles(stock);
  }, [db, storeId]);
  const { act, error, notice, saving, setError } = useGrossisteAction(refresh);
  useEffect(() => {
    refresh().catch((err) => setError(String(err)));
  }, [refresh, setError]);

  const account = accounts.find((a) => a.customerId === Number(form?.customerId));
  const total = linesTotal(pricedLines(pricing, articles, form?.lines ?? []) ?? []);

  return (
    <main style={pageStyle}>
      <h2>{t("grossiste.orders.title")}</h2>
      {notice && <p style={{ color: "var(--color-success)" }}>{notice}</p>}
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

      {form === null ? (
        <button type="button" style={primaryButtonStyle} onClick={() => setForm({ customerId: "", repId: "", note: "", lines: [] })}>
          {t("grossiste.orders.new")}
        </button>
      ) : (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user || !storeId) return;
            void act(async () => {
              await createClientOrder(
                db,
                { storeId, customerId: Number(form.customerId), repId: form.repId ? Number(form.repId) : null, items: form.lines, note: form.note, userId: user.id },
                permissions,
              );
              setForm(null);
            }, t("grossiste.orders.created"));
          }}
        >
          <label>
            {t("grossiste.common.customer")}
            <select
              style={inputStyle}
              required
              value={form.customerId}
              onChange={(e) => {
                const rep = accounts.find((a) => a.customerId === Number(e.target.value))?.repId;
                setForm({ ...form, customerId: e.target.value, repId: rep ? String(rep) : "" });
              }}
            >
              <option value="">{t("grossiste.common.pickCustomer")}</option>
              {accounts.map((a) => (
                <option key={a.customerId} value={a.customerId}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>
          {account && account.outstanding > 0 && (
            <p style={{ margin: 0 }}>
              {t("grossiste.orders.owes", { amount: formatMoney(account.outstanding) })}{" "}
              {account.overdue > 0 && <span style={badgeStyle("danger")}>{t("grossiste.credit.lateBadge", { amount: formatMoney(account.overdue), count: account.daysLate })}</span>}
            </p>
          )}
          <label>
            {t("grossiste.credit.rep")}
            <select style={inputStyle} value={form.repId} onChange={(e) => setForm({ ...form, repId: e.target.value })}>
              <option value="">{t("grossiste.credit.noRep")}</option>
              {reps.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <ItemsEditor articles={articles} pricing={pricing} lines={form.lines} onChange={(lines) => setForm({ ...form, lines })} label={t("grossiste.common.articles")} />
          <label>
            {t("grossiste.common.note")}
            <input style={inputStyle} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </label>
          <strong>{t("grossiste.common.total", { amount: formatMoney(total) })}</strong>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving || form.lines.length === 0}>
              {t("grossiste.common.save")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setForm(null)}>
              {t("grossiste.common.cancel")}
            </button>
          </div>
        </form>
      )}

      {orders.length === 0 && <p style={{ color: "var(--color-text-muted)" }}>{t("grossiste.orders.empty")}</p>}
      {orders.map((o) => (
        <div key={o.id} style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <strong>
              {o.customerName} — {formatMoney(o.total)}
            </strong>
            <span style={badgeStyle(o.status === "delivered" ? "ok" : o.status === "cancelled" ? "danger" : "info")}>
              {t(o.status === "pending" && o.tourId != null ? "grossiste.orders.status.inTour" : `grossiste.orders.status.${o.status}`)}
            </span>
          </div>
          <span style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
            {formatDateTime(o.createdAt)}
            {o.repName ? ` · ${o.repName}` : ""}
          </span>
          <span>{o.items.map((i) => lineLabel(i, articles.find((a) => a.variantId === i.variantId)?.name ?? "", t)).join(", ")}</span>
          {o.note && <small>{o.note}</small>}
          {o.cancelReason && <small>{t("grossiste.orders.cancelledFor", { reason: o.cancelReason })}</small>}
          {o.saleId != null && <SaleReceiptButtons saleId={o.saleId} />}
          {o.status === "pending" && <DeliveryNoteButtons order={o} articles={articles} />}
          {o.status === "pending" &&
            (cancelling?.id === o.id ? (
              <form
                style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!user) return;
                  void act(async () => {
                    await cancelClientOrder(db, { orderId: o.id, reason: cancelling.reason, userId: user.id }, permissions);
                    setCancelling(null);
                  });
                }}
              >
                <label style={{ flex: 1, minWidth: 180 }}>
                  {t("grossiste.common.reason")}
                  <input style={inputStyle} required autoFocus value={cancelling.reason} onChange={(e) => setCancelling({ id: o.id, reason: e.target.value })} />
                </label>
                <button type="submit" style={primaryButtonStyle} disabled={saving}>
                  {t("grossiste.orders.confirmCancel")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling(null)}>
                  {t("grossiste.common.close")}
                </button>
              </form>
            ) : (
              <div>
                <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling({ id: o.id, reason: "" })}>
                  {t("grossiste.orders.cancel")}
                </button>
              </div>
            ))}
        </div>
      ))}
    </main>
  );
}

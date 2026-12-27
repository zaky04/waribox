import {
  cancelSellerPayout, hasPermission, listSellerPayouts, listSellers, paySellerCommission, saveSellerTarget, todayISO,
  type SellerPayout, type SellerPayoutMethod, type SellerRow,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";

const secondary = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const column = { display: "flex", flexDirection: "column", gap: 4, fontSize: 13 } as const;

// Objectif mensuel et commission de chaque vendeur : ce qu'il a vendu au comptoir, ce qui lui est dû, les versements.
export function GasSellersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const [period, setPeriod] = useState(todayISO().slice(0, 7));
  const [rows, setRows] = useState<SellerRow[]>([]);
  const [payouts, setPayouts] = useState<SellerPayout[]>([]);
  const [editing, setEditing] = useState<{ userId: number; target: string; rate: string } | null>(null);
  const [paying, setPaying] = useState<{ row: SellerRow; amount: string; method: SellerPayoutMethod } | null>(null);
  const [channel, setChannel] = useState(NO_MOBILE_CHANNEL);
  const [needCash, setNeedCash] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { session, open } = useCashSession(currentStoreId);

  const refresh = useCallback(async () => {
    if (currentStoreId == null || !/^\d{4}-\d{2}$/.test(period)) return;
    const input = { storeId: currentStoreId, period };
    const [sellers, done] = await Promise.all([listSellers(db, input, user?.permissions ?? {}), listSellerPayouts(db, input, user?.permissions ?? {})]);
    setRows(sellers);
    setPayouts(done);
  }, [db, currentStoreId, period, user]);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  // Une commission en espèces sort du tiroir : caisse ouverte exigée.
  if (needCash && session === null) {
    return (
      <>
        <div style={{ padding: "16px 16px 0" }}>
          <button type="button" style={secondary} onClick={() => setNeedCash(false)}>{t("gas.common.cancel")}</button>
        </div>
        <OpenCashSessionScreen onOpen={open} />
      </>
    );
  }

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.sellers.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.sellers.hint")}</p>
      <label style={{ ...column, maxWidth: 200 }}>
        {t("gas.sellers.month")}
        <input style={inputStyle} type="month" value={period} onChange={(e) => setPeriod(e.target.value)} />
      </label>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}
      {rows.map((r) => (
        <div key={r.userId} style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 17 }}>{r.name}</strong>
            <strong style={{ fontSize: 19 }}>{formatMoney(r.sales)}</strong>
          </div>
          {r.progress !== null && (
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <progress max={100} value={Math.min(100, r.progress)} style={{ flex: 1, minWidth: 120 }} />
              <span style={badgeStyle(r.progress >= 100 ? "ok" : "warning")}>{t("gas.sellers.progress", { percent: r.progress, target: formatMoney(r.monthlyTarget) })}</span>
            </div>
          )}
          {(r.rate > 0 || r.paid > 0) && <span>{t("gas.sellers.commission", { rate: r.rate, amount: formatMoney(r.commission), paid: formatMoney(r.paid), due: formatMoney(r.due) })}</span>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" style={secondary} onClick={() => setEditing({ userId: r.userId, target: String(r.monthlyTarget), rate: String(r.rate) })}>{t("gas.sellers.setTarget")}</button>
            {r.due > 0 && <button type="button" style={primaryButtonStyle} onClick={() => setPaying({ row: r, amount: String(r.due), method: "cash" })}>{t("gas.sellers.pay")}</button>}
          </div>
          {editing?.userId === r.userId && (
            <form
              style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  await saveSellerTarget(db, { userId: r.userId, monthlyTarget: Number(editing.target), rate: Number(editing.rate), actorId: user!.id }, permissions);
                  setEditing(null);
                });
              }}
            >
              <label style={column}>{t("gas.sellers.target")}<input style={inputStyle} type="number" min="0" step="1" value={editing.target} onChange={(e) => setEditing({ ...editing, target: e.target.value })} required /></label>
              <label style={column}>{t("gas.sellers.rate")}<input style={inputStyle} type="number" min="0" max="100" step="any" value={editing.rate} onChange={(e) => setEditing({ ...editing, rate: e.target.value })} required /></label>
              <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
              <button type="button" style={secondary} onClick={() => setEditing(null)}>{t("gas.common.cancel")}</button>
            </form>
          )}
          {paying?.row.userId === r.userId && (
            <form
              style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}
              onSubmit={(e) => {
                e.preventDefault();
                if (currentStoreId == null) return;
                if (paying.method === "cash" && session === null) { setNeedCash(true); return; }
                void run(async () => {
                  await paySellerCommission(db, { storeId: currentStoreId, userId: r.userId, period, amount: Number(paying.amount), method: paying.method, mobile: toMobileChannel(paying.method, channel), actorId: user!.id }, permissions);
                  setPaying(null);
                  setChannel(NO_MOBILE_CHANNEL);
                });
              }}
            >
              <input style={inputStyle} type="number" min="1" step="any" aria-label={t("gas.sellers.amount")} value={paying.amount} onChange={(e) => setPaying({ ...paying, amount: e.target.value })} required />
              <select style={inputStyle} value={paying.method} onChange={(e) => setPaying({ ...paying, method: e.target.value as SellerPayoutMethod })}>
                <option value="cash">{t("gas.sale.cash")}</option>
                <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
                <option value="card">{t("gas.sale.card")}</option>
              </select>
              <MobileAccountField method={paying.method} value={channel} onChange={setChannel} />
              <button type="submit" style={primaryButtonStyle}>{t("gas.sellers.pay")}</button>
              <button type="button" style={secondary} onClick={() => setPaying(null)}>{t("gas.common.cancel")}</button>
            </form>
          )}
          {payouts.filter((p) => p.userId === r.userId).map((p) => (
            <div key={p.id} style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 13 }}>
              <span style={p.cancelledAt ? { textDecoration: "line-through" } : undefined}>{t("gas.sellers.paidLine", { amount: formatMoney(p.amount), day: p.createdAt.slice(0, 10) })}</span>
              {!p.cancelledAt && hasPermission(permissions, "delete_expenses") && (
                <button type="button" style={secondary} onClick={() => { const reason = window.prompt(t("gas.sellers.cancelReason")); if (reason) void run(() => cancelSellerPayout(db, { payoutId: p.id, reason, actorId: user!.id }, permissions)); }}>{t("gas.sellers.cancelPayout")}</button>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

import {
  cancelManualDebt, cancelManualDebtPayment, createManualDebt, getExpenseCategories, getExpenseCategoryDisplayName, getSettings,
  hasPermission, listManualDebts, payManualDebt, type ManualDebtMethod, type ManualDebtRow,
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
const emptyForm = { party: "", motive: "", category: "Loyer", amount: "", dueDate: "" };

// Dettes saisies à la main (loyer, salaire dû, facture) : la charge compte à la saisie, le paiement solde la dette.
export function GasDebtsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const canCancel = hasPermission(permissions, "delete_expenses");
  const [rows, setRows] = useState<ManualDebtRow[]>([]);
  const [categories, setCategories] = useState<string[]>([]);
  const [form, setForm] = useState(emptyForm);
  const [paying, setPaying] = useState<{ id: number; amount: string; method: ManualDebtMethod } | null>(null);
  const [channel, setChannel] = useState(NO_MOBILE_CHANNEL);
  const [needCash, setNeedCash] = useState(false);
  const [showSettled, setShowSettled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { session, open } = useCashSession(currentStoreId);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [debts, settings] = await Promise.all([listManualDebts(db, currentStoreId, user?.permissions ?? {}), getSettings(db)]);
    setRows(debts);
    setCategories(getExpenseCategories(settings.sectorType));
  }, [db, currentStoreId, user]);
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
  const askReason = (action: (reason: string) => Promise<unknown>) => {
    const reason = window.prompt(t("gas.debts.cancelReason"));
    if (reason) void run(() => action(reason));
  };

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

  const visible = rows.filter((r) => showSettled || r.due > 0);
  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.debts.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.debts.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}
      <form
        style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (currentStoreId == null || !user) return;
          void run(async () => {
            await createManualDebt(db, { storeId: currentStoreId, party: form.party, motive: form.motive, category: form.category, amount: Number(form.amount), dueDate: form.dueDate, userId: user.id }, permissions);
            setForm(emptyForm);
          });
        }}
      >
        <strong>{t("gas.debts.new")}</strong>
        <input style={inputStyle} placeholder={t("gas.debts.party")} aria-label={t("gas.debts.party")} value={form.party} onChange={(e) => setForm({ ...form, party: e.target.value })} required />
        <input style={inputStyle} placeholder={t("gas.debts.motive")} aria-label={t("gas.debts.motive")} value={form.motive} onChange={(e) => setForm({ ...form, motive: e.target.value })} required />
        <select style={inputStyle} aria-label={t("gas.debts.category")} value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
          {categories.map((c) => <option key={c} value={c}>{getExpenseCategoryDisplayName(c)}</option>)}
        </select>
        <input style={inputStyle} type="number" min="1" step="any" placeholder={t("gas.debts.amount")} aria-label={t("gas.debts.amount")} value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} required />
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
          {t("gas.debts.dueDate")}
          <input style={inputStyle} type="date" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} />
        </label>
        <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
      </form>

      <label style={{ display: "flex", gap: 6, fontSize: 13 }}>
        <input type="checkbox" checked={showSettled} onChange={(e) => setShowSettled(e.target.checked)} /> {t("gas.debts.showSettled")}
      </label>
      <p><strong>{t("gas.debts.total", { amount: formatMoney(rows.reduce((n, r) => n + r.due, 0)) })}</strong></p>
      {visible.length === 0 && <p>{t("gas.debts.none")}</p>}
      {visible.map((r) => (
        <div key={r.id} style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 6, marginBottom: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ textDecoration: r.cancelledAt ? "line-through" : undefined }}>{r.party} — {r.motive}</strong>
            <strong>{formatMoney(r.due)}</strong>
          </div>
          <small style={{ color: "var(--color-text-muted)" }}>
            {t("gas.debts.detail", { amount: formatMoney(r.amount), paid: formatMoney(r.paid), category: getExpenseCategoryDisplayName(r.category) })}
            {r.dueDate ? ` · ${t("gas.debts.dueOn", { day: r.dueDate })}` : ""}
            {r.cancelReason ? ` · ${t("gas.debts.cancelled", { reason: r.cancelReason })}` : ""}
          </small>
          {r.overdue && <span style={{ ...badgeStyle("danger"), alignSelf: "flex-start" }}>{t("gas.debts.overdue")}</span>}
          {r.due > 0 && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" style={primaryButtonStyle} onClick={() => setPaying({ id: r.id, amount: String(r.due), method: "cash" })}>{t("gas.debts.pay")}</button>
              {canCancel && r.paid === 0 && <button type="button" style={secondary} onClick={() => askReason((reason) => cancelManualDebt(db, { debtId: r.id, reason, userId: user!.id }, permissions))}>{t("gas.debts.cancelDebt")}</button>}
            </div>
          )}
          {paying?.id === r.id && (
            <form
              style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
              onSubmit={(e) => {
                e.preventDefault();
                if (paying.method === "cash" && session === null) { setNeedCash(true); return; }
                void run(async () => {
                  await payManualDebt(db, { debtId: r.id, amount: Number(paying.amount), method: paying.method, mobile: toMobileChannel(paying.method, channel), userId: user!.id }, permissions);
                  setPaying(null);
                  setChannel(NO_MOBILE_CHANNEL);
                });
              }}
            >
              <input style={inputStyle} type="number" min="1" step="any" aria-label={t("gas.debts.amount")} value={paying.amount} onChange={(e) => setPaying({ ...paying, amount: e.target.value })} required />
              <select style={inputStyle} value={paying.method} onChange={(e) => setPaying({ ...paying, method: e.target.value as ManualDebtMethod })}>
                <option value="cash">{t("gas.sale.cash")}</option>
                <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
                <option value="card">{t("gas.sale.card")}</option>
              </select>
              <MobileAccountField method={paying.method} value={channel} onChange={setChannel} />
              <button type="submit" style={primaryButtonStyle}>{t("gas.debts.pay")}</button>
              <button type="button" style={secondary} onClick={() => setPaying(null)}>{t("gas.common.cancel")}</button>
            </form>
          )}
          {r.payments.map((p) => (
            <div key={p.id} style={{ display: "flex", gap: 8, flexWrap: "wrap", fontSize: 13 }}>
              <span style={p.cancelledAt ? { textDecoration: "line-through" } : undefined}>{t("gas.debts.paidLine", { amount: formatMoney(p.amount), day: p.createdAt.slice(0, 10) })}</span>
              {!p.cancelledAt && canCancel && <button type="button" style={secondary} onClick={() => askReason((reason) => cancelManualDebtPayment(db, { paymentId: p.id, reason, userId: user!.id }, permissions))}>{t("gas.debts.cancelPayment")}</button>}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

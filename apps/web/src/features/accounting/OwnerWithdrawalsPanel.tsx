import {
  cancelOwnerWithdrawal,
  hasPermission,
  isRelayDevice,
  listOwnerWithdrawals,
  OWNER_WITHDRAWAL_METHODS,
  recordOwnerWithdrawal,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatAmount } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

type Row = Awaited<ReturnType<typeof listOwnerWithdrawals>>[number];

export function OwnerWithdrawalsPanel() {
  const db = useDatabase();
  const { t } = useTranslation();
  const { user, currentStoreId } = useAuth();
  const relay = isRelayDevice();
  const allowed = hasPermission(user?.permissions ?? {}, "manage_owner_withdrawals");
  const [rows, setRows] = useState<Row[]>([]);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<string>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [note, setNote] = useState("");
  const [cancelling, setCancelling] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    if (user && allowed) setRows(await listOwnerWithdrawals(db, user.permissions));
  }, [db, user, allowed]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!allowed || !user) return null;

  const methodLabel = (m: string) => t([`sales.paymentMethods.${m}`, `expenses.paymentMethods.${m}`], { defaultValue: m });

  const run = async (action: () => Promise<unknown>, done: () => void) => {
    setError(null);
    setSaving(true);
    try {
      await action();
      done();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const total = rows.filter((r) => !r.cancelledAt).reduce((sum, r) => sum + r.amount, 0);

  return (
    <>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("accounting.withdrawals.hint")}</p>
      {relay && <p style={{ color: "var(--color-warning)" }}>{t("accounting.withdrawals.relay")}</p>}
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      <div style={cardStyle}>
        <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.withdrawals.total")}</span>
        <strong style={{ fontSize: 22 }}>{formatAmount(total)}</strong>
      </div>
      {!relay && (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (currentStoreId == null) return;
            void run(
              () => recordOwnerWithdrawal(db, { amount: Number(amount), method, mobile: toMobileChannel(method, mobileChannel), note, userId: user.id, storeId: currentStoreId }, user.permissions),
              () => {
                setAmount("");
                setNote("");
              },
            );
          }}
        >
          <strong>{t("accounting.withdrawals.new")}</strong>
          <label>
            {t("accounting.withdrawals.amount")}
            <input style={inputStyle} type="number" min="0" step="any" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required />
          </label>
          <label>
            {t("accounting.withdrawals.method")}
            <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value)}>
              {OWNER_WITHDRAWAL_METHODS.map((m) => (
                <option key={m} value={m}>{methodLabel(m)}</option>
              ))}
            </select>
            <MobileAccountField method={method} value={mobileChannel} onChange={setMobileChannel} />
          </label>
          <label>
            {t("accounting.withdrawals.note")}
            <input style={inputStyle} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <button type="submit" style={{ ...primaryButtonStyle, alignSelf: "flex-start" }} disabled={saving || !(Number(amount) > 0)}>
            {t("accounting.withdrawals.save")}
          </button>
        </form>
      )}
      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("accounting.date")}</th>
              <th style={thStyle}>{t("accounting.amount")}</th>
              <th style={thStyle}>{t("accounting.withdrawals.method")}</th>
              <th style={thStyle}>{t("accounting.withdrawals.detail")}</th>
              <th style={thStyle} />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={tdStyle}>{formatDateTime(r.createdAt)}</td>
                <td style={{ ...tdStyle, textDecoration: r.cancelledAt ? "line-through" : "none" }}>{formatAmount(r.amount)}</td>
                <td style={tdStyle}>{methodLabel(r.method)}</td>
                <td style={tdStyle}>
                  {r.createdByName ?? "—"}
                  {r.note ? ` — ${r.note}` : ""}
                  {r.cancelledAt && <div style={{ color: "var(--color-danger)" }}>{t("accounting.withdrawals.cancelled", { reason: r.cancelReason })}</div>}
                </td>
                <td style={tdStyle}>
                  {!relay && !r.cancelledAt && cancelling !== r.id && (
                    <button type="button" style={secondaryButtonStyle} onClick={() => { setCancelling(r.id); setReason(""); }}>{t("accounting.withdrawals.cancel")}</button>
                  )}
                  {cancelling === r.id && (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <input style={inputStyle} aria-label={t("accounting.withdrawals.reason")} placeholder={t("accounting.withdrawals.reason")} value={reason} onChange={(e) => setReason(e.target.value)} />
                      <button type="button" style={primaryButtonStyle} disabled={saving} onClick={() => void run(() => cancelOwnerWithdrawal(db, { id: r.id, reason, userId: user.id }, user.permissions), () => setCancelling(null))}>
                        {t("accounting.withdrawals.confirmCancel")}
                      </button>
                      <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling(null)}>{t("accounting.withdrawals.back")}</button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td style={tdStyle} colSpan={5}>{t("accounting.withdrawals.none")}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}

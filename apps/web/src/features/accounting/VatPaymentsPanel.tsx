import {
  cancelVatPayment,
  getVatPosition,
  hasPermission,
  isRelayDevice,
  listVatPayments,
  recordVatPayment,
  utcToLocalDay,
  VAT_PAYMENT_METHODS,
  type VatPaymentRow,
  type VatPosition,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatAmount } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

const today = () => utcToLocalDay(new Date().toISOString());

// Mois précédent : la période qu'on déclare le plus souvent.
function previousMonth(): { from: string; to: string } {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1, 12);
  const last = new Date(now.getFullYear(), now.getMonth(), 0, 12);
  return { from: utcToLocalDay(first.toISOString()), to: utcToLocalDay(last.toISOString()) };
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div
      style={{ position: "fixed", inset: 0, background: "rgba(0, 0, 0, 0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ ...cardStyle, width: "min(480px, 100%)", maxHeight: "85vh", overflowY: "auto", marginTop: 0 }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 style={{ margin: 0 }}>{title}</h2>
        {children}
      </div>
    </div>
  );
}

export function VatPaymentsPanel() {
  const db = useDatabase();
  const { t } = useTranslation();
  const { user, currentStoreId } = useAuth();
  const relay = isRelayDevice();
  const canManage = hasPermission(user?.permissions ?? {}, "manage_vat_payments") && !relay;

  const [position, setPosition] = useState<VatPosition | null>(null);
  const [rows, setRows] = useState<VatPaymentRow[]>([]);
  const [formOpen, setFormOpen] = useState(false);
  const [cancelling, setCancelling] = useState<VatPaymentRow | null>(null);
  const [date, setDate] = useState(today());
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<string>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [periodFrom, setPeriodFrom] = useState(previousMonth().from);
  const [periodTo, setPeriodTo] = useState(previousMonth().to);
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    const [vat, payments] = await Promise.all([getVatPosition(db, today()), listVatPayments(db)]);
    setPosition(vat);
    setRows(payments);
  }, [db]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const methodLabel = (m: string) => t([`sales.paymentMethods.${m}`, `expenses.paymentMethods.${m}`], { defaultValue: m });

  const openForm = () => {
    setDate(today());
    setAmount("");
    setMethod("cash");
    setPeriodFrom(previousMonth().from);
    setPeriodTo(previousMonth().to);
    setNote("");
    setError(null);
    setFormOpen(true);
  };

  const run = async (action: () => Promise<unknown>, done: () => void) => {
    setError(null);
    setSaving(true);
    try {
      await action();
      done();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("accounting.vat.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const save = () => {
    const value = Number(amount);
    if (!value || value <= 0) {
      setError(t("accounting.vat.amountPositive"));
      return;
    }
    if (!user || currentStoreId == null) return;
    run(
      () =>
        recordVatPayment(
          db,
          { paymentDate: date, periodFrom, periodTo, amount: value, method, mobile: toMobileChannel(method, mobileChannel), note, userId: user.id, storeId: currentStoreId },
          user.permissions,
        ),
      () => setFormOpen(false),
    );
  };

  const confirmCancel = () => {
    if (!user || !cancelling) return;
    run(
      () => cancelVatPayment(db, { id: cancelling.id, reason, userId: user.id }, user.permissions),
      () => setCancelling(null),
    );
  };

  const due = position?.due ?? 0;

  return (
    <>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("accounting.vat.hint")}</p>
      {relay && <p style={{ color: "var(--color-warning)" }}>{t("accounting.vat.relay")}</p>}

      {position && (
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
          <div style={cardStyle}>
            <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.vat.collected")}</span>
            <strong style={{ fontSize: 22 }}>{formatAmount(position.collected)}</strong>
          </div>
          <div style={cardStyle}>
            <span style={{ color: "var(--color-text-muted)" }}>{t("accounting.vat.paid")}</span>
            <strong style={{ fontSize: 22 }}>{formatAmount(position.paid)}</strong>
          </div>
          <div style={cardStyle}>
            <span style={{ color: "var(--color-text-muted)" }}>{t(due < 0 ? "accounting.vat.credit" : "accounting.vat.due")}</span>
            <strong style={{ fontSize: 22 }}>{formatAmount(Math.abs(due))}</strong>
          </div>
        </div>
      )}

      {canManage && (
        <div style={{ marginTop: 16 }}>
          <button style={primaryButtonStyle} onClick={openForm}>
            {t("accounting.vat.new")}
          </button>
        </div>
      )}

      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("accounting.date")}</th>
              <th style={thStyle}>{t("accounting.vat.period")}</th>
              <th style={thStyle}>{t("accounting.amount")}</th>
              <th style={thStyle}>{t("accounting.vat.method")}</th>
              <th style={thStyle}>{t("accounting.vat.status")}</th>
              {canManage && <th style={thStyle} />}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={{ ...tdStyle, whiteSpace: "nowrap" }}>{r.paymentDate}</td>
                <td style={tdStyle}>
                  {r.periodFrom} → {r.periodTo}
                  {r.note && <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{r.note}</div>}
                </td>
                <td style={{ ...tdStyle, textDecoration: r.cancelledAt ? "line-through" : "none" }}>{formatAmount(r.amount)}</td>
                <td style={tdStyle}>{methodLabel(r.method)}</td>
                <td style={tdStyle}>
                  {r.cancelledAt ? (
                    <span style={{ color: "var(--color-danger)" }}>
                      {t("accounting.vat.cancelled", { date: formatDateTime(r.cancelledAt), name: r.cancelledByName ?? "—", reason: r.cancelReason ?? "" })}
                    </span>
                  ) : (
                    t("accounting.vat.valid")
                  )}
                  <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("accounting.vat.recordedBy", { name: r.createdByName ?? "—" })}</div>
                </td>
                {canManage && (
                  <td style={tdStyle}>
                    {!r.cancelledAt && (
                      <button
                        style={secondaryButtonStyle}
                        onClick={() => {
                          setReason("");
                          setError(null);
                          setCancelling(r);
                        }}
                      >
                        {t("accounting.vat.cancelAction")}
                      </button>
                    )}
                  </td>
                )}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td style={tdStyle} colSpan={canManage ? 6 : 5}>
                  {t("accounting.vat.none")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {formOpen && (
        <Dialog title={t("accounting.vat.formTitle")} onClose={() => setFormOpen(false)}>
          <label>
            {t("accounting.vat.date")}
            <input style={inputStyle} type="date" max={today()} value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <label>
            {t("accounting.vat.amount")}
            <input style={inputStyle} type="number" min="0" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          {Number(amount) > Math.max(0, due) && <p style={{ color: "var(--color-warning)", margin: 0 }}>{t("accounting.vat.over")}</p>}
          <label>
            {t("accounting.vat.method")}
            <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value)}>
              {VAT_PAYMENT_METHODS.map((m) => (
                <option key={m} value={m}>
                  {methodLabel(m)}
                </option>
              ))}
            </select>
            <MobileAccountField method={method} value={mobileChannel} onChange={setMobileChannel} />
          </label>
          <label>
            {t("accounting.vat.periodFrom")}
            <input style={inputStyle} type="date" value={periodFrom} onChange={(e) => setPeriodFrom(e.target.value)} />
          </label>
          <label>
            {t("accounting.vat.periodTo")}
            <input style={inputStyle} type="date" value={periodTo} onChange={(e) => setPeriodTo(e.target.value)} />
          </label>
          <label>
            {t("accounting.vat.note")}
            <input style={inputStyle} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          {error && <p style={{ color: "var(--color-danger)", margin: 0 }}>{error}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button style={primaryButtonStyle} disabled={saving} onClick={save}>
              {t("accounting.vat.save")}
            </button>
            <button style={secondaryButtonStyle} onClick={() => setFormOpen(false)}>
              {t("accounting.vat.dismiss")}
            </button>
          </div>
        </Dialog>
      )}

      {cancelling && (
        <Dialog title={t("accounting.vat.cancelTitle")} onClose={() => setCancelling(null)}>
          <p style={{ margin: 0 }}>{t("accounting.vat.cancelExplain", { date: cancelling.paymentDate, amount: formatAmount(cancelling.amount) })}</p>
          <label>
            {t("accounting.vat.cancelReason")}
            <input style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          {error && <p style={{ color: "var(--color-danger)", margin: 0 }}>{error}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button style={primaryButtonStyle} disabled={saving} onClick={confirmCancel}>
              {t("accounting.vat.cancelConfirm")}
            </button>
            <button style={secondaryButtonStyle} onClick={() => setCancelling(null)}>
              {t("accounting.vat.close")}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}

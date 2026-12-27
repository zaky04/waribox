import {
  assignServiceStaff,
  cancelCommissionPayout,
  getCommissionStatement,
  hasPermission,
  listCommissionRules,
  listCommissionSummaries,
  listSalonServices,
  listUnassignedServices,
  payCommission,
  saveSalonStaff,
  setCommissionRule,
  todayISO,
  type CommissionKind,
  type CommissionPayoutMethod,
  type CommissionStatement,
  type CommissionSummary,
  type SalonCommissionRule,
  type SalonServiceEntry,
  type SalonStaff,
  type UnassignedService,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const METHODS: CommissionPayoutMethod[] = ["cash", "mobile_money", "card"];
const EMPTY_STAFF = { name: "", kind: "percent" as CommissionKind, value: "", isActive: true };

export function SalonCommissionsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId: storeId } = useAuth();
  const [from, setFrom] = useState(() => `${todayISO().slice(0, 8)}01`);
  const [to, setTo] = useState(() => todayISO());
  const [summaries, setSummaries] = useState<CommissionSummary[]>([]);
  const [unassigned, setUnassigned] = useState<UnassignedService[]>([]);
  const [services, setServices] = useState<SalonServiceEntry[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [statement, setStatement] = useState<CommissionStatement | null>(null);
  const [rules, setRules] = useState<SalonCommissionRule[]>([]);
  // null = formulaire fermé ; "new" = nouvel employé ; sinon l'employé corrigé.
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [staffForm, setStaffForm] = useState(EMPTY_STAFF);
  const [pay, setPay] = useState<{ amount: string; method: CommissionPayoutMethod } | null>(null);
  const [cancelling, setCancelling] = useState<{ payoutId: number; reason: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const permissions = user?.permissions ?? {};

  const refresh = useCallback(async () => {
    if (!user || !storeId || !from || !to) return;
    const [list, missing, catalogue] = await Promise.all([
      listCommissionSummaries(db, { storeId, from, to }, user.permissions),
      listUnassignedServices(db, { storeId, from, to }, user.permissions),
      listSalonServices(db),
    ]);
    setSummaries(list);
    setUnassigned(missing);
    setServices(catalogue);
    if (selected != null && list.some((s) => s.staff.id === selected)) {
      setStatement(await getCommissionStatement(db, { staffId: selected, from, to }, user.permissions));
      setRules(await listCommissionRules(db, selected));
    } else {
      setStatement(null);
    }
  }, [db, user, storeId, from, to, selected]);

  const fail = useCallback((err: unknown) => setError(err instanceof Error ? err.message : t("salon.commissions.failed")), [t]);
  useEffect(() => {
    refresh().catch(fail);
  }, [refresh, fail]);

  const act = async (action: () => Promise<unknown>, done?: string) => {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      await action();
      if (done) setMessage(done);
    } catch (err) {
      fail(err);
    } finally {
      await refresh().catch(fail);
      setSaving(false);
    }
  };

  const openStaff = (staff: SalonStaff | null) => {
    setError(null);
    setEditing(staff ? staff.id : "new");
    setStaffForm(staff ? { name: staff.name, kind: staff.commissionKind as CommissionKind, value: String(staff.commissionValue), isActive: staff.isActive } : EMPTY_STAFF);
  };

  const submitStaff = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !storeId) return;
    void act(async () => {
      await saveSalonStaff(
        db,
        {
          id: editing === "new" ? undefined : editing!,
          storeId,
          name: staffForm.name,
          commissionKind: staffForm.kind,
          commissionValue: Number(staffForm.value) || 0,
          isActive: staffForm.isActive,
          userId: user.id,
        },
        user.permissions,
      );
      setEditing(null);
    });
  };

  const rateLabel = (kind: string, value: number) => (kind === "percent" ? `${value} %` : t("salon.commissions.perService", { amount: formatMoney(value) }));

  const saveRule = (variantId: number, kind: string, raw: string) => {
    if (!user || selected == null) return;
    const rate = raw.trim() === "" ? null : { kind: kind as CommissionKind, value: Number(raw) };
    void act(() => setCommissionRule(db, { staffId: selected, variantId, rate, userId: user.id }, user.permissions));
  };

  return (
    <main style={pageStyle}>
      <h2>{t("salon.commissions.title")}</h2>
      <div style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        <label>
          {t("salon.commissions.from")}
          <input type="date" style={inputStyle} value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
        </label>
        <label>
          {t("salon.commissions.to")}
          <input type="date" style={inputStyle} value={to} onChange={(e) => e.target.value && setTo(e.target.value)} />
        </label>
      </div>
      {message && <p style={{ color: "var(--color-success)" }}>{message}</p>}
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

      <div style={cardStyle}>
        <h3 style={{ margin: 0 }}>{t("salon.commissions.staffTitle")}</h3>
        {summaries.length === 0 && <p style={{ color: "var(--color-text-muted)", margin: 0 }}>{t("salon.commissions.empty")}</p>}
        {summaries.length > 0 && (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("salon.commissions.staffName")}</th>
                  <th style={thStyle}>{t("salon.commissions.kind")}</th>
                  <th style={thStyle}>{t("salon.commissions.earned")}</th>
                  <th style={thStyle}>{t("salon.commissions.due")}</th>
                  <th style={thStyle} />
                </tr>
              </thead>
              <tbody>
                {summaries.map(({ staff, earned, due }) => (
                  <tr key={staff.id}>
                    <td style={tdStyle}>
                      <button
                        type="button"
                        style={secondaryButtonStyle}
                        aria-pressed={selected === staff.id}
                        onClick={() => {
                          setSelected(staff.id);
                          setPay(null);
                          setCancelling(null);
                          setMessage(null);
                        }}
                      >
                        {staff.name}
                      </button>
                      {!staff.isActive && <span style={{ color: "var(--color-text-muted)" }}> ({t("salon.commissions.inactive")})</span>}
                    </td>
                    <td style={tdStyle}>{rateLabel(staff.commissionKind, staff.commissionValue)}</td>
                    <td style={tdStyle}>{formatMoney(earned)}</td>
                    <td style={tdStyle}>
                      {formatMoney(due)}
                      {due < 0 && <span style={{ color: "var(--color-warning)" }}> ({t("salon.commissions.overpaid")})</span>}
                    </td>
                    <td style={tdStyle}>
                      <button type="button" style={secondaryButtonStyle} onClick={() => openStaff(staff)}>
                        {t("salon.common.edit")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {editing === null ? (
          <button type="button" style={primaryButtonStyle} onClick={() => openStaff(null)}>
            {t("salon.commissions.newStaff")}
          </button>
        ) : (
          <form onSubmit={submitStaff} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <label>
              {t("salon.commissions.staffName")}
              <input style={inputStyle} value={staffForm.name} onChange={(e) => setStaffForm({ ...staffForm, name: e.target.value })} required autoFocus />
            </label>
            <label>
              {t("salon.commissions.kind")}
              <select style={inputStyle} value={staffForm.kind} onChange={(e) => setStaffForm({ ...staffForm, kind: e.target.value as CommissionKind })}>
                <option value="percent">{t("salon.commissions.percent")}</option>
                <option value="amount">{t("salon.commissions.amount")}</option>
              </select>
            </label>
            <label>
              {t("salon.commissions.value")}
              <input type="number" min="0" step="any" style={inputStyle} value={staffForm.value} onChange={(e) => setStaffForm({ ...staffForm, value: e.target.value })} />
            </label>
            <label>
              <input type="checkbox" checked={staffForm.isActive} onChange={(e) => setStaffForm({ ...staffForm, isActive: e.target.checked })} />{" "}
              {t("salon.commissions.active")}
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="submit" style={primaryButtonStyle} disabled={saving}>
                {t("salon.common.save")}
              </button>
              <button type="button" style={secondaryButtonStyle} onClick={() => setEditing(null)}>
                {t("salon.common.cancel")}
              </button>
            </div>
          </form>
        )}
      </div>

      {statement && (
        <div style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <h3 style={{ margin: 0 }}>{t("salon.commissions.statement", { name: statement.staff.name })}</h3>
            <button type="button" style={secondaryButtonStyle} onClick={() => setSelected(null)}>
              {t("salon.common.close")}
            </button>
          </div>
          {statement.lines.length === 0 ? (
            <p style={{ color: "var(--color-text-muted)", margin: 0 }}>{t("salon.commissions.noLines")}</p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>{t("salon.commissions.sale")}</th>
                    <th style={thStyle}>{t("salon.commissions.service")}</th>
                    <th style={thStyle}>{t("salon.commissions.quantity")}</th>
                    <th style={thStyle}>{t("salon.commissions.base")}</th>
                    <th style={thStyle}>{t("salon.commissions.commission")}</th>
                  </tr>
                </thead>
                <tbody>
                  {statement.lines.map((line) => (
                    <tr key={line.entryId}>
                      <td style={tdStyle}>
                        {line.saleNumber}
                        <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{formatDateTime(line.at)}</div>
                      </td>
                      <td style={tdStyle}>
                        {line.name}
                        {line.isRefund && <span style={{ color: "var(--color-warning)" }}> ({t("salon.commissions.refund")})</span>}
                      </td>
                      <td style={tdStyle}>{Number(line.quantity.toFixed(2))}</td>
                      <td style={tdStyle}>{formatMoney(line.baseAmount)}</td>
                      <td style={tdStyle}>{formatMoney(line.commission)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {statement.due > 0 &&
            (pay === null ? (
              <button type="button" style={primaryButtonStyle} onClick={() => setPay({ amount: String(statement.due), method: "cash" })}>
                {t("salon.commissions.pay")}
              </button>
            ) : (
              <form
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const amount = Number(pay.amount);
                  if (!user || !window.confirm(t("salon.commissions.confirmPay", { amount: formatMoney(amount), name: statement.staff.name }))) return;
                  void act(async () => {
                    await approval.run((a) =>
                      payCommission(db, { staffId: statement.staff.id, from, to, amount, method: pay.method, userId: user.id, approval: a }, user.permissions),
                    );
                    setPay(null);
                  }, t("salon.commissions.paid"));
                }}
              >
                <label>
                  {t("salon.commissions.payAmount")}
                  <input type="number" min="0" step="any" style={inputStyle} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} required />
                </label>
                <label>
                  {t("salon.commissions.method")}
                  <select style={inputStyle} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value as CommissionPayoutMethod })}>
                    {METHODS.map((m) => (
                      <option key={m} value={m}>
                        {t(`salon.checkout.${m}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="submit" style={primaryButtonStyle} disabled={saving}>
                    {t("salon.commissions.pay")}
                  </button>
                  <button type="button" style={secondaryButtonStyle} onClick={() => setPay(null)}>
                    {t("salon.common.cancel")}
                  </button>
                </div>
              </form>
            ))}

          {statement.payouts.length > 0 && (
            <div>
              <h4>{t("salon.commissions.payouts")}</h4>
              {statement.payouts.map((p) => (
                <div key={p.id} style={{ borderTop: "1px solid var(--color-border)", padding: "8px 0" }}>
                  {formatDateTime(p.createdAt)} — <strong>{formatMoney(p.amount)}</strong> ({t(`salon.checkout.${p.method as CommissionPayoutMethod}`)}, {p.periodFrom} – {p.periodTo})
                  {p.cancelledAt && <div style={{ color: "var(--color-text-muted)" }}>{t("salon.commissions.cancelled", { reason: p.cancelReason })}</div>}
                  {!p.cancelledAt &&
                    hasPermission(permissions, "delete_expenses") &&
                    (cancelling?.payoutId === p.id ? (
                      <form
                        style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!user) return;
                          void act(async () => {
                            await approval.run((a) => cancelCommissionPayout(db, { payoutId: p.id, reason: cancelling.reason, userId: user.id, approval: a }, user.permissions));
                            setCancelling(null);
                          });
                        }}
                      >
                        <label style={{ flex: 1, minWidth: 200 }}>
                          {t("salon.commissions.cancelReason")}
                          <input style={inputStyle} value={cancelling.reason} onChange={(e) => setCancelling({ payoutId: p.id, reason: e.target.value })} required autoFocus />
                        </label>
                        <button type="submit" style={primaryButtonStyle} disabled={saving}>
                          {t("salon.commissions.confirmCancel")}
                        </button>
                        <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling(null)}>
                          {t("salon.common.close")}
                        </button>
                      </form>
                    ) : (
                      <div>
                        <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling({ payoutId: p.id, reason: "" })}>
                          {t("salon.commissions.cancelPayout")}
                        </button>
                      </div>
                    ))}
                </div>
              ))}
            </div>
          )}

          {services.length > 0 && (
            <details>
              <summary>{t("salon.commissions.rules")}</summary>
              {services.map((s) => {
                const rule = rules.find((r) => r.variantId === s.variantId);
                const kind = rule?.kind ?? statement.staff.commissionKind;
                return (
                  <div key={`${statement.staff.id}-${s.variantId}-${rule?.kind}-${rule?.value}`} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", marginTop: 8 }}>
                    <span style={{ flex: 1, minWidth: 140 }}>{s.name}</span>
                    <select
                      style={{ ...inputStyle, width: "auto", marginTop: 0 }}
                      aria-label={t("salon.commissions.kind")}
                      defaultValue={kind}
                      onChange={(e) => {
                        if (rule) saveRule(s.variantId, e.target.value, String(rule.value));
                      }}
                      id={`salon-kind-${s.variantId}`}
                    >
                      <option value="percent">{t("salon.commissions.percent")}</option>
                      <option value="amount">{t("salon.commissions.amount")}</option>
                    </select>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      style={{ ...inputStyle, width: 120, marginTop: 0 }}
                      aria-label={t("salon.commissions.rateOf", { name: s.name, rate: rateLabel(kind, rule?.value ?? statement.staff.commissionValue) })}
                      placeholder={t("salon.commissions.defaultRate")}
                      defaultValue={rule?.value ?? ""}
                      onBlur={(e) => {
                        const next = e.target.value;
                        if (next === String(rule?.value ?? "")) return;
                        const select = document.getElementById(`salon-kind-${s.variantId}`) as HTMLSelectElement;
                        saveRule(s.variantId, select.value, next);
                      }}
                    />
                  </div>
                );
              })}
            </details>
          )}
        </div>
      )}

      {unassigned.length > 0 && (
        <div style={cardStyle}>
          <h3 style={{ margin: 0 }}>{t("salon.commissions.unassigned")}</h3>
          {unassigned.map((u) => (
            <div key={u.saleItemId} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <span style={{ flex: 1 }}>
                {u.saleNumber} · {formatDateTime(u.soldAt)} — {u.quantity} × {u.name} ({formatMoney(u.total)})
              </span>
              <select
                style={{ ...inputStyle, width: "auto", marginTop: 0 }}
                value=""
                disabled={saving}
                onChange={(e) => {
                  const staffId = Number(e.target.value);
                  if (user && staffId) void act(() => assignServiceStaff(db, { saleItemId: u.saleItemId, staffId, userId: user.id }, user.permissions));
                }}
              >
                <option value="">{t("salon.commissions.assign")}</option>
                {summaries
                  .filter((s) => s.staff.isActive)
                  .map((s) => (
                    <option key={s.staff.id} value={s.staff.id}>
                      {s.staff.name}
                    </option>
                  ))}
              </select>
            </div>
          ))}
        </div>
      )}
    </main>
  );
}

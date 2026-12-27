import {
  addBonus, addDeduction, cancelAdvance, cancelBonus, cancelDeduction, cancelPayslip, createAdvance, currentPeriod, getAdvanceMaxPercent, getProvision, hasPermission,
  listCountShortfalls, listFixedCharges, listPayrollLedger, listPayrollStaff, listPayslips, listUsers, payPayslip, removeFixedCharge, saveFixedCharge, savePayrollStaff,
  setAdvanceMaxPercent, DEDUCTION_CAP_RATIO,
  type CountShortfall, type FixedCharge, type PayrollAdvance, type PayrollBonus, type PayrollDeduction, type PayrollStaff, type Payslip, type Provision,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { BackToHomeButton } from "../../components/BackToHomeButton";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

type Method = "cash" | "mobile_money" | "card";
type Ledger = { advances: PayrollAdvance[]; bonuses: PayrollBonus[]; deductions: PayrollDeduction[] };

const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const secondary = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const stack = { ...cardStyle, display: "flex", flexDirection: "column", alignItems: "stretch", gap: 8 } as const;
const line = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;

// Paie du dépôt de gaz : fiches du mois, employés, avances, primes, retenues (dont les manques du comptage du soir) et
// provision des charges fixes. Réservé au droit « manage_payroll » : ce sont des données sensibles.
export function GasPayrollPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId } = useAuth();
  const storeId = currentStoreId ?? undefined;
  const perms = user?.permissions ?? {};
  const allowed = hasPermission(perms, "manage_payroll");

  const [period, setPeriod] = useState(currentPeriod());
  const [slips, setSlips] = useState<Payslip[]>([]);
  const [staff, setStaff] = useState<PayrollStaff[]>([]);
  const [ledger, setLedger] = useState<Ledger>({ advances: [], bonuses: [], deductions: [] });
  const [shortfalls, setShortfalls] = useState<CountShortfall[]>([]);
  const [charges, setCharges] = useState<FixedCharge[]>([]);
  const [provision, setProvision] = useState<Provision | null>(null);
  const [users, setUsers] = useState<{ id: number; fullName: string }[]>([]);
  const [maxPercent, setMaxPercent] = useState("50");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [method, setMethod] = useState<Method>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [staffForm, setStaffForm] = useState({ id: 0, name: "", job: "", userId: "", baseSalary: "", active: true });
  const [advance, setAdvance] = useState({ staffId: "", amount: "", note: "" });
  const [bonus, setBonus] = useState({ staffId: "", amount: "", reason: "" });
  const [deduction, setDeduction] = useState({ staffId: "", amount: "", reason: "", countId: 0 });
  const [chargeForm, setChargeForm] = useState({ label: "", amount: "" });

  const refresh = useCallback(async () => {
    if (storeId === undefined || !allowed) return;
    const [s, st, l, sf, ch, pr, pct, us] = await Promise.all([
      listPayslips(db, storeId, period, perms),
      listPayrollStaff(db, storeId, perms),
      listPayrollLedger(db, storeId, period, perms),
      listCountShortfalls(db, storeId, perms),
      listFixedCharges(db, storeId, perms),
      getProvision(db, { storeId, period }, perms),
      getAdvanceMaxPercent(db),
      listUsers(db).catch(() => []),
    ]);
    setSlips(s);
    setStaff(st);
    setLedger(l);
    setShortfalls(sf);
    setCharges(ch);
    setProvision(pr);
    setMaxPercent(String(pct));
    setUsers(us.map((u: { id: number; fullName: string }) => ({ id: u.id, fullName: u.fullName })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, storeId, period, allowed]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (action: () => Promise<unknown>, done?: string) => {
    setError(null);
    setNotice(null);
    try {
      await action();
      if (done) setNotice(done);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const askReason = (key: string) => window.prompt(t(key));

  if (!allowed) {
    return (
      <main style={pageStyle}>
        <h1>{t("gas.payroll.title")}</h1>
        <p role="alert">{t("gas.payroll.noAccess")}</p>
        <BackToHomeButton />
      </main>
    );
  }
  const staffName = (id: number) => staff.find((s) => s.id === id)?.name ?? "";
  const activeStaff = staff.filter((s) => s.active);
  const mobileMethods: Method[] = ["cash", "mobile_money", "card"];
  const methodSelect = (
    <select style={inputStyle} aria-label={t("gas.payroll.method")} value={method} onChange={(e) => setMethod(e.target.value as Method)}>
      {mobileMethods.map((m) => <option key={m} value={m}>{t(`gas.payroll.methods.${m}`)}</option>)}
    </select>
  );
  const staffSelect = (value: string, onChange: (v: string) => void) => (
    <select style={inputStyle} aria-label={t("gas.payroll.staff")} value={value} onChange={(e) => onChange(e.target.value)} required>
      <option value="">{t("gas.payroll.chooseStaff")}</option>
      {activeStaff.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
  );

  return (
    <main style={pageStyle}>
      <h1>{t("gas.payroll.title")}</h1>
      <div style={line}>
        <label>{t("gas.payroll.period")} <input style={inputStyle} type="month" value={period} onChange={(e) => e.target.value && setPeriod(e.target.value)} /></label>
        {methodSelect}
        <MobileAccountField method={method} value={mobileChannel} onChange={setMobileChannel} />
        <BackToHomeButton />
      </div>
      <small style={hint}>{t("gas.payroll.sensitive")}</small>
      {error && <p role="alert" style={{ color: "var(--color-danger)", position: "sticky", top: 0, zIndex: 5, background: "var(--color-bg, #fff)", padding: "8px 0", margin: 0 }}>{error}</p>}
      {notice && <p role="status" style={{ position: "sticky", top: 0, zIndex: 5, background: "var(--color-bg, #fff)", padding: "8px 0", margin: 0 }}>{notice}</p>}

      <section style={stack}>
        <h2>{t("gas.payroll.slips")}</h2>
        <small style={hint}>{t("gas.payroll.slipsHint", { share: Math.round(DEDUCTION_CAP_RATIO * 100) })}</small>
        {slips.length === 0 ? (
          <small style={hint}>{t("gas.payroll.noStaff")}</small>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {slips.map((p) => (
              <article key={p.staff.id} style={{ border: "1px solid var(--color-border)", borderRadius: 8, padding: 10, display: "flex", flexDirection: "column", gap: 4, background: p.slip ? "var(--color-surface-alt, transparent)" : undefined }}>
                <div style={{ ...line, justifyContent: "space-between" }}>
                  <strong>{p.staff.name}{p.staff.job ? <small style={hint}> · {p.staff.job}</small> : null}</strong>
                  {p.slip && <span style={badgeStyle("ok")}>{t("gas.payroll.paid")}</span>}
                </div>
                {([["base", p.baseSalary], ["bonuses", p.bonuses], ["advances", p.advances]] as const).map(([k, v]) => (
                  <div key={k} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}><span>{t(`gas.payroll.col.${k}`)}</span><span>{formatMoney(v)}</span></div>
                ))}
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                  <span>{t("gas.payroll.col.deductions")}{p.carriedOver > 0 && <small style={hint}> {t("gas.payroll.carried", { amount: formatMoney(p.carriedOver) })}</small>}</span>
                  <span>{formatMoney(p.deductions)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}><strong>{t("gas.payroll.col.net")}</strong><strong>{formatMoney(p.net)}</strong></div>
                {p.deliveryCommissions !== 0 && (
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}><small style={hint}>{t("gas.payroll.col.commissions")}</small><small style={hint}>{formatMoney(p.deliveryCommissions)}</small></div>
                )}
                <div style={line}>
                  {p.slip ? (
                    <button type="button" style={secondary} onClick={() => { const reason = askReason("gas.payroll.cancelReason"); if (reason && user) void act(() => cancelPayslip(db, { slipId: p.slip!.id, reason, userId: user.id }, perms)); }}>{t("gas.payroll.cancel")}</button>
                  ) : (
                    <button
                      type="button"
                      style={primaryButtonStyle}
                      disabled={storeId === undefined}
                      onClick={() => { if (storeId !== undefined && user) void act(() => approval.run((a) => payPayslip(db, { staffId: p.staff.id, storeId, period, method, mobile: toMobileChannel(method, mobileChannel), userId: user.id, approval: a }, perms)), t("gas.payroll.done")); }}
                    >
                      {t("gas.payroll.pay")}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
        <small style={hint}>{t("gas.payroll.commissionsHint")}</small>
      </section>

      <section style={stack}>
        <h2>{t("gas.payroll.provision")}</h2>
        <small style={hint}>{t("gas.payroll.provisionHint")}</small>
        {provision && (
          <>
            <div style={line}>
              <span>{t("gas.payroll.provFixed")} : <strong>{formatMoney(provision.fixedCharges)}</strong></span>
              <span>{t("gas.payroll.provSalaries")} : <strong>{formatMoney(provision.baseSalaries)}</strong></span>
              <span>{t("gas.payroll.provMonthly")} : <strong>{formatMoney(provision.monthly)}</strong></span>
              <span>{t("gas.payroll.provPerDay")} : <strong>{formatMoney(provision.perDay)}</strong></span>
            </div>
            <div style={line}>
              <span>{t("gas.payroll.provToDate", { days: provision.daysElapsed })} : <strong>{formatMoney(provision.toDate)}</strong></span>
              <span>{t("gas.payroll.provMargin")} : <strong>{formatMoney(provision.grossMargin)}</strong></span>
              <span style={badgeStyle(provision.surplus >= 0 ? "ok" : "warning")}>
                {provision.surplus >= 0 ? t("gas.payroll.provCovered", { amount: formatMoney(provision.surplus) }) : t("gas.payroll.provShort", { amount: formatMoney(-provision.surplus) })}
              </span>
            </div>
            <div role="progressbar" aria-valuenow={Math.min(100, provision.coverage)} aria-valuemin={0} aria-valuemax={100} aria-label={t("gas.payroll.provGauge")} style={{ height: 10, borderRadius: 5, background: "var(--color-border)", overflow: "hidden" }}>
              <div style={{ width: `${Math.min(100, provision.coverage)}%`, height: "100%", background: provision.coverage >= 100 ? "var(--color-success, #2e7d32)" : "var(--color-warning, #ed6c02)" }} />
            </div>
            <small style={hint}>{t("gas.payroll.provGaugeText", { percent: provision.coverage })}</small>
          </>
        )}
        <h3>{t("gas.payroll.fixedCharges")}</h3>
        {charges.map((c) => (
          <div key={c.id} style={line}>
            <span style={{ flex: 1 }}>{c.label}</span>
            <strong>{formatMoney(c.monthlyAmount)}</strong>
            <button type="button" style={secondary} onClick={() => user && void act(() => removeFixedCharge(db, { id: c.id, userId: user.id }, perms))}>{t("gas.payroll.remove")}</button>
          </div>
        ))}
        <form
          style={line}
          onSubmit={(e) => {
            e.preventDefault();
            if (storeId === undefined || !user) return;
            void act(async () => { await saveFixedCharge(db, { storeId, label: chargeForm.label, monthlyAmount: Number(chargeForm.amount), userId: user.id }, perms); setChargeForm({ label: "", amount: "" }); });
          }}
        >
          <input style={inputStyle} placeholder={t("gas.payroll.chargeLabel")} aria-label={t("gas.payroll.chargeLabel")} value={chargeForm.label} onChange={(e) => setChargeForm({ ...chargeForm, label: e.target.value })} required />
          <input style={inputStyle} type="number" min="1" step="1" placeholder={t("gas.payroll.monthlyAmount")} aria-label={t("gas.payroll.monthlyAmount")} value={chargeForm.amount} onChange={(e) => setChargeForm({ ...chargeForm, amount: e.target.value })} required />
          <button type="submit" style={primaryButtonStyle}>{t("gas.payroll.add")}</button>
        </form>
      </section>

      <section style={stack}>
        <h2>{t("gas.payroll.advances")}</h2>
        <small style={hint}>{t("gas.payroll.advancesHint", { percent: maxPercent })}</small>
        <form
          style={line}
          onSubmit={(e) => {
            e.preventDefault();
            if (storeId === undefined || !user) return;
            void act(async () => {
              await approval.run((a) => createAdvance(db, { staffId: Number(advance.staffId), storeId, amount: Number(advance.amount), method, mobile: toMobileChannel(method, mobileChannel), note: advance.note, userId: user.id, approval: a }, perms));
              setAdvance({ staffId: "", amount: "", note: "" });
            }, t("gas.payroll.done"));
          }}
        >
          {staffSelect(advance.staffId, (v) => setAdvance({ ...advance, staffId: v }))}
          <input style={inputStyle} type="number" min="1" step="1" placeholder={t("gas.payroll.amount")} aria-label={t("gas.payroll.amount")} value={advance.amount} onChange={(e) => setAdvance({ ...advance, amount: e.target.value })} required />
          <input style={inputStyle} placeholder={t("gas.payroll.note")} aria-label={t("gas.payroll.note")} value={advance.note} onChange={(e) => setAdvance({ ...advance, note: e.target.value })} />
          <button type="submit" style={primaryButtonStyle}>{t("gas.payroll.record")}</button>
        </form>
        <div style={line}>
          <label>{t("gas.payroll.maxPercent")} <input style={{ ...inputStyle, width: 80 }} type="number" min="0" max="100" value={maxPercent} onChange={(e) => setMaxPercent(e.target.value)} /></label>
          <button type="button" style={secondary} onClick={() => void act(() => setAdvanceMaxPercent(db, Number(maxPercent), perms), t("gas.payroll.done"))}>{t("gas.payroll.save")}</button>
        </div>
        {ledger.advances.map((a) => (
          <div key={a.id} style={line}>
            <span>{formatDateTime(a.createdAt)}</span>
            <span style={{ flex: 1 }}>{staffName(a.staffId)}{a.note ? ` · ${a.note}` : ""}</span>
            <strong>{formatMoney(a.amount)}</strong>
            {a.cancelledAt ? <span style={badgeStyle("warning")}>{t("gas.payroll.cancelled", { reason: a.cancelReason ?? "" })}</span> : (
              <button type="button" style={secondary} onClick={() => { const reason = askReason("gas.payroll.cancelReason"); if (reason && user) void act(() => cancelAdvance(db, { advanceId: a.id, reason, userId: user.id }, perms)); }}>{t("gas.payroll.cancel")}</button>
            )}
          </div>
        ))}
      </section>

      <section style={stack}>
        <h2>{t("gas.payroll.bonuses")}</h2>
        <small style={hint}>{t("gas.payroll.bonusesHint")}</small>
        <form
          style={line}
          onSubmit={(e) => {
            e.preventDefault();
            if (storeId === undefined || !user) return;
            void act(async () => { await addBonus(db, { staffId: Number(bonus.staffId), storeId, period, amount: Number(bonus.amount), reason: bonus.reason, userId: user.id }, perms); setBonus({ staffId: "", amount: "", reason: "" }); }, t("gas.payroll.done"));
          }}
        >
          {staffSelect(bonus.staffId, (v) => setBonus({ ...bonus, staffId: v }))}
          <input style={inputStyle} type="number" min="1" step="1" placeholder={t("gas.payroll.amount")} aria-label={t("gas.payroll.amount")} value={bonus.amount} onChange={(e) => setBonus({ ...bonus, amount: e.target.value })} required />
          <input style={inputStyle} placeholder={t("gas.payroll.reason")} aria-label={t("gas.payroll.reason")} value={bonus.reason} onChange={(e) => setBonus({ ...bonus, reason: e.target.value })} required />
          <button type="submit" style={primaryButtonStyle}>{t("gas.payroll.add")}</button>
        </form>
        {ledger.bonuses.map((b) => (
          <div key={b.id} style={line}>
            <span style={{ flex: 1 }}>{staffName(b.staffId)} · {b.reason}</span>
            <strong>{formatMoney(b.amount)}</strong>
            {b.cancelledAt ? <span style={badgeStyle("warning")}>{t("gas.payroll.cancelled", { reason: b.cancelReason ?? "" })}</span> : (
              <button type="button" style={secondary} onClick={() => { const reason = askReason("gas.payroll.cancelReason"); if (reason && user) void act(() => cancelBonus(db, { bonusId: b.id, reason, userId: user.id }, perms)); }}>{t("gas.payroll.cancel")}</button>
            )}
          </div>
        ))}
      </section>

      <section style={stack}>
        <h2>{t("gas.payroll.deductions")}</h2>
        <small style={hint}>{t("gas.payroll.deductionsHint")}</small>
        <h3>{t("gas.payroll.shortfalls")}</h3>
        {shortfalls.filter((s) => s.remaining > 0).length === 0 ? (
          <small style={hint}>{t("gas.payroll.noShortfall")}</small>
        ) : (
          shortfalls.filter((s) => s.remaining > 0).map((s) => (
            <div key={s.countId} style={line}>
              <span>{formatDateTime(s.createdAt)}</span>
              <span style={{ flex: 1 }}>{t("gas.payroll.shortfallLine", { missing: s.missing, value: formatMoney(s.missingValue), left: formatMoney(s.remaining) })}</span>
              <button type="button" style={secondary} onClick={() => setDeduction({ ...deduction, countId: s.countId, amount: String(s.remaining), reason: t("gas.payroll.shortfallReason") })}>{t("gas.payroll.charge")}</button>
            </div>
          ))
        )}
        <form
          style={line}
          onSubmit={(e) => {
            e.preventDefault();
            if (storeId === undefined || !user) return;
            void act(async () => {
              await addDeduction(db, { staffId: Number(deduction.staffId), storeId, amount: Number(deduction.amount), reason: deduction.reason, countId: deduction.countId || null, userId: user.id }, perms);
              setDeduction({ staffId: "", amount: "", reason: "", countId: 0 });
            }, t("gas.payroll.done"));
          }}
        >
          {staffSelect(deduction.staffId, (v) => setDeduction({ ...deduction, staffId: v }))}
          <input style={inputStyle} type="number" min="1" step="1" placeholder={t("gas.payroll.amount")} aria-label={t("gas.payroll.amount")} value={deduction.amount} onChange={(e) => setDeduction({ ...deduction, amount: e.target.value })} required />
          <input style={inputStyle} placeholder={t("gas.payroll.reason")} aria-label={t("gas.payroll.reason")} value={deduction.reason} onChange={(e) => setDeduction({ ...deduction, reason: e.target.value })} required />
          {deduction.countId > 0 && <span style={badgeStyle("warning")}>{t("gas.payroll.fromCount", { id: deduction.countId })} <button type="button" style={{ background: "none", border: 0, cursor: "pointer" }} aria-label={t("gas.payroll.unlinkCount")} onClick={() => setDeduction({ ...deduction, countId: 0 })}>×</button></span>}
          <button type="submit" style={primaryButtonStyle}>{t("gas.payroll.add")}</button>
        </form>
        {ledger.deductions.map((d) => (
          <div key={d.id} style={line}>
            <span style={{ flex: 1 }}>{staffName(d.staffId)} · {d.reason}</span>
            <strong>{formatMoney(d.amount)}</strong>
            {d.cancelledAt ? <span style={badgeStyle("warning")}>{t("gas.payroll.cancelled", { reason: d.cancelReason ?? "" })}</span> : (
              <button type="button" style={secondary} onClick={() => { const reason = askReason("gas.payroll.cancelReason"); if (reason && user) void act(() => cancelDeduction(db, { deductionId: d.id, reason, userId: user.id }, perms)); }}>{t("gas.payroll.cancel")}</button>
            )}
          </div>
        ))}
      </section>

      <section style={stack}>
        <h2>{t("gas.payroll.staffTitle")}</h2>
        {staff.map((s) => (
          <div key={s.id} style={line}>
            <span style={{ flex: 1 }}>{s.name}{s.job ? ` · ${s.job}` : ""}{s.active ? "" : ` (${t("gas.payroll.inactive")})`}</span>
            <strong>{formatMoney(s.baseSalary)}</strong>
            <button type="button" style={secondary} onClick={() => setStaffForm({ id: s.id, name: s.name, job: s.job ?? "", userId: s.userId ? String(s.userId) : "", baseSalary: String(s.baseSalary), active: !!s.active })}>{t("gas.payroll.edit")}</button>
          </div>
        ))}
        <form
          style={line}
          onSubmit={(e) => {
            e.preventDefault();
            if (storeId === undefined || !user) return;
            void act(async () => {
              await savePayrollStaff(db, { id: staffForm.id || undefined, storeId, name: staffForm.name, job: staffForm.job, userId: staffForm.userId ? Number(staffForm.userId) : null, baseSalary: Number(staffForm.baseSalary), active: staffForm.active, actorId: user.id }, perms);
              setStaffForm({ id: 0, name: "", job: "", userId: "", baseSalary: "", active: true });
            }, t("gas.payroll.done"));
          }}
        >
          <input style={inputStyle} placeholder={t("gas.payroll.name")} aria-label={t("gas.payroll.name")} value={staffForm.name} onChange={(e) => setStaffForm({ ...staffForm, name: e.target.value })} required />
          <input style={inputStyle} placeholder={t("gas.payroll.job")} aria-label={t("gas.payroll.job")} value={staffForm.job} onChange={(e) => setStaffForm({ ...staffForm, job: e.target.value })} />
          <input style={inputStyle} type="number" min="0" step="1" placeholder={t("gas.payroll.col.base")} aria-label={t("gas.payroll.col.base")} value={staffForm.baseSalary} onChange={(e) => setStaffForm({ ...staffForm, baseSalary: e.target.value })} required />
          <select style={inputStyle} aria-label={t("gas.payroll.linkedUser")} value={staffForm.userId} onChange={(e) => setStaffForm({ ...staffForm, userId: e.target.value })}>
            <option value="">{t("gas.payroll.noUser")}</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.fullName}</option>)}
          </select>
          <label><input type="checkbox" checked={staffForm.active} onChange={(e) => setStaffForm({ ...staffForm, active: e.target.checked })} /> {t("gas.payroll.active")}</label>
          <button type="submit" style={primaryButtonStyle}>{staffForm.id ? t("gas.payroll.save") : t("gas.payroll.add")}</button>
          {staffForm.id > 0 && <button type="button" style={secondary} onClick={() => setStaffForm({ id: 0, name: "", job: "", userId: "", baseSalary: "", active: true })}>{t("gas.payroll.cancelEdit")}</button>}
        </form>
        <small style={hint}>{t("gas.payroll.linkedUserHint")}</small>
      </section>
    </main>
  );
}

import {
  getAuditAgenda,
  getAuditPeriod,
  getAuditSettings,
  getGasKpis,
  getSettings,
  hasPermission,
  listLoanReminders,
  markLoanReminderDone,
  setAuditSettings,
  signOffAudit,
  reopenGasDay,
  type AgendaItem,
  type AuditCheck,
  type AuditLevel,
  type AuditPeriod,
  type AuditSettings,
  type GasKpis,
  type LoanReminderRow,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { openWhatsApp } from "../../lib/whatsapp";
import { useAuth } from "../auth/useAuth";

const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const secondary = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const stack = { ...cardStyle, display: "flex", flexDirection: "column", alignItems: "stretch", gap: 8 } as const;
const MONEY_KEYS = new Set(["amount", "value", "bought", "paid", "revenue", "margin", "expenses", "net", "monthly"]);
const STATUS_COLOR = { ok: "var(--color-success, #1a7f37)", info: "var(--color-text-muted)", warning: "var(--color-warning, #b36b00)", danger: "var(--color-danger)" } as const;

// Audits et indicateurs du dépôt de gaz : tout est calculé (comptage, caisse, tournées, trésorerie, paie, prêts). Seules la
// validation d'un contrôle et la relance « faite » sont enregistrées. Réservé au droit « approve_actions ».
export function GasAuditPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const storeId = currentStoreId ?? undefined;
  const perms = user?.permissions ?? {};
  const allowed = hasPermission(perms, "approve_actions");
  const canSettings = hasPermission(perms, "manage_settings");
  const [kpis, setKpis] = useState<GasKpis | null>(null);
  const [agenda, setAgenda] = useState<AgendaItem[]>([]);
  const [loans, setLoans] = useState<LoanReminderRow[]>([]);
  const [settings, setSettings] = useState<AuditSettings | null>(null);
  const [draft, setDraft] = useState({ fuel: "", slow: "", hours: "" });
  const [open, setOpen] = useState<{ level: AuditLevel; key: string } | null>(null);
  const [period, setPeriod] = useState<AuditPeriod | null>(null);
  const [note, setNote] = useState("");
  const [loanNotes, setLoanNotes] = useState<Record<string, string>>({});
  const [shop, setShop] = useState<{ countryCode: string | null }>({ countryCode: null });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (storeId === undefined || !allowed) return;
    const [k, a, l, s, shopSettings] = await Promise.all([
      getGasKpis(db, { storeId }, perms),
      getAuditAgenda(db, { storeId }, perms),
      listLoanReminders(db, {}, perms),
      getAuditSettings(db),
      getSettings(db),
    ]);
    setKpis(k);
    setAgenda(a);
    setLoans(l);
    setSettings(s);
    setDraft({ fuel: String(s.fuelMaxPerBottle), slow: String(s.slowStockDays), hours: String(s.loanReminderHours) });
    setShop({ countryCode: shopSettings.whatsappCountryCode ?? null });
    if (open) setPeriod(await getAuditPeriod(db, { storeId, level: open.level, key: open.key }, perms));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, storeId, allowed, open]);

  useEffect(() => {
    void refresh().catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [refresh]);

  const run = async (action: () => Promise<unknown>, done?: string) => {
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

  if (!allowed) return <main style={pageStyle}><h1>{t("gas.audit.title")}</h1><p>{t("gas.audit.noAccess")}</p></main>;

  const checkText = (c: AuditCheck) => {
    const values = Object.fromEntries(Object.entries(c.values).map(([k, v]) => [k, MONEY_KEYS.has(k) && typeof v === "number" ? formatMoney(v) : v]));
    return t(`gas.audit.check.${c.code}`, values);
  };
  const periodTitle = (a: { level: AuditLevel; key: string; from: string; to: string }) => t(`gas.audit.period.${a.level}`, { key: a.key, from: a.from, to: a.to });
  const stateStyle = (state: AgendaItem["state"]) => ({ ...badgeStyle, color: state === "overdue" ? STATUS_COLOR.danger : state === "signed" ? STATUS_COLOR.ok : STATUS_COLOR.warning });
  const maxRotation = Math.max(1, ...(kpis?.rotation ?? []).map((r) => r.days ?? 0));

  return (
    <main style={pageStyle}>
      <h1>{t("gas.audit.title")}</h1>
      <small style={hint}>{t("gas.audit.intro")}</small>
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {notice && <p role="status">{notice}</p>}

      {kpis && (
        <section aria-label={t("gas.audit.kpi.title")} style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
          <div style={stack}>
            <small style={hint}>{t("gas.audit.kpi.park")}</small>
            <strong style={{ fontSize: 22 }}>{formatMoney(kpis.parkValue)}</strong>
            <small style={hint}>{t("gas.audit.kpi.parkHint", { bottles: kpis.parkBottles })}</small>
          </div>
          {kpis.coverage !== null && (
            <div style={stack}>
              <small style={hint}>{t("gas.audit.kpi.coverage")}</small>
              <strong style={{ fontSize: 22 }}>{kpis.coverage} %</strong>
              <small style={hint}>{t("gas.audit.kpi.coverageHint")}</small>
            </div>
          )}
          <div style={stack}>
            <small style={hint}>{t("gas.audit.kpi.net")}</small>
            <strong style={{ fontSize: 22, color: kpis.month.net < 0 ? STATUS_COLOR.danger : undefined }}>{formatMoney(kpis.month.net)}</strong>
            <small style={hint}>{t("gas.audit.kpi.netHint", { from: kpis.month.from, to: kpis.month.to, margin: formatMoney(kpis.month.grossMargin), expenses: formatMoney(kpis.month.expenses), losses: formatMoney(kpis.month.losses) })}</small>
          </div>
          <div style={stack}>
            <small style={hint}>{t("gas.audit.kpi.alerts")}</small>
            <strong style={{ fontSize: 22, color: kpis.alertsActive > 0 ? STATUS_COLOR.danger : undefined }}>{kpis.alertsActive}</strong>
            <small style={hint}>{t("gas.audit.kpi.alertsHint", { audits: kpis.overdueAudits, loans: kpis.loanReminders })}</small>
          </div>
          <div style={{ ...stack, gridColumn: "1 / -1" }}>
            <h2>{t("gas.audit.kpi.rotation")}</h2>
            <small style={hint}>{t("gas.audit.kpi.rotationHint", { days: settings?.slowStockDays ?? 30 })}</small>
            {kpis.rotation.length === 0 && <small style={hint}>{t("gas.audit.kpi.noBrand")}</small>}
            {kpis.rotation.map((r) => (
              <div key={r.brand} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ flex: "0 0 110px", overflow: "hidden", textOverflow: "ellipsis" }}>{r.brand}</span>
                <div style={{ flex: 1, background: "var(--color-border)", borderRadius: 4, height: 10 }} aria-hidden="true">
                  <div style={{ width: `${r.days === null ? 100 : Math.max(2, (r.days / maxRotation) * 100)}%`, height: 10, borderRadius: 4, background: r.slow ? STATUS_COLOR.warning : STATUS_COLOR.ok }} />
                </div>
                <span style={{ flex: "0 0 130px", textAlign: "right" }}>
                  {r.days === null ? t("gas.audit.kpi.noSales") : t("gas.audit.kpi.days", { count: r.days })}
                  {r.slow && <> · <strong style={{ color: STATUS_COLOR.warning }}>{t("gas.audit.kpi.slow")}</strong></>}
                </span>
              </div>
            ))}
          </div>
        </section>
      )}

      <section style={stack}>
        <h2>{t("gas.audit.agenda.title")}</h2>
        <small style={hint}>{t("gas.audit.agenda.hint")}</small>
        {agenda.length === 0 && <small style={hint}>{t("gas.audit.agenda.none")}</small>}
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <tbody>
              {agenda.map((a) => (
                <tr key={`${a.level}:${a.key}`}>
                  <td style={tdStyle}>{t(`gas.audit.agenda.${a.level}`)}</td>
                  <td style={tdStyle}>{a.level === "weekly" ? `${a.from} → ${a.to}` : a.key}</td>
                  <td style={tdStyle}><span style={stateStyle(a.state)}>{t(`gas.audit.agenda.${a.state}`)}</span></td>
                  <td style={tdStyle}>
                    <button type="button" style={secondary} onClick={() => { setOpen({ level: a.level, key: a.key }); setNote(""); }}>{t("gas.audit.agenda.open")}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {open && period && (
        <section style={stack} aria-label={periodTitle(period)}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <h2>{periodTitle(period)}</h2>
            <button type="button" style={secondary} onClick={() => { setOpen(null); setPeriod(null); }}>{t("gas.audit.period.close")}</button>
          </div>
          {period.flags > 0 && <strong style={{ color: STATUS_COLOR.warning }}>{t("gas.audit.period.flags", { count: period.flags })}</strong>}
          <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4 }}>
            {period.checks.map((c, i) => (
              <li key={`${c.code}-${i}`} style={{ color: STATUS_COLOR[c.status] }}>{checkText(c)}</li>
            ))}
          </ul>
          {period.signoff && open.level === "daily" && hasPermission(perms, "reopen_closed_day") && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input style={{ ...inputStyle, flex: "1 1 200px" }} aria-label={t("gas.audit.period.reopenReason")} placeholder={t("gas.audit.period.reopenReason")} value={note} onChange={(e) => setNote(e.target.value)} />
              <button
                type="button"
                style={secondary}
                disabled={!note.trim()}
                onClick={() => {
                  if (storeId === undefined || !user) return;
                  void run(() => reopenGasDay(db, { storeId, day: open.key, reason: note, userId: user.id }, perms), t("gas.audit.period.reopened"));
                  setNote("");
                }}
              >
                {t("gas.audit.period.reopen")}
              </button>
            </div>
          )}
          {period.signoff ? (
            <small style={hint}>
              {t("gas.audit.period.signedBy", { date: formatDateTime(period.signoff.signedAt), flags: period.signoff.flags })}
              {period.signoff.note ? ` — ${period.signoff.note}` : ""}
            </small>
          ) : (
            <>
              <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {t("gas.audit.period.note")}
                <textarea style={inputStyle} rows={2} value={note} placeholder={t("gas.audit.period.notePlaceholder")} onChange={(e) => setNote(e.target.value)} />
              </label>
              <div>
                <button
                  type="button"
                  style={primaryButtonStyle}
                  onClick={() => storeId !== undefined && user && void run(() => signOffAudit(db, { storeId, level: open.level, key: open.key, note, userId: user.id }, perms), t("gas.audit.period.signed"))}
                >
                  {t("gas.audit.period.sign")}
                </button>
              </div>
            </>
          )}
        </section>
      )}

      <section style={stack}>
        <h2>{t("gas.audit.loans.title")}</h2>
        <small style={hint}>{t("gas.audit.loans.hint", { hours: settings?.loanReminderHours ?? 48 })}</small>
        {loans.length === 0 ? (
          <small style={hint}>{t("gas.audit.loans.none")}</small>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            {loans.map((l) => {
              const key = `${l.customerId}:${l.productId}`;
              return (
                <div key={key} style={{ display: "flex", flexDirection: "column", gap: 6, paddingTop: 8, borderTop: "1px solid var(--color-border)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <strong>{l.customerName}</strong>
                    <span style={{ ...badgeStyle, color: l.state === "due" ? STATUS_COLOR.danger : STATUS_COLOR.info }}>{t(`gas.audit.loans.${l.state}`)}</span>
                  </div>
                  <span>{l.bottles} × {l.productName}</span>
                  <small style={hint}>{t("gas.audit.loans.since")} {formatDateTime(l.since)} ({t("gas.audit.loans.age", { hours: l.ageHours })}){l.lastNote ? ` — ${l.lastNote}` : ""}</small>
                  <input
                    style={inputStyle}
                    aria-label={t("gas.audit.loans.notePrompt")}
                    placeholder={t("gas.audit.loans.notePrompt")}
                    value={loanNotes[key] ?? ""}
                    onChange={(e) => setLoanNotes((n) => ({ ...n, [key]: e.target.value }))}
                  />
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    {l.phone && (
                      <button
                        type="button"
                        style={secondary}
                        onClick={() => void openWhatsApp(l.phone!, shop.countryCode, t("gas.audit.loans.text", { customer: l.customerName, count: l.bottles, product: l.productName, hours: l.ageHours }))}
                      >
                        {t("gas.audit.loans.message")}
                      </button>
                    )}
                    <button
                      type="button"
                      style={primaryButtonStyle}
                      onClick={() => {
                        if (!user) return;
                        void run(() => markLoanReminderDone(db, { customerId: l.customerId, productId: l.productId, note: loanNotes[key] ?? "", userId: user.id }, perms), t("gas.audit.loans.doneNotice"));
                        setLoanNotes((n) => ({ ...n, [key]: "" }));
                      }}
                    >
                      {t("gas.audit.loans.done")}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {canSettings && settings && (
        <section style={stack}>
          <h2>{t("gas.audit.settings.title")}</h2>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {t("gas.audit.settings.fuel")}
            <input style={inputStyle} type="number" min={0} inputMode="decimal" value={draft.fuel} onChange={(e) => setDraft({ ...draft, fuel: e.target.value })} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {t("gas.audit.settings.slow")}
            <input style={inputStyle} type="number" min={1} inputMode="decimal" value={draft.slow} onChange={(e) => setDraft({ ...draft, slow: e.target.value })} />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {t("gas.audit.settings.hours")}
            <input style={inputStyle} type="number" min={1} inputMode="decimal" value={draft.hours} onChange={(e) => setDraft({ ...draft, hours: e.target.value })} />
          </label>
          <div>
            <button
              type="button"
              style={primaryButtonStyle}
              onClick={() => void run(() => setAuditSettings(db, { fuelMaxPerBottle: Number(draft.fuel), slowStockDays: Number(draft.slow), loanReminderHours: Number(draft.hours) }, perms), t("gas.audit.settings.saved"))}
            >
              {t("gas.audit.settings.save")}
            </button>
          </div>
        </section>
      )}
    </main>
  );
}

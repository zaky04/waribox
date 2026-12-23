import {
  cancelRepPayout,
  getRepStatement,
  hasPermission,
  listRepCommissions,
  payRepCommission,
  saveRep,
  todayISO,
  type GrossisteRep,
  type RepSummary,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { useGrossisteAction } from "./useGrossisteAction";

type Method = "cash" | "mobile_money" | "card";
type Statement = Awaited<ReturnType<typeof getRepStatement>>;

// Commerciaux et leurs commissions.
export function CommissionsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId: storeId } = useAuth();
  const permissions = user?.permissions ?? {};
  const [from, setFrom] = useState(() => `${todayISO().slice(0, 8)}01`);
  const [to, setTo] = useState(() => todayISO());
  const [summaries, setSummaries] = useState<RepSummary[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [statement, setStatement] = useState<Statement | null>(null);
  const [form, setForm] = useState<{ id?: number; name: string; phone: string; percent: string; isActive: boolean } | null>(null);
  const [pay, setPay] = useState<{ amount: string; method: Method } | null>(null);
  const [cancelling, setCancelling] = useState<{ id: number; reason: string } | null>(null);

  const refresh = useCallback(async () => {
    if (!user || !storeId || !from || !to) return;
    setSummaries(await listRepCommissions(db, { storeId, from, to }, user.permissions));
    setStatement(selected == null ? null : await getRepStatement(db, { repId: selected, from, to }, user.permissions));
  }, [db, user, storeId, from, to, selected]);
  const { act, error, notice, saving, setError } = useGrossisteAction(refresh);
  useEffect(() => {
    refresh().catch((err) => setError(String(err)));
  }, [refresh, setError]);

  const edit = (rep: GrossisteRep | null) =>
    setForm(rep ? { id: rep.id, name: rep.name, phone: rep.phone ?? "", percent: String(rep.commissionPercent), isActive: rep.isActive } : { name: "", phone: "", percent: "", isActive: true });
  const rep = summaries.find((s) => s.rep.id === selected)?.rep;

  return (
    <main style={pageStyle}>
      <h2>{t("grossiste.commissions.title")}</h2>
      <div style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        <label>
          {t("grossiste.commissions.from")}
          <input type="date" style={inputStyle} value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} />
        </label>
        <label>
          {t("grossiste.commissions.to")}
          <input type="date" style={inputStyle} value={to} onChange={(e) => e.target.value && setTo(e.target.value)} />
        </label>
      </div>
      {notice && <p style={{ color: "var(--color-success)" }}>{notice}</p>}
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

      <div style={cardStyle}>
        {summaries.length === 0 ? (
          <p style={{ margin: 0, color: "var(--color-text-muted)" }}>{t("grossiste.commissions.empty")}</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("grossiste.commissions.name")}</th>
                  <th style={thStyle}>{t("grossiste.commissions.percent")}</th>
                  <th style={thStyle}>{t("grossiste.commissions.base")}</th>
                  <th style={thStyle}>{t("grossiste.commissions.earned")}</th>
                  <th style={thStyle}>{t("grossiste.commissions.due")}</th>
                  <th style={thStyle} />
                </tr>
              </thead>
              <tbody>
                {summaries.map((s) => (
                  <tr key={s.rep.id}>
                    <td style={tdStyle}>
                      <button
                        type="button"
                        style={secondaryButtonStyle}
                        aria-pressed={selected === s.rep.id}
                        onClick={() => {
                          setSelected(s.rep.id);
                          setPay(null);
                          setCancelling(null);
                        }}
                      >
                        {s.rep.name}
                      </button>
                      {!s.rep.isActive && <span style={{ color: "var(--color-text-muted)" }}> ({t("grossiste.commissions.inactive")})</span>}
                    </td>
                    <td style={tdStyle}>{s.rep.commissionPercent} %</td>
                    <td style={tdStyle}>{formatMoney(s.base)}</td>
                    <td style={tdStyle}>{formatMoney(s.earned)}</td>
                    <td style={tdStyle}>{formatMoney(s.due)}</td>
                    <td style={tdStyle}>
                      <button type="button" style={secondaryButtonStyle} onClick={() => edit(s.rep)}>
                        {t("grossiste.common.edit")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {form === null ? (
          <button type="button" style={primaryButtonStyle} onClick={() => edit(null)}>
            {t("grossiste.commissions.newRep")}
          </button>
        ) : (
          <form
            style={{ display: "flex", flexDirection: "column", gap: 12 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (!user || !storeId) return;
              void act(async () => {
                await saveRep(db, { id: form.id, storeId, name: form.name, phone: form.phone, commissionPercent: Number(form.percent) || 0, isActive: form.isActive, userId: user.id }, permissions);
                setForm(null);
              }, t("grossiste.common.saved"));
            }}
          >
            <label>
              {t("grossiste.commissions.name")}
              <input style={inputStyle} required autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label>
              {t("grossiste.commissions.phone")}
              <input style={inputStyle} value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </label>
            <label>
              {t("grossiste.commissions.percent")}
              <input type="number" min="0" max="100" step="any" style={inputStyle} value={form.percent} onChange={(e) => setForm({ ...form, percent: e.target.value })} />
            </label>
            <label>
              <input type="checkbox" checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.target.checked })} /> {t("grossiste.commissions.active")}
            </label>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="submit" style={primaryButtonStyle} disabled={saving}>
                {t("grossiste.common.save")}
              </button>
              <button type="button" style={secondaryButtonStyle} onClick={() => setForm(null)}>
                {t("grossiste.common.cancel")}
              </button>
            </div>
          </form>
        )}
      </div>

      {statement && rep && (
        <div style={cardStyle}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
            <h3 style={{ margin: 0 }}>{t("grossiste.commissions.statement", { name: rep.name })}</h3>
            <button type="button" style={secondaryButtonStyle} onClick={() => setSelected(null)}>
              {t("grossiste.common.close")}
            </button>
          </div>
          {statement.lines.length === 0 ? (
            <p style={{ margin: 0, color: "var(--color-text-muted)" }}>{t("grossiste.commissions.noLines")}</p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>{t("grossiste.commissions.sale")}</th>
                    <th style={thStyle}>{t("grossiste.commissions.event")}</th>
                    <th style={thStyle}>{t("grossiste.commissions.base")}</th>
                    <th style={thStyle}>{t("grossiste.commissions.commission")}</th>
                  </tr>
                </thead>
                <tbody>
                  {statement.lines.map((l) => (
                    <tr key={`${l.kind}-${l.ref}-${l.saleId}`}>
                      <td style={tdStyle}>
                        {l.saleNumber}
                        <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{formatDateTime(l.at)}</div>
                      </td>
                      <td style={tdStyle}>{t(`grossiste.commissions.kind.${l.kind}`)}</td>
                      <td style={tdStyle}>{formatMoney(l.base)}</td>
                      <td style={tdStyle}>{formatMoney(l.commission)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {statement.due > 0 &&
            (pay === null ? (
              <button type="button" style={primaryButtonStyle} onClick={() => setPay({ amount: String(statement.due), method: "cash" })}>
                {t("grossiste.commissions.pay")}
              </button>
            ) : (
              <form
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  const amount = Number(pay.amount);
                  if (!user || !window.confirm(t("grossiste.commissions.confirmPay", { amount: formatMoney(amount), name: rep.name }))) return;
                  void act(async () => {
                    await approval.run((a) => payRepCommission(db, { repId: rep.id, amount, method: pay.method, userId: user.id, approval: a }, permissions));
                    setPay(null);
                  }, t("grossiste.commissions.paid"));
                }}
              >
                <label>
                  {t("grossiste.commissions.amount")}
                  <input type="number" min="0" step="any" required style={inputStyle} value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} />
                </label>
                <label>
                  {t("grossiste.tours.method")}
                  <select style={inputStyle} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value as Method })}>
                    {(["cash", "mobile_money", "card"] as const).map((m) => (
                      <option key={m} value={m}>
                        {t(`grossiste.methods.${m}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <div style={{ display: "flex", gap: 8 }}>
                  <button type="submit" style={primaryButtonStyle} disabled={saving}>
                    {t("grossiste.commissions.pay")}
                  </button>
                  <button type="button" style={secondaryButtonStyle} onClick={() => setPay(null)}>
                    {t("grossiste.common.cancel")}
                  </button>
                </div>
              </form>
            ))}

          {statement.payouts.map((p) => (
            <div key={p.id} style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
              {formatDateTime(p.createdAt)} — <strong>{formatMoney(p.amount)}</strong> ({t(`grossiste.methods.${p.method as Method}`)})
              {p.cancelledAt && <div style={{ color: "var(--color-text-muted)" }}>{t("grossiste.orders.cancelledFor", { reason: p.cancelReason })}</div>}
              {!p.cancelledAt &&
                hasPermission(permissions, "delete_expenses") &&
                (cancelling?.id === p.id ? (
                  <form
                    style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!user) return;
                      void act(async () => {
                        await approval.run((a) => cancelRepPayout(db, { payoutId: p.id, reason: cancelling.reason, userId: user.id, approval: a }, permissions));
                        setCancelling(null);
                      });
                    }}
                  >
                    <label style={{ flex: 1, minWidth: 180 }}>
                      {t("grossiste.common.reason")}
                      <input style={inputStyle} required autoFocus value={cancelling.reason} onChange={(e) => setCancelling({ id: p.id, reason: e.target.value })} />
                    </label>
                    <button type="submit" style={primaryButtonStyle} disabled={saving}>
                      {t("grossiste.commissions.confirmCancel")}
                    </button>
                    <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling(null)}>
                      {t("grossiste.common.close")}
                    </button>
                  </form>
                ) : (
                  <div>
                    <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling({ id: p.id, reason: "" })}>
                      {t("grossiste.commissions.cancelPayout")}
                    </button>
                  </div>
                ))}
            </div>
          ))}
        </div>
      )}
    </main>
  );
}

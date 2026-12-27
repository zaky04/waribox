import {
  cancelTechnicianPayout,
  getTechnicianStatement,
  hasPermission,
  isRelayDevice,
  listTechnicians,
  payTechnicianCommission,
  saveTechnician,
  todayISO,
  type Technician,
  type TechnicianPayoutMethod,
  type TechnicianStatement,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const METHODS: TechnicianPayoutMethod[] = ["cash", "mobile_money", "card"];
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const control = { ...inputStyle, marginTop: 0 };

export function TechniciansPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId: storeId } = useAuth();
  const [from, setFrom] = useState(() => `${todayISO().slice(0, 8)}01`);
  const [to, setTo] = useState(() => todayISO());
  const [technicians, setTechnicians] = useState<Technician[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [statement, setStatement] = useState<TechnicianStatement | null>(null);
  // null = formulaire fermé ; sans id = nouveau technicien.
  const [form, setForm] = useState<{ id?: number; name: string; phone: string; percent: string; isActive: boolean } | null>(null);
  const [pay, setPay] = useState<{ amount: string; method: TechnicianPayoutMethod } | null>(null);
  const [cancelling, setCancelling] = useState<{ payoutId: number; reason: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const permissions = user?.permissions ?? {};
  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    if (!user || !storeId || !from || !to) return;
    setTechnicians(await listTechnicians(db, storeId, true));
    setStatement(selected == null ? null : await getTechnicianStatement(db, { technicianId: selected, storeId, from, to }, user.permissions));
  }, [db, user, storeId, from, to, selected]);
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  useEffect(() => {
    refresh().catch(fail);
  }, [refresh]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };
  const field = (label: string, child: React.ReactNode, basis = "1 1 160px") => (
    <label style={{ flex: basis, display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>
      {label}
      {child}
    </label>
  );
  const close = () => {
    setForm(null);
    setPay(null);
    setCancelling(null);
    setError(null);
  };
  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger)", margin: 0 }}>{error}</p>;
  const buttons = (label: string) => (
    <div style={rowStyle}>
      <button type="submit" style={primaryButtonStyle} disabled={busy}>{label}</button>
      <button type="button" style={secondaryButtonStyle} onClick={close}>{t("telephonie.common.cancel")}</button>
    </div>
  );

  const technicianForm = form && (
    <form
      style={cardStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user || !storeId) return;
        void run(async () => {
          await saveTechnician(db, { id: form.id, storeId, name: form.name, phone: form.phone, commissionPercent: Number(form.percent || 0), isActive: form.isActive, userId: user.id }, permissions);
          setForm(null);
        });
      }}
    >
      <div style={rowStyle}>
        {field(t("telephonie.technicians.name"), <input style={control} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />)}
        {field(t("telephonie.technicians.phone"), <input style={control} type="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />)}
        {field(t("telephonie.technicians.percent"), <input style={control} type="number" min={0} max={100} step="any" value={form.percent} onChange={(e) => setForm({ ...form, percent: e.target.value })} />)}
      </div>
      <small style={{ color: "var(--color-text-muted)" }}>{t("telephonie.technicians.percentHint")}</small>
      {form.id != null && (
        <label style={{ display: "flex", gap: 8 }}>
          <input type="checkbox" checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.target.checked })} />
          {t("telephonie.technicians.active")}
        </label>
      )}
      {errorLine}
      {buttons(t("telephonie.common.save"))}
    </form>
  );

  return (
    <main style={pageStyle}>
      <h1>{t("telephonie.technicians.title")}</h1>
      {relay && <p style={{ color: "var(--color-warning)" }}>{t("telephonie.common.masterOnly")}</p>}
      <div style={rowStyle}>
        {field(t("telephonie.technicians.from"), <input style={control} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />)}
        {field(t("telephonie.technicians.to"), <input style={control} type="date" value={to} onChange={(e) => setTo(e.target.value)} />)}
      </div>
      {!relay && !form && (
        <button type="button" style={primaryButtonStyle} onClick={() => { close(); setForm({ name: "", phone: "", percent: "", isActive: true }); }}>{t("telephonie.technicians.new")}</button>
      )}
      {form && form.id == null && technicianForm}
      {!form && !pay && !cancelling && errorLine}
      {technicians.length === 0 && <p>{t("telephonie.technicians.empty")}</p>}

      {technicians.map((x) => (
        <div key={x.id} style={cardStyle}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
            <strong>{x.name} — {x.commissionPercent} %</strong>
            {!x.isActive && <span style={badgeStyle("warning")}>{t("telephonie.technicians.inactive")}</span>}
          </div>
          <div style={rowStyle}>
            <button type="button" style={secondaryButtonStyle} onClick={() => { close(); setSelected(selected === x.id ? null : x.id); }}>
              {selected === x.id ? t("telephonie.common.close") : t("telephonie.technicians.detail")}
            </button>
            {!relay && (
              <button type="button" style={secondaryButtonStyle} onClick={() => { close(); setForm({ id: x.id, name: x.name, phone: x.phone ?? "", percent: String(x.commissionPercent), isActive: x.isActive }); }}>
                {t("telephonie.technicians.edit")}
              </button>
            )}
          </div>
          {form?.id === x.id && technicianForm}
          {selected === x.id && statement?.technician.id === x.id && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div>{t("telephonie.technicians.earned", { amount: formatMoney(statement.earned) })}</div>
              <strong>{t("telephonie.technicians.due", { amount: formatMoney(statement.due) })}</strong>
              {statement.lines.map((l) => (
                <div key={l.entryId} style={{ fontSize: 13 }}>
                  {t("telephonie.technicians.line", { number: l.repairNumber, device: l.device, commission: formatMoney(l.commission), base: formatMoney(l.baseAmount) })}
                </div>
              ))}
              {!relay && !pay && statement.due > 0 && (
                <button type="button" style={{ ...primaryButtonStyle, alignSelf: "flex-start" }} onClick={() => { close(); setPay({ amount: String(statement.due), method: "cash" }); }}>
                  {t("telephonie.technicians.pay")}
                </button>
              )}
              {pay && (
                <form
                  style={cardStyle}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!user || !storeId) return;
                    void run(async () => {
                      await approval.run((a) =>
                        payTechnicianCommission(db, { technicianId: x.id, storeId, to, amount: Number(pay.amount), method: pay.method, userId: user.id, approval: a }, permissions),
                      );
                      setPay(null);
                    });
                  }}
                >
                  <div style={rowStyle}>
                    {field(t("telephonie.technicians.amount"), <input style={control} type="number" min={0} step="any" value={pay.amount} onChange={(e) => setPay({ ...pay, amount: e.target.value })} required />)}
                    {field(t("telephonie.repairs.method"), (
                      <select style={control} value={pay.method} onChange={(e) => setPay({ ...pay, method: e.target.value as TechnicianPayoutMethod })}>
                        {METHODS.map((m) => (
                          <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>
                        ))}
                      </select>
                    ))}
                  </div>
                  {errorLine}
                  {buttons(t("telephonie.common.confirm"))}
                </form>
              )}
              {statement.payouts.length > 0 && <strong>{t("telephonie.technicians.payouts")}</strong>}
              {statement.payouts.map((p) => (
                <div key={p.id} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div style={{ fontSize: 13 }}>
                    {formatDateTime(p.createdAt)} · {formatMoney(p.amount)} · {t(`sales.paymentMethods.${p.method}`)}
                    {p.cancelledAt ? ` · ${t("telephonie.technicians.cancelled", { reason: p.cancelReason ?? "" })}` : ""}
                  </div>
                  {!relay && !p.cancelledAt && hasPermission(permissions, "delete_expenses") && cancelling?.payoutId !== p.id && (
                    <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => { close(); setCancelling({ payoutId: p.id, reason: "" }); }}>
                      {t("telephonie.technicians.cancelPayout")}
                    </button>
                  )}
                  {cancelling?.payoutId === p.id && (
                    <form
                      style={cardStyle}
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!user) return;
                        void run(async () => {
                          await approval.run((a) => cancelTechnicianPayout(db, { payoutId: p.id, reason: cancelling.reason, userId: user.id, approval: a }, permissions));
                          setCancelling(null);
                        });
                      }}
                    >
                      {field(t("telephonie.technicians.reason"), <input style={control} value={cancelling.reason} onChange={(e) => setCancelling({ payoutId: p.id, reason: e.target.value })} required />, "none")}
                      {errorLine}
                      {buttons(t("telephonie.common.confirm"))}
                    </form>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </main>
  );
}

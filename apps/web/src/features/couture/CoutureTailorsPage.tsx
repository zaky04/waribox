import { cancelTailorPayout, isRelayDevice, listTailorStatements, payTailor, saveTailor, type TailorStatement, type WagePayoutMethod } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { control, fieldStyle, muted, rowStyle, secondaryButton } from "./styles";

const METHODS: WagePayoutMethod[] = ["cash", "mobile_money", "card"];

type Panel =
  | { kind: "tailor"; tailorId?: number }
  | { kind: "pay" | "advance"; tailorId: number }
  | { kind: "cancel"; tailorId: number; payoutId: number }
  | null;

export function CoutureTailorsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [statements, setStatements] = useState<TailorStatement[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [active, setActive] = useState(true);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<WagePayoutMethod>("cash");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    if (storeId === undefined || !user) return;
    setStatements(await listTailorStatements(db, storeId, user.permissions));
  }, [db, storeId, user]);
  useEffect(() => { void refresh(); }, [refresh]);

  const open = (next: Panel) => {
    setError(null);
    setReason("");
    setMethod("cash");
    const statement = next && "tailorId" in next ? statements.find((s) => s.tailor.id === next.tailorId) : undefined;
    setName(statement?.tailor.name ?? "");
    setPhone(statement?.tailor.phone ?? "");
    setActive(statement?.tailor.isActive ?? true);
    setAmount(next?.kind === "pay" && statement ? String(Math.max(0, statement.due)) : "");
    setPanel(next);
  };

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await refresh();
      setPanel(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>;
  const cancelButton = <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("couture.common.cancel")}</button>;

  const tailorForm = (tailorId?: number) => (
    <form
      style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (storeId === undefined || !user) return;
        void run(() => saveTailor(db, { tailorId, storeId, name, phone, isActive: active, userId: user.id }, permissions));
      }}
    >
      <div style={rowStyle}>
        <label style={fieldStyle}>{t("couture.tailors.name")}<input style={control} value={name} onChange={(e) => setName(e.target.value)} required /></label>
        <label style={fieldStyle}>{t("couture.tailors.phone")}<input style={control} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
      </div>
      {tailorId !== undefined && <label><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> {t("couture.tailors.active")}</label>}
      {errorLine}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("couture.common.save")}</button>
        {cancelButton}
      </div>
    </form>
  );

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("couture.tailors.title")}</h2>
      <p style={muted}>{t(relay ? "couture.tailors.relay" : "couture.tailors.hint")}</p>
      {!relay && panel === null && <div><button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "tailor" })}>{t("couture.tailors.new")}</button></div>}
      {panel?.kind === "tailor" && panel.tailorId === undefined && tailorForm()}
      {statements.length === 0 && <p>{t("couture.tailors.empty")}</p>}
      {statements.map(({ tailor, due, entries, payouts }) => {
        if (panel?.kind === "tailor" && panel.tailorId === tailor.id) return <div key={tailor.id}>{tailorForm(tailor.id)}</div>;
        const mine = panel && "tailorId" in panel && panel.tailorId === tailor.id;
        return (
          <div key={tailor.id} style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
            <div style={{ ...rowStyle, justifyContent: "space-between" }}>
              <strong>{tailor.name}{tailor.isActive ? "" : ` (${t("couture.tailors.inactive")})`}</strong>
              <span>{due < 0 ? t("couture.tailors.advanceDue", { amount: formatMoney(-due) }) : t("couture.tailors.due", { amount: formatMoney(due) })}</span>
            </div>
            {!relay && mine && (panel?.kind === "pay" || panel?.kind === "advance") ? (
              <div style={rowStyle}>
                {panel.kind === "advance" && <small style={{ ...muted, flexBasis: "100%" }}>{t("couture.tailors.advanceHint")}</small>}
                <input style={{ ...control, width: 140 }} type="number" min="0" step="any" aria-label={t("couture.tailors.amount")} value={amount} onChange={(e) => setAmount(e.target.value)} />
                <select style={{ ...control, width: "auto" }} aria-label={t("couture.orders.method")} value={method} onChange={(e) => setMethod(e.target.value as WagePayoutMethod)}>
                  {METHODS.map((m) => <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>)}
                </select>
                <button
                  type="button"
                  style={primaryButtonStyle}
                  disabled={busy || !(Number(amount) > 0)}
                  onClick={() => user && void run(() => approval.run((granted) => payTailor(db, { tailorId: tailor.id, kind: panel.kind === "advance" ? "advance" : "wage", amount: Number(amount), method, userId: user.id, approval: granted }, permissions)))}
                >
                  {t(panel.kind === "advance" ? "couture.tailors.advanceConfirm" : "couture.tailors.payConfirm")}
                </button>
                {cancelButton}
              </div>
            ) : (
              !relay && (
                <div style={rowStyle}>
                  {due > 0 && <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "pay", tailorId: tailor.id })}>{t("couture.tailors.pay")}</button>}
                  {tailor.isActive && <button type="button" style={secondaryButton} onClick={() => open({ kind: "advance", tailorId: tailor.id })}>{t("couture.tailors.advance")}</button>}
                  <button type="button" style={secondaryButton} onClick={() => open({ kind: "tailor", tailorId: tailor.id })}>{t("couture.tailors.edit")}</button>
                </div>
              )
            )}
            {mine && errorLine}
            {entries.length > 0 && (
              <details>
                <summary>{t("couture.tailors.entries")}</summary>
                {entries.map((e) => <div key={e.id} style={muted}>{formatDateTime(e.createdAt)} · {e.label} · {formatMoney(e.amount)}</div>)}
              </details>
            )}
            {payouts.length > 0 && (
              <details open={panel?.kind === "cancel" && panel.tailorId === tailor.id}>
                <summary>{t("couture.tailors.payouts")}</summary>
                {payouts.map((p) => (
                  <div key={p.id} style={{ ...rowStyle, padding: "4px 0" }}>
                    <span style={muted}>
                      {formatDateTime(p.createdAt)} · {p.kind === "advance" ? `${t("couture.tailors.advanceTag")} · ` : ""}{formatMoney(p.amount)} · {t(`sales.paymentMethods.${p.method}`)}
                      {p.cancelledAt ? ` · ${t("couture.tailors.cancelled", { reason: p.cancelReason })}` : ""}
                    </span>
                    {!relay && !p.cancelledAt && (panel?.kind === "cancel" && panel.payoutId === p.id ? (
                      <>
                        <input style={{ ...control, width: 200 }} aria-label={t("couture.tailors.reason")} placeholder={t("couture.tailors.reason")} value={reason} onChange={(e) => setReason(e.target.value)} />
                        <button
                          type="button"
                          style={primaryButtonStyle}
                          disabled={busy || !reason.trim()}
                          onClick={() => user && void run(() => approval.run((granted) => cancelTailorPayout(db, { payoutId: p.id, reason, userId: user.id, approval: granted }, permissions)))}
                        >
                          {t("couture.tailors.confirmCancel")}
                        </button>
                        {cancelButton}
                      </>
                    ) : (
                      <button type="button" style={secondaryButton} onClick={() => open({ kind: "cancel", tailorId: tailor.id, payoutId: p.id })}>{t("couture.tailors.cancelPayout")}</button>
                    ))}
                  </div>
                ))}
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}

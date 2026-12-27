import { cancelDriverDebtMovement, repayDriverDebt, writeOffDriverDebt, type DriverDebt, type PermissionSet } from "@gestion-boutique/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";

type Action = { kind: "repay" | "writeoff"; driverId: number; amount: string; method: "cash" | "mobile_money" | "card"; reason: string } | { kind: "cancel"; movementId: number; reason: string };

/** Ce que chaque livreur doit après des remises incomplètes. */
export function DriverDebts({
  debts,
  storeId,
  userId,
  permissions,
  saving,
  act,
  cashReady,
}: {
  debts: DriverDebt[];
  storeId: number;
  userId: number;
  permissions: PermissionSet;
  saving: boolean;
  act: (action: () => Promise<unknown>, done?: string) => Promise<void>;
  /** Faux = aucune caisse ouverte : la page la fait ouvrir avant d'encaisser. */
  cashReady: () => boolean;
}) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [action, setAction] = useState<Action | null>(null);
  if (debts.length === 0) return null;

  const submit = () => {
    if (!action) return;
    void act(async () => {
      if (action.kind === "cancel") await cancelDriverDebtMovement(db, { movementId: action.movementId, reason: action.reason, userId }, permissions);
      else if (action.kind === "repay") await repayDriverDebt(db, { storeId, driverId: action.driverId, amount: Number(action.amount), method: action.method, userId }, permissions);
      else await writeOffDriverDebt(db, { storeId, driverId: action.driverId, amount: Number(action.amount), reason: action.reason, userId }, permissions);
      setAction(null);
    }, t("grossiste.debts.done"));
  };

  const form = action && (
    <form
      style={{ display: "flex", flexDirection: "column", gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <strong>{t(`grossiste.debts.${action.kind}`)}</strong>
      {action.kind !== "cancel" && (
        <label>
          {t("grossiste.debts.amount")}
          <input type="number" min="0" step="any" required autoFocus style={inputStyle} value={action.amount} onChange={(e) => setAction({ ...action, amount: e.target.value })} />
        </label>
      )}
      {action.kind === "repay" ? (
        <label>
          {t("grossiste.tours.method")}
          <select style={inputStyle} value={action.method} onChange={(e) => setAction({ ...action, method: e.target.value as "cash" | "mobile_money" | "card" })}>
            {(["cash", "mobile_money", "card"] as const).map((m) => (
              <option key={m} value={m}>
                {t(`grossiste.methods.${m}`)}
              </option>
            ))}
          </select>
        </label>
      ) : (
        <label>
          {t("grossiste.common.reason")}
          <input required style={inputStyle} value={action.reason} onChange={(e) => setAction({ ...action, reason: e.target.value })} />
        </label>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button type="submit" style={primaryButtonStyle} disabled={saving}>
          {t("grossiste.debts.confirm")}
        </button>
        <button type="button" style={secondaryButtonStyle} onClick={() => setAction(null)}>
          {t("grossiste.common.cancel")}
        </button>
      </div>
    </form>
  );

  return (
    <section style={cardStyle}>
      <h3 style={{ margin: 0 }}>{t("grossiste.debts.title")}</h3>
      {debts.map((d) => (
        <div key={d.driverId} style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong>{d.driverName}</strong>
            <span style={badgeStyle(d.balance > 0 ? "danger" : "ok")}>{d.balance > 0 ? t("grossiste.debts.owes", { amount: formatMoney(d.balance) }) : t("grossiste.debts.cleared")}</span>
          </div>
          {d.balance > 0 && !action && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {permissions.open_close_cash && (
                <button type="button" style={secondaryButtonStyle} onClick={() => cashReady() && setAction({ kind: "repay", driverId: d.driverId, amount: String(d.balance), method: "cash", reason: "" })}>
                  {t("grossiste.debts.repay")}
                </button>
              )}
              {permissions.approve_actions && d.driverId !== userId && (
                <button type="button" style={secondaryButtonStyle} onClick={() => setAction({ kind: "writeoff", driverId: d.driverId, amount: String(d.balance), method: "cash", reason: "" })}>
                  {t("grossiste.debts.writeoff")}
                </button>
              )}
            </div>
          )}
          {action && action.kind !== "cancel" && action.driverId === d.driverId && form}
          <details>
            <summary>{t("grossiste.debts.history")}</summary>
            {d.movements.map((m) => (
              <div key={m.id} style={{ display: "flex", flexDirection: "column", gap: 4, padding: "4px 0" }}>
                <span style={{ fontSize: 13, textDecoration: m.cancelledAt ? "line-through" : undefined }}>
                  {formatDateTime(m.createdAt)} — {t(`grossiste.debts.kind.${m.kind}`)} : {formatMoney(m.amount)}
                  {m.note ? ` (${m.note})` : ""}
                </span>
                {m.cancelReason && <small>{t("grossiste.debts.cancelled", { reason: m.cancelReason })}</small>}
                {!m.cancelledAt && m.kind !== "shortfall" && permissions.approve_actions && !action && (
                  <div>
                    <button type="button" style={secondaryButtonStyle} onClick={() => setAction({ kind: "cancel", movementId: m.id, reason: "" })}>
                      {t("grossiste.debts.cancel")}
                    </button>
                  </div>
                )}
                {action?.kind === "cancel" && action.movementId === m.id && form}
              </div>
            ))}
          </details>
        </div>
      ))}
    </section>
  );
}

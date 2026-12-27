import {
  assignMobileOperator,
  cancelMobileTransfer,
  declareMobileBalance,
  getMobileAccounts,
  listMobileTransfers,
  MOBILE_OPERATORS,
  recordMobileTransfer,
  type MobileAccounts,
  type MobileOperatorId,
  type MobileTransfer,
  type MobileTransferKind,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, primaryButtonStyle, tableStyle, tdStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const line = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;

// Comptes Wave / Orange Money / MTN : solde, solde constaté sur le téléphone, passage vers le tiroir, paiements sans compte.
export function GasAccountsSection({ storeId, canRecordCash, onChange }: { storeId: number; canRecordCash: boolean; onChange: () => void }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [data, setData] = useState<MobileAccounts | null>(null);
  const [transfers, setTransfers] = useState<MobileTransfer[]>([]);
  const [operator, setOperator] = useState<MobileOperatorId>("wave");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [action, setAction] = useState<"declare" | MobileTransferKind>("declare");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!user) return;
    const [accounts, list] = await Promise.all([getMobileAccounts(db, storeId, user.permissions), listMobileTransfers(db, storeId)]);
    setData(accounts);
    setTransfers(list);
  }, [db, storeId, user]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(t("gas.treasury.done"));
      await refresh();
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  if (!user || !data) return null;
  const perms = user.permissions;
  const needsCash = action !== "declare" && !canRecordCash;

  return (
    <section style={{ ...cardStyle, display: "flex", flexDirection: "column", alignItems: "stretch", gap: 8 }}>
      <h2>{t("gas.accounts.title")}</h2>
      <small style={hint}>{t("gas.accounts.hint")}</small>
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
        {data.accounts.map((a) => (
          <div key={a.operator} style={{ display: "flex", flexDirection: "column" }}>
            <span>{t(`gas.treasury.operator.${a.operator}`)}</span>
            <strong style={{ fontSize: 20, color: a.balance < 0 ? "var(--color-danger)" : undefined }}>{formatMoney(a.balance)}</strong>
            <small style={hint}>{a.declaredAt ? t("gas.accounts.declaredAt", { date: formatDateTime(a.declaredAt) }) : t("gas.accounts.neverDeclared")}</small>
          </div>
        ))}
      </div>
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <form
        style={line}
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            if (action === "declare") await declareMobileBalance(db, { storeId, operator, amount: Number(amount), note, userId: user.id }, perms);
            else await recordMobileTransfer(db, { storeId, operator, kind: action, amount: Number(amount), note, userId: user.id }, perms);
            setAmount("");
            setNote("");
          });
        }}
      >
        <select style={inputStyle} aria-label={t("gas.accounts.action")} value={action} onChange={(e) => setAction(e.target.value as typeof action)}>
          <option value="declare">{t("gas.accounts.declare")}</option>
          <option value="to_cash">{t("gas.accounts.toCash")}</option>
          <option value="from_cash">{t("gas.accounts.fromCash")}</option>
        </select>
        <select style={inputStyle} aria-label={t("mobileAccount.account")} value={operator} onChange={(e) => setOperator(e.target.value as MobileOperatorId)}>
          {MOBILE_OPERATORS.map((op) => <option key={op} value={op}>{t(`gas.treasury.operator.${op}`)}</option>)}
        </select>
        <input style={inputStyle} type="number" min="0" step="1" aria-label={t("gas.treasury.amount")} placeholder={action === "declare" ? t("gas.accounts.readBalance") : t("gas.treasury.amount")} value={amount} onChange={(e) => setAmount(e.target.value)} required />
        <input style={inputStyle} aria-label={t("gas.treasury.note")} placeholder={t("gas.treasury.note")} value={note} onChange={(e) => setNote(e.target.value)} />
        <button type="submit" style={primaryButtonStyle} disabled={needsCash}>{t("gas.treasury.record")}</button>
        {needsCash && <small style={hint}>{t("gas.treasury.needCash")}</small>}
      </form>

      {data.unassigned.length > 0 && (
        <>
          <h3>{t("gas.accounts.unassigned")}</h3>
          <small style={hint}>{t("gas.accounts.unassignedHint")}</small>
          {data.unassigned.slice(0, 50).map((m) => (
            <div key={`${m.source}:${m.sourceId}`} style={line}>
              <span style={{ flex: 1, minWidth: 180 }}>{formatDateTime(m.createdAt)} · {t(`gas.accounts.types.${m.type}`, { defaultValue: m.type })} · <strong>{formatMoney(m.amount)}</strong></span>
              <select
                style={inputStyle}
                aria-label={t("mobileAccount.account")}
                value=""
                onChange={(e) => void run(() => assignMobileOperator(db, { source: m.source, sourceId: m.sourceId, operator: e.target.value as MobileOperatorId, userId: user.id }, perms))}
              >
                <option value="">{t("mobileAccount.account")}</option>
                {MOBILE_OPERATORS.map((op) => <option key={op} value={op}>{t(`gas.treasury.operator.${op}`)}</option>)}
              </select>
            </div>
          ))}
        </>
      )}

      {transfers.length > 0 && (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <tbody>
              {transfers.map((m) => (
                <tr key={m.id}>
                  <td style={tdStyle}>{formatDateTime(m.createdAt)}</td>
                  <td style={tdStyle}>{t(m.kind === "to_cash" ? "gas.accounts.toCash" : "gas.accounts.fromCash")} · {t(`gas.treasury.operator.${m.operator as MobileOperatorId}`)}</td>
                  <td style={tdStyle}>{formatMoney(m.amount)}</td>
                  <td style={tdStyle}>{m.note ?? ""}</td>
                  <td style={tdStyle}>
                    {m.cancelledAt ? (
                      <span style={badgeStyle("warning")}>{t("gas.treasury.cancelled", { reason: m.cancelReason ?? "" })}</span>
                    ) : (
                      <button
                        type="button"
                        style={primaryButtonStyle}
                        disabled={!canRecordCash}
                        onClick={() => {
                          const reason = window.prompt(t("gas.treasury.reason"));
                          if (reason) void run(() => cancelMobileTransfer(db, { id: m.id, reason, userId: user.id }, perms));
                        }}
                      >
                        {t("gas.treasury.cancelAction")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

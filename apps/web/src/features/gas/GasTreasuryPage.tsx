import {
  cancelVaultMovement,
  getExpensePhotoThreshold,
  getMobileTotals,
  getTwoCashView,
  getVaultBalances,
  hasPermission,
  listVaultMovements,
  recordVaultMovement,
  setExpensePhotoThreshold,
  type MobileTotals,
  type TwoCashView,
  type VaultDestination,
  type VaultMovement,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { useCashSession } from "../sales/useCashSession";
import { GasAccountsSection } from "./GasAccountsSection";

const today = () => new Date().toISOString().slice(0, 10);
const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const row = { display: "flex", justifyContent: "space-between", gap: 8 } as const;

// Trésorerie du dépôt de gaz : les deux caisses (lecture calculée), les paiements mobiles par opérateur, le coffre et la banque.
export function GasTreasuryPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const storeId = currentStoreId ?? undefined;
  const { session } = useCashSession(currentStoreId);
  const [from, setFrom] = useState(today());
  const [to, setTo] = useState(today());
  const [view, setView] = useState<TwoCashView | null>(null);
  const [mobile, setMobile] = useState<MobileTotals[]>([]);
  const [balances, setBalances] = useState<Record<VaultDestination, number>>({ vault: 0, bank: 0 });
  const [movements, setMovements] = useState<VaultMovement[]>([]);
  const [threshold, setThreshold] = useState("0");
  const [kind, setKind] = useState<"deposit" | "withdrawal">("deposit");
  const [destination, setDestination] = useState<VaultDestination>("vault");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [v, m, b, list, th] = await Promise.all([
      getTwoCashView(db, { storeId, from, to }),
      getMobileTotals(db, { storeId, from, to }),
      getVaultBalances(db, storeId),
      listVaultMovements(db, storeId),
      getExpensePhotoThreshold(db),
    ]);
    setView(v);
    setMobile(m);
    setBalances(b);
    setMovements(list);
    setThreshold(String(th));
  }, [db, storeId, from, to]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const perms = user?.permissions ?? {};
  const canVault = hasPermission(perms, "approve_actions");
  const canSettings = hasPermission(perms, "manage_settings");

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

  return (
    <main style={pageStyle}>
      <h1>{t("gas.treasury.title")}</h1>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <label>{t("gas.treasury.from")} <input style={inputStyle} type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>{t("gas.treasury.to")} <input style={inputStyle} type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {notice && <p role="status">{notice}</p>}

      {view && (
        <section style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <div style={{ ...cardStyle, flex: "1 1 280px", display: "flex", flexDirection: "column", gap: 6 }}>
            <h2>{t("gas.treasury.roulement")}</h2>
            <small style={hint}>{t("gas.treasury.roulementHint")}</small>
            <div style={row}><span>{t("gas.treasury.cogs")}</span><span>{formatMoney(view.cogs)}</span></div>
            <div style={row}><span>{t("gas.treasury.depositsNet")}</span><span>{formatMoney(view.depositsNet)}</span></div>
            <div style={row}><strong>{t("gas.treasury.roulement")}</strong><strong>{formatMoney(view.roulement)}</strong></div>
          </div>
          <div style={{ ...cardStyle, flex: "1 1 280px", display: "flex", flexDirection: "column", gap: 6 }}>
            <h2>{t("gas.treasury.marge")}</h2>
            <small style={hint}>{t("gas.treasury.margeHint")}</small>
            <div style={row}><span>{t("gas.treasury.revenue")}</span><span>{formatMoney(view.revenue)}</span></div>
            <div style={row}><span>{t("gas.treasury.grossMargin")}</span><span>{formatMoney(view.grossMargin)}</span></div>
            <div style={row}><span>{t("gas.treasury.expenses")}</span><span>{formatMoney(view.expensesTotal)}</span></div>
            <div style={row}><span>{t("gas.treasury.losses")}</span><span>{formatMoney(view.lossesTotal)}</span></div>
            <div style={row}><strong>{t("gas.treasury.net")}</strong><strong>{formatMoney(view.netIncome)}</strong></div>
          </div>
          <small style={{ ...hint, flexBasis: "100%" }}>{t("gas.treasury.viewNote")}</small>
        </section>
      )}

      {canVault && storeId !== undefined && <GasAccountsSection storeId={storeId} canRecordCash={Boolean(session)} onChange={() => void refresh()} />}

      <section style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
        <h2>{t("gas.treasury.mobile")}</h2>
        <small style={hint}>{t("gas.treasury.mobileHint")}</small>
        {mobile.map((m) => (
          <details key={m.operator} open={m.count > 0}>
            <summary><strong>{t(`gas.treasury.operator.${m.operator}`)}</strong> — {formatMoney(m.total)} ({m.count})</summary>
            {m.payments.length === 0 ? (
              <small style={hint}>{t("gas.treasury.none")}</small>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table style={tableStyle}>
                  <thead><tr><th style={thStyle}>{t("gas.treasury.reference")}</th><th style={thStyle}>{t("gas.treasury.amount")}</th><th style={thStyle}>{t("gas.accounts.date")}</th></tr></thead>
                  <tbody>
                    {m.payments.map((p) => (
                      <tr key={p.key}><td style={tdStyle}>{p.reference ?? t(`gas.accounts.types.${p.type}`, { defaultValue: p.type })}</td><td style={tdStyle}>{formatMoney(p.amount)}</td><td style={tdStyle}>{formatDateTime(p.createdAt)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </details>
        ))}
      </section>

      <section style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
        <h2>{t("gas.treasury.vault")}</h2>
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
          <strong>{t("gas.treasury.vaultBalance")} : {formatMoney(balances.vault)}</strong>
          <strong>{t("gas.treasury.bankBalance")} : {formatMoney(balances.bank)}</strong>
        </div>
        {canVault ? (
          <form
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}
            onSubmit={(e) => {
              e.preventDefault();
              if (storeId === undefined || !user) return;
              void run(async () => {
                await recordVaultMovement(db, { storeId, kind, destination, amount: Number(amount), note, userId: user.id }, perms);
                setAmount("");
                setNote("");
              }, t("gas.treasury.done"));
            }}
          >
            <select style={inputStyle} aria-label={t("gas.treasury.history")} value={kind} onChange={(e) => setKind(e.target.value as "deposit" | "withdrawal")}>
              <option value="deposit">{t("gas.treasury.kind.deposit")}</option>
              <option value="withdrawal">{t("gas.treasury.kind.withdrawal")}</option>
            </select>
            <select style={inputStyle} aria-label={t("gas.treasury.vault")} value={destination} onChange={(e) => setDestination(e.target.value as VaultDestination)}>
              <option value="vault">{t("gas.treasury.destination.vault")}</option>
              <option value="bank">{t("gas.treasury.destination.bank")}</option>
            </select>
            <input style={inputStyle} type="number" min="1" step="1" placeholder={t("gas.treasury.amount")} aria-label={t("gas.treasury.amount")} value={amount} onChange={(e) => setAmount(e.target.value)} required />
            <input style={inputStyle} placeholder={t("gas.treasury.note")} aria-label={t("gas.treasury.note")} value={note} onChange={(e) => setNote(e.target.value)} />
            <button type="submit" style={primaryButtonStyle} disabled={!session}>{t("gas.treasury.record")}</button>
            {!session && <small style={hint}>{t("gas.treasury.needCash")}</small>}
          </form>
        ) : (
          <small style={hint}>{t("gas.treasury.vaultHint")}</small>
        )}
        <h3>{t("gas.treasury.history")}</h3>
        {movements.length === 0 ? (
          <small style={hint}>{t("gas.treasury.noMovement")}</small>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <tbody>
                {movements.map((m) => (
                  <tr key={m.id}>
                    <td style={tdStyle}>{formatDateTime(m.createdAt)}</td>
                    <td style={tdStyle}>{t(`gas.treasury.kind.${m.kind as "deposit" | "withdrawal"}`)} · {t(`gas.treasury.destination.${m.destination as VaultDestination}`)}</td>
                    <td style={tdStyle}>{formatMoney(m.amount)}</td>
                    <td style={tdStyle}>{m.note ?? ""}</td>
                    <td style={tdStyle}>
                      {m.cancelledAt ? (
                        <span style={badgeStyle("warning")}>{t("gas.treasury.cancelled", { reason: m.cancelReason ?? "" })}</span>
                      ) : canVault && user ? (
                        <button
                          type="button"
                          style={primaryButtonStyle}
                          disabled={!session}
                          onClick={() => {
                            const reason = window.prompt(t("gas.treasury.reason"));
                            if (reason) void run(() => cancelVaultMovement(db, { id: m.id, reason, userId: user.id }, perms));
                          }}
                        >
                          {t("gas.treasury.cancelAction")}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {canSettings && (
        <section style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
          <h2>{t("gas.treasury.photo")}</h2>
          <small style={hint}>{t("gas.treasury.photoHint")}</small>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input style={inputStyle} type="number" min="0" step="100" aria-label={t("gas.treasury.threshold")} value={threshold} onChange={(e) => setThreshold(e.target.value)} />
            <button type="button" style={primaryButtonStyle} onClick={() => void run(() => setExpensePhotoThreshold(db, Number(threshold), perms), t("gas.treasury.done"))}>{t("gas.treasury.save")}</button>
          </div>
        </section>
      )}
    </main>
  );
}

import {
  CLIENT_OPERATIONS,
  FLOAT_OPERATIONS,
  cancelMobileMoneyOperation,
  type CloseSessionResult,
  getMobileMoneyDaySummary,
  hasPermission,
  isRelayDevice,
  listMobileMoneyOperations,
  listMobileMoneyOperators,
  recordBalanceCheck,
  recordClientOperation,
  recordFloatOperation,
  saveMobileMoneyOperator,
  todayISO,
  type ClientOperationType,
  type FloatOperationType,
  type MobileMoneyDaySummary,
  type MobileMoneyMethod,
  type MobileMoneyOperation,
  type MobileMoneyOperator,
  type MobileMoneyOperatorWithBalance,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { CloseCashSessionPanel } from "../sales/CloseCashSessionPanel";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const fieldStyle = { flex: "1 1 150px", display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
const control = { ...inputStyle, marginTop: 0 } as const;
const panelStyle = { ...cardStyle, alignItems: "stretch", gap: 8 } as const;

type Row = MobileMoneyOperation & { operatorName: string };
type Panel = "operator" | "float" | "check" | "closeCash" | null;

const emptyOperation = { amount: "", fee: "", phone: "", reference: "" };

export function MobileMoneyPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const { session, open, close } = useCashSession(currentStoreId);
  const [operators, setOperators] = useState<MobileMoneyOperatorWithBalance[]>([]);
  const [rows, setRows] = useState<Row[]>([]);
  const [summary, setSummary] = useState<MobileMoneyDaySummary | null>(null);
  const [operatorId, setOperatorId] = useState("");
  const [type, setType] = useState<ClientOperationType>("deposit");
  const [operation, setOperation] = useState(emptyOperation);
  const [panel, setPanel] = useState<Panel>(null);
  const [editing, setEditing] = useState<MobileMoneyOperator | null>(null);
  const [name, setName] = useState("");
  const [threshold, setThreshold] = useState("");
  const [active, setActive] = useState(true);
  const [floatType, setFloatType] = useState<FloatOperationType>("supply");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<MobileMoneyMethod>("cash");
  const [note, setNote] = useState("");
  const [cancelling, setCancelling] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [closeResult, setCloseResult] = useState<CloseSessionResult | null>(null);

  const permissions = user?.permissions ?? {};
  const supervisor = hasPermission(permissions, "supervise_mobile_money");
  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    if (!currentStoreId) return;
    const [accounts, operations, day] = await Promise.all([
      listMobileMoneyOperators(db, currentStoreId),
      listMobileMoneyOperations(db, { storeId: currentStoreId, limit: 50 }),
      getMobileMoneyDaySummary(db, currentStoreId, todayISO()),
    ]);
    setOperators(accounts);
    setRows(operations);
    setSummary(day);
  }, [db, currentStoreId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const usable = operators.filter((o) => o.isActive);
  const selected = usable.find((o) => String(o.id) === operatorId) ?? usable[0];

  const run = async (action: () => Promise<unknown>, done: () => void) => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await action();
      done();
      setNotice(t("mobileMoney.saved"));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const openPanel = (next: Panel, operator: MobileMoneyOperator | null = null) => {
    setError(null);
    setNotice(null);
    setPanel(next);
    setEditing(operator);
    setName(operator?.name ?? "");
    setThreshold(operator?.lowBalanceThreshold ? String(operator.lowBalanceThreshold) : "");
    setActive(operator?.isActive ?? true);
    setAmount("");
    setNote("");
    setMethod("cash");
  };

  if (!user || !currentStoreId) return null;

  if (!relay && session === undefined) return <div style={{ padding: 24 }}>{t("sales.loading")}</div>;
  // Les espèces passent par le tiroir : sans caisse ouverte, elles ne seraient comptées nulle part.
  if (!relay && !session) {
    return (
      <>
        {closeResult && (
          <p role="status" style={{ ...pageStyle, paddingBottom: 0, fontWeight: 700 }}>
            {t("sales.closeSession.expectedLabel")} {formatMoney(closeResult.expectedAmount)} · {t("sales.closeSession.countedLabel")}{" "}
            {formatMoney(closeResult.session.closingAmount ?? 0)} · {t("sales.closeSession.difference")} {formatMoney(closeResult.difference)}
          </p>
        )}
        <OpenCashSessionScreen onOpen={open} />
      </>
    );
  }

  const submitOperation = (e: FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    void run(
      () =>
        recordClientOperation(
          db,
          {
            operatorId: selected.id,
            type,
            amount: Number(operation.amount),
            fee: Number(operation.fee) || 0,
            phone: operation.phone,
            reference: operation.reference,
            userId: user.id,
          },
          permissions,
        ),
      () => setOperation(emptyOperation),
    );
  };

  const submitPanel = (e: FormEvent) => {
    e.preventDefault();
    const done = () => openPanel(null);
    if (panel === "operator") {
      void run(
        () => saveMobileMoneyOperator(db, { operatorId: editing?.id, storeId: currentStoreId, name, lowBalanceThreshold: Number(threshold) || 0, isActive: active, userId: user.id }, permissions),
        done,
      );
    } else if (panel === "float" && selected) {
      void run(() => recordFloatOperation(db, { operatorId: selected.id, type: floatType, amount: Number(amount), method, note, userId: user.id }, permissions), done);
    } else if (panel === "check" && selected) {
      void run(() => recordBalanceCheck(db, { operatorId: selected.id, actualBalance: Number(amount), note, userId: user.id }, permissions), done);
    }
  };

  const operatorSelect = (
    <label style={fieldStyle}>
      {t("mobileMoney.operator")}
      <select style={control} value={selected ? String(selected.id) : ""} onChange={(e) => setOperatorId(e.target.value)}>
        {usable.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
    </label>
  );

  const amountField = (label: string, value: string, set: (v: string) => void, required = true) => (
    <label style={fieldStyle}>
      {label}
      <input style={control} type="number" min="0" step="any" inputMode="decimal" value={value} onChange={(e) => set(e.target.value)} required={required} />
    </label>
  );

  return (
    <main style={pageStyle}>
      <h1 style={{ margin: 0 }}>{t("mobileMoney.title")}</h1>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("mobileMoney.hint")}</p>
      {relay && <p role="status">{t("mobileMoney.relay")}</p>}
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {notice && <p role="status" style={{ color: "var(--color-success)" }}>{notice}</p>}

      {!relay && operators.length === 0 && <p>{t("mobileMoney.noOperator")}</p>}
      <div style={{ ...rowStyle, alignItems: "stretch" }}>
        {operators.map((o) => (
          <div key={o.id} style={{ ...panelStyle, flex: "1 1 180px", opacity: o.isActive ? 1 : 0.6 }}>
            <span style={{ color: "var(--color-text-muted)" }}>{o.name}{!o.isActive && ` (${t("mobileMoney.inactive")})`}</span>
            <strong style={{ fontSize: 22 }}>{formatMoney(o.balance)}</strong>
            {o.low && <span style={badgeStyle("warning")}>{t("mobileMoney.low")}</span>}
            {!relay && supervisor && (
              <button type="button" style={secondaryButton} onClick={() => openPanel("operator", o)}>{t("mobileMoney.editOperator")}</button>
            )}
          </div>
        ))}
      </div>
      {summary && !relay && (
        <p style={{ margin: 0 }}>
          {t("mobileMoney.today", {
            deposits: formatMoney(summary.deposits),
            withdrawals: formatMoney(summary.withdrawals),
            fees: formatMoney(summary.fees),
            count: summary.count,
          })}
        </p>
      )}

      {!relay && selected && (
        <form style={panelStyle} onSubmit={submitOperation}>
          <strong>{t("mobileMoney.newOperation")}</strong>
          <div role="group" style={rowStyle}>
            {CLIENT_OPERATIONS.map((value) => (
              <button key={value} type="button" aria-pressed={type === value} style={type === value ? primaryButtonStyle : secondaryButton} onClick={() => setType(value)}>
                {t(`mobileMoney.types.${value}`)}
              </button>
            ))}
          </div>
          <div style={rowStyle}>
            {operatorSelect}
            {amountField(t("mobileMoney.amount"), operation.amount, (v) => setOperation((s) => ({ ...s, amount: v })))}
            {amountField(t("mobileMoney.fee"), operation.fee, (v) => setOperation((s) => ({ ...s, fee: v })), false)}
          </div>
          <div style={rowStyle}>
            <label style={fieldStyle}>
              {t("mobileMoney.phone")}
              <input style={control} type="tel" value={operation.phone} onChange={(e) => setOperation((s) => ({ ...s, phone: e.target.value }))} />
            </label>
            <label style={fieldStyle}>
              {t("mobileMoney.reference")}
              <input style={control} value={operation.reference} onChange={(e) => setOperation((s) => ({ ...s, reference: e.target.value }))} />
            </label>
          </div>
          <div><button type="submit" style={primaryButtonStyle} disabled={busy}>{t("mobileMoney.save")}</button></div>
        </form>
      )}

      {!relay && panel === null && (
        <div style={rowStyle}>
          {supervisor && (
            <>
              <button type="button" style={secondaryButton} onClick={() => openPanel("operator")}>{t("mobileMoney.addOperator")}</button>
              {selected && (
                <>
                  <button type="button" style={secondaryButton} onClick={() => openPanel("float")}>{t("mobileMoney.floatOperation")}</button>
                  <button type="button" style={secondaryButton} onClick={() => openPanel("check")}>{t("mobileMoney.check")}</button>
                </>
              )}
            </>
          )}
          <button type="button" style={secondaryButton} onClick={() => openPanel("closeCash")}>{t("sales.closeCashSession")}</button>
        </div>
      )}

      {!relay && panel !== null && panel !== "closeCash" && (
        <form style={panelStyle} onSubmit={submitPanel}>
          {panel === "operator" && (
            <>
              <strong>{editing ? t("mobileMoney.editOperator") : t("mobileMoney.addOperator")}</strong>
              <div style={rowStyle}>
                <label style={fieldStyle}>
                  {t("mobileMoney.operatorName")}
                  <input style={control} value={name} onChange={(e) => setName(e.target.value)} required />
                </label>
                {amountField(t("mobileMoney.threshold"), threshold, setThreshold, false)}
              </div>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
                {t("mobileMoney.active")}
              </label>
            </>
          )}
          {panel === "float" && (
            <>
              <strong>{t("mobileMoney.floatOperation")}</strong>
              <div style={rowStyle}>
                {operatorSelect}
                <label style={fieldStyle}>
                  {t("mobileMoney.floatOperation")}
                  <select style={control} value={floatType} onChange={(e) => setFloatType(e.target.value as FloatOperationType)}>
                    {FLOAT_OPERATIONS.map((value) => <option key={value} value={value}>{t(`mobileMoney.types.${value}`)}</option>)}
                  </select>
                </label>
                {amountField(t("mobileMoney.amount"), amount, setAmount)}
                {(floatType === "supply" || floatType === "cashout") && (
                  <label style={fieldStyle}>
                    {t("mobileMoney.method")}
                    <select style={control} value={method} onChange={(e) => setMethod(e.target.value as MobileMoneyMethod)}>
                      <option value="cash">{t("mobileMoney.methodCash")}</option>
                      <option value="bank_transfer">{t("mobileMoney.methodBank")}</option>
                    </select>
                  </label>
                )}
              </div>
              <label style={fieldStyle}>
                {t("mobileMoney.note")}
                <input style={control} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
            </>
          )}
          {panel === "check" && selected && (
            <>
              <strong>{t("mobileMoney.check")}</strong>
              <div style={rowStyle}>
                {operatorSelect}
                {amountField(t("mobileMoney.actualBalance"), amount, setAmount)}
              </div>
              <span>{t("mobileMoney.expected", { amount: formatMoney(selected.balance) })}</span>
              {amount !== "" && <strong>{t("mobileMoney.difference", { amount: formatMoney(Number(amount) - selected.balance) })}</strong>}
              <label style={fieldStyle}>
                {t("mobileMoney.note")}
                <input style={control} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
            </>
          )}
          <div style={rowStyle}>
            <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("mobileMoney.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => openPanel(null)}>{t("mobileMoney.cancel")}</button>
          </div>
        </form>
      )}

      {!relay && panel === "closeCash" && (
        <CloseCashSessionPanel
          onCancel={() => openPanel(null)}
          onClose={async (counted, extensions) => {
            const result = await close({ closingAmount: counted, extensions });
            openPanel(null);
            if (result) setCloseResult(result);
          }}
        />
      )}

      {!relay && <h2 style={{ marginBottom: 0 }}>{t("mobileMoney.history")}</h2>}
      {!relay && rows.length === 0 && <p>{t("mobileMoney.noHistory")}</p>}
      {rows.map((r) => (
        <div key={r.id} style={{ ...panelStyle, gap: 6 }}>
          <div style={{ ...rowStyle, justifyContent: "space-between" }}>
            <span>
              {formatDateTime(r.createdAt)} · <strong>{t(`mobileMoney.types.${r.type}`)}</strong> · {r.operatorName}
              {r.phone ? ` · ${r.phone}` : ""}{r.reference ? ` · ${r.reference}` : ""}
            </span>
            <strong style={{ textDecoration: r.cancelledAt ? "line-through" : undefined }}>
              {formatMoney(r.type === "count" ? r.floatDelta : r.amount)}{r.fee ? ` + ${formatMoney(r.fee)}` : ""}
            </strong>
          </div>
          {r.note && <small>{r.note}</small>}
          {r.cancelledAt && <span style={badgeStyle("warning")}>{t("mobileMoney.cancelledBadge", { reason: r.cancelReason })}</span>}
          {!r.cancelledAt && supervisor && !relay && cancelling !== r.id && (
            <div><button type="button" style={secondaryButton} onClick={() => { setCancelling(r.id); setReason(""); setError(null); }}>{t("mobileMoney.cancelOperation")}</button></div>
          )}
          {cancelling === r.id && (
            <form
              style={rowStyle}
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => cancelMobileMoneyOperation(db, { operationId: r.id, reason, userId: user.id }, permissions), () => setCancelling(null));
              }}
            >
              <label style={fieldStyle}>
                {t("mobileMoney.cancelReason")}
                <input style={control} value={reason} onChange={(e) => setReason(e.target.value)} required />
              </label>
              <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("mobileMoney.confirmCancel")}</button>
              <button type="button" style={secondaryButton} onClick={() => setCancelling(null)}>{t("mobileMoney.keep")}</button>
            </form>
          )}
        </div>
      ))}
    </main>
  );
}

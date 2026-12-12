import { buildFloor, planPayment, tableKey, type OrderSplit, type OrderView, type PaymentMethod } from "@gestion-boutique/core";
import type { schema } from "@gestion-boutique/database";
import { getCurrency } from "@gestion-boutique/i18n";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { inputStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { formatQuantity } from "./quantity";
import { secondaryButton } from "./styles";

type Table = typeof schema.restaurantTables.$inferSelect;

const panelStyle = { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 } as const;
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;

export function TransferPanel({ order, orders, tables, busy, onConfirm, onCancel }: { order: OrderView; orders: OrderView[]; tables: Table[]; busy: boolean; onConfirm: (label: string) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [label, setLabel] = useState("");
  const free = buildFloor(tables, orders).zones.flatMap((z) => z.tiles).filter((x) => x.state === "free");
  return (
    <form style={panelStyle} onSubmit={(e) => { e.preventDefault(); onConfirm(label); }}>
      <strong>{t("restaurant.split.transferTitle")}</strong>
      {free.length > 0 && (
        <select style={{ ...inputStyle, marginTop: 0 }} aria-label={t("restaurant.split.transferFree")} value={free.some((x) => x.name === label) ? label : ""} onChange={(e) => setLabel(e.target.value)}>
          <option value="">{t("restaurant.split.transferFree")}</option>
          {free.map((x) => <option key={x.id} value={x.name}>{x.name}{x.zone ? ` — ${x.zone}` : ""}</option>)}
        </select>
      )}
      <input style={{ ...inputStyle, marginTop: 0 }} placeholder={t("restaurant.split.transferTo")} aria-label={t("restaurant.split.transferTo")} value={label} onChange={(e) => setLabel(e.target.value)} required />
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy || tableKey(label) === ""}>{t("restaurant.split.transferConfirm")}</button>
        <button type="button" style={secondaryButton} onClick={onCancel}>{t("restaurant.common.cancel")}</button>
      </div>
    </form>
  );
}

export function MergePanel({ order, orders, busy, onConfirm, onCancel }: { order: OrderView; orders: OrderView[]; busy: boolean; onConfirm: (targetId: number) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [target, setTarget] = useState("");
  return (
    <form style={panelStyle} onSubmit={(e) => { e.preventDefault(); onConfirm(Number(target)); }}>
      <strong>{t("restaurant.split.mergeTitle")}</strong>
      <select style={{ ...inputStyle, marginTop: 0 }} aria-label={t("restaurant.split.mergeWith")} value={target} onChange={(e) => setTarget(e.target.value)} required>
        <option value="">{t("restaurant.split.mergeWith")}</option>
        {orders.filter((o) => o.id !== order.id).map((o) => (
          <option key={o.id} value={o.id}>{t("restaurant.orders.table", { table: o.tableLabel })} · {formatMoney(o.total)}</option>
        ))}
      </select>
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("restaurant.split.mergeConfirm")}</button>
        <button type="button" style={secondaryButton} onClick={onCancel}>{t("restaurant.common.cancel")}</button>
      </div>
    </form>
  );
}

export function SplitPanel({ order, busy, onPay, onCancel }: { order: OrderView; busy: boolean; onPay: (split: OrderSplit, method: PaymentMethod) => void; onCancel: () => void }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"lines" | "equal">(order.sharesLeft ? "equal" : "lines");
  const [chosen, setChosen] = useState<Record<number, string>>({});
  const [parts, setParts] = useState(String(order.sharesLeft ?? 2));

  const split: OrderSplit =
    mode === "equal"
      ? { kind: "equal", parts: Number(parts) }
      : { kind: "lines", lines: order.lines.filter((l) => Number(chosen[l.id]) > 0).map((l) => ({ lineId: l.id, quantity: Number(chosen[l.id]) })) };
  // Aperçu : le même calcul que l'encaissement, qui reste seul juge.
  const plan = planPayment(order.lines, split, getCurrency().decimals);
  const ready = typeof plan !== "string";
  const problem = typeof plan === "string" && (mode === "equal" || Object.values(chosen).some((v) => Number(v) > 0)) ? plan : null;

  return (
    <div style={panelStyle}>
      <strong>{t("restaurant.split.title")}</strong>
      <small style={{ color: "var(--color-text-muted)" }}>{t("restaurant.split.hint")}</small>
      <div style={rowStyle}>
        <button type="button" aria-pressed={mode === "lines"} style={mode === "lines" ? primaryButtonStyle : secondaryButton} onClick={() => setMode("lines")}>{t("restaurant.split.byLines")}</button>
        <button type="button" aria-pressed={mode === "equal"} style={mode === "equal" ? primaryButtonStyle : secondaryButton} onClick={() => setMode("equal")}>{t("restaurant.split.equal")}</button>
      </div>
      {mode === "lines" ? (
        order.lines.map((l) => (
          <div key={l.id} style={{ ...rowStyle, justifyContent: "space-between" }}>
            <span>{formatQuantity(l.quantity)} × {l.name}{l.note ? ` — ${l.note}` : ""}</span>
            <span style={rowStyle}>
              <input
                style={{ ...inputStyle, marginTop: 0, width: 90 }}
                type="number"
                min="0"
                max={l.quantity}
                step="any"
                aria-label={t("restaurant.split.take", { name: l.name })}
                value={chosen[l.id] ?? ""}
                onChange={(e) => setChosen((c) => ({ ...c, [l.id]: e.target.value }))}
              />
              <button type="button" style={secondaryButton} onClick={() => setChosen((c) => ({ ...c, [l.id]: String(l.quantity) }))}>{t("restaurant.split.all")}</button>
            </span>
          </div>
        ))
      ) : (
        <label style={rowStyle}>
          {t("restaurant.split.parts")}
          <input style={{ ...inputStyle, marginTop: 0, width: 90 }} type="number" min="1" max="50" step="1" value={parts} onChange={(e) => setParts(e.target.value)} />
        </label>
      )}
      {problem && <small role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{t(`restaurant.errors.${problem}`)}</small>}
      <div><strong>{mode === "equal" ? t("restaurant.split.partAmount") : t("restaurant.split.selected")} : {formatMoney(ready ? plan.amount : 0)}</strong></div>
      <div style={rowStyle}>
        <button type="button" style={primaryButtonStyle} disabled={busy || !ready} onClick={() => onPay(split, "cash")}>{t("restaurant.orders.pay")} — {t("restaurant.orders.payCash")}</button>
        <button type="button" style={secondaryButton} disabled={busy || !ready} onClick={() => onPay(split, "mobile_money")}>{t("restaurant.orders.payMobile")}</button>
        <button type="button" style={secondaryButton} disabled={busy || !ready} onClick={() => onPay(split, "card")}>{t("restaurant.orders.payCard")}</button>
        <button type="button" style={secondaryButton} onClick={onCancel}>{t("restaurant.common.cancel")}</button>
      </div>
    </div>
  );
}

import {
  hasPermission,
  listCustomers,
  listGasCustomerPrices,
  listGasRecovery,
  listGasStock,
  OLD_DEPOSIT_DAYS,
  recordGasReminder,
  REMINDER_CHANNELS,
  removeGasCustomerPrice,
  setGasCustomerPrice,
  todayISO,
  getSettings,
  type GasCustomerPriceRow,
  type GasRecoveryRow,
  type GasStockRow,
  type ReminderChannel,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { openWhatsApp } from "../../lib/whatsapp";
import { useAuth } from "../auth/useAuth";

type Customer = typeof schema.customers.$inferSelect;

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const column = { display: "flex", flexDirection: "column", gap: 4, fontSize: 13 } as const;

// Clients du dépôt : qui relancer (dettes, consignes anciennes) et les prix convenus avec certains d'entre eux.
export function GasClientsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const canPrice = hasPermission(permissions, "manage_products") && hasPermission(permissions, "edit_product_prices");
  const seesAllStores = hasPermission(permissions, "switch_store");
  const [rows, setRows] = useState<GasRecoveryRow[]>([]);
  const [prices, setPrices] = useState<GasCustomerPriceRow[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [models, setModels] = useState<GasStockRow[]>([]);
  const [business, setBusiness] = useState<{ name: string | null; countryCode: string | null }>({ name: null, countryCode: null });
  const [noting, setNoting] = useState<number | null>(null);
  const [channel, setChannel] = useState<ReminderChannel>("call");
  const [promised, setPromised] = useState("");
  const [note, setNote] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [productId, setProductId] = useState("");
  const [price, setPrice] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [recovery, agreed, people, stock, settings] = await Promise.all([
      listGasRecovery(db, seesAllStores ? undefined : currentStoreId),
      listGasCustomerPrices(db),
      listCustomers(db),
      listGasStock(db, currentStoreId),
      getSettings(db),
    ]);
    setRows(recovery);
    setPrices(agreed);
    setCustomers(people);
    setModels(stock);
    setBusiness({ name: settings.businessName, countryCode: settings.whatsappCountryCode });
  }, [db, currentStoreId, seesAllStores]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (fn: () => Promise<unknown>, after: () => void) => {
    setError(null);
    try {
      await fn();
      after();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const modelName = (id: number) => {
    const m = models.find((r) => r.productId === id);
    return m ? `${m.brand || m.name} ${m.sizeKg} kg` : "";
  };

  // Ouvre WhatsApp avec un message prêt : c'est la personne qui l'envoie, puis qui note la relance.
  const message = (row: GasRecoveryRow) => {
    const parts = [t("gas.clients.msgHello", { name: row.name, business: business.name ?? t("whatsapp.defaultBusinessName") })];
    if (row.balance > 0) parts.push(t("gas.clients.msgDebt", { amount: formatMoney(row.balance) }));
    if (row.oldBottles > 0) parts.push(t("gas.clients.msgBottles", { count: row.oldBottles }));
    setNoting(row.customerId);
    setChannel("whatsapp");
    void openWhatsApp(row.phone!, business.countryCode, parts.join(" "));
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.clients.title")}</h2>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      <h3 style={{ marginBottom: 4 }}>{t("gas.clients.followUp")}</h3>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13, marginTop: 0 }}>{t("gas.clients.followUpHint", { days: OLD_DEPOSIT_DAYS })}</p>
      {rows.length === 0 && <p>{t("gas.clients.nobody")}</p>}
      {rows.map((r) => (
        <div key={r.customerId} style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <strong style={{ fontSize: 17 }}>{r.name}</strong>
            {r.balance > 0 && <strong style={{ fontSize: 19 }}>{formatMoney(r.balance)}</strong>}
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {r.promiseBroken && <span style={badgeStyle("danger")}>{t("gas.clients.promiseBroken")}</span>}
            {r.overdueDays > 0 && <span style={badgeStyle("danger")}>{t("gas.clients.overdue", { count: r.overdueDays })}</span>}
            {r.balance > 0 && r.overdueDays === 0 && <span style={badgeStyle("warning")}>{t("gas.clients.debtAge", { count: r.debtDays })}</span>}
            {r.oldBottles > 0 && <span style={badgeStyle("warning")}>{t("gas.clients.oldBottles", { count: r.oldBottles, days: r.oldestDepositDays })}</span>}
          </div>
          {r.lastReminder && (
            <small style={{ color: "var(--color-text-muted)" }}>
              {t("gas.clients.lastReminder", { day: r.lastReminder.day, channel: t(`gas.clients.channel.${r.lastReminder.channel}`) })}
              {r.lastReminder.promisedDate ? ` · ${t("gas.clients.promised", { day: r.lastReminder.promisedDate })}` : ""}
              {r.lastReminder.note ? ` · ${r.lastReminder.note}` : ""}
            </small>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {r.phone && <button type="button" style={primaryButtonStyle} onClick={() => message(r)}>{t("gas.clients.whatsapp")}</button>}
            <button type="button" style={secondaryButton} onClick={() => { setNoting(r.customerId); setChannel("call"); setPromised(""); setNote(""); }}>{t("gas.clients.note")}</button>
          </div>
          {noting === r.customerId && (
            <form
              style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}
              onSubmit={(e) => {
                e.preventDefault();
                void run(
                  () => recordGasReminder(db, { customerId: r.customerId, channel, promisedDate: promised, note, userId: user!.id }, permissions),
                  () => { setNoting(null); setPromised(""); setNote(""); },
                );
              }}
            >
              <label style={column}>
                {t("gas.clients.how")}
                <select style={inputStyle} value={channel} onChange={(e) => setChannel(e.target.value as ReminderChannel)}>
                  {REMINDER_CHANNELS.map((c) => <option key={c} value={c}>{t(`gas.clients.channel.${c}`)}</option>)}
                </select>
              </label>
              <label style={column}>
                {t("gas.clients.promiseDate")}
                <input style={inputStyle} type="date" min={todayISO()} value={promised} onChange={(e) => setPromised(e.target.value)} />
              </label>
              <input style={inputStyle} placeholder={t("gas.clients.noteText")} aria-label={t("gas.clients.noteText")} value={note} onChange={(e) => setNote(e.target.value)} />
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
                <button type="button" style={secondaryButton} onClick={() => setNoting(null)}>{t("gas.common.cancel")}</button>
              </div>
            </form>
          )}
        </div>
      ))}

      <h3 style={{ marginBottom: 4 }}>{t("gas.clients.prices")}</h3>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13, marginTop: 0 }}>{t("gas.clients.pricesHint")}</p>
      {canPrice && (
        <form
          style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              () => setGasCustomerPrice(db, { customerId: Number(customerId), productId: Number(productId), price: Number(price), userId: user?.id }, permissions),
              () => { setProductId(""); setPrice(""); },
            );
          }}
        >
          <select style={inputStyle} aria-label={t("gas.clients.customer")} value={customerId} onChange={(e) => setCustomerId(e.target.value)} required>
            <option value="">{t("gas.clients.customer")}</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
          </select>
          <select style={inputStyle} aria-label={t("gas.clients.model")} value={productId} onChange={(e) => setProductId(e.target.value)} required>
            <option value="">{t("gas.clients.model")}</option>
            {models.map((m) => <option key={m.productId} value={m.productId}>{`${modelName(m.productId)} — ${formatMoney(m.salePrice)}`}</option>)}
          </select>
          <input style={inputStyle} type="number" min="1" step="any" inputMode="decimal" placeholder={t("gas.clients.price")} aria-label={t("gas.clients.price")} value={price} onChange={(e) => setPrice(e.target.value)} required />
          <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
        </form>
      )}
      {prices.length === 0 && <p>{t("gas.clients.noPrice")}</p>}
      {prices.map((p) => (
        <div key={p.id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "6px 0", borderBottom: "1px solid var(--color-border)" }}>
          <span style={{ flex: 1, minWidth: 160 }}><strong>{p.customerName}</strong> · {modelName(p.productId)}</span>
          <strong>{formatMoney(p.price)}</strong>
          {canPrice && <button type="button" style={secondaryButton} onClick={() => void run(() => removeGasCustomerPrice(db, p.id, user?.id, permissions), () => undefined)}>{t("gas.common.remove")}</button>}
        </div>
      ))}
    </div>
  );
}

import {
  cancelDelivery, completeDelivery, createDelivery, failDelivery, listCustomers, listDeliveries, listDriverCashDue, listGasStock, listRecoveryCandidates,
  listUsers, recoverDelivery, settleDriverCash, type DriverCashRow, type GasDelivery, type GasStockRow, type RecoveryCandidate,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { buildReceipt, buildReceiptPdf } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";
import { PrinterPanel } from "../printer/PrinterPanel";
import { usePrinter } from "../printer/usePrinter";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { buildSaleReceiptData } from "../sales/saleReceipt";
import { useCashSession } from "../sales/useCashSession";
import { askMobilePayment } from "./MobilePaymentFields";

type Customer = typeof schema.customers.$inferSelect;
type Row = GasDelivery & { customerName: string; driverName: string | null };
type Driver = { id: number; fullName: string };

const secondary = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Livraisons à domicile : commandes en attente (bouteilles réservées), validation sur place, caisse du livreur.
export function GasDeliveriesPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<Row[]>([]);
  const [stock, setStock] = useState<GasStockRow[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [due, setDue] = useState<DriverCashRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [counting, setCounting] = useState<DriverCashRow | null>(null);
  const { session, open } = useCashSession(currentStoreId);
  const [counted, setCounted] = useState("");
  const [recovering, setRecovering] = useState<{ row: Row; sales: RecoveryCandidate[] } | null>(null);

  const [customerId, setCustomerId] = useState("");
  const [productId, setProductId] = useState("");
  const [qty, setQty] = useState("1");
  const [mode, setMode] = useState<"exchange" | "deposit" | "loan" | "troc">("exchange");
  const [trocId, setTrocId] = useState("");
  const [method, setMethod] = useState<"cash" | "card" | "mobile_money" | "credit">("cash");
  const [driverId, setDriverId] = useState("");
  const [address, setAddress] = useState("");
  const [slot, setSlot] = useState<"any" | "morning" | "afternoon" | "evening">("any");
  // Frais de livraison facultatifs (0 ou vide = aucun).
  const [deliveryFee, setDeliveryFee] = useState("");
  const printer = usePrinter();

  const storeId = currentStoreId ?? undefined;
  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [list, gas, people, users, cash] = await Promise.all([
      listDeliveries(db, storeId, ["pending", "delivering", "delivered", "failed"]), listGasStock(db, storeId), listCustomers(db), listUsers(db), listDriverCashDue(db, storeId),
    ]);
    // Les commandes bloquées en cours de validation restent en tête, quel que soit leur âge.
    setRows([...list.filter((r) => r.status === "delivering"), ...list.filter((r) => r.status !== "delivering").slice(0, 50)]);
    setStock(gas);
    setCustomers(people);
    setDrivers(users.filter((u) => u.isActive).map((u) => ({ id: u.id, fullName: u.fullName })));
    setDue(cash);
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (ok) setNotice(ok);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const perms = user?.permissions ?? {};
  const selected = stock.find((r) => String(r.productId) === productId);
  const trocModels = selected ? stock.filter((r) => r.productId !== selected.productId && r.sizeKg === selected.sizeKg && !r.trocRefused) : [];
  const recover = (saleId?: number) => {
    if (!user || !recovering) return;
    const { row, sales } = recovering;
    setRecovering(null);
    void run(async () => {
      const outcome = await recoverDelivery(db, { deliveryId: row.id, userId: user.id, saleId, confirmNoSale: saleId === undefined && sales.length > 0 }, perms);
      setNotice(t(outcome === "delivered" ? "gas.deliveries.recoveredAttached" : "gas.deliveries.recoveredPending"));
    });
  };
  const productName = (id: number) => { const r = stock.find((s) => s.productId === id); return r ? `${r.brand || r.name} ${r.sizeKg} kg` : String(id); };

  // La remise du livreur entre dans le tiroir : il faut une caisse ouverte pour la recevoir.
  if (counting && session === null) {
    return (
      <>
        <div style={{ padding: "16px 16px 0" }}>
          <button type="button" style={secondary} onClick={() => setCounting(null)}>{t("gas.common.cancel")}</button>
        </div>
        <OpenCashSessionScreen onOpen={open} />
      </>
    );
  }

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.deliveries.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.deliveries.hint")}</p>
      <PrinterPanel />
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}
      {notice && <p>{notice}</p>}

      <form
        style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 16 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!user || storeId === undefined) return;
          void run(async () => {
            await createDelivery(db, { storeId, customerId: Number(customerId), items: [{ productId: Number(productId), quantity: Number(qty), mode, ...(mode === "troc" ? { trocProductId: Number(trocId) } : {}) }], mode: "exchange", paymentMethod: method, address, slot, driverId: driverId ? Number(driverId) : undefined, deliveryFee: Number(deliveryFee) || 0, userId: user.id }, perms);
            setProductId(""); setTrocId(""); setCustomerId(""); setQty("1"); setAddress(""); setDeliveryFee("");
          });
        }}
      >
        <strong>{t("gas.deliveries.new")}</strong>
        <select style={inputStyle} value={customerId} onChange={(e) => setCustomerId(e.target.value)} required>
          <option value="">{t("gas.deliveries.pickCustomer")}</option>
          {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
        </select>
        <select style={inputStyle} value={productId} onChange={(e) => setProductId(e.target.value)} required>
          <option value="">{t("gas.sale.pickBottle")}</option>
          {stock.map((r) => <option key={r.productId} value={r.productId}>{`${r.brand || r.name} ${r.sizeKg} kg`}</option>)}
        </select>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
          {t("gas.common.bottles")}
          <input style={inputStyle} type="number" min="1" step="1" value={qty} onChange={(e) => setQty(e.target.value)} required />
        </label>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          <label><input type="radio" checked={mode === "exchange"} onChange={() => setMode("exchange")} /> {t("gas.sale.modeExchange")}</label>
          <label><input type="radio" checked={mode === "deposit"} onChange={() => setMode("deposit")} /> {t("gas.sale.modeDeposit")}</label>
          <label><input type="radio" checked={mode === "loan"} onChange={() => setMode("loan")} /> {t("gas.sale.modeLoan")}</label>
          <label><input type="radio" checked={mode === "troc"} onChange={() => setMode("troc")} /> {t("gas.sale.modeTroc")}</label>
        </div>
        {mode === "troc" && selected && (trocModels.length === 0 ? (
          <small role="alert">{t("gas.sale.noTrocModel")}</small>
        ) : (
          <select style={inputStyle} aria-label={t("gas.sale.trocPick")} value={trocId} onChange={(e) => setTrocId(e.target.value)} required>
            <option value="">{t("gas.sale.trocPick")}</option>
            {trocModels.map((r) => <option key={r.productId} value={r.productId}>{`${r.brand || r.name} ${r.sizeKg} kg${r.trocSurcharge > 0 ? ` (+${r.trocSurcharge})` : ""}`}</option>)}
          </select>
        ))}
        {mode === "loan" && <small>{t("gas.sale.loanNote")}</small>}
        <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
          <option value="cash">{t("gas.sale.cash")}</option>
          <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
          <option value="card">{t("gas.sale.card")}</option>
          <option value="credit">{t("gas.sale.credit")}</option>
        </select>
        <select style={inputStyle} value={driverId} onChange={(e) => setDriverId(e.target.value)}>
          <option value="">{t("gas.deliveries.noDriver")}</option>
          {drivers.map((d) => <option key={d.id} value={d.id}>{d.fullName}</option>)}
        </select>
        <input style={inputStyle} placeholder={t("gas.deliveries.address")} value={address} onChange={(e) => setAddress(e.target.value)} />
        <input style={inputStyle} type="number" min="0" step="1" placeholder={t("gas.deliveries.deliveryFee")} value={deliveryFee} onChange={(e) => setDeliveryFee(e.target.value)} />
        <select style={inputStyle} value={slot} onChange={(e) => setSlot(e.target.value as typeof slot)}>
          {(["any", "morning", "afternoon", "evening"] as const).map((s) => <option key={s} value={s}>{t(`gas.deliveries.slot.${s}`)}</option>)}
        </select>
        <button type="submit" style={primaryButtonStyle}>{t("gas.deliveries.create")}</button>
      </form>

      {due.length > 0 && (
        <div style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 16 }}>
          <strong>{t("gas.deliveries.driverCash")}</strong>
          {due.map((d) => (
            <div key={d.driverId} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span>{t("gas.deliveries.driverDue", { name: d.driverName, count: d.deliveries, amount: d.expected })}</span>
              <button type="button" style={secondary} onClick={() => { setCounting(d); setCounted(String(d.expected)); }}>{t("gas.deliveries.settle")}</button>
            </div>
          ))}
          {counting && (
            <form
              style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
              onSubmit={(e) => {
                e.preventDefault();
                if (!user || storeId === undefined) return;
                void run(async () => {
                  const s = await settleDriverCash(db, { driverId: counting.driverId, storeId, counted: Number(counted), userId: user.id }, perms);
                  setCounting(null);
                  setNotice(t("gas.deliveries.settled", { diff: s.difference }));
                });
              }}
            >
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
                {t("gas.common.countedCash")}
                <input style={inputStyle} type="number" min="0" value={counted} onChange={(e) => setCounted(e.target.value)} required />
              </label>
              <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
              <button type="button" style={secondary} onClick={() => setCounting(null)}>{t("gas.common.cancel")}</button>
            </form>
          )}
        </div>
      )}

      {recovering && (
        <div style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 16 }}>
          <strong>{t("gas.deliveries.recoverTitle", { customer: recovering.row.customerName })}</strong>
          <span>{t(recovering.sales.length > 0 ? "gas.deliveries.recoverSaleHint" : "gas.deliveries.recoverHint")}</span>
          {recovering.sales.map((s) => (
            <button key={s.saleId} type="button" style={primaryButtonStyle} onClick={() => recover(s.saleId)}>
              {t("gas.deliveries.recoverAttach", { number: s.number, date: formatDateTime(s.createdAt), amount: s.total })}
            </button>
          ))}
          <button type="button" style={recovering.sales.length > 0 ? secondary : primaryButtonStyle} onClick={() => recover()}>
            {t(recovering.sales.length > 0 ? "gas.deliveries.recoverResetAnyway" : "gas.deliveries.recoverReset")}
          </button>
          <button type="button" style={secondary} onClick={() => setRecovering(null)}>{t("gas.common.close")}</button>
        </div>
      )}

      {rows.length === 0 ? (
        <p>{t("gas.deliveries.empty")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead><tr><th style={thStyle}>{t("gas.deposits.customer")}</th><th style={thStyle}>{t("gas.deliveries.items")}</th><th style={thStyle}>{t("gas.deliveries.status")}</th><th style={thStyle} /></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td style={tdStyle}>{r.customerName}<div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>{[r.address, r.driverName].filter(Boolean).join(" · ")}</div></td>
                  <td style={tdStyle}>{r.items.map((i) => `${i.quantity} × ${productName(i.productId)}${i.mode === "troc" && i.trocProductId ? ` (${t("gas.deliveries.lineTrocFrom", { model: productName(i.trocProductId) })})` : ""}`).join(", ")} ({t(`gas.sale.mode${{ exchange: "Exchange", deposit: "Deposit", loan: "Loan", troc: "Troc" }[r.items[0]?.mode ?? (r.mode as "exchange" | "deposit")]}`)}{r.items.length > 1 ? ` · ${t("gas.deliveries.modeMixed")}` : ""}){r.tourId != null ? ` · ${t("gas.deliveries.tourOf", { id: r.tourId })}` : ""}{r.deliveryFee > 0 ? ` + ${t("gas.receipt.deliveryFee")} ${r.deliveryFee}` : ""}</td>
                  <td style={tdStyle}><span style={badgeStyle(r.status === "delivered" ? "ok" : r.status === "failed" ? "danger" : "warning")}>{t(`gas.deliveries.state.${r.status}`)}</span></td>
                  <td style={{ ...tdStyle, whiteSpace: "nowrap" }}>
                    {r.status === "delivering" && user && (
                      <button type="button" style={primaryButtonStyle} onClick={() => void run(async () => setRecovering({ row: r, sales: await listRecoveryCandidates(db, r.id) }))}>{t("gas.deliveries.recover")}</button>
                    )}
                    {r.status === "delivered" && r.saleId != null && (
                      <>
                        <button type="button" style={secondary} onClick={() => void run(async () => { const data = await buildSaleReceiptData(db, r.saleId!); if (data) await saveGeneratedFile(buildReceiptPdf(data), `ticket-gaz-${data.saleNumber}.pdf`); })}>{t("gas.deliveries.receipt")}</button>{" "}
                        {printer.connected && (
                          <button type="button" style={secondary} onClick={() => void run(async () => { const data = await buildSaleReceiptData(db, r.saleId!); if (data) await printer.print(await buildReceipt(data)); })}>{t("gas.receipt.print")}</button>
                        )}
                      </>
                    )}
                    {r.status === "pending" && user && (
                      <>
                        <button type="button" style={primaryButtonStyle} onClick={() => { const mobileData = r.paymentMethod === "mobile_money" ? askMobilePayment(t) : undefined; if (mobileData === null) return; void run(() => completeDelivery(db, { deliveryId: r.id, userId: user.id, mobile: mobileData }, perms), t("gas.deliveries.completed")); }}>{t("gas.deliveries.complete")}</button>{" "}
                        <button type="button" style={secondary} onClick={() => { const reason = window.prompt(t("gas.deliveries.failReason")); if (reason) void run(() => failDelivery(db, r.id, reason, user.id, perms)); }}>{t("gas.deliveries.fail")}</button>{" "}
                        <button type="button" style={secondary} onClick={() => void run(() => cancelDelivery(db, r.id, user.id, perms))}>{t("gas.common.cancel")}</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

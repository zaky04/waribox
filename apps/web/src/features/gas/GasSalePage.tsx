import { createSale, ensureLocationsForStore, listCustomers, listGasStock, type GasSaleData, type GasStockRow } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { buildReceipt, buildReceiptPdf } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";
import { PrinterPanel } from "../printer/PrinterPanel";
import { usePrinter } from "../printer/usePrinter";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { buildSaleReceiptData } from "../sales/saleReceipt";
import { useCashSession } from "../sales/useCashSession";
import { EMPTY_MOBILE, MobilePaymentFields, toMobileData, type MobileFieldsValue } from "./MobilePaymentFields";

type Customer = typeof schema.customers.$inferSelect;
type Mode = "exchange" | "deposit" | "loan" | "troc";

// Vente de gaz au comptoir : échange (le client rapporte une vide), avec consigne (il garde la bouteille), prêt (il
// la doit) ou troc (il rapporte une vide d'une autre marque). Le prix du gaz est la vente, supplément de troc compris ;
// la consigne est encaissée à part et reste une dette envers le client.
export function GasSalePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<GasStockRow[]>([]);
  const [mobile, setMobile] = useState<MobileFieldsValue>(EMPTY_MOBILE);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [productId, setProductId] = useState("");
  const [mode, setMode] = useState<Mode>("exchange");
  const [trocId, setTrocId] = useState("");
  const [qty, setQty] = useState("1");
  const [customerId, setCustomerId] = useState("");
  const [method, setMethod] = useState("cash");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastSaleId, setLastSaleId] = useState<number | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const printer = usePrinter();
  const { session, open } = useCashSession(currentStoreId);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [stock, people] = await Promise.all([listGasStock(db, currentStoreId), listCustomers(db)]);
    setRows(stock.filter((r) => r.variantId != null));
    setCustomers(people);
  }, [db, currentStoreId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // La vente ne prend que la surface de vente ; la réserve est indiquée à part (à transférer d'abord).
  const stockLabel = (r: GasStockRow) =>
    [t("gas.sale.inStock", { count: r.surface }), ...(r.full > r.surface ? [t("gas.sale.inReserve", { count: r.full - r.surface })] : [])].join(", ");

  const row = rows.find((r) => String(r.productId) === productId);
  const quantity = Math.max(0, Math.floor(Number(qty) || 0));
  // Vides reprises au troc : même contenance, autre modèle, non refusées.
  const trocModels = row ? rows.filter((r) => r.productId !== row.productId && r.sizeKg === row.sizeKg && !r.trocRefused) : [];
  const troc = mode === "troc" ? trocModels.find((r) => String(r.productId) === trocId) : undefined;
  const unitPrice = row ? row.salePrice + (troc?.trocSurcharge ?? 0) : 0;
  const gasTotal = unitPrice * quantity;
  const needsCustomer = mode === "deposit" || mode === "loan" || method === "credit";
  const depositTotal = row && mode === "deposit" ? row.depositAmount * quantity : 0;

  const submit = async () => {
    if (!row || row.variantId == null || !user || currentStoreId == null) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const locations = await ensureLocationsForStore(db, currentStoreId);
      const gas: GasSaleData = { lines: [{ variantId: row.variantId, mode, trocProductId: troc?.productId }], mobile: toMobileData(method, mobile) };
      const sale = await createSale(
        db,
        {
          userId: user.id,
          saleMode: "pos",
          customerId: customerId ? Number(customerId) : null,
          items: [{ variantId: row.variantId, quantity, unitPrice }],
          paymentMethod: method as "cash" | "card" | "mobile_money" | "credit",
          amountPaid: method === "credit" ? 0 : undefined,
          surfaceLocationId: locations.surface_vente,
          storeId: currentStoreId,
          extensions: { gaz: gas },
        },
        user.permissions,
      );
      setNotice(t("gas.sale.done", { gas: gasTotal, deposit: depositTotal }));
      setLastSaleId(sale.id);
      setReceiptError(null);
// Vidée pour qu'un second appui n'enregistre pas la même vente (la bouteille est obligatoire).
      setProductId("");
      setTrocId("");
      setMode("exchange");
      setCustomerId("");
      setMobile(EMPTY_MOBILE);
      setQty("1");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (session === undefined) return <div style={{ padding: 24 }}>{t("sales.loading")}</div>;
  // Gaz et consigne passent par le tiroir : sans caisse ouverte, l'argent ne serait compté nulle part.
  if (!session) return <OpenCashSessionScreen onOpen={open} />;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.sale.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.sale.hint")}</p>
      {rows.length === 0 ? (
        <p>{t("gas.sale.noProducts")}</p>
      ) : (
        <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <select style={inputStyle} value={productId} onChange={(e) => setProductId(e.target.value)} required>
            <option value="">{t("gas.sale.pickBottle")}</option>
            {rows.map((r) => (
              <option key={r.productId} value={r.productId}>{`${r.brand || r.name} ${r.sizeKg} kg — ${r.salePrice} (${stockLabel(r)})`}</option>
            ))}
          </select>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <label><input type="radio" checked={mode === "exchange"} onChange={() => setMode("exchange")} /> {t("gas.sale.modeExchange")}</label>
            <label><input type="radio" checked={mode === "deposit"} onChange={() => setMode("deposit")} /> {t("gas.sale.modeDeposit")}</label>
            <label><input type="radio" checked={mode === "loan"} onChange={() => setMode("loan")} /> {t("gas.sale.modeLoan")}</label>
            <label><input type="radio" checked={mode === "troc"} onChange={() => setMode("troc")} /> {t("gas.sale.modeTroc")}</label>
          </div>
          {mode === "troc" && row && (trocModels.length === 0 ? (
            <small role="alert">{t("gas.sale.noTrocModel")}</small>
          ) : (
            <select style={inputStyle} aria-label={t("gas.sale.trocPick")} value={troc ? trocId : ""} onChange={(e) => setTrocId(e.target.value)} required>
              <option value="">{t("gas.sale.trocPick")}</option>
              {trocModels.map((r) => <option key={r.productId} value={r.productId}>{`${r.brand || r.name} ${r.sizeKg} kg${r.trocSurcharge > 0 ? ` (+${r.trocSurcharge})` : ""}`}</option>)}
            </select>
          ))}
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.common.bottles")}
            <input style={inputStyle} type="number" min="1" step="1" value={qty} onChange={(e) => setQty(e.target.value)} required />
          </label>
          <select style={inputStyle} value={customerId} onChange={(e) => setCustomerId(e.target.value)} required={needsCustomer}>
            <option value="">{needsCustomer ? t("gas.sale.customerRequired") : t("gas.sale.customerOptional")}</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
          </select>
          <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value)}>
            <option value="cash">{t("gas.sale.cash")}</option>
            <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
            <option value="card">{t("gas.sale.card")}</option>
            <option value="credit">{t("gas.sale.credit")}</option>
          </select>
          {method === "mobile_money" && <MobilePaymentFields value={mobile} onChange={setMobile} />}
          {row && (
            <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
              <div>{t("gas.sale.gasLine", { amount: gasTotal })}</div>
              {troc && troc.trocSurcharge > 0 && <div>{t("gas.sale.trocLine", { amount: troc.trocSurcharge * quantity })}</div>}
              {mode === "loan" && <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.sale.loanNote")}</div>}
              {mode === "deposit" && <div>{t("gas.sale.depositLine", { amount: depositTotal })}</div>}
              <strong>{t("gas.sale.toCollect", { amount: method === "credit" ? depositTotal : gasTotal + depositTotal })}</strong>
              {method === "credit" && <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.sale.creditNote", { amount: gasTotal })}</div>}
            </div>
          )}
          {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)", margin: 0 }}>{error}</p>}
          {notice && <p style={{ margin: 0 }}>{notice}</p>}
          <button type="submit" style={primaryButtonStyle} disabled={busy || !row || quantity < 1 || (mode === "troc" && !troc)}>{t("gas.sale.submit")}</button>
        </form>
      )}
      {lastSaleId != null && (
        <div style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8 }}>
          <strong>{t("gas.receipt.title")}</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              style={primaryButtonStyle}
              disabled={!printer.connected}
              title={!printer.connected ? t("sales.printerRequiredTooltip") : undefined}
              onClick={async () => {
                setReceiptError(null);
                try {
                  const data = await buildSaleReceiptData(db, lastSaleId);
                  if (!data) throw new Error(t("gas.receipt.noSale"));
                  await printer.print(await buildReceipt(data));
                } catch (err) {
                  setReceiptError(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              {t("gas.receipt.print")}
            </button>
            <button
              type="button"
              style={primaryButtonStyle}
              onClick={async () => {
                setReceiptError(null);
                try {
                  const data = await buildSaleReceiptData(db, lastSaleId);
                  if (!data) throw new Error(t("gas.receipt.noSale"));
                  await saveGeneratedFile(buildReceiptPdf(data), `ticket-gaz-${data.saleNumber}.pdf`);
                } catch (err) {
                  setReceiptError(err instanceof Error ? err.message : String(err));
                }
              }}
            >
              {t("gas.receipt.saveAsPdf")}
            </button>
          </div>
          {receiptError && <p role="alert" style={{ color: "var(--color-danger, #b00020)", margin: 0 }}>{receiptError}</p>}
          <PrinterPanel />
        </div>
      )}
    </div>
  );
}

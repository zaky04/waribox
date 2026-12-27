import { buildGasCart, createSale, ensureLocationsForStore, gasUnitPrice, listCustomers, listGasCustomerPrices, listGasStock, type GasCartLine, type GasCartMode, type GasCustomerPriceRow, type GasSaleData, type GasStockRow } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { getCurrency } from "@gestion-boutique/i18n";
import { buildReceipt, buildReceiptPdf } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { ChangeIcons } from "../../components/ChangeIcons";
import { amountStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatAmount, formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";
import { PrinterPanel } from "../printer/PrinterPanel";
import { usePrinter } from "../printer/usePrinter";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { buildSaleReceiptData } from "../sales/saleReceipt";
import { useCashSession } from "../sales/useCashSession";
import { gasBrandColor } from "./gasColors";
import { EMPTY_MOBILE, MobilePaymentFields, toMobileData, type MobileFieldsValue } from "./MobilePaymentFields";

type Customer = typeof schema.customers.$inferSelect;
const MODES: GasCartMode[] = ["exchange", "deposit", "loan", "troc"];
const MODE_KEY = { exchange: "gas.sale.modeExchange", deposit: "gas.sale.modeDeposit", loan: "gas.sale.modeLoan", troc: "gas.sale.modeTroc" } as const;
const squareButton = { minWidth: 48, minHeight: 48, borderRadius: "var(--radius-md)", border: "1px solid var(--color-border)", background: "transparent", color: "var(--color-text)", fontSize: 20, fontWeight: 700, cursor: "pointer" } as const;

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
  const [agreed, setAgreed] = useState<GasCustomerPriceRow[]>([]);
  const [cart, setCart] = useState<GasCartLine[]>([]);
  const [received, setReceived] = useState("");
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
    const [stock, people, prices] = await Promise.all([listGasStock(db, currentStoreId), listCustomers(db), listGasCustomerPrices(db)]);
    setAgreed(prices);
    setRows(stock.filter((r) => r.variantId != null));
    setCustomers(people);
  }, [db, currentStoreId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // La vente ne prend que la surface de vente ; la réserve est indiquée à part (à transférer d'abord).
  const stockLabel = (r: GasStockRow) =>
    [t("gas.sale.inStock", { count: r.surface }), ...(r.full > r.surface ? [t("gas.sale.inReserve", { count: r.full - r.surface })] : [])].join(", ");

  const byId = (id: number | undefined) => rows.find((r) => r.productId === id);
  const nameOf = (r: GasStockRow) => `${r.brand || r.name} ${r.sizeKg} kg`;
  const inCart = (productId: number) => cart.filter((l) => l.productId === productId).reduce((n, l) => n + l.quantity, 0);
  // Vides reprises au troc : même contenance, autre modèle, non refusées.
  const trocModels = (r: GasStockRow) => rows.filter((o) => o.productId !== r.productId && o.sizeKg === r.sizeKg && !o.trocRefused);

  // Une bouteille de plus : sur la ligne « échange » du modèle s'il en a une, sinon sur une nouvelle ligne.
  const add = (productId: number) =>
    setCart((lines) => {
      const at = lines.findIndex((l) => l.productId === productId && l.mode === "exchange");
      if (at < 0) return [...lines, { productId, mode: "exchange", quantity: 1 }];
      return lines.map((l, i) => (i === at ? { ...l, quantity: l.quantity + 1 } : l));
    });
  const change = (index: number, patch: Partial<GasCartLine>) => setCart((lines) => lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  const removeLine = (index: number) => setCart((lines) => lines.filter((_, i) => i !== index));

  // Prix du client choisi (négocié, de gros pour un professionnel) : le même calcul que le contrôle de la vente.
  const pricing = {
    professional: customers.find((c) => String(c.id) === customerId)?.isProfessional ?? false,
    negotiated: new Map(agreed.filter((p) => String(p.customerId) === customerId).map((p) => [p.productId, p.price])),
  };
  // Le panier est recalculé à chaque changement ; tant qu'il est incomplet (troc sans vide choisie), il dit pourquoi.
  let draft: ReturnType<typeof buildGasCart> | null = null;
  let draftError: string | null = null;
  if (cart.length > 0) {
    try {
      draft = buildGasCart(cart, rows, pricing);
    } catch (err) {
      draftError = err instanceof Error ? err.message : String(err);
    }
  }
  const gasTotal = draft?.gasTotal ?? 0;
  const depositTotal = draft?.depositTotal ?? 0;
  const needsCustomer = (draft?.needsCustomer ?? false) || method === "credit";
  // À crédit, seule la consigne est encaissée tout de suite.
  const toCollect = method === "credit" ? depositTotal : gasTotal + depositTotal;
  const cashDue = method === "cash" || method === "credit" ? toCollect : 0;
  const notEnough = cashDue > 0 && received !== "" && Number(received) < cashDue;
  const changeDue = cashDue > 0 && received !== "" ? Math.max(0, Math.round((Number(received) - cashDue) * 100) / 100) : 0;
  const quickAmounts = getCurrency().cashQuickAmounts.filter((amount) => amount > cashDue);

  const submit = async () => {
    if (!draft || !user || currentStoreId == null) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const locations = await ensureLocationsForStore(db, currentStoreId);
      const gas: GasSaleData = { lines: draft.lines, mobile: toMobileData(method, mobile) };
      const sale = await createSale(
        db,
        {
          userId: user.id,
          saleMode: "pos",
          customerId: customerId ? Number(customerId) : null,
          items: draft.items,
          paymentMethod: method as "cash" | "card" | "mobile_money" | "credit",
          amountPaid: method === "credit" ? 0 : undefined,
          surfaceLocationId: locations.surface_vente,
          storeId: currentStoreId,
          extensions: { gaz: gas },
        },
        user.permissions,
      );
      const done = t("gas.sale.done", { gas: formatMoney(gasTotal), deposit: formatMoney(depositTotal) });
      setNotice(changeDue > 0 ? `${done} ${t("gas.sale.change", { amount: formatMoney(changeDue) })}` : done);
      setLastSaleId(sale.id);
      setReceiptError(null);
      // Vidé pour qu'un second appui n'enregistre pas la même vente.
      setCart([]);
      setReceived("");
      setCustomerId("");
      setMobile(EMPTY_MOBILE);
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
      {notice && <p role="status" style={{ ...cardStyle, fontSize: 17, fontWeight: 700, margin: 0 }}>{notice}</p>}
      {rows.length === 0 ? (
        <p>{t("gas.sale.noProducts")}</p>
      ) : (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 10 }}>
            {rows.map((r) => {
              const taken = inCart(r.productId);
              const full = taken >= r.surface;
              return (
                <button
                  key={r.productId}
                  type="button"
                  onClick={() => { setNotice(null); add(r.productId); }}
                  disabled={full}
                  aria-label={t("gas.sale.addToCart", { name: nameOf(r) })}
                  style={{ display: "flex", flexDirection: "column", padding: 0, textAlign: "left", border: `2px solid ${taken > 0 ? "var(--color-text)" : "var(--color-border)"}`, borderRadius: "var(--radius-md)", background: "var(--color-bg-elevated)", color: "var(--color-text)", overflow: "hidden", cursor: full ? "default" : "pointer", opacity: r.surface <= 0 ? 0.5 : 1 }}
                >
                  <span aria-hidden="true" style={{ display: "block", height: 12, background: gasBrandColor(r.brand || r.name, r.color) }} />
                  {r.imageDataUrl && <img src={r.imageDataUrl} alt="" style={{ width: "100%", height: 90, objectFit: "contain", display: "block" }} />}
                  <span style={{ display: "flex", flexDirection: "column", gap: 2, padding: "8px 10px 10px" }}>
                    <span style={{ fontSize: 15, fontWeight: 700 }}>{r.brand || r.name}</span>
                    <span style={{ ...amountStyle, fontSize: 24, fontWeight: 700 }}>{r.sizeKg} kg</span>
                    <span style={{ ...amountStyle, fontSize: 17, fontWeight: 600 }}>{formatMoney(r.salePrice)}</span>
                    <span style={{ fontSize: 12, color: "var(--color-text-muted)" }}>{r.surface > 0 ? stockLabel(r) : [t("gas.sale.unavailable"), ...(r.full > 0 ? [t("gas.sale.inReserve", { count: r.full })] : [])].join(", ")}</span>
                  </span>
                </button>
              );
            })}
          </div>

          <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <strong>{t("gas.sale.cart")}</strong>
              {cart.length > 0 && <button type="button" style={{ ...squareButton, fontSize: 14, padding: "0 12px" }} onClick={() => { setCart([]); setReceived(""); setError(null); }}>{t("gas.sale.clear")}</button>}
            </div>
            {cart.length === 0 && <p style={{ margin: 0, color: "var(--color-text-muted)" }}>{t("gas.sale.cartEmpty")}</p>}
            {cart.map((line, index) => {
              const model = byId(line.productId);
              if (!model) return null;
              const name = nameOf(model);
              const others = trocModels(model);
              const own = gasUnitPrice(model, inCart(line.productId), pricing);
              return (
                <div key={index} style={{ display: "flex", flexDirection: "column", gap: 6, borderLeft: `6px solid ${gasBrandColor(model.brand || model.name, model.color)}`, paddingLeft: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <strong style={{ flex: 1, minWidth: 110 }}>{name}</strong>
                    <button type="button" style={squareButton} aria-label={t("gas.sale.less", { name })} onClick={() => (line.quantity > 1 ? change(index, { quantity: line.quantity - 1 }) : removeLine(index))}>−</button>
                    <span style={{ ...amountStyle, fontSize: 22, fontWeight: 700, minWidth: 28, textAlign: "center" }}>{line.quantity}</span>
                    <button type="button" style={squareButton} aria-label={t("gas.sale.more", { name })} disabled={inCart(line.productId) >= model.surface} onClick={() => change(index, { quantity: line.quantity + 1 })}>+</button>
                    <button type="button" style={squareButton} aria-label={t("gas.sale.remove", { name })} onClick={() => removeLine(index)}>×</button>
                  </div>
                  {model.officialPrice > 0 && (own.tier === "retail" ? model.salePrice : own.price) > model.officialPrice && (
                    <small role="alert" style={{ color: "var(--color-danger, #b00020)", fontWeight: 700 }}>{t("gas.sale.aboveOfficial", { amount: formatMoney(model.officialPrice) })}</small>
                  )}
                  {own.tier !== "retail" && <small style={{ fontWeight: 600 }}>{t(own.tier === "custom" ? "gas.sale.customPrice" : "gas.sale.wholesalePrice", { amount: formatMoney(own.price) })}</small>}
                  <select style={{ ...inputStyle, marginTop: 0 }} aria-label={t("gas.sale.howSold", { name })} value={line.mode} onChange={(e) => change(index, { mode: e.target.value as GasCartMode, trocProductId: undefined })}>
                    {MODES.map((m) => <option key={m} value={m}>{t(MODE_KEY[m])}</option>)}
                  </select>
                  {line.mode === "troc" && (others.length === 0 ? (
                    <small role="alert">{t("gas.sale.noTrocModel")}</small>
                  ) : (
                    <select style={{ ...inputStyle, marginTop: 0 }} aria-label={t("gas.sale.trocPick")} value={line.trocProductId ?? ""} onChange={(e) => change(index, { trocProductId: e.target.value ? Number(e.target.value) : undefined })}>
                      <option value="">{t("gas.sale.trocPick")}</option>
                      {others.map((o) => <option key={o.productId} value={o.productId}>{`${nameOf(o)}${o.trocSurcharge > 0 ? ` (+${formatAmount(o.trocSurcharge)})` : ""}`}</option>)}
                    </select>
                  ))}
                  {line.mode === "loan" && <small style={{ color: "var(--color-text-muted)" }}>{t("gas.sale.loanNote")}</small>}
                </div>
              );
            })}

            {cart.length > 0 && (
              <>
                <select style={inputStyle} aria-label={t("gas.sale.customerOptional")} value={customerId} onChange={(e) => setCustomerId(e.target.value)} required={needsCustomer}>
                  <option value="">{needsCustomer ? t("gas.sale.customerRequired") : t("gas.sale.customerOptional")}</option>
                  {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
                </select>
                <select style={inputStyle} value={method} onChange={(e) => { setMethod(e.target.value); setReceived(""); }}>
                  <option value="cash">{t("gas.sale.cash")}</option>
                  <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
                  <option value="card">{t("gas.sale.card")}</option>
                  <option value="credit">{t("gas.sale.credit")}</option>
                </select>
                {method === "mobile_money" && <MobilePaymentFields value={mobile} onChange={setMobile} />}
                {draftError && <p role="alert" style={{ margin: 0 }}>{draftError}</p>}
                {draft && (
                  <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
                    <div>{t("gas.sale.gasLine", { amount: formatMoney(gasTotal) })}</div>
                    {depositTotal > 0 && <div>{t("gas.sale.depositLine", { amount: formatMoney(depositTotal) })}</div>}
                    <div style={{ ...amountStyle, fontSize: 28, fontWeight: 700 }}>{t("gas.sale.toCollect", { amount: formatMoney(toCollect) })}</div>
                    {method === "credit" && <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.sale.creditNote", { amount: formatMoney(gasTotal) })}</div>}
                  </div>
                )}
                {cashDue > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <strong>{t("gas.sale.clientGives")}</strong>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))", gap: 8 }}>
                      {[cashDue, ...quickAmounts].map((value, i) => (
                        <button key={value} type="button" aria-pressed={received === String(value)} onClick={() => setReceived(String(value))} style={{ ...squareButton, ...amountStyle, fontSize: 17, background: received === String(value) ? "var(--color-text)" : "var(--color-bg-elevated)", color: received === String(value) ? "var(--color-bg)" : "var(--color-text)" }}>
                          {i === 0 ? t("sales.exactAmount") : formatAmount(value).replace(/[.,]00$/, "")}
                        </button>
                      ))}
                    </div>
                    <input style={inputStyle} type="number" min="0" step="any" inputMode="decimal" value={received} onChange={(e) => setReceived(e.target.value)} placeholder={t("gas.sale.otherAmount")} aria-label={t("gas.sale.clientGives")} />
                    {notEnough && <p role="alert" style={{ margin: 0, color: "var(--color-danger, #b00020)", fontWeight: 600 }}>{t("gas.sale.notEnough")}</p>}
                    {changeDue > 0 && (
                      <div style={{ border: "3px solid var(--color-accent)", borderRadius: "var(--radius-md)", padding: 12, display: "flex", flexDirection: "column", gap: 8, alignItems: "center" }}>
                        <strong style={{ color: "var(--color-accent)" }}>{t("gas.sale.changeToGive")}</strong>
                        <span style={{ ...amountStyle, fontSize: 40, fontWeight: 700, color: "var(--color-accent)" }}>{formatMoney(changeDue)}</span>
                        <ChangeIcons amount={changeDue} />
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
            {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)", margin: 0 }}>{error}</p>}
            <button type="submit" style={{ ...primaryButtonStyle, minHeight: 56, fontSize: 18 }} disabled={busy || !draft || notEnough}>{t("gas.sale.submit")}</button>
          </form>
        </>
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

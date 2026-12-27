import {
  exchangeClothing,
  ExchangeIncompleteError,
  getActiveSession,
  getRefundedQuantities,
  listAllVariants,
  listLocations,
  listProducts,
  listSaleItems,
  getSettings,
  hasPermission,
  isRelayDevice,
  listOpenVouchers,
  listSales,
  quoteClothingExchange,
  updateSettings,
  type VoucherSummary,
  type ExchangeQuote,
  type RefundMethod,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { SearchableSelect } from "../../components/SearchableSelect";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { isGridProduct, productOptions, variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { useBarcodeScanner } from "../sales/useBarcodeScanner";
import { errorStyle, okStyle, secondaryButton, tdStyle, thStyle } from "./common";
import { VariantGridPicker } from "./VariantGridPicker";
import { VoucherSlipButtons } from "./VoucherSlipButtons";

type Sale = typeof schema.sales.$inferSelect;
type SaleItem = typeof schema.saleItems.$inferSelect;
type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;

const METHODS: RefundMethod[] = ["cash", "mobile_money", "card"];

export function ClothingExchangePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId } = useAuth();
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [surfaceId, setSurfaceId] = useState<number | null>(null);
  const [sessionOpen, setSessionOpen] = useState<boolean | null>(null);
  const [search, setSearch] = useState("");
  const [sales, setSales] = useState<Sale[]>([]);
  const [sale, setSale] = useState<Sale | null>(null);
  const [items, setItems] = useState<SaleItem[]>([]);
  const [refunded, setRefunded] = useState<Record<number, number>>({});
  const [returns, setReturns] = useState<Record<number, { quantity?: string; restock?: boolean }>>({});
  const [newItems, setNewItems] = useState<Record<number, number>>({});
  const [samePrice, setSamePrice] = useState(true);
  const [method, setMethod] = useState<RefundMethod>("cash");
  const [reason, setReason] = useState("");
  const [picker, setPicker] = useState<number | null>(null);
  const [quote, setQuote] = useState<ExchangeQuote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [ticketSaleId, setTicketSaleId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [asVoucher, setAsVoucher] = useState(false);
  const [vouchers, setVouchers] = useState<VoucherSummary[]>([]);
  // Délai d'échange en jours, tel que saisi ; « saved » = la valeur enregistrée.
  const [delay, setDelay] = useState("");
  const [savedDelay, setSavedDelay] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    const [p, v, l] = await Promise.all([listProducts(db), listAllVariants(db), listLocations(db, currentStoreId ?? undefined)]);
    setProducts(p);
    setVariants(v.filter((x) => x.isActive));
    setSurfaceId(l.find((x) => x.type.startsWith("surface_vente"))?.id ?? null);
    const [settings, open] = await Promise.all([getSettings(db), listOpenVouchers(db)]);
    setVouchers(open);
    setSavedDelay(settings.exchangeDelayDays);
    setDelay(String(settings.exchangeDelayDays));
    if (user && currentStoreId) setSessionOpen(!!(await getActiveSession(db, user.id, currentStoreId)));
  }, [db, user, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Dernières ventes de la boutique, ou recherche par numéro de ticket.
  useEffect(() => {
    if (!currentStoreId) return;
    void listSales(db, { storeId: currentStoreId, search: search.trim() || undefined, limit: 8 }).then((rows) =>
      setSales(rows.filter((s) => s.status !== "refunded")),
    );
  }, [db, currentStoreId, search, done]);

  const reset = () => {
    setSale(null);
    setReturns({});
    setNewItems({});
    setReason("");
    setSamePrice(true);
    setAsVoucher(false);
    setMethod("cash");
    setError(null);
  };

  const pickSale = async (s: Sale) => {
    reset();
    setDone(null);
    setTicketSaleId(null);
    const [rows, quantities] = await Promise.all([listSaleItems(db, s.id), getRefundedQuantities(db, s.id)]);
    setItems(rows);
    setRefunded(quantities);
    setSale(s);
  };

  const variantName = (id: number) => {
    const v = variants.find((x) => x.id === id);
    const p = products.find((x) => x.id === v?.productId);
    return v && p ? variantDisplayName(v, p.name) : `#${id}`;
  };

  const addNew = (variantId: number) => setNewItems((n) => ({ ...n, [variantId]: (n[variantId] ?? 0) + 1 }));

  useBarcodeScanner({
    enabled: !!sale,
    onScan: (code) => {
      const v = variants.find((x) => x.barcode === code);
      if (v) addNew(v.id);
      else setError(t("sales.noProductForBarcode", { code }));
    },
  });

  const request = () => ({
    saleId: sale!.id,
    returns: items
      .map((i) => ({ saleItemId: i.id, quantity: Number(returns[i.id]?.quantity || 0), restock: returns[i.id]?.restock ?? true }))
      .filter((r) => r.quantity > 0),
    newItems: Object.entries(newItems).map(([variantId, quantity]) => ({ variantId: Number(variantId), quantity })),
    samePrice, asVoucher,
  });

  const complete = !!sale && items.some((i) => Number(returns[i.id]?.quantity || 0) > 0) && Object.values(newItems).some((q) => q > 0);

  useEffect(() => {
    let cancelled = false;
    setQuote(null);
    setQuoteError(null);
    if (!complete) return;
    quoteClothingExchange(db, request()).then(
      (q) => {
        if (!cancelled) setQuote(q);
      },
      (err) => {
        if (!cancelled) setQuoteError(err instanceof Error ? err.message : String(err));
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, sale, returns, newItems, samePrice, asVoucher]);

  const moneyLabel = (difference: number) =>
    difference > 0
      ? t("habillement.exchange.collect", { amount: formatMoney(difference) })
      : difference < 0
        ? t("habillement.exchange.giveBack", { amount: formatMoney(-difference) })
        : t("habillement.exchange.even");

  const submit = async () => {
    if (!user || !sale || !currentStoreId || !surfaceId || saving) return;
    setError(null);
    setSaving(true);
    try {
      const result = await approval.run((a) =>
        exchangeClothing(
          db,
          { ...request(), reason, method, userId: user.id, storeId: currentStoreId, surfaceLocationId: surfaceId, approval: a },
          user.permissions,
        ),
      );
      reset();
      const left = result.voucher && result.voucher.balance > 0 ? ` ${t("habillement.vouchers.left", { number: result.voucher.number, amount: formatMoney(result.voucher.balance) })}` : "";
      setDone(t("habillement.exchange.done", { number: result.sale.number, money: moneyLabel(result.difference) }) + left);
      setTicketSaleId(result.sale.id);
      await refresh();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Retour déjà enregistré : repartir de zéro pour ne pas le refaire, en gardant le message à l'écran.
      if (err instanceof ExchangeIncompleteError) reset();
      setError(message);
    } finally {
      setSaving(false);
    }
  };

  if (sessionOpen === false) {
    return (
      <div style={pageStyle}>
        <h2>{t("habillement.exchange.title")}</h2>
        <p role="alert">{t("habillement.exchange.sessionRequired")}</p>
      </div>
    );
  }

  const line = (label: string, amount: number) => (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
      <span>{label}</span>
      <span>{formatMoney(amount)}</span>
    </div>
  );
  const pickerProduct = picker != null ? products.find((p) => p.id === picker) : undefined;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("habillement.exchange.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("habillement.exchange.hint")}</p>
      {done && <p role="status" style={okStyle}>{done}</p>}
      {ticketSaleId != null && <SaleReceiptButtons saleId={ticketSaleId} />}
      {error && <p role="alert" style={errorStyle}>{error}</p>}

      {!sale ? (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <input style={inputStyle} placeholder={t("habillement.exchange.searchSale")} value={search} onChange={(e) => setSearch(e.target.value)} />
          {sales.length === 0 && <p>{t("habillement.exchange.noSale")}</p>}
          {sales.map((s) => (
            <button key={s.id} type="button" style={{ ...secondaryButton, display: "flex", justifyContent: "space-between", gap: 8 }} onClick={() => void pickSale(s)}>
              <span>{s.number} · {formatDateTime(s.createdAt)}</span>
              <span>{formatMoney(s.total)}</span>
            </button>
          ))}
        </div>
      ) : (
        <>
          <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
            <strong>{t("habillement.exchange.returned", { number: sale.number })}</strong>
            <div style={{ overflowX: "auto" }}>
              <table style={{ borderCollapse: "collapse", width: "100%" }}>
                <thead>
                  <tr>
                    <th style={{ ...thStyle, textAlign: "left" }}>{t("journals.refundModal.item")}</th>
                    <th style={thStyle}>{t("journals.refundModal.remaining")}</th>
                    <th style={thStyle}>{t("habillement.exchange.returnQty")}</th>
                    <th style={thStyle}>{t("journals.refundModal.restock")}</th>
                    <th style={thStyle} />
                  </tr>
                </thead>
                <tbody>
                  {items.map((i) => {
                    const max = i.quantity - (refunded[i.id] ?? 0);
                    const productId = variants.find((v) => v.id === i.variantId)?.productId;
                    return (
                      <tr key={i.id}>
                        <td style={{ ...tdStyle, textAlign: "left" }}>{variantName(i.variantId)}</td>
                        <td style={tdStyle}>{max}</td>
                        <td style={tdStyle}>
                          <input
                            style={{ ...inputStyle, width: 72, marginTop: 0 }}
                            type="number"
                            min="0"
                            max={max}
                            disabled={max <= 0}
                            aria-label={`${t("habillement.exchange.returnQty")} ${variantName(i.variantId)}`}
                            value={returns[i.id]?.quantity ?? ""}
                            onChange={(e) => setReturns((r) => ({ ...r, [i.id]: { ...r[i.id], quantity: e.target.value } }))}
                          />
                        </td>
                        <td style={tdStyle}>
                          <input
                            type="checkbox"
                            disabled={max <= 0}
                            checked={returns[i.id]?.restock ?? true}
                            aria-label={`${t("journals.refundModal.restock")} ${variantName(i.variantId)}`}
                            onChange={(e) => setReturns((r) => ({ ...r, [i.id]: { ...r[i.id], restock: e.target.checked } }))}
                          />
                        </td>
                        <td style={tdStyle}>
                          {productId != null && max > 0 && isGridProduct(variants, productId) && (
                            <button type="button" style={secondaryButton} onClick={() => setPicker(productId)}>
                              {t("habillement.exchange.otherSize")}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginTop: 12 }}>
            <strong>{t("habillement.exchange.given")}</strong>
            <SearchableSelect
              value=""
              onChange={(id) => {
                if (id.startsWith("v:")) return addNew(Number(id.slice(2)));
                const v = variants.find((x) => x.productId === Number(id));
                if (v) addNew(v.id);
              }}
              options={productOptions(products, variants)}
              emptyLabel={t("sales.chooseProduct")}
              placeholder={t("sales.searchProductPlaceholder")}
            />
            {Object.entries(newItems).map(([id, quantity]) => (
              <div key={id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <span style={{ flex: 1 }}>{variantName(Number(id))}</span>
                <input
                  style={{ ...inputStyle, width: 72, marginTop: 0 }}
                  type="number"
                  min="0"
                  value={quantity}
                  aria-label={variantName(Number(id))}
                  onChange={(e) => setNewItems((n) => ({ ...n, [Number(id)]: Number(e.target.value) }))}
                />
                <button
                  type="button"
                  style={secondaryButton}
                  onClick={() =>
                    setNewItems((n) => {
                      const next = { ...n };
                      delete next[Number(id)];
                      return next;
                    })
                  }
                >
                  {t("habillement.remove")}
                </button>
              </div>
            ))}
          </div>

          <div style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginTop: 12 }}>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="checkbox" checked={samePrice} onChange={(e) => setSamePrice(e.target.checked)} />
              {t("habillement.exchange.samePrice")}
            </label>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input type="checkbox" checked={asVoucher} onChange={(e) => setAsVoucher(e.target.checked)} />
              {t("habillement.vouchers.exchangeAsVoucher")}
            </label>
            <label>
              {t("journals.refundModal.reason")}
              <input style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            <label>
              {t("habillement.exchange.method")}
              <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as RefundMethod)}>
                {METHODS.map((m) => <option key={m} value={m}>{t(`journals.refundMethods.${m}`)}</option>)}
              </select>
            </label>
            {quoteError && <p role="alert" style={errorStyle}>{quoteError}</p>}
            {quote && (
              <>
                {line(t("habillement.exchange.returnValue"), quote.returnValue)}
                {quote.debtReduced > 0 && line(t("habillement.exchange.debtReduced"), quote.debtReduced)}
                {line(t("habillement.exchange.newTotal"), quote.newTotal)}
                {quote.voucherUsed > 0 && line(t("habillement.vouchers.used"), quote.voucherUsed)}
                {quote.voucherLeft > 0 && line(t("habillement.vouchers.remaining"), quote.voucherLeft)}
                {quote.late && <p role="alert" style={errorStyle}>{t("habillement.late", quote.late)}</p>}
                <strong style={{ fontSize: 18 }}>{moneyLabel(quote.difference)}</strong>
              </>
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" style={primaryButtonStyle} disabled={!quote || saving} onClick={() => void submit()}>
                {t("habillement.exchange.confirm")}
              </button>
              <button type="button" style={secondaryButton} onClick={reset}>{t("habillement.cancel")}</button>
            </div>
          </div>
        </>
      )}

      {!sale && !isRelayDevice() && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginTop: 12 }}>
          <strong>{t("habillement.vouchers.open")}</strong>
          {vouchers.length === 0 && <p style={{ margin: 0 }}>{t("habillement.vouchers.none")}</p>}
          {vouchers.map((v) => (
            <div key={v.id} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
              <span>{[v.number, v.customerName, formatDateTime(v.createdAt), formatMoney(v.balance)].filter(Boolean).join(" · ")}</span>
              <VoucherSlipButtons voucher={v} />
            </div>
          ))}
        </div>
      )}

      {!sale && user && hasPermission(user.permissions, "manage_settings") && !isRelayDevice() && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginTop: 12 }}>
          <label>
            {t("habillement.delay.label")}
            <input style={inputStyle} type="number" min="0" max="365" step="1" value={delay} onChange={(e) => setDelay(e.target.value)} />
          </label>
          <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-muted)" }}>{t("habillement.delay.hint")}</p>
          <div>
            <button
              type="button"
              style={secondaryButton}
              disabled={delay === "" || Number(delay) === savedDelay}
              onClick={() => {
                setError(null);
                updateSettings(db, { exchangeDelayDays: Number(delay) }, user.permissions)
                  .then(() => setSavedDelay(Number(delay)))
                  .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
              }}
            >
              {t("habillement.save")}
            </button>
          </div>
        </div>
      )}

      {pickerProduct && (
        <VariantGridPicker
          productName={pickerProduct.name}
          basePrice={pickerProduct.salePrice}
          variants={variants.filter((v) => v.productId === pickerProduct.id)}
          locationId={surfaceId}
          storeId={currentStoreId ?? undefined}
          onPick={(v) => {
            addNew(v.id);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  );
}

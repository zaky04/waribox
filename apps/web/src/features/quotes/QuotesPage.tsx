import { useApproval } from "../approval/ApprovalProvider";
import { formatAmount } from "../../lib/format";
import {
  convertQuoteToSale,
  createQuote,
  getSettings,
  hasPermission,
  listAllVariants,
  listCustomers,
  listLocations,
  listProducts,
  listPurchaseUnits,
  packTrace,
  type PurchaseUnit,
  listQuoteItems,
  listQuotes,
  quoteUnitPrices,
  updateQuoteStatus,
  type PaymentMethod,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { productOptions, variantDisplayName } from "../../lib/variantLabel";
import { buildQuotePdf } from "@gestion-boutique/printer";
import { Fragment, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import {
  badgeStyle,
  cardStyle,
  inputStyle,
  pageStyle,
  primaryButtonStyle,
  tableStyle,
  tdStyle,
  thStyle,
} from "../../components/sharedStyles";
import { IconX } from "../../components/icons";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";

type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;
type Customer = typeof schema.customers.$inferSelect;
type Quote = typeof schema.quotes.$inferSelect;

interface CartLine {
  /** Une ligne à l'unité et une ligne en cartons du même article restent distinctes. */
  key: string;
  pack?: { name: string; factor: number };
  variantId: number;
  productName: string;
  unitPrice: number;
  quantity: number;
  taxRate: number;
}

function timestampForFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

export function QuotesPage() {
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const { t } = useTranslation();
  const approval = useApproval();
  const canManage = hasPermission(user?.permissions ?? {}, "manage_quotes");
  const canEdit = hasPermission(user?.permissions ?? {}, "edit_quotes");

  const PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
    { value: "cash", label: t("sales.paymentMethods.cash") },
    { value: "card", label: t("sales.paymentMethods.card") },
    { value: "mobile_money", label: t("sales.paymentMethods.mobile_money") },
    { value: "credit", label: t("sales.paymentMethods.credit") },
  ];

  const STATUS_LABELS: Record<string, string> = {
    pending: t("quotes.status.pending"),
    accepted: t("quotes.status.accepted"),
    expired: t("quotes.status.expired"),
    converted: t("quotes.status.converted"),
  };

  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [surfaceLocationId, setSurfaceLocationId] = useState<number | null>(null);
  const [businessSettings, setBusinessSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(
    null,
  );
  const [quotes, setQuotes] = useState<Quote[]>([]);
  // Conditionnements vendables (cartons, rouleaux…) proposés par le métier, avec leur prix.
  const [packs, setPacks] = useState<PurchaseUnit[]>([]);

  const [cart, setCart] = useState<CartLine[]>([]);
  const [customerId, setCustomerId] = useState("");
  // Prix unitaires affichés : ceux de la vente (prix de gros, client professionnel), calculés par le cœur. Le devis
  // enregistré les recalcule de la même façon.
  const [pricedUnits, setPricedUnits] = useState<number[]>([]);
  const [newCustomerName, setNewCustomerName] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [expandedQuoteId, setExpandedQuoteId] = useState<number | null>(null);
  const [convertPaymentMethod, setConvertPaymentMethod] = useState<PaymentMethod>("cash");
  const [convertAmountPaid, setConvertAmountPaid] = useState("");
  const [convertError, setConvertError] = useState<string | null>(null);
  const [converting, setConverting] = useState(false);

  const refresh = useCallback(async () => {
    const [productsRows, variantsRows, customersRows, locations, settings, quoteRows] = await Promise.all([
      listProducts(db),
      listAllVariants(db),
      listCustomers(db),
      listLocations(db, currentStoreId ?? undefined),
      getSettings(db),
      listQuotes(db, currentStoreId ?? undefined),
    ]);
    setProducts(productsRows);
    setVariants(variantsRows);
    setCustomers(customersRows);
    setBusinessSettings(settings);
    setQuotes(quoteRows);
    setPacks((await listPurchaseUnits(db)).filter((u) => u.price != null));
    const surface = locations.find((l) => l.type === "surface_vente" || l.type.startsWith("surface_vente#"));
    setSurfaceLocationId(surface?.id ?? null);
  }, [db, currentStoreId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Voir SalesPage.resolveTaxRate — même logique (TVA désactivée -> 0, sinon
  // taux du produit ou, à défaut, taux par défaut de l'entreprise).
  const resolveTaxRate = (product: Product) =>
    businessSettings?.taxEnabled ? (product.taxRate ?? businessSettings.defaultTaxRate ?? 0) : 0;

  const addToCart = (product: Product, cell?: (typeof variants)[number], pack?: PurchaseUnit) => {
    const variant = cell ?? variants.find((v) => v.productId === product.id);
    if (!variant) return;
    const key = pack ? `${variant.id}:${pack.id}` : String(variant.id);
    // La quantité d'une ligne « carton » est en unités de base : un clic ajoute un carton entier.
    const step = pack?.factor ?? 1;
    setCart((prev) => {
      if (prev.some((line) => line.key === key)) {
        return prev.map((line) => (line.key === key ? { ...line, quantity: line.quantity + step } : line));
      }
      return [
        ...prev,
        {
          key,
          pack: pack ? { name: pack.name, factor: pack.factor } : undefined,
          variantId: variant.id,
          productName: pack ? `${variantDisplayName(variant, product.name)} — ${pack.name} (${pack.factor})` : variantDisplayName(variant, product.name),
          unitPrice: pack ? pack.price! / pack.factor : (variant.priceOverride ?? product.salePrice),
          quantity: step,
          taxRate: resolveTaxRate(product),
        },
      ];
    });
  };

  const packOptions = packs.flatMap((u) => {
    const variant = variants.find((v) => v.id === u.variantId);
    const product = products.find((p) => p.id === variant?.productId);
    return variant && product?.isActive ? [{ value: `u:${u.id}`, label: `${variantDisplayName(variant, product.name)} — ${u.name} (${u.factor})` }] : [];
  });

  const updateQuantity = (key: string, quantity: number) => {
    setCart((prev) => (quantity <= 0 ? prev.filter((line) => line.key !== key) : prev.map((line) => (line.key === key ? { ...line, quantity } : line))));
  };

  const removeLine = (key: string) => {
    setCart((prev) => prev.filter((line) => line.key !== key));
  };

  useEffect(() => {
    let current = true;
    if (cart.length === 0) {
      setPricedUnits([]);
      return;
    }
    quoteUnitPrices(
      db,
      cart.map((line) => ({ variantId: line.variantId, quantity: line.quantity, unitPrice: line.unitPrice })),
      customerId ? Number(customerId) : null,
    ).then((prices) => {
      if (current) setPricedUnits(prices);
    });
    return () => {
      current = false;
    };
  }, [cart, customerId, db]);

  // Une ligne ajoutée à l'instant garde son prix de détail jusqu'au calcul suivant.
  const lines = cart.map((line, index) => ({
    ...line,
    unitPrice: pricedUnits.length === cart.length ? pricedUnits[index]! : line.unitPrice,
  }));

  // Prix TTC — voir SalesPage.tsx pour le détail du modèle.
  const subtotal = lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  const taxTotal = lines.reduce((sum, line) => {
    const gross = line.quantity * line.unitPrice;
    return sum + (line.taxRate > 0 ? gross * (line.taxRate / (100 + line.taxRate)) : 0);
  }, 0);
  const total = subtotal;

  const customerName = (id: number | null) => customers.find((c) => c.id === id)?.fullName ?? "—";

  const handleCreateQuote = async () => {
    setError(null);
    if (cart.length === 0) {
      setError(t("quotes.errors.itemRequired"));
      return;
    }
    setSaving(true);
    try {
      await createQuote(db, {
        customerId: customerId ? Number(customerId) : null,
        newCustomerName: customerId ? undefined : newCustomerName.trim() || undefined,
        items: cart.map((line) => ({
          variantId: line.variantId,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          taxRate: line.taxRate,
          pack: line.pack,
        })),
        validUntil: validUntil || undefined,
        createdBy: user?.id,
        storeId: currentStoreId ?? undefined,
      }, user?.permissions ?? {});
      setCart([]);
      setCustomerId("");
      setNewCustomerName("");
      setValidUntil("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("quotes.errors.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadPdf = async (quote: Quote) => {
    const items = await listQuoteItems(db, quote.id);
    const blob = buildQuotePdf({
      businessName: businessSettings?.businessName ?? undefined,
      businessAddress: businessSettings?.address ?? undefined,
      businessPhone: businessSettings?.phone ?? undefined,
      businessEmail: businessSettings?.email ?? undefined,
      quoteNumber: quote.number,
      date: quote.createdAt,
      validUntil: quote.validUntil ?? undefined,
      customerName: quote.customerId ? customerName(quote.customerId) : undefined,
      lines: items.map((item) => {
        const variant = variants.find((v) => v.id === item.variantId);
        const product = products.find((p) => p.id === variant?.productId);
        const name = variant && product ? variantDisplayName(variant, product.name) : "Article";
        const pack = packTrace(item, item.unitPrice);
        return pack
          ? { description: `${name} — ${pack.name} (${item.packFactor})`, quantity: pack.count, unitPrice: pack.price, total: item.total }
          : { description: name, quantity: item.quantity, unitPrice: item.unitPrice, total: item.total };
      }),
      subtotal: items.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0),
      tax: items.reduce((sum, i) => {
        const gross = i.quantity * i.unitPrice;
        return sum + (i.taxRate > 0 ? gross * (i.taxRate / (100 + i.taxRate)) : 0);
      }, 0),
      total: quote.total,
    });
    await saveGeneratedFile(blob, `devis-${quote.number}-${timestampForFilename()}.pdf`);
  };

  const toggleConvert = (quote: Quote) => {
    if (expandedQuoteId === quote.id) {
      setExpandedQuoteId(null);
      return;
    }
    setExpandedQuoteId(quote.id);
    setConvertPaymentMethod("cash");
    setConvertAmountPaid("");
    setConvertError(null);
  };

  const handleConvert = async (quote: Quote) => {
    setConvertError(null);
    if (!user || !surfaceLocationId || !currentStoreId) return;
    setConverting(true);
    try {
      await approval.run((a) => convertQuoteToSale(db, quote.id, {
        approval: a,
        surfaceLocationId,
        paymentMethod: convertPaymentMethod,
        amountPaid: convertAmountPaid === "" ? undefined : Number(convertAmountPaid),
        userId: user.id,
        storeId: currentStoreId,
      }, user.permissions));
      setExpandedQuoteId(null);
      await refresh();
    } catch (err) {
      setConvertError(err instanceof Error ? err.message : t("quotes.errors.convertFailed"));
    } finally {
      setConverting(false);
    }
  };

  const handleStatusChange = async (quote: Quote, status: "accepted" | "expired") => {
    if (!user) return;
    await updateQuoteStatus(db, quote.id, status, user.id, user.permissions);
    await refresh();
  };

  return (
    <main style={pageStyle}>
      <h1>{t("quotes.title")}</h1>

      {canManage && (
        <div className="cart-layout-grid">
          <div style={cardStyle}>
            <strong>{t("quotes.addItems")}</strong>
            <SearchableSelect
              value=""
              onChange={(id) => {
                if (id.startsWith("u:")) {
                  const pack = packs.find((u) => `u:${u.id}` === id);
                  const variant = variants.find((v) => v.id === pack?.variantId);
                  const product = products.find((p) => p.id === variant?.productId);
                  if (pack && product) addToCart(product, variant, pack);
                  return;
                }
                const cell = id.startsWith("v:") ? variants.find((v) => `v:${v.id}` === id) : undefined;
                const product = products.find((p) => p.id === (cell ? cell.productId : Number(id)));
                if (product) addToCart(product, cell);
              }}
              options={[...productOptions(products, variants), ...packOptions]}
              emptyLabel={t("quotes.chooseProduct")}
              placeholder={t("quotes.searchProductPlaceholder")}
            />

            {cart.length === 0 ? (
              <p style={{ color: "var(--color-text-muted)" }}>{t("quotes.emptyCart")}</p>
            ) : (
              <div className="table-scroll">
                <table style={tableStyle}>
                  <thead>
                    <tr>
                      <th style={thStyle}>{t("quotes.item")}</th>
                      <th style={thStyle}>{t("quotes.quantity")}</th>
                      <th style={thStyle}>{t("quotes.total")}</th>
                      <th style={thStyle}></th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((line) => (
                      <tr key={line.key}>
                        <td style={tdStyle}>{line.productName}</td>
                        <td style={tdStyle}>
                          <input
                            type="number"
                            value={line.pack ? line.quantity / line.pack.factor : line.quantity}
                            aria-label={line.pack?.name ?? t("quotes.quantity")}
                            onChange={(e) => updateQuantity(line.key, Number(e.target.value) * (line.pack?.factor ?? 1))}
                            style={{ ...inputStyle, width: 60, marginTop: 0 }}
                          />
                        </td>
                        <td style={tdStyle}>{formatAmount(line.quantity * line.unitPrice)}</td>
                        <td style={tdStyle}>
                          <button
                            onClick={() => removeLine(line.key)}
                            style={{ background: "transparent", border: "none", color: "var(--color-danger)", cursor: "pointer", display: "flex" }}
                          >
                            <IconX size={16} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div style={cardStyle}>
            <strong>{t("quotes.customerAndValidity")}</strong>
            <div>
              <div>{t("quotes.subtotal")} {formatAmount(subtotal)}</div>
              <div>{t("quotes.tax")} {formatAmount(taxTotal)}</div>
              <div style={{ fontWeight: 700, fontSize: 18 }}>{t("quotes.totalLabel")} {formatAmount(total)}</div>
            </div>

            <label>
              {t("quotes.registeredCustomer")}
              <SearchableSelect
                value={customerId}
                onChange={setCustomerId}
                options={customers.map((c) => ({ value: String(c.id), label: c.fullName }))}
                emptyLabel={t("quotes.noCustomerOption")}
                placeholder={t("quotes.searchCustomerPlaceholder")}
              />
            </label>

            {!customerId && (
              <label>
                {t("quotes.orCustomerName")}
                <input
                  style={inputStyle}
                  value={newCustomerName}
                  onChange={(e) => setNewCustomerName(e.target.value)}
                  placeholder={t("quotes.customerNamePlaceholder")}
                />
              </label>
            )}

            <label>
              {t("quotes.validUntil")}
              <input
                style={inputStyle}
                type="date"
                value={validUntil}
                onChange={(e) => setValidUntil(e.target.value)}
              />
            </label>

            {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

            <button style={primaryButtonStyle} onClick={handleCreateQuote} disabled={saving}>
              {saving ? t("quotes.saving") : t("quotes.submit")}
            </button>
          </div>
        </div>
      )}

      <div style={cardStyle}>
        <strong>{t("quotes.savedQuotes")}</strong>
        <div className="table-scroll">
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("quotes.quoteColumn")}</th>
                <th style={thStyle}>{t("quotes.customer")}</th>
                <th style={thStyle}>{t("quotes.total")}</th>
                <th style={thStyle}>{t("quotes.statusColumn")}</th>
                <th style={thStyle}></th>
              </tr>
            </thead>
            <tbody>
              {quotes.map((quote) => {
                const expanded = expandedQuoteId === quote.id;
                return (
                  <Fragment key={quote.id}>
                    <tr>
                      <td style={tdStyle}>{quote.number}</td>
                      <td style={tdStyle}>{customerName(quote.customerId)}</td>
                      <td style={tdStyle}>{formatAmount(quote.total)}</td>
                      <td style={tdStyle}>
                        <span style={badgeStyle(quote.status === "converted" || quote.status === "accepted" ? "ok" : "warning")}>
                          {STATUS_LABELS[quote.status] ?? quote.status}
                        </span>
                      </td>
                      <td style={tdStyle}>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                          <button
                            style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                            onClick={() => handleDownloadPdf(quote)}
                          >
                            {t("quotes.pdf")}
                          </button>
                          {canEdit && quote.status === "pending" && (
                            <>
                              <button
                                style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                                onClick={() => handleStatusChange(quote, "accepted")}
                              >
                                {t("quotes.accept")}
                              </button>
                              <button
                                style={{
                                  ...primaryButtonStyle,
                                  padding: "6px 12px",
                                  fontSize: 14,
                                  background: "transparent",
                                  border: "1px solid var(--color-border)",
                                  color: "var(--color-text)",
                                }}
                                onClick={() => handleStatusChange(quote, "expired")}
                              >
                                {t("quotes.markExpired")}
                              </button>
                            </>
                          )}
                          {canManage && quote.status !== "converted" && (
                            <button
                              style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                              onClick={() => toggleConvert(quote)}
                            >
                              {expanded ? t("quotes.close") : t("quotes.convertToSale")}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                    {expanded && (
                      <tr>
                        <td style={tdStyle} colSpan={5}>
                          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                            <label>
                              {t("quotes.paymentMethod")}
                              <select
                                style={inputStyle}
                                value={convertPaymentMethod}
                                onChange={(e) => setConvertPaymentMethod(e.target.value as PaymentMethod)}
                              >
                                {PAYMENT_METHODS.map((m) => (
                                  <option key={m.value} value={m.value}>
                                    {m.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label>
                              {t("quotes.amountPaid")}
                              <input
                                style={inputStyle}
                                type="number" step="any"
                                value={convertAmountPaid}
                                onChange={(e) => setConvertAmountPaid(e.target.value)}
                                placeholder={quote.total.toFixed(0)}
                              />
                            </label>
                            {convertError && <p style={{ color: "var(--color-danger)" }}>{convertError}</p>}
                            <button
                              style={{ ...primaryButtonStyle, alignSelf: "flex-start" }}
                              onClick={() => handleConvert(quote)}
                              disabled={converting}
                            >
                              {converting ? t("quotes.converting") : t("quotes.confirmConversion")}
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {quotes.length === 0 && (
                <tr>
                  <td style={tdStyle} colSpan={5}>
                    {t("quotes.none")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </main>
  );
}

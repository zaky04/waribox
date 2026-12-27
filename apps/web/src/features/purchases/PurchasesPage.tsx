import { DeliveryNoteScanner } from "../ai/DeliveryNoteScanner";
import { formatAmount, formatMoney } from "../../lib/format";
import {
  createPurchase,
  ensureVariantBarcode,
  getLowStockProducts,
  getPriceReferences,
  getSettings,
  listPurchaseItems,
  listPurchasePackLines,
  packTrace,
  listPurchaseUnits,
  toBaseLine,
  listSerialProfiles,
  parseSerialList,
  toBaseQuantity,
  type PurchaseUnit,
  priceIncreasePercent,
  receivePurchase,
  getSalesVelocity,
  getExpiryRequiredVariants,
  seasonalOutlook,
  suggestRestockQuantity,
  listAllVariants,
  listProducts,
  listPurchases,
  listSuppliers,
  type LowStockEntry,
  type PurchasePaymentMethod,
} from "@gestion-boutique/core";
import { buildLabelSheetPdf } from "@gestion-boutique/printer";
import { schema } from "@gestion-boutique/database";
import { isGridProduct, productOptions, variantDisplayName } from "../../lib/variantLabel";
import { useCallback, useEffect, useMemo, useState } from "react";
import { SerialTextInput } from "../telephonie/SerialTextInput";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import {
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
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { formatDateTime } from "../../lib/dateTime";

function timestampForFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;
type Supplier = typeof schema.suppliers.$inferSelect;
type Purchase = typeof schema.purchases.$inferSelect;

interface CartLine {
  /** Variante, plus le conditionnement pour une ligne « carton » (voir listPurchaseUnits). */
  key: string;
  /** Présent : `quantity` et `unitCost` sont saisis par conditionnement, convertis à l'enregistrement. */
  pack?: PurchaseUnit;
  variantId: number;
  productName: string;
  quantity: number;
  unitCost: number;
  // Lot et péremption : requis pour un produit suivi en péremption (saisis ici en
  // achat simple, à la réception en achat en deux temps).
  lotNumber?: string;
  expiryDate?: string;
}

// Fenêtre à la fois utilisée pour lire la vitesse de vente passée (30
// derniers jours) et pour dimensionner la quantité suggérée (couvrir les 30
// prochains jours au même rythme) — une seule constante pour garder les deux
// symétriques et faciles à expliquer.
const REORDER_WINDOW_DAYS = 30;

function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function PurchasesPage() {
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const { t } = useTranslation();

  const PAYMENT_METHODS: { value: PurchasePaymentMethod; label: string }[] = [
    { value: "cash", label: t("purchases.paymentMethods.cash") },
    { value: "card", label: t("purchases.paymentMethods.card") },
    { value: "mobile_money", label: t("purchases.paymentMethods.mobile_money") },
    { value: "credit", label: t("purchases.paymentMethods.credit") },
  ];

  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [packLines, setPackLines] = useState<Awaited<ReturnType<typeof listPurchasePackLines>>>([]);
  const [lowStockEntries, setLowStockEntries] = useState<LowStockEntry[]>([]);
  const [salesVelocity, setSalesVelocity] = useState<Map<number, number>>(new Map());
  // Fêtes à venir : la demande monte avant Tabaski, l'Aïd, Noël... (voir domain/seasonality.ts). Désactivable.
  const [useSeasons, setUseSeasons] = useState(true);
  const outlook = useMemo(() => seasonalOutlook(todayLocal(), REORDER_WINDOW_DAYS), []);

  const [supplierId, setSupplierId] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [paymentMethod, setPaymentMethod] = useState<PurchasePaymentMethod>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [amountPaid, setAmountPaid] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [lastPurchaseLines, setLastPurchaseLines] = useState<CartLine[]>([]);
  const [printingLabels, setPrintingLabels] = useState(false);
  const [labelsError, setLabelsError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [invoiceReference, setInvoiceReference] = useState("");
  const [priceRefs, setPriceRefs] = useState<Map<number, number>>(new Map());
  const [alertPercent, setAlertPercent] = useState(0);
  const [twoStep, setTwoStep] = useState(false);
  // Réception contrôlée d'un achat en attente (comptage en aveugle).
  const [receiving, setReceiving] = useState<Purchase | null>(null);
  const [receiveItems, setReceiveItems] = useState<Awaited<ReturnType<typeof listPurchaseItems>>>([]);
  const [receivedInputs, setReceivedInputs] = useState<Record<number, string>>({});
  // Unités d'achat d'un module (carton…) et celle choisie pour compter chaque ligne à la réception (1 = à l'unité).
  const [purchaseUnits, setPurchaseUnits] = useState<PurchaseUnit[]>([]);
  const [receivedFactors, setReceivedFactors] = useState<Record<number, number>>({});
  const [receiveError, setReceiveError] = useState<string | null>(null);
  const [receiveResult, setReceiveResult] = useState<string | null>(null);
  const [receiveSaving, setReceiveSaving] = useState(false);
  const [lastPurchaseNumber, setLastPurchaseNumber] = useState<string | null>(null);
  // Lot / péremption saisis à la réception (par ligne d'achat).
  // Téléphonie : produits suivis à l'IMEI (vide pour les autres activités), numéros saisis par ligne.
  const [trackedProducts, setTrackedProducts] = useState<Set<number>>(new Set());
  const [serialTexts, setSerialTexts] = useState<Record<string, string>>({});
  const [receivedSerials, setReceivedSerials] = useState<Record<number, string>>({});
  const [receivedLots, setReceivedLots] = useState<Record<number, { lotNumber: string; expiryDate: string }>>({});

  // Articles qui exigent une date de péremption (produit suivi, ou médicament en pharmacie).
  const [expiryRequired, setExpiryRequired] = useState<Set<number>>(new Set());
  const isExpiryTracked = (variantId: number): boolean => expiryRequired.has(variantId);

  const refresh = useCallback(async () => {
    const [supplierRows, productRows, variantRows, purchaseRows, lowStockRows, velocityMap] = await Promise.all([
      listSuppliers(db),
      listProducts(db),
      listAllVariants(db),
      listPurchases(db, currentStoreId ?? undefined),
      getLowStockProducts(db, currentStoreId ?? undefined),
      getSalesVelocity(db, REORDER_WINDOW_DAYS, currentStoreId ?? undefined),
    ]);
    const settings = await getSettings(db);
    setExpiryRequired(new Set((await getExpiryRequiredVariants(db, variantRows.map((v) => v.id))).keys()));
    setPurchaseUnits(await listPurchaseUnits(db));
    setTrackedProducts(
      new Set(settings.sectorType === "telephonie" ? (await listSerialProfiles(db)).filter((p) => p.trackSerial).map((p) => p.productId) : []),
    );
    setAlertPercent(settings.priceAlertPercent);
    setTwoStep(settings.requirePurchaseReceipt);
    setSuppliers(supplierRows);
    setProducts(productRows);
    setVariants(variantRows);
    setPackLines(await listPurchasePackLines(db, purchaseRows.map((p) => p.id)));
    setPurchases(purchaseRows);
    setLowStockEntries(lowStockRows);
    setSalesVelocity(velocityMap);
  }, [db, currentStoreId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Dernier coût connu des articles du panier : sert à signaler une hausse de prix.
  useEffect(() => {
    let cancelled = false;
    void getPriceReferences(db, cart.map((l) => l.variantId)).then((refs) => {
      if (!cancelled) setPriceRefs(refs);
    });
    return () => {
      cancelled = true;
    };
  }, [db, cart]);

  const startReceive = async (purchase: Purchase) => {
    setReceiving(purchase);
    setReceiveError(null);
    setReceiveResult(null);
    const items = await listPurchaseItems(db, purchase.id);
    setReceiveItems(items);
    setReceivedInputs({});
    // Une ligne facturée en cartons se compte d'abord en cartons.
    setReceivedFactors(Object.fromEntries(items.flatMap((i) => (i.packFactor ? [[i.id, i.packFactor]] : []))));
    setReceivedLots({});
    setReceivedSerials({});
  };

  const handleReceive = async () => {
    if (!user || !receiving) return;
    setReceiveError(null);
    setReceiveSaving(true);
    try {
      const result = await approval.run((a) =>
        receivePurchase(
          db,
          {
            purchaseId: receiving.id,
            userId: user.id,
            lines: receiveItems.map((i) => ({
              purchaseItemId: i.id,
              receivedQuantity: toBaseQuantity(Number(receivedInputs[i.id] ?? ""), receivedFactors[i.id]),
              lotNumber: receivedLots[i.id]?.lotNumber || undefined,
              expiryDate: receivedLots[i.id]?.expiryDate || undefined,
            })),
            approval: a,
            ...serialExtension(receiveItems.map((i) => ({ variantId: i.variantId, text: receivedSerials[i.id] }))),
          },
          user.permissions,
        ),
      );
      setReceivedSerials({});
      setReceiveResult(
        result.shortfallValue > 0
          ? t("purchasesControls.shortfallResult", { amount: formatMoney(result.shortfallValue) })
          : t("purchasesControls.receiptOk"),
      );
      setReceiving(null);
      await refresh();
    } catch (err) {
      setReceiveError(err instanceof Error ? err.message : t("purchases.errors.saveFailed"));
    } finally {
      setReceiveSaving(false);
    }
  };

  const addLine = (variantId: number, productName: string, quantity: number, unitCost: number, pack?: PurchaseUnit) => {
    const key = pack ? `${variantId}:${pack.id}` : String(variantId);
    setCart((prev) => {
      const existing = prev.find((line) => line.key === key);
      if (existing) {
        return prev.map((line) => (line.key === key ? { ...line, quantity: line.quantity + quantity } : line));
      }
      return [...prev, { key, pack, variantId, productName, quantity, unitCost }];
    });
  };

  // Article en grille : une case (taille / couleur) à la fois, jamais « le produit » (qui irait sur la première case).
  const addVariant = (variant: Variant, product: Product, quantity = 1, unitCost?: number) =>
    addLine(variant.id, variantDisplayName(variant, product.name), quantity, unitCost ?? product.purchasePrice);

  const addToCart = (product: Product, quantity = 1, unitCost?: number) => {
    if (isGridProduct(variants, product.id)) {
      setError(t("habillement.pickCell", { name: product.name }));
      return;
    }
    const variant = variants.find((v) => v.productId === product.id);
    if (variant) addLine(variant.id, product.name, quantity, unitCost ?? product.purchasePrice);
  };

  // Conditionnements achetables, avec leur produit : le coût proposé est celui de la fiche × la contenance.
  const packOptions = purchaseUnits.flatMap((pack) => {
    const variant = variants.find((v) => v.id === pack.variantId);
    const product = variant && products.find((p) => p.id === variant.productId);
    return product ? [{ pack, product, label: t("purchases.packLabel", { product: product.name, pack: pack.name, factor: pack.factor }) }] : [];
  });

  // Vitesse de vente quotidienne réelle du produit (somme sur toutes ses
  // variantes) — 0 si aucune vente enregistrée sur la fenêtre.
  const productDailyVelocity = (productId: number): number =>
    variants
      .filter((v) => v.productId === productId)
      .reduce((sum, v) => sum + (salesVelocity.get(v.id) ?? 0), 0);

  // Quantité suggérée : couvre les `REORDER_WINDOW_DAYS` prochains jours au
  // rythme de vente réel des `REORDER_WINDOW_DAYS` derniers jours, moins le
  // stock déjà disponible — bascule sur l'ancien repère (ramener au double
  // du seuil d'alerte) quand le produit n'a aucune vente sur la période
  // (vitesse nulle, ex. produit tout juste ajouté au catalogue), pour rester
  // utile même sans historique. Dans les deux cas, un simple repère que le
  // commerçant reste libre d'ajuster avant de valider l'achat.
  const suggestedReorderQuantity = (entry: LowStockEntry): number =>
    suggestRestockQuantity({
      dailyVelocity: productDailyVelocity(entry.product.id),
      stock: entry.totalStock,
      horizonDays: REORDER_WINDOW_DAYS,
      lowStockThreshold: entry.product.lowStockThreshold,
      seasonFactor: useSeasons ? outlook.factor : 1,
    });

  const isPredictedSuggestion = (entry: LowStockEntry): boolean => productDailyVelocity(entry.product.id) > 0;

  const updateQuantity = (key: string, quantity: number) => {
    setCart((prev) =>
      quantity <= 0 ? prev.filter((line) => line.key !== key) : prev.map((line) => (line.key === key ? { ...line, quantity } : line)),
    );
  };

  const updateUnitCost = (key: string, unitCost: number) => {
    setCart((prev) => prev.map((line) => (line.key === key ? { ...line, unitCost } : line)));
  };

  const updateLot = (key: string, patch: { lotNumber?: string; expiryDate?: string }) => {
    setCart((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  };

  const removeLine = (key: string) => {
    setCart((prev) => prev.filter((line) => line.key !== key));
  };

  const baseLine = (line: CartLine) => toBaseLine(line, line.pack?.factor);

  const handlePaymentMethodChange = (method: PurchasePaymentMethod) => {
    setPaymentMethod(method);
    // Le crédit sous-entend "rien payé pour l'instant" — sans ça, le champ
    // montant payé reste vide = total, et l'achat serait enregistré comme
    // intégralement payé malgré le mode "Crédit" sélectionné (aucune dette
    // fournisseur ne serait alors créée).
    setAmountPaid(method === "credit" ? "0" : "");
  };

  // Calculé sur les lignes converties : exactement ce que le service enregistrera.
  const total = cart.reduce((sum, line) => sum + baseLine(line).quantity * baseLine(line).unitCost, 0);
  const paidValuePreview = amountPaid === "" ? total : Number(amountPaid);
  const willCreateDebt = paidValuePreview < total;

  const variantProductName = (variantId: number) => {
    const variant = variants.find((v) => v.id === variantId);
    const product = products.find((p) => p.id === variant?.productId);
    return variant && product ? variantDisplayName(variant, product.name) : "?";
  };

  const supplierName = (id: number) => suppliers.find((s) => s.id === id)?.name ?? "—";

  const isSerialTracked = (variantId: number) => trackedProducts.has(variants.find((v) => v.id === variantId)?.productId ?? -1);
  const serialExtension = (entries: { variantId: number; text?: string }[]) => {
    const lines = entries
      .filter((e) => isSerialTracked(e.variantId))
      .map((e) => ({ variantId: e.variantId, serials: parseSerialList(e.text ?? "") }))
      .filter((l) => l.serials.length > 0);
    return lines.length > 0 ? { extensions: { telephonie: { lines } } } : {};
  };

  const handleSubmit = async () => {
    setError(null);
    if (!user || !currentStoreId) return;
    if (!supplierId) {
      setError(t("purchases.errors.supplierRequired"));
      return;
    }
    if (cart.length === 0) {
      setError(t("purchases.errors.itemRequired"));
      return;
    }

    setSaving(true);
    try {
      const paidValue = amountPaid === "" ? total : Number(amountPaid);
      const purchase = await approval.run((a) =>
        createPurchase(db, {
          invoiceReference: invoiceReference.trim() || undefined,
          userId: user.id,
          supplierId: Number(supplierId),
          items: cart.map((line) => ({
            variantId: line.variantId,
            ...baseLine(line),
            pack: line.pack && { name: line.pack.name, factor: line.pack.factor },
            lotNumber: line.lotNumber || undefined,
            expiryDate: line.expiryDate || undefined,
          })),
          paymentMethod,
          mobile: toMobileChannel(paymentMethod, mobileChannel),
          amountPaid: paidValue,
          dueDate: dueDate || undefined,
          storeId: currentStoreId,
          approval: a,
          // En deux temps, les numéros se saisissent à la réception.
          ...serialExtension(twoStep ? [] : cart.map((line) => ({ variantId: line.variantId, text: serialTexts[line.key] }))),
        }, user.permissions),
      );

      setLastPurchaseNumber(purchase.number);
      setInvoiceReference("");
      setLastPurchaseLines(cart);
      setSerialTexts({});
      setLabelsError(null);
      setCart([]);
      setSupplierId("");
      setAmountPaid("");
      setDueDate("");
      setPaymentMethod("cash");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("purchases.errors.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handlePrintLabels = async () => {
    setLabelsError(null);
    if (lastPurchaseLines.length === 0) return;

    setPrintingLabels(true);
    try {
      const labels = [];
      for (const line of lastPurchaseLines) {
        const product = products.find((p) => p.id === variants.find((v) => v.id === line.variantId)?.productId);
        if (!product) continue;
        const barcode = await ensureVariantBarcode(db, line.variantId);
        // Une étiquette par unité reçue par défaut — copies doit rester un
        // entier positif (quantité d'achat en `real`, potentiellement
        // fractionnaire pour un produit au poids).
        const variant = variants.find((v) => v.id === line.variantId)!;
        labels.push({
          name: variantDisplayName(variant, product.name),
          price: product.salePrice,
          barcode,
          copies: Math.max(1, Math.round(line.quantity)),
        });
      }
      const blob = buildLabelSheetPdf(labels);
      await saveGeneratedFile(blob, `etiquettes-${timestampForFilename()}.pdf`);
    } catch (err) {
      setLabelsError(err instanceof Error ? err.message : t("purchases.errors.labelsFailed"));
    } finally {
      setPrintingLabels(false);
    }
  };

  return (
    <main style={pageStyle}>
      <h1>{t("purchases.title")}</h1>

      {lastPurchaseNumber && (
        <div
          style={{
            ...cardStyle,
            borderLeft: "4px solid var(--color-success)",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <span>
            {t("purchases.registered")} <strong>{lastPurchaseNumber}</strong>
          </span>
          <button
            style={{
              ...primaryButtonStyle,
              background: "transparent",
              border: "1px solid var(--color-border)",
              color: "var(--color-text)",
            }}
            disabled={printingLabels || lastPurchaseLines.length === 0}
            onClick={handlePrintLabels}
          >
            {printingLabels ? t("purchases.printingLabels") : t("purchases.printLabels")}
          </button>
        </div>
      )}
      {labelsError && <p style={{ color: "var(--color-danger)" }}>{labelsError}</p>}

      <DeliveryNoteScanner
        products={products.map((p) => ({ id: p.id, name: p.name }))}
        onAdd={(lines) => {
          for (const line of lines) {
            const product = products.find((p) => p.id === line.productId);
            if (product) addToCart(product, line.quantity, line.unitCost ?? undefined);
          }
        }}
      />

      {lowStockEntries.length > 0 && (
        <div style={{ ...cardStyle, borderLeft: "4px solid #fbbf24", marginTop: 24 }}>
          <strong>{t("purchases.reorderHeading")}</strong>
          <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>
            {t("purchases.reorderHint", { days: REORDER_WINDOW_DAYS })}
          </p>
          {outlook.events.length > 0 && (
            <label style={{ display: "flex", alignItems: "flex-start", gap: 8, fontSize: 13.5 }}>
              <input type="checkbox" checked={useSeasons} onChange={(e) => setUseSeasons(e.target.checked)} style={{ marginTop: 3 }} />
              <span>
                <strong>{t("seasons.title", { factor: String(outlook.factor).replace(".", ",") })}</strong>{" — "}
                {outlook.events.map((e) => t("seasons.upcoming", { name: t(`seasons.events.${e.key}`), days: e.daysUntil })).join(" · ")}
                <span style={{ display: "block", color: "var(--color-text-muted)", fontSize: 12.5 }}>{t("seasons.hint")}</span>
              </span>
            </label>
          )}
          <div className="table-scroll">
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("purchases.product")}</th>
                  <th style={thStyle}>{t("purchases.currentStock")}</th>
                  <th style={thStyle}>{t("purchases.alertThreshold")}</th>
                  <th style={thStyle}>{t("purchases.suggestedQty")}</th>
                  <th style={thStyle}>{t("purchases.basedOn")}</th>
                  <th style={thStyle}></th>
                </tr>
              </thead>
              <tbody>
                {lowStockEntries.map((entry) => (
                  <tr key={entry.product.id}>
                    <td style={tdStyle}>{entry.product.name}</td>
                    <td style={tdStyle}>{entry.totalStock}</td>
                    <td style={tdStyle}>{entry.product.lowStockThreshold}</td>
                    <td style={tdStyle}>{suggestedReorderQuantity(entry)}</td>
                    <td style={tdStyle}>
                      {isPredictedSuggestion(entry)
                        ? t("purchases.basedOnVelocity", { days: REORDER_WINDOW_DAYS })
                        : t("purchases.basedOnThreshold")}
                    </td>
                    <td style={tdStyle}>
                      <button
                        style={{ ...primaryButtonStyle, padding: "4px 12px", fontSize: 13 }}
                        onClick={() => addToCart(entry.product, suggestedReorderQuantity(entry))}
                      >
                        {t("purchases.addToCart")}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="cart-layout-grid">
        <div style={cardStyle}>
          <label>
            {t("purchases.supplier")}
            <SearchableSelect
              value={supplierId}
              onChange={setSupplierId}
              options={suppliers.map((s) => ({ value: String(s.id), label: s.name }))}
              emptyLabel={t("purchases.chooseSupplier")}
              placeholder={t("purchases.searchSupplierPlaceholder")}
            />
          </label>
          <label>
            {t("purchases.addItem")}
            <SearchableSelect
              value=""
              onChange={(id) => {
                // « pack:<id> » : un conditionnement ; sinon un produit.
                const option = id.startsWith("pack:") ? packOptions.find((o) => `pack:${o.pack.id}` === id) : undefined;
                if (option) return addLine(option.pack.variantId, option.product.name, 1, option.product.purchasePrice * option.pack.factor, option.pack);
                const cell = id.startsWith("v:") ? variants.find((v) => `v:${v.id}` === id) : undefined;
                const cellProduct = cell && products.find((p) => p.id === cell.productId);
                if (cell && cellProduct) return addVariant(cell, cellProduct);
                const product = products.find((p) => p.id === Number(id));
                if (product) addToCart(product);
              }}
              options={[
                ...productOptions(products, variants),
                ...packOptions.map((o) => ({ value: `pack:${o.pack.id}`, label: o.label })),
              ]}
              emptyLabel={t("purchases.chooseProduct")}
              placeholder={t("purchases.searchProductPlaceholder")}
            />
          </label>
        </div>

        <div style={cardStyle}>
          <strong>{t("purchases.items")}</strong>
          {cart.length === 0 ? (
            <p style={{ color: "var(--color-text-muted)" }}>{t("purchases.emptyCart")}</p>
          ) : (
            <div className="table-scroll">
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>{t("purchases.item")}</th>
                    <th style={thStyle}>{t("purchases.quantity")}</th>
                    <th style={thStyle}>{t("purchases.unitCost")}</th>
                    <th style={thStyle}>{t("purchases.total")}</th>
                    {!twoStep && cart.some((l) => isExpiryTracked(l.variantId)) && (
                      <th style={thStyle}>{t("pharmacy.lotAndExpiry")}</th>
                    )}
                    <th style={thStyle}></th>
                  </tr>
                </thead>
                <tbody>
                  {cart.map((line) => (
                    <tr key={line.key}>
                      <td style={tdStyle}>
                        {line.productName}
                        {!twoStep && isSerialTracked(line.variantId) && (
                          <SerialTextInput
                            label={t("telephonie.serials.atReceipt")}
                            expected={baseLine(line).quantity}
                            value={serialTexts[line.key] ?? ""}
                            onChange={(text) => setSerialTexts((prev) => ({ ...prev, [line.key]: text }))}
                          />
                        )}
                        {line.pack && (
                          <div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                            {t("purchases.packDetail", { pack: line.pack.name, quantity: baseLine(line).quantity })}
                          </div>
                        )}
                      </td>
                      <td style={tdStyle}>
                        <input
                          type="number"
                          value={line.quantity}
                          onChange={(e) => updateQuantity(line.key, Number(e.target.value))}
                          style={{ ...inputStyle, width: 60, marginTop: 0 }}
                        />
                      </td>
                      <td style={tdStyle}>
                        <input
                          type="number" step="any"
                          value={line.unitCost}
                          onChange={(e) => updateUnitCost(line.key, Number(e.target.value))}
                          style={{ ...inputStyle, width: 80, marginTop: 0 }}
                        />
                        {alertPercent > 0 && priceIncreasePercent(priceRefs.get(line.variantId), baseLine(line).unitCost) > alertPercent && (
                          <div style={{ color: "var(--color-warning)", fontSize: 12, marginTop: 2 }}>
                            {t("purchasesControls.priceAlert", {
                              percent: Math.round(priceIncreasePercent(priceRefs.get(line.variantId), baseLine(line).unitCost) * 10) / 10,
                              previous: formatAmount((priceRefs.get(line.variantId) ?? 0) * (line.pack?.factor ?? 1)),
                            })}
                          </div>
                        )}
                      </td>
                      <td style={tdStyle}>{formatAmount(line.quantity * line.unitCost)}</td>
                      {!twoStep && cart.some((l) => isExpiryTracked(l.variantId)) && (
                        <td style={tdStyle}>
                          {isExpiryTracked(line.variantId) ? (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                              <input
                                style={{ ...inputStyle, width: 90, marginTop: 0 }}
                                placeholder={t("pharmacy.lotNumber")}
                                value={line.lotNumber ?? ""}
                                onChange={(e) => updateLot(line.key, { lotNumber: e.target.value })}
                              />
                              <input
                                style={{ ...inputStyle, width: 140, marginTop: 0 }}
                                type="date"
                                aria-label={t("pharmacy.expiryDate")}
                                value={line.expiryDate ?? ""}
                                onChange={(e) => updateLot(line.key, { expiryDate: e.target.value })}
                              />
                            </div>
                          ) : (
                            "—"
                          )}
                        </td>
                      )}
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

          <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 12, fontWeight: 700, fontSize: 18 }}>
            {t("purchases.totalLabel")} {formatAmount(total)}
          </div>

          <label>
            {t("purchasesControls.invoiceReference")}
            <input style={inputStyle} value={invoiceReference} onChange={(e) => setInvoiceReference(e.target.value)} />
          </label>

          <label>
            {t("purchases.paymentMethod")}
            <select
              style={inputStyle}
              value={paymentMethod}
              onChange={(e) => handlePaymentMethodChange(e.target.value as PurchasePaymentMethod)}
            >
              {PAYMENT_METHODS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
            <MobileAccountField method={paymentMethod} value={mobileChannel} onChange={setMobileChannel} />
          </label>

          <label>
            {t("purchases.amountPaid")}
            <input
              style={inputStyle}
              type="number" step="any"
              value={amountPaid}
              onChange={(e) => setAmountPaid(e.target.value)}
              placeholder={String(total)}
            />
          </label>

          {willCreateDebt && (
            <label>
              {t("purchases.debtDueDate")}
              <input
                style={inputStyle}
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
              />
            </label>
          )}

          {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

          <button style={primaryButtonStyle} onClick={handleSubmit} disabled={saving}>
            {saving ? t("purchases.saving") : t("purchases.submit")}
          </button>
        </div>
      </div>

      {receiveResult && <p style={{ color: "var(--color-text)", fontWeight: 600 }}>{receiveResult}</p>}
      {receiving && (
        <div style={cardStyle}>
          <strong>{t("purchasesControls.receiveTitle", { number: receiving.number })}</strong>
          <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("purchasesControls.receiveHint")}</p>
          {receiveItems.map((item) => {
            const variant = variants.find((v) => v.id === item.variantId);
            const product = variant ? products.find((pr) => pr.id === variant.productId) : undefined;
            // Unités de comptage : celles du produit, plus celle de la facture si elle a changé ou disparu depuis.
            const units: { name: string; factor: number }[] = purchaseUnits.filter((u) => u.variantId === item.variantId);
            if (item.packName && item.packFactor && !units.some((u) => u.factor === item.packFactor)) {
              units.push({ name: item.packName, factor: item.packFactor });
            }
            const name = variant && product ? variantDisplayName(variant, product.name) : "?";
            return (
              <label key={item.id}>
                {item.packName ? t("sales.packLineLabel", { product: name, pack: item.packName }) : name} — {t("purchasesControls.receivedQty")}
                <input
                  style={inputStyle}
                  type="number"
                  step="any"
                  min={0}
                  value={receivedInputs[item.id] ?? ""}
                  onChange={(e) => setReceivedInputs((prev) => ({ ...prev, [item.id]: e.target.value }))}
                />
                {units.length > 0 && (
                  <select
                    style={{ ...inputStyle, marginTop: 6 }}
                    aria-label={t("purchases.countedIn")}
                    value={receivedFactors[item.id] ?? 1}
                    onChange={(e) => setReceivedFactors((prev) => ({ ...prev, [item.id]: Number(e.target.value) }))}
                  >
                    <option value={1}>{t("purchases.countedByUnit")}</option>
                    {units.map((u) => (
                      <option key={`${u.name}-${u.factor}`} value={u.factor}>{t("purchases.countedByPack", { pack: u.name, factor: u.factor })}</option>
                    ))}
                  </select>
                )}
                {isSerialTracked(item.variantId) && (
                  <SerialTextInput
                    label={t("telephonie.serials.atReceipt")}
                    expected={toBaseQuantity(Number(receivedInputs[item.id] ?? ""), receivedFactors[item.id])}
                    value={receivedSerials[item.id] ?? ""}
                    onChange={(text) => setReceivedSerials((prev) => ({ ...prev, [item.id]: text }))}
                  />
                )}
                {isExpiryTracked(item.variantId) && (
                  <span style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 6 }}>
                    <input
                      style={{ ...inputStyle, flex: 1, minWidth: 120, marginTop: 0 }}
                      placeholder={t("pharmacy.lotNumber")}
                      value={receivedLots[item.id]?.lotNumber ?? ""}
                      onChange={(e) =>
                        setReceivedLots((prev) => ({ ...prev, [item.id]: { lotNumber: e.target.value, expiryDate: prev[item.id]?.expiryDate ?? "" } }))
                      }
                    />
                    <input
                      style={{ ...inputStyle, flex: 1, minWidth: 140, marginTop: 0 }}
                      type="date"
                      aria-label={t("pharmacy.expiryDate")}
                      value={receivedLots[item.id]?.expiryDate ?? ""}
                      onChange={(e) =>
                        setReceivedLots((prev) => ({ ...prev, [item.id]: { lotNumber: prev[item.id]?.lotNumber ?? "", expiryDate: e.target.value } }))
                      }
                    />
                  </span>
                )}
              </label>
            );
          })}
          {receiveError && <p style={{ color: "var(--color-danger)", fontSize: 13, margin: 0 }}>{receiveError}</p>}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              style={primaryButtonStyle}
              onClick={handleReceive}
              disabled={receiveSaving || receiveItems.some((i) => (receivedInputs[i.id] ?? "") === "")}
            >
              {t("purchasesControls.receiveSubmit")}
            </button>
            <button style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }} onClick={() => setReceiving(null)}>
              {t("approval.cancel")}
            </button>
          </div>
        </div>
      )}

      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("purchases.number")}</th>
              <th style={thStyle}>{t("purchases.date")}</th>
              <th style={thStyle}>{t("purchases.supplier")}</th>
              <th style={thStyle}>{t("purchases.total")}</th>
              <th style={thStyle}>{t("purchasesControls.status")}</th>
            </tr>
          </thead>
          <tbody>
            {purchases.map((p) => (
              <tr key={p.id}>
                <td style={tdStyle}>
                  {p.number}
                  {p.invoiceReference ? <div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>{p.invoiceReference}</div> : null}
                </td>
                <td style={tdStyle}>{formatDateTime(p.createdAt)}</td>
                <td style={tdStyle}>
                  {supplierName(p.supplierId)}
                  {packLines
                    .filter((line) => line.purchaseId === p.id)
                    .map((line) => {
                      const pack = packTrace(line, line.unitCost)!;
                      return (
                        <div key={line.id} style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                          {t("purchases.packHistoryLine", {
                            product: variantProductName(line.variantId),
                            count: pack.count,
                            pack: pack.name,
                            price: formatAmount(pack.price),
                          })}
                        </div>
                      );
                    })}
                </td>
                <td style={tdStyle}>{formatAmount(p.total)}</td>
                <td style={tdStyle}>
                  {p.status === "ordered" ? (
                    <button style={{ ...primaryButtonStyle, padding: "4px 12px" }} onClick={() => void startReceive(p)}>
                      {t("purchasesControls.receive")}
                    </button>
                  ) : (
                    t("purchasesControls.statusReceived")
                  )}
                </td>
              </tr>
            ))}
            {purchases.length === 0 && (
              <tr>
                <td style={tdStyle} colSpan={5}>
                  {t("purchases.none")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </main>
  );
}

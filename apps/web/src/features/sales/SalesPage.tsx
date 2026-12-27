import { useApproval } from "../approval/ApprovalProvider";
import { isGridProduct, variantDisplayName } from "../../lib/variantLabel";
import { VariantGridPicker } from "../habillement/VariantGridPicker";
import { getCurrency } from "@gestion-boutique/i18n";
import { formatAmount, formatMoney } from "../../lib/format";
import {
  createSale,
  ExpiredStockError,
  findEquivalents,
  matchesMolecule,
  prescriptionProblem,
  searchByMolecule,
  hasPermission,
  getActivePromotionsWithProducts,
  getQuantityOfferTerms,
  offerSaving,
  offerValue,
  getIngredientVariants,
  type CloseSessionResult,
  getSettings,
  listCustomers,
  listLocations,
  listProducts,
  listAllVariants,
  resolveScaleBarcode,
  cartLinePrice,
  getHardwarePricing,
  totalsByVariant,
  type Packaging,
  sellsPacks,
  type Wholesale,
  pointsToDiscount,
  roundMoney,
  saleTaxTotal,
  type ActivePromotionWithProducts,
  type MoleculeProduct,
  type PaymentMethod,
  findUnitInStock,
  getReceiptExtras,
  listOpenTradeIns,
  type Buyback,
  listSaleSerials,
  listSerialProfiles,
  getSaleInsurance,
  isRelayDevice,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { buildReceipt, buildReceiptPdf, type ReceiptData } from "@gestion-boutique/printer";
import { SerialPicker, type PickedSerial, type SerialLine } from "../telephonie/SerialPicker";
import { serialReceiptNotes } from "../telephonie/serialNotes";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getActivityModule } from "../../modules/registry";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import {
  amountStyle,
  cardStyle,
  inputStyle,
  pageStyle,
  primaryButtonStyle,
  tableStyle,
  tdStyle,
  thStyle,
} from "../../components/sharedStyles";
import { IconCamera } from "../../components/icons";
import { Stamp } from "../../components/Stamp";
import { TicketEdge } from "../../components/TicketEdge";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { saveGeneratedFile } from "../../lib/saveFile";
import { buildReceiptWhatsAppMessage, openWhatsApp } from "../../lib/whatsapp";
import { useAuth } from "../auth/useAuth";
import { PrinterPanel } from "../printer/PrinterPanel";
import { usePrinter } from "../printer/usePrinter";
import { BarcodeCameraScanner, isCameraScanSupported } from "./BarcodeCameraScanner";
import { getScaleMode } from "../supermarche/scaleMode";
import { CloseCashSessionPanel } from "./CloseCashSessionPanel";
import { OpenCashSessionScreen } from "./OpenCashSessionScreen";
import { SimpleCashScreen } from "./SimpleCashScreen";
import { EMPTY_INSURANCE, InsuranceSaleFields, useInsurance } from "../pharmacie/InsuranceSaleFields";
import { insuranceReceiptNotes } from "../pharmacie/insuranceReceipt";
import { MoleculeList } from "../pharmacie/MoleculeList";
import { EMPTY_PRESCRIPTION, PrescriptionFields } from "../pharmacie/PrescriptionFields";
import { useBarcodeScanner } from "./useBarcodeScanner";
import { useCashSession } from "./useCashSession";

type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;
type Customer = typeof schema.customers.$inferSelect;

interface CartLine {
  /** Identifie la ligne : la variante, plus le conditionnement pour une ligne « carton » (quincaillerie). */
  key: string;
  /** Ligne vendue par conditionnement (carton, pack) ; `quantity` reste en unité de base. */
  pack?: { id: number; name: string; factor: number };
  variantId: number;
  productId: number;
  productName: string;
  unitPrice: number;
  quantity: number;
  taxRate: number;
}

// Utilisé pour le nom du fichier PDF enregistré — inclut la date ET l'heure
// pour distinguer plusieurs reçus générés le même jour.
function timestampForFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

// Deux lettres pour la tuile produit (majuscule + minuscule : "Riz" -> "Ri").
function productMonogram(name: string): string {
  const letters = name.trim().replace(/[^\p{L}\p{N}]/gu, "");
  if (!letters) return "?";
  return letters[0]!.toUpperCase() + (letters[1]?.toLowerCase() ?? "");
}

type SalesMode = "pos" | "form" | "simple";
const SALES_MODE_KEY = "waribox-sales-mode";

// Mode choisi sur cet appareil (préférence locale, comme la langue ou le thème) ; la caisse normale par défaut.
function loadSalesMode(): SalesMode {
  try {
    const stored = localStorage.getItem(SALES_MODE_KEY);
    return stored === "form" || stored === "simple" ? stored : "pos";
  } catch {
    return "pos";
  }
}

export function SalesPage() {
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const { t } = useTranslation();
  const approval = useApproval();
  const canSellOnCredit = hasPermission(user?.permissions ?? {}, "sell_on_credit");
  const { session, open, close } = useCashSession(currentStoreId);
  const printer = usePrinter();

  const paymentMethods: { value: PaymentMethod; label: string }[] = [
    { value: "cash", label: t("sales.paymentMethods.cash") },
    { value: "card", label: t("sales.paymentMethods.card") },
    { value: "mobile_money", label: t("sales.paymentMethods.mobile_money") },
    ...(canSellOnCredit ? [{ value: "credit" as const, label: t("sales.paymentMethods.credit") }] : []),
  ];

  // Un employé « assisté » est verrouillé sur la caisse simplifiée (réglage du patron dans Utilisateurs) ; les
  // autres choisissent, et l'appareil se souvient de leur choix.
  const lockedSimple = !!user?.simpleCashOnly;
  const [chosenMode, setChosenMode] = useState<SalesMode>(loadSalesMode);
  const mode: SalesMode = lockedSimple ? "simple" : chosenMode;
  const setMode = (next: SalesMode) => {
    setChosenMode(next);
    try {
      localStorage.setItem(SALES_MODE_KEY, next);
    } catch {
      // stockage indisponible : le choix ne survit simplement pas au rechargement
    }
  };
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [surfaceLocationId, setSurfaceLocationId] = useState<number | null>(null);
  const [loyaltyRatio, setLoyaltyRatio] = useState(0);
  const [businessSettings, setBusinessSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(
    null,
  );
  const [activePromotions, setActivePromotions] = useState<ActivePromotionWithProducts[]>([]);
  // Cases à cocher : une promotion "en cours" ne s'applique que si elle est
  // cochée — cochées par défaut à chaque rafraîchissement (une promo active
  // s'applique "par défaut", le caissier peut décocher au cas par cas), mais
  // jamais appliquée silencieusement sans passer par cette case.
  const [checkedPromotionIds, setCheckedPromotionIds] = useState<Set<number>>(new Set());

  // Offres par quantité en cours (supermarché : « 3 pour 2 »), par variante.
  const [quantityOffers, setQuantityOffers] = useState<Awaited<ReturnType<typeof getQuantityOfferTerms>>>(new Map());

  const [search, setSearch] = useState("");
  const [rawCart, setCart] = useState<CartLine[]>([]);
  // Matières premières des fiches et recettes : sans prix de vente, elles ne sont pas proposées à la vente.
  const [ingredientIds, setIngredientIds] = useState<Set<number>>(new Set());
  // Conditionnements et prix de gros (vide pour les activités qui n'en ont pas).
  const [hardware, setHardware] = useState<{ packagings: Packaging[]; wholesale: Wholesale[] }>({ packagings: [], wholesale: [] });
  const [customerId, setCustomerId] = useState<string>("");
  const [newCustomerName, setNewCustomerName] = useState("");
  const [redeemPointsInput, setRedeemPointsInput] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("cash");
  const [amountPaid, setAmountPaid] = useState<string>("");
  const [tradeIns, setTradeIns] = useState<Buyback[]>([]);
  const [tradeInId, setTradeInId] = useState("");
  const [cashReceived, setCashReceived] = useState<string>("");
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  // Pack Pharmacie : ordonnance (si le panier contient un produit sur ordonnance)
  // et équivalents proposés pour un produit du panier.
  const [prescription, setPrescription] = useState(EMPTY_PRESCRIPTION);
  // Quantité totale prescrite, par variante (saisie libre, facultative).
  const [prescribedQuantities, setPrescribedQuantities] = useState<Record<number, string>>({});
  const [insurance, setInsurance] = useState(EMPTY_INSURANCE);
  // Téléphonie : produits suivis à l'IMEI (vide pour les autres activités) et numéros choisis pour le panier.
  const [trackedProducts, setTrackedProducts] = useState<Set<number>>(new Set());
  const [pickedSerials, setPickedSerials] = useState<PickedSerial[]>([]);
  // Saisie du panneau de l'activité (voir modules/salePanel.ts), jointe à la vente sous l'identifiant du module.
  const [panelData, setPanelData] = useState<unknown>(undefined);
  // Ce que le panneau règle déjà (avoir d'habillement) : retiré de ce que le client doit encore.
  const [panelCovered, setPanelCovered] = useState(0);
  // Copie à jour pour la lecture de code-barres (deux lectures peuvent précéder le rendu suivant).
  const pickedRef = useRef<PickedSerial[]>([]);
  pickedRef.current = pickedSerials;
  const [equivalents, setEquivalents] = useState<{ sourceName: string; items: MoleculeProduct[] } | null>(null);
  const [moleculeMatches, setMoleculeMatches] = useState<MoleculeProduct[]>([]);
  const [checkingOut, setCheckingOut] = useState(false);
  const [lastSaleNumber, setLastSaleNumber] = useState<string | null>(null);
  const [lastReceipt, setLastReceipt] = useState<ReceiptData | null>(null);
  const [receiptPhone, setReceiptPhone] = useState("");
  const [printError, setPrintError] = useState<string | null>(null);
  const [showCloseSession, setShowCloseSession] = useState(false);
  // Résultat de la dernière clôture (montré sur l'écran d'ouverture qui suit).
  const [closeResult, setCloseResult] = useState<CloseSessionResult | null>(null);
  const [showPrinterPanel, setShowPrinterPanel] = useState(false);

  const refresh = useCallback(async () => {
    const [productsRows, variantsRows, customersRows, locations, settings] = await Promise.all([
      listProducts(db),
      listAllVariants(db),
      listCustomers(db),
      listLocations(db, currentStoreId ?? undefined),
      getSettings(db),
    ]);
    setProducts(productsRows);
    setVariants(variantsRows);
    setIngredientIds(await getIngredientVariants(db));
    setCustomers(customersRows);
    setLoyaltyRatio(settings.loyaltyPointsRatio);
    setBusinessSettings(settings);
    setHardware(sellsPacks(settings.sectorType) ? await getHardwarePricing(db) : { packagings: [], wholesale: [] });
    setQuantityOffers(await getQuantityOfferTerms(db, variantsRows.map((v) => v.id)));
    setTrackedProducts(
      new Set(settings.sectorType === "telephonie" ? (await listSerialProfiles(db)).filter((p) => p.trackSerial).map((p) => p.productId) : []),
    );
    if (settings.enablePromotions) {
      const promos = await getActivePromotionsWithProducts(db);
      setActivePromotions(promos);
      setCheckedPromotionIds(new Set(promos.map((p) => p.id)));
    } else {
      setActivePromotions([]);
      setCheckedPromotionIds(new Set());
    }
    const surface = locations.find((l) => l.type === "surface_vente" || l.type.startsWith("surface_vente#"));
    setSurfaceLocationId(surface?.id ?? null);
  }, [db, currentStoreId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const packLabel = (variant: Variant, product: Product, pack: Packaging) =>
    t("sales.packLineLabel", { product: variantDisplayName(variant, product.name), pack: pack.name });

  // Une matière première sans prix de vente n'est pas proposée à la vente (grille, liste, caisse simplifiée).
  const isSellable = (variant: Variant, price: number) => price > 0 || !ingredientIds.has(variant.id);

  // Une tuile par produit (sa variante de base) + une par présentation détaillée.
  const saleTiles = useMemo(() => {
    const term = search.trim().toLowerCase();
    const tiles: { key: string; product: Product; variant: Variant; pack?: Packaging; grid?: boolean; label: string; price: number }[] = [];
    for (const product of products) {
      const productVariants = variants.filter((v) => v.productId === product.id);
      const base = productVariants.find((v) => v.parentVariantId == null);
      // Article en tailles / couleurs : une seule tuile, qui ouvre le choix de la case.
      const grid = isGridProduct(variants, product.id);
      if (base) tiles.push({ key: `v${base.id}`, product, variant: base, grid, label: product.name, price: grid ? product.salePrice : (base.priceOverride ?? product.salePrice) });
      for (const v of productVariants.filter((x) => x.parentVariantId != null)) {
        tiles.push({ key: `v${v.id}`, product, variant: v, label: variantDisplayName(v, product.name), price: v.priceOverride ?? product.salePrice });
      }
    }
    for (const pack of hardware.packagings) {
      const variant = variants.find((v) => v.id === pack.variantId);
      const product = variant && products.find((p) => p.id === variant.productId);
      if (variant && product) tiles.push({ key: `v${variant.id}p${pack.id}`, product, variant, pack, label: packLabel(variant, product, pack), price: pack.price });
    }
    const sellable = tiles.filter((tile) => isSellable(tile.variant, tile.price));
    return term ? sellable.filter((tile) => tile.label.toLowerCase().includes(term) || matchesMolecule(tile.product.dci, term)) : sellable;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [products, variants, search, hardware, ingredientIds]);

  // TVA désactivée globalement -> toujours 0, quel que soit le taux
  // configuré sur le produit. Sinon, taux du produit ou, à défaut, taux par
  // défaut de l'entreprise.
  const resolveTaxRate = (product: Product) =>
    businessSettings?.taxEnabled ? (product.taxRate ?? businessSettings.defaultTaxRate ?? 0) : 0;

  const addVariantToCart = (variant: Variant, product: Product, quantity = 1, pack?: Packaging) => {
    const key = pack ? `${variant.id}:${pack.id}` : String(variant.id);
    const added = pack ? quantity * pack.factor : quantity;
    setCart((prev) => {
      const existing = prev.find((line) => line.key === key);
      if (existing) {
        return prev.map((line) =>
          line.key === key ? { ...line, quantity: Math.round((line.quantity + added) * 1000) / 1000 } : line,
        );
      }
      return [
        ...prev,
        {
          key,
          pack: pack && { id: pack.id, name: pack.name, factor: pack.factor },
          variantId: variant.id,
          productId: product.id,
          productName: pack ? packLabel(variant, product, pack) : variantDisplayName(variant, product.name),
          unitPrice: pack ? pack.price / pack.factor : (variant.priceOverride ?? product.salePrice),
          quantity: added,
          taxRate: resolveTaxRate(product),
        },
      ];
    });
  };

  // Prix de gros : dépend de la quantité totale du produit dans le panier et du client choisi (un professionnel l'a
  // sans minimum), donc recalculé à chaque changement.
  const professionals = businessSettings?.sectorType === "quincaillerie" ? customers.filter((c) => c.isProfessional) : [];
  const professionalSelected = professionals.some((c) => c.id === Number(customerId));
  const cartTotals = totalsByVariant(rawCart);
  const pricedCart = rawCart.map((line) => ({
    ...line,
    ...cartLinePrice(hardware, { ...line, packagingId: line.pack?.id, retailPrice: line.unitPrice }, cartTotals.get(line.variantId)!, professionalSelected),
  }));
  /** Quantité telle que le caissier la compte (cartons pour une ligne « carton »). */
  const shownQuantity = (line: CartLine) => Math.round((line.quantity / (line.pack?.factor ?? 1)) * 1000) / 1000;
  const lineStep = (line: CartLine) => line.pack?.factor ?? 1;
  // Saisie directe de la quantité : 2,5 kg de riz, 1,5 litre d'huile, 2,5 m ou 150 vis sans cliquer 150 fois.
  const typedQuantity = ["quincaillerie", "boucherie", "volaille", "materiaux", "boutique", "supermarche", "grossiste"].includes(businessSettings?.sectorType ?? "");
  // Au détail, un article compté à l'unité (et un carton) ne se vend pas en fraction.
  const wholeOnly = (line: CartLine) =>
    (businessSettings?.sectorType === "boutique" || businessSettings?.sectorType === "supermarche") &&
    (line.pack != null || products.find((p) => p.id === line.productId)?.unit === "unite");

  const [gridProduct, setGridProduct] = useState<Product | null>(null);
  const pickTile = (tile: (typeof saleTiles)[number]) =>
    tile.grid ? setGridProduct(tile.product) : addVariantToCart(tile.variant, tile.product, 1, tile.pack);
  const inCartOf = (tile: (typeof saleTiles)[number]) =>
    cart
      .filter((line) => (tile.grid ? line.productId === tile.product.id : line.variantId === tile.variant.id && line.pack?.id === tile.pack?.id))
      .reduce((sum, line) => sum + shownQuantity(line), 0);

  const addToCart = (product: Product) => {
    if (isGridProduct(variants, product.id)) return setGridProduct(product);
    const variant = variants.find((v) => v.productId === product.id && v.parentVariantId == null);
    if (!variant) return;
    addVariantToCart(variant, product);
  };

  const handleBarcodeScan = useCallback(
    (code: string) => {
      const variant = variants.find((v) => v.barcode === code);
      if (!variant && businessSettings?.sectorType === "telephonie") {
        // Lecture de l'IMEI sur la boîte : le produit entre au panier et son numéro est déjà coché.
        void findUnitInStock(db, code).then((unit) => {
          const sold = unit && variants.find((v) => v.id === unit.variantId);
          const soldProduct = sold && products.find((p) => p.id === sold.productId);
          if (!unit || !sold || !soldProduct) {
            setCheckoutError(t("sales.noProductForBarcode", { code }));
            return;
          }
          setCheckoutError(null);
          if (pickedRef.current.some((s) => s.serial === unit.serial)) return;
          pickedRef.current = [...pickedRef.current, { variantId: sold.id, serial: unit.serial }];
          setPickedSerials(pickedRef.current);
          addVariantToCart(sold, soldProduct);
        });
        return;
      }
      if (!variant) {
        const pack = hardware.packagings.find((p) => p.barcode === code);
        const packVariant = pack && variants.find((v) => v.id === pack.variantId);
        const packProduct = packVariant && products.find((p) => p.id === packVariant.productId);
        if (pack && packVariant && packProduct) {
          setCheckoutError(null);
          addVariantToCart(packVariant, packProduct, 1, pack);
          return;
        }
        // Supermarché et boucherie : étiquette de balance (code 13 chiffres « 2 PLU poids/montant ») → produit + quantité pesée.
        if (businessSettings?.sectorType === "supermarche" || businessSettings?.sectorType === "boucherie") {
          void resolveScaleBarcode(db, code, getScaleMode()).then((line) => {
            const scaled = line && variants.find((v) => v.id === line.variantId);
            const scaledProduct = scaled && products.find((p) => p.id === scaled.productId);
            if (!line || !scaled || !scaledProduct) {
              setCheckoutError(t("sales.noProductForBarcode", { code }));
              return;
            }
            setCheckoutError(null);
            addVariantToCart(scaled, scaledProduct, line.quantity);
          });
          return;
        }
        setCheckoutError(t("sales.noProductForBarcode", { code }));
        return;
      }
      const product = products.find((p) => p.id === variant.productId);
      if (!product) return;
      setCheckoutError(null);
      addVariantToCart(variant, product);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [variants, products, t, businessSettings?.sectorType, db, hardware],
  );

  useBarcodeScanner({ onScan: handleBarcodeScan, enabled: !!session });

  const [showCameraScanner, setShowCameraScanner] = useState(false);

  const updateQuantity = (key: string, quantity: number) => {
    setCart((prev) =>
      quantity <= 0
        ? prev.filter((line) => line.key !== key)
        : prev.map((line) => (line.key === key ? { ...line, quantity: Math.round(quantity * 1000) / 1000 } : line)),
    );
  };

  const removeLine = (key: string) => {
    setCart((prev) => prev.filter((line) => line.key !== key));
  };

  const handlePaymentMethodChange = (method: PaymentMethod) => {
    setPaymentMethod(method);
    // Le crédit sous-entend "rien payé pour l'instant" — sans ça, le champ
    // montant payé reste vide = total, et la vente serait enregistrée comme
    // intégralement payée malgré le mode "Crédit" sélectionné.
    setAmountPaid(method === "credit" ? "0" : "");
    setCashReceived("");
  };

  const togglePromotion = (promotionId: number) => {
    setCheckedPromotionIds((prev) => {
      const next = new Set(prev);
      if (next.has(promotionId)) next.delete(promotionId);
      else next.add(promotionId);
      return next;
    });
  };

  // Seules les promotions cochées comptent — une promotion "en cours" mais
  // décochée par le caissier ne s'applique pas, quel que soit son statut en
  // base (voir la case à cocher affichée à côté du panier).
  const checkedProductPromos = activePromotions.filter(
    (p) => p.scope === "product" && checkedPromotionIds.has(p.id),
  );
  const checkedInvoicePromos = activePromotions.filter(
    (p) => p.scope === "invoice" && checkedPromotionIds.has(p.id),
  );
  // Si plusieurs promotions cochées visent le même produit, on retient la
  // plus avantageuse plutôt que de les cumuler (même convention que
  // PromotionsService.getActiveProductDiscounts).
  function lineDiscount(productId: number): { percent: number; name?: string } {
    let best = { percent: 0, name: undefined as string | undefined };
    for (const promo of checkedProductPromos) {
      if (promo.productIds.includes(productId) && promo.discountPercent > best.percent) {
        best = { percent: promo.discountPercent, name: promo.name };
      }
    }
    return best;
  }
  const checkedInvoicePromo =
    checkedInvoicePromos.length > 0
      ? checkedInvoicePromos.reduce((best, p) => (p.discountPercent > best.discountPercent ? p : best))
      : null;

  // Remise de chaque ligne : la promotion cochée, ou l'offre par quantité si elle fait moins cher (jamais les deux ;
  // l'offre part du prix catalogue, pas du prix de gros).
  const cart = pricedCart.map((line) => {
    const promo = lineDiscount(line.productId);
    const offer = line.pack ? undefined : quantityOffers.get(line.variantId);
    const promoCut = line.quantity * line.unitPrice * (promo.percent / 100);
    if (offer && offerValue(line.quantity, offer.unitPrice, offer) < line.quantity * line.unitPrice - promoCut - 0.005) {
      return { ...line, unitPrice: offer.unitPrice, wholesale: false, cut: offerSaving(line.quantity, offer.unitPrice, offer), promo: { percent: 0, name: undefined }, offer };
    }
    return { ...line, cut: promoCut, promo, offer: undefined };
  });
  const offerLabel = (offer: { quantity: number; price: number }) => t("sales.offerApplied", { quantity: offer.quantity, price: formatMoney(offer.price) });

  // Prix TTC : le sous-total est déjà le montant payé par le client, la TVA
  // n'est qu'extraite pour l'affichage (voir SalesService.computeTaxAmount),
  // jamais ajoutée au total.
  const subtotal = cart.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  // Remise promo "produit" : appliquée ligne par ligne, en pourcentage
  // (jamais un montant fixe stocké dans le panier) pour rester correcte si la
  // quantité change après l'ajout au panier.
  const productPromoDiscount = cart.reduce((sum, line) => sum + line.cut, 0);
  const itemsTotal = subtotal - productPromoDiscount;
  // Remise promo "facture" : un pourcentage du total après remises produit,
  // jamais cumulée avec elles sur la même base (éviterait une remise > 100%
  // en cas de superposition de promotions).
  const invoicePromoDiscount = checkedInvoicePromo ? itemsTotal * (checkedInvoicePromo.discountPercent / 100) : 0;
  const totalBeforeRedemption = itemsTotal - invoicePromoDiscount;

  const selectedCustomer = customers.find((c) => c.id === Number(customerId));
  const maxRedeemablePoints =
    selectedCustomer && loyaltyRatio > 0
      ? Math.min(selectedCustomer.loyaltyPoints, totalBeforeRedemption * loyaltyRatio)
      : 0;
  const redeemPointsValue = Math.min(Number(redeemPointsInput) || 0, maxRedeemablePoints);
  const redemptionDiscount = pointsToDiscount(redeemPointsValue, loyaltyRatio);
  const total = Math.max(0, totalBeforeRedemption - redemptionDiscount);
  // Même calcul que SalesService.createSale (lignes après remise produit, puis remise sur la facture et points) :
  // la TVA affichée et imprimée est celle qui sera enregistrée.
  const taxTotal = saleTaxTotal(
    cart.map((line) => ({
      total: roundMoney(line.quantity * line.unitPrice - line.cut),
      taxRate: line.taxRate,
    })),
    roundMoney(invoicePromoDiscount + redemptionDiscount),
  );

  // Tiers payant (pharmacie, appareil principal, hors caisse simplifiée) : le patient ne doit que sa part.
  const insuranceEnabled = businessSettings?.sectorType === "pharmacie" && !isRelayDevice() && mode !== "simple";
  const insuranceLines = cart.map((line) => ({ variantId: line.variantId, total: roundMoney(line.quantity * line.unitPrice - line.cut) }));
  const cover = useInsurance(insuranceEnabled, insurance, insuranceLines, invoicePromoDiscount + redemptionDiscount);
  // Téléphonie : une reprise enregistrée est déduite de ce que le client paie (appareil principal, hors caisse simplifiée).
  const tradeInEnabled = businessSettings?.sectorType === "telephonie" && !isRelayDevice() && mode !== "simple";
  useEffect(() => {
    if (!tradeInEnabled || currentStoreId == null) {
      setTradeIns([]);
      return;
    }
    let stale = false;
    void listOpenTradeIns(db, currentStoreId).then((rows) => {
      if (!stale) setTradeIns(rows);
    });
    return () => {
      stale = true;
    };
  }, [db, tradeInEnabled, currentStoreId, lastSaleNumber]);
  const tradeIn = tradeInEnabled && cart.length > 0 ? tradeIns.find((x) => String(x.id) === tradeInId) : undefined;
  const prepaidByPanel = cart.length > 0 ? Math.min(panelCovered, total) : 0;
  const dueBeforeTradeIn = cover.active ? Math.max(0, roundMoney(total - cover.share)) : prepaidByPanel > 0 ? roundMoney(total - prepaidByPanel) : total;
  const amountDue = tradeIn ? Math.max(0, roundMoney(dueBeforeTradeIn - tradeIn.price)) : dueBeforeTradeIn;

  const paidValuePreview = amountPaid === "" ? amountDue : Number(amountPaid);
  const needsCustomerIdentification = paymentMethod === "credit" || paidValuePreview < amountDue;

  // Aide-mémoire purement local pour le caissier — jamais envoyé à createSale
  // ni stocké : "Montant payé" reste la seule valeur qui pilote le
  // crédit/partiel.
  const changeDue = Math.max(0, (Number(cashReceived) || 0) - amountDue);

  const cartNeedsPrescription = cart.some((l) => products.find((p) => p.id === l.productId)?.requiresPrescription);

  const prescribedLines = cart.flatMap((line, index) =>
    products.find((p) => p.id === line.productId)?.requiresPrescription && cart.findIndex((l) => l.variantId === line.variantId) === index
      ? [{ variantId: line.variantId, productId: line.productId, name: line.productName }]
      : [],
  );

  const showEquivalents = async (productId: number) => {
    const source = products.find((p) => p.id === productId);
    if (!source || !surfaceLocationId) return;
    setEquivalents({ sourceName: source.name, items: await findEquivalents(db, productId, surfaceLocationId, currentStoreId ?? undefined) });
  };

  // Pharmacie : la recherche d'une molécule liste les produits correspondants avec leur stock.
  const isPharmacy = businessSettings?.sectorType === "pharmacie";
  useEffect(() => {
    let stale = false;
    if (!isPharmacy || !surfaceLocationId) {
      setMoleculeMatches([]);
      return;
    }
    void searchByMolecule(db, search, surfaceLocationId, currentStoreId ?? undefined).then((found) => {
      if (!stale) setMoleculeMatches(found);
    });
    return () => {
      stale = true;
    };
  }, [db, search, isPharmacy, surfaceLocationId, currentStoreId, products]);

  const addOffer = (product: Product, variantId: number) => {
    const variant = variants.find((v) => v.id === variantId);
    if (variant) addVariantToCart(variant, product);
  };

  // Garde de ré-entrée : l'état « en cours » ne se met à jour qu'au prochain rendu,
  // alors que deux activations rapprochées (scanner, clavier, tactile) peuvent
  // arriver avant — chacune encaissait alors le même panier.
  const checkingOutRef = useRef(false);

  // Numéros à choisir : une entrée par variante suivie du panier. Un numéro dont la ligne a disparu est oublié.
  const serialLines: SerialLine[] = [];
  for (const line of cart) {
    if (!trackedProducts.has(line.productId)) continue;
    const existing = serialLines.find((l) => l.variantId === line.variantId);
    if (existing) existing.quantity += line.quantity;
    else serialLines.push({ variantId: line.variantId, name: line.productName, quantity: line.quantity });
  }
  const serialsToSell = pickedSerials.filter((s) => serialLines.some((l) => l.variantId === s.variantId));
  const serialPicker = serialLines.length > 0 && (
    <SerialPicker lines={serialLines} selected={serialsToSell} onChange={setPickedSerials} />
  );
  const activity = getActivityModule(businessSettings?.sectorType);
  const salePanel = (withPicker: boolean) =>
    activity?.SalePanel && currentStoreId != null && cart.length > 0 ? (
      <Suspense fallback={null}>
        <activity.SalePanel
          storeId={currentStoreId}
          paymentMethod={paymentMethod}
          lines={cart.map((l) => ({ variantId: l.variantId, quantity: l.quantity }))}
          clientPicker={withPicker ? { options: customers.map((c) => ({ value: String(c.id), label: c.fullName })), value: customerId, onChange: setCustomerId } : undefined}
          onChange={setPanelData}
          onCovered={setPanelCovered}
        />
      </Suspense>
    ) : null;

  const handleCheckout = async () => {
    if (checkingOutRef.current) return;
    setCheckoutError(null);
    if (!user || !surfaceLocationId || !currentStoreId) return;
    if (cart.length === 0) {
      setCheckoutError(t("sales.emptyCartError"));
      return;
    }
    const problem = cartNeedsPrescription ? prescriptionProblem(prescription) : null;
    if (problem) {
      setCheckoutError(t(problem === "date" ? "pharmacy.prescriptionDateHint" : "pharmacy.prescriptionRequiredHint"));
      return;
    }

    const patientName = insurance.patientName.trim() || (cartNeedsPrescription ? prescription.patientName.trim() : "");
    if (cover.active && (!insurance.memberNumber.trim() || !patientName)) {
      setCheckoutError(t("pharmacy.insurance.sale.missing"));
      return;
    }

    checkingOutRef.current = true;
    setCheckingOut(true);
    try {
      const paidValue = amountPaid === "" ? amountDue : Number(amountPaid);
      const extensions = {
        ...(serialsToSell.length > 0 ? { telephonie: { serials: serialsToSell.map((s) => s.serial) } } : {}),
        ...(cover.active
          ? { pharmacie: { insurerId: Number(insurance.insurerId), memberNumber: insurance.memberNumber, patientName, rate: cover.rate } }
          : {}),
        ...(activity?.SalePanel && panelData !== undefined ? { [activity.id]: panelData } : {}),
        ...(tradeIn ? { "telephonie-tradein": { buybackId: tradeIn.id } } : {}),
      };

      const submitSale = (expiredOverride: boolean) => approval.run((a) => createSale(db, {
        approval: a,
        expiredOverride: expiredOverride || undefined,
        ...(cartNeedsPrescription
          ? {
              prescriptionRef: prescription.reference,
              prescriber: prescription.prescriber,
              patientName: prescription.patientName,
              prescriptionDate: prescription.prescriptionDate,
            }
          : {}),
        userId: user.id,
        customerId: customerId ? Number(customerId) : null,
        newCustomerName: customerId ? undefined : newCustomerName,
        saleMode: mode === "simple" ? "pos" : mode,
        items: cart.map((line) => ({
          variantId: line.variantId,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          taxRate: line.taxRate,
          discount: line.cut > 0 ? line.cut : undefined,
          pack: line.pack && { name: line.pack.name, factor: line.pack.factor },
          prescribedQuantity: prescribedLines.some((l) => l.variantId === line.variantId)
            ? Number(prescribedQuantities[line.variantId] ?? "") || undefined
            : undefined,
        })),
        discount: invoicePromoDiscount > 0 ? invoicePromoDiscount : undefined,
        redeemPoints: redeemPointsValue || undefined,
        paymentMethod,
        amountPaid: paidValue,
        surfaceLocationId,
        storeId: currentStoreId,
        ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
      }, user.permissions));

      // Un lot périmé ne se vend pas : si la vente en a besoin, on propose la
      // dérogation d'un responsable (PIN) plutôt qu'un simple refus.
      let sale: Awaited<ReturnType<typeof submitSale>>;
      try {
        sale = await submitSale(false);
      } catch (err) {
        if (err instanceof ExpiredStockError && window.confirm(t("pharmacy.sellExpiredConfirm", { expired: err.expired, available: err.available }))) {
          sale = await submitSale(true);
        } else {
          throw err;
        }
      }

      const customerName =
        customers.find((c) => c.id === Number(customerId))?.fullName || newCustomerName.trim() || undefined;

      const serialNotes = serialsToSell.length > 0 ? serialReceiptNotes(t, await listSaleSerials(db, sale.id)) : [];
      const covered = cover.active ? await getSaleInsurance(db, sale.id) : null;

      // Mentions des modules (consigne…), relues dans la base comme à la réimpression.
      const extraNotes = (await getReceiptExtras(db, sale.id)).notes;
      const notes = [...serialNotes, ...(covered ? insuranceReceiptNotes(t, covered, sale.total) : []), ...extraNotes];

      setLastSaleNumber(sale.number);
      setPanelData(undefined);
      setPanelCovered(0);
      setLastReceipt({
        notes: notes.length > 0 ? notes : undefined,
        businessName: businessSettings?.businessName ?? undefined,
        businessAddress: businessSettings?.address ?? undefined,
        businessPhone: businessSettings?.phone ?? undefined,
        businessEmail: businessSettings?.email ?? undefined,
        logoDataUrl: businessSettings?.logoDataUrl ?? undefined,
        columns: businessSettings?.receiptColumns,
        saleNumber: sale.number,
        date: new Date().toLocaleString("fr-FR"),
        cashierName: user.fullName,
        customerName,
        // "pending" plutôt qu'une relecture de `sale.fneStatus` (qui reste
        // encore `null` à cet instant — la ligne n'est marquée "pending" par
        // `enqueueFneCertification` qu'APRÈS le retour de `createSale`, voir
        // CLAUDE.md) : on sait déjà ici, de façon fiable, si la FNE va
        // s'appliquer à cette vente.
        fneStatus: businessSettings?.fneEnabled ? "pending" : undefined,
        prescriptionRef: cartNeedsPrescription ? prescription.reference.trim() || undefined : undefined,
        lines: cart.map((line) => ({
          label: line.productName,
          // Un carton s'imprime « 1 × prix du carton », pas en unités de base.
          quantity: shownQuantity(line),
          unitPrice: line.pack ? line.unitPrice * line.pack.factor : line.unitPrice,
          total: line.quantity * line.unitPrice,
        })),
        subtotal,
        discount: productPromoDiscount + invoicePromoDiscount + redemptionDiscount,
        tax: taxTotal,
        total,
        paymentMethod,
        amountPaid: roundMoney(paidValue + prepaidByPanel),
      });
      setReceiptPhone(customers.find((c) => c.id === Number(customerId))?.phone ?? "");
      setPrintError(null);
      setCart([]);
      setPickedSerials([]);
      setPrescription(EMPTY_PRESCRIPTION);
      setPrescribedQuantities({});
      setInsurance(EMPTY_INSURANCE);
      setEquivalents(null);
      setCustomerId("");
      setNewCustomerName("");
      setRedeemPointsInput("");
      setAmountPaid("");
      setTradeInId("");
      setPaymentMethod("cash");
      setCashReceived("");
      await refresh();
    } catch (err) {
      setCheckoutError(err instanceof Error ? err.message : t("sales.saleError"));
    } finally {
      setCheckingOut(false);
      checkingOutRef.current = false;
    }
  };

  // La caisse simplifiée n'a ni saisie de client ni points de fidélité : ce qui aurait été saisi dans la caisse normale
  // juste avant ne doit pas s'appliquer sans que l'employé le voie. Seule exception : un client professionnel, que la
  // caisse simplifiée montre et permet de retirer.
  useEffect(() => {
    if (mode !== "simple") return;
    if (!professionalSelected) setCustomerId("");
    setNewCustomerName("");
    setRedeemPointsInput("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  if (session === undefined) {
    return <div style={{ padding: 24 }}>{t("sales.loading")}</div>;
  }

  if (!session) {
    return (
      <>
        {closeResult && (
          <main style={{ ...pageStyle, paddingBottom: 0 }}>
            <div
              style={{
                ...cardStyle,
                border: `2px solid ${closeResult.alert ? "var(--color-warning)" : "var(--color-success)"}`,
              }}
            >
              <strong>{t("sales.closeSession.resultTitle")}</strong>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{t("sales.closeSession.expectedLabel")}</span>
                <span style={amountStyle}>{formatMoney(closeResult.expectedAmount)}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{t("sales.closeSession.countedLabel")}</span>
                <span style={amountStyle}>{formatMoney(closeResult.session.closingAmount ?? 0)}</span>
              </div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontWeight: 700,
                  color: closeResult.alert ? "var(--color-warning)" : "var(--color-success)",
                }}
              >
                <span>{t("sales.closeSession.difference")}</span>
                <span style={amountStyle}>
                  {closeResult.difference > 0 ? "+" : ""}
                  {formatMoney(closeResult.difference)}
                </span>
              </div>
              {closeResult.summary?.map((line) => (
                <div key={line.label} style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", color: line.counted === line.expected ? undefined : "var(--color-warning)" }}>
                  <span>{line.label}</span>
                  <span style={amountStyle}>{t("sales.closeSession.summaryLine", { counted: formatMoney(line.counted), expected: formatMoney(line.expected) })}</span>
                </div>
              ))}
              {closeResult.alert && (
                <p style={{ color: "var(--color-warning)", margin: 0, fontSize: 13 }}>{t("sales.closeSession.alertHint")}</p>
              )}
              <button style={primaryButtonStyle} onClick={() => setCloseResult(null)}>
                {t("sales.closeSession.dismiss")}
              </button>
            </div>
          </main>
        )}
        <OpenCashSessionScreen onOpen={open} />
      </>
    );
  }

  return (
    <main style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h1>{t("sales.title")}</h1>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {!lockedSimple && (
          <div role="group" style={{ display: "flex", border: "1px solid var(--color-text)", borderRadius: "var(--radius-md)", overflow: "hidden" }}>
            {(["pos", "form", "simple"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                aria-pressed={mode === m}
                style={{
                  height: 38,
                  padding: "0 16px",
                  border: "none",
                  background: mode === m ? "var(--color-text)" : "transparent",
                  color: mode === m ? "var(--color-bg)" : "var(--color-text)",
                  fontSize: 14,
                  fontWeight: mode === m ? 600 : 500,
                  cursor: "pointer",
                }}
              >
                {m === "pos" ? t("sales.modePos") : m === "form" ? t("sales.modeForm") : t("sales.modeSimple")}
              </button>
            ))}
          </div>
          )}
          <button
            onClick={() => setShowPrinterPanel((v) => !v)}
            style={{ background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)", borderRadius: "var(--radius-md)", padding: "0 16px" }}
          >
            {t("sales.printer")}
          </button>
          <button
            onClick={async () => {
              if (showCloseSession) {
                setShowCloseSession(false);
                return;
              }
              setShowCloseSession(true);
            }}
            style={{ background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)", borderRadius: "var(--radius-md)", padding: "0 16px" }}
          >
            {t("sales.closeCashSession")}
          </button>
        </div>
      </div>

      {showPrinterPanel && <PrinterPanel />}

      {showCloseSession && (
        <CloseCashSessionPanel
          onCancel={() => setShowCloseSession(false)}
          onClose={async (counted, extensions) => {
            const result = await close({ closingAmount: counted, extensions });
            setShowCloseSession(false);
            if (result) setCloseResult(result);
          }}
        />
      )}

      {lastSaleNumber && (
        <div
          style={{
            ...cardStyle,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <span style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
            <Stamp key={lastSaleNumber} text={t("sales.stampPaid")} subText={lastSaleNumber} width={190} />
            <span>
              {t("sales.saleRegistered")} <strong style={amountStyle}>{lastSaleNumber}</strong>
            </span>
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button
              style={primaryButtonStyle}
              disabled={!printer.connected || !lastReceipt}
              title={!printer.connected ? t("sales.printerRequiredTooltip") : undefined}
              onClick={async () => {
                if (!lastReceipt) return;
                setPrintError(null);
                try {
                  await printer.print(await buildReceipt(lastReceipt));
                } catch (err) {
                  setPrintError(err instanceof Error ? err.message : t("sales.printError"));
                }
              }}
            >
              {t("sales.printTicket")}
            </button>
            <button
              style={{
                ...primaryButtonStyle,
                background: "transparent",
                border: "1px solid var(--color-border)",
                color: "var(--color-text)",
              }}
              disabled={!lastReceipt}
              onClick={async () => {
                if (!lastReceipt) return;
                const blob = buildReceiptPdf(lastReceipt);
                await saveGeneratedFile(blob, `recu-${lastSaleNumber}-${timestampForFilename()}.pdf`);
              }}
            >
              {t("sales.saveAsPdf")}
            </button>
            <input
              style={{ ...inputStyle, width: 140, marginTop: 0 }}
              placeholder={t("sales.customerPhonePlaceholder")}
              value={receiptPhone}
              onChange={(e) => setReceiptPhone(e.target.value)}
            />
            <button
              style={{
                ...primaryButtonStyle,
                background: "transparent",
                border: "1px solid var(--color-border)",
                color: "var(--color-text)",
              }}
              disabled={!lastReceipt || !receiptPhone.trim()}
              onClick={() => {
                if (!lastReceipt) return;
                const message = buildReceiptWhatsAppMessage(lastReceipt);
                void openWhatsApp(receiptPhone, businessSettings?.whatsappCountryCode, message);
              }}
            >
              {t("sales.sendWhatsapp")}
            </button>
          </div>
        </div>
      )}

      {printError && <p style={{ color: "var(--color-danger)" }}>{printError}</p>}

      {gridProduct && (
        <VariantGridPicker
          productName={gridProduct.name}
          basePrice={gridProduct.salePrice}
          variants={variants.filter((v) => v.productId === gridProduct.id && v.isActive)}
          locationId={surfaceLocationId}
          storeId={currentStoreId ?? undefined}
          onPick={(variant) => {
            addVariantToCart(variant, gridProduct);
            setGridProduct(null);
          }}
          onClose={() => setGridProduct(null)}
        />
      )}

      {mode === "simple" ? (
        <>
          <SimpleCashScreen
            tiles={saleTiles.map((tile) => ({
              key: tile.key,
              label: tile.label,
              price: tile.price,
              imageDataUrl: tile.product.imageDataUrl ?? null,
              tint: (tile.product.id % 5) + 1,
              initials: productMonogram(tile.product.name),
              inCart: inCartOf(tile),
              onAdd: () => pickTile(tile),
            }))}
            search={search}
            onSearch={setSearch}
            lines={cart.map((line) => ({
              key: line.key,
              name: line.productName,
              quantity: shownQuantity(line),
              total: line.quantity * line.unitPrice - line.cut,
              note: line.offer ? offerLabel(line.offer) : line.wholesale ? t("quincaillerie.wholesaleApplied") : undefined,
            }))}
            professionals={professionals.map((c) => ({ value: String(c.id), label: c.fullName }))}
            customerId={professionalSelected ? customerId : ""}
            onCustomer={setCustomerId}
            total={amountDue}
            onIncrease={(key) => {
              const line = cart.find((l) => l.key === key);
              if (line) updateQuantity(key, line.quantity + lineStep(line));
            }}
            onDecrease={(key) => {
              const line = cart.find((l) => l.key === key);
              if (line) updateQuantity(key, line.quantity - lineStep(line));
            }}
            onRemove={removeLine}
            paymentMethod={paymentMethod}
            onPaymentMethod={handlePaymentMethodChange}
            cashReceived={cashReceived}
            onCashReceived={setCashReceived}
            needsPrescription={cartNeedsPrescription}
            extra={
              serialPicker || activity?.SalePanel ? (
                <>
                  {serialPicker}
                  {salePanel(true)}
                </>
              ) : undefined
            }
            error={checkoutError}
            checkingOut={checkingOut}
            onCheckout={handleCheckout}
            onCamera={isCameraScanSupported() ? () => setShowCameraScanner(true) : null}
            lastSaleNumber={lastSaleNumber}
          />
          {showCameraScanner && (
            <BarcodeCameraScanner
              onDetected={(code) => {
                setShowCameraScanner(false);
                handleBarcodeScan(code);
              }}
              onClose={() => setShowCameraScanner(false)}
            />
          )}
        </>
      ) : (
        <div className="cart-layout-grid">
          <div>
            {mode === "pos" ? (
              <>
                <input
                  style={inputStyle}
                  placeholder={t("sales.searchProductPlaceholder")}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                {moleculeMatches.length > 0 && (
                  <MoleculeList title={t("pharmacy.moleculeResults", { query: search.trim() })} items={moleculeMatches} onAdd={addOffer} />
                )}
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                  <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("sales.scanHint")}</p>
                  {isCameraScanSupported() && (
                    <button
                      onClick={() => setShowCameraScanner(true)}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        padding: "4px 10px",
                        borderRadius: 6,
                        border: "1px solid var(--color-border)",
                        background: "transparent",
                        color: "var(--color-text)",
                        fontSize: 13,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <IconCamera size={14} />
                      {t("sales.scanCamera")}
                    </button>
                  )}
                </div>
                {showCameraScanner && (
                  <BarcodeCameraScanner
                    onDetected={(code) => {
                      setShowCameraScanner(false);
                      handleBarcodeScan(code);
                    }}
                    onClose={() => setShowCameraScanner(false)}
                  />
                )}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))",
                    gap: 12,
                    marginTop: 16,
                  }}
                >
                  {saleTiles.map((tile) => {
                    const { product, variant } = tile;
                    const inCart = inCartOf(tile);
                    return (
                      <button
                        key={tile.key}
                        onClick={() => pickTile(tile)}
                        style={{
                          position: "relative",
                          display: "flex",
                          flexDirection: "column",
                          padding: 0,
                          textAlign: "left",
                          border: "1px solid var(--color-border)",
                          borderRadius: "var(--radius-md)",
                          background: "var(--color-bg-elevated)",
                          color: "var(--color-text)",
                          overflow: "hidden",
                          cursor: "pointer",
                        }}
                      >
                        <span
                          aria-hidden="true"
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "center",
                            height: 76,
                            background: `var(--tint-${(product.id % 5) + 1})`,
                            fontSize: 32,
                            fontWeight: 700,
                            letterSpacing: "-0.02em",
                          }}
                        >
                          {productMonogram(product.name)}
                        </span>
                        <span style={{ display: "flex", flexDirection: "column", gap: 4, padding: "10px 12px 12px" }}>
                          <span style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.25, minHeight: 35 }}>{tile.label}</span>
                          <span style={{ ...amountStyle, fontSize: 15, fontWeight: 600 }}>{formatMoney(tile.price)}</span>
                        </span>
                        {inCart > 0 && (
                          <span
                            style={{
                              ...amountStyle,
                              position: "absolute",
                              top: 8,
                              right: 8,
                              minWidth: 24,
                              height: 24,
                              boxSizing: "border-box",
                              padding: "0 7px",
                              borderRadius: 4,
                              background: "var(--color-text)",
                              color: "var(--color-bg)",
                              fontSize: 13,
                              fontWeight: 600,
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            ×{inCart}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <div style={cardStyle}>
                <label>
                  {t("sales.addItem")}
                  <SearchableSelect
                    value=""
                    onChange={(id) => {
                      // « pack:<id> » : un conditionnement ; sinon un produit.
                      const tile = id.startsWith("pack:") ? saleTiles.find((x) => `pack:${x.pack?.id}` === id) : undefined;
                      if (tile) return addVariantToCart(tile.variant, tile.product, 1, tile.pack);
                      const product = products.find((p) => p.id === Number(id));
                      if (product) addToCart(product);
                    }}
                    options={[
                      // Mêmes exclusions que la grille (dont la recherche ne filtre pas cette liste).
                      ...products
                        .filter((p) => {
                          const base = variants.find((v) => v.productId === p.id && v.parentVariantId == null);
                          return !base || isSellable(base, base.priceOverride ?? p.salePrice);
                        })
                        // En pharmacie, la molécule est dans le libellé : on peut la taper pour trouver le produit.
                        .map((p) => ({ value: String(p.id), label: isPharmacy && p.dci ? `${p.name} (${[p.dci, p.dosage].filter(Boolean).join(" ")})` : p.name })),
                      ...saleTiles.filter((x) => x.pack).map((x) => ({ value: `pack:${x.pack!.id}`, label: x.label })),
                    ]}
                    emptyLabel={t("sales.chooseProduct")}
                    placeholder={t("sales.searchProductPlaceholder")}
                  />
                </label>
              </div>
            )}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
            <div>
              <TicketEdge position="top" />
              <div
                style={{
                  background: "var(--color-ticket)",
                  borderLeft: "1px solid var(--color-border)",
                  borderRight: "1px solid var(--color-border)",
                  padding: "14px 20px 18px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                  fontSize: 14,
                }}
              >
                <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>{t("sales.cart")}</h2>
                <div style={{ borderBottom: "1px dashed var(--color-rule-strong)", margin: "6px 0 4px" }} />

                {activePromotions.length > 0 && (
                  <div
                    style={{
                      border: "1px dashed var(--color-rule-strong)",
                      borderRadius: "var(--radius-md)",
                      padding: 10,
                      display: "flex",
                      flexDirection: "column",
                      gap: 4,
                    }}
                  >
                    <strong style={{ fontSize: 13 }}>{t("sales.activePromotions")}</strong>
                    {activePromotions.map((promo) => (
                      <label key={promo.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                        <input
                          type="checkbox"
                          checked={checkedPromotionIds.has(promo.id)}
                          onChange={() => togglePromotion(promo.id)}
                        />
                        {promo.name} — -{promo.discountPercent}% (
                        {promo.scope === "product" ? t("sales.promoScopeProduct") : t("sales.promoScopeInvoice")})
                      </label>
                    ))}
                  </div>
                )}

                {cart.length === 0 ? (
                  <p
                    style={{
                      margin: "10px 0",
                      textAlign: "center",
                      fontFamily: "var(--font-hand)",
                      fontSize: 22,
                      fontWeight: 600,
                      color: "var(--color-text-muted)",
                    }}
                  >
                    {t("sales.emptyCart")}
                  </p>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", maxHeight: 300, overflowY: "auto" }}>
                    {cart.map((line) => {
                      const lineGross = line.quantity * line.unitPrice;
                      const promo = line.promo;
                      const lineDiscountAmount = line.cut;
                      const stepper = {
                        width: 26,
                        height: 26,
                        padding: 0,
                        border: "1px solid var(--color-rule-strong)",
                        borderRadius: 4,
                        background: "transparent",
                        color: "var(--color-text)",
                        fontSize: 15,
                        lineHeight: 1,
                        cursor: "pointer",
                      } as const;
                      return (
                        <div key={line.key} style={{ padding: "5px 0" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <button
                              type="button"
                              aria-label={t("sales.removeOne")}
                              style={stepper}
                              onClick={() =>
                                shownQuantity(line) > 1
                                  ? updateQuantity(line.key, line.quantity - lineStep(line))
                                  : removeLine(line.key)
                              }
                            >
                              −
                            </button>
                            {typedQuantity ? (
                              <input
                                key={`${line.key}:${line.quantity}`}
                                // Texte et non « number » : la virgule et le point sont acceptés, quelle que soit la langue du système.
                                type="text"
                                inputMode="decimal"
                                aria-label={t("sales.quantityLabel", { product: line.productName })}
                                defaultValue={shownQuantity(line)}
                                onBlur={(e) => {
                                  const next = Number(e.target.value.replace(/\s/g, "").replace(",", "."));
                                  if (next > 0 && (!wholeOnly(line) || Number.isInteger(next))) updateQuantity(line.key, next * lineStep(line));
                                  else e.target.value = String(shownQuantity(line));
                                }}
                                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                                style={{ ...inputStyle, ...amountStyle, width: 68, marginTop: 0, padding: "2px 4px", textAlign: "center", fontSize: 13 }}
                              />
                            ) : (
                              <span style={{ ...amountStyle, minWidth: 22, textAlign: "center", fontSize: 13, fontWeight: 600 }}>
                                {shownQuantity(line)}
                              </span>
                            )}
                            <button
                              type="button"
                              aria-label={t("sales.addOne")}
                              style={stepper}
                              onClick={() => updateQuantity(line.key, line.quantity + lineStep(line))}
                            >
                              +
                            </button>
                            <span style={{ fontSize: 14, fontWeight: 500, marginLeft: 4, minWidth: 0, overflowWrap: "anywhere" }}>
                              {line.productName}
                            </span>
                            <span
                              style={{ flexGrow: 1, minWidth: 8, borderBottom: "2px dotted var(--color-dot)", transform: "translateY(-3px)" }}
                            />
                            <span style={{ ...amountStyle, fontSize: 14, fontWeight: 500 }}>
                              {formatAmount(lineGross - lineDiscountAmount)}
                            </span>
                            {products.find((p) => p.id === line.productId)?.dci && (
                              <button
                                type="button"
                                title={t("pharmacy.equivalents")}
                                onClick={() => void showEquivalents(line.productId)}
                                style={{ ...stepper, width: "auto", padding: "0 6px", fontSize: 12 }}
                              >
                                {t("pharmacy.equivalentsShort")}
                              </button>
                            )}
                          </div>
                          {line.wholesale && (
                            <div style={{ color: "var(--color-success)", fontSize: 12, marginLeft: 92 }}>{t("quincaillerie.wholesaleApplied")}</div>
                          )}
                          {line.offer && (
                            <div style={{ color: "var(--color-success)", fontSize: 12, marginLeft: 92 }}>{offerLabel(line.offer)}</div>
                          )}
                          {promo.percent > 0 && (
                            <div style={{ color: "var(--color-success)", fontSize: 12, marginLeft: 92 }}>
                              {t("sales.promo")}
                              {promo.name ? ` ${promo.name}` : ""} -{promo.percent}%
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {equivalents && (
                  <MoleculeList
                    title={t("pharmacy.equivalentsFor", { name: equivalents.sourceName })}
                    items={equivalents.items}
                    onAdd={addOffer}
                    onClose={() => setEquivalents(null)}
                  />
                )}

                <div style={{ borderBottom: "1px dashed var(--color-rule-strong)", margin: "8px 0 4px" }} />
                {[
                  { label: t("sales.subtotal"), value: formatAmount(subtotal), show: true, color: undefined },
                  { label: t("sales.tax"), value: formatAmount(taxTotal), show: true, color: undefined },
                  {
                    label: t("sales.productPromoDiscount"),
                    value: "-" + formatAmount(productPromoDiscount),
                    show: productPromoDiscount > 0,
                    color: "var(--color-success)",
                  },
                  {
                    label: t("sales.invoicePromoDiscount") + (checkedInvoicePromo ? " " + checkedInvoicePromo.name : ""),
                    value: "-" + formatAmount(invoicePromoDiscount),
                    show: invoicePromoDiscount > 0,
                    color: "var(--color-success)",
                  },
                  {
                    label: t("sales.loyaltyDiscount"),
                    value: "-" + formatAmount(redemptionDiscount),
                    show: redemptionDiscount > 0,
                    color: "var(--color-success)",
                  },
                ]
                  .filter((row) => row.show)
                  .map((row) => (
                    <div
                      key={row.label}
                      style={{ display: "flex", alignItems: "baseline", gap: 8, color: row.color ?? "var(--color-text-muted)" }}
                    >
                      <span>{row.label}</span>
                      <span style={{ flexGrow: 1, borderBottom: "2px dotted var(--color-dot)" }} />
                      <span style={amountStyle}>{row.value}</span>
                    </div>
                  ))}
                <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginTop: 6 }}>
                  <span style={{ fontSize: 16, fontWeight: 700 }}>{t("sales.totalLabel")}</span>
                  <span style={{ ...amountStyle, fontSize: 34, fontWeight: 600, letterSpacing: "-0.02em" }}>
                    {formatMoney(total)}
                  </span>
                </div>
              </div>
              <TicketEdge position="bottom" />
            </div>

            <div style={{ ...cardStyle, marginTop: 0 }}>
              {cartNeedsPrescription && (
                <PrescriptionFields
                  value={prescription}
                  onChange={setPrescription}
                  lines={prescribedLines}
                  quantities={prescribedQuantities}
                  onQuantityChange={(variantId, quantity) => setPrescribedQuantities((prev) => ({ ...prev, [variantId]: quantity }))}
                />
              )}
              {serialPicker}
              {insuranceEnabled && cart.length > 0 && (
                <InsuranceSaleFields
                  insurers={cover.insurers}
                  value={insurance}
                  onChange={setInsurance}
                  share={cover.share}
                  total={total}
                  defaultPatientName={cartNeedsPrescription ? prescription.patientName : ""}
                />
              )}
              {salePanel(false)}
              {tradeIns.length > 0 && cart.length > 0 && (
                <label>
                  {t("telephonie.buybacks.saleLabel")}
                  <select style={inputStyle} value={tradeInId} onChange={(e) => setTradeInId(e.target.value)}>
                    <option value="">{t("telephonie.buybacks.saleNone")}</option>
                    {tradeIns.map((x) => (
                      <option key={x.id} value={x.id}>{t("telephonie.buybacks.saleOption", { number: x.number, seller: x.sellerName, amount: formatAmount(x.price) })}</option>
                    ))}
                  </select>
                  {tradeIn && <span style={{ color: "var(--color-success)", fontSize: 13 }}>{t("telephonie.buybacks.saleDue", { amount: formatAmount(tradeIn.price), due: formatAmount(amountDue) })}</span>}
                </label>
              )}

              <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("sales.customerOptionalHint")}</p>

              <label>
                {t("sales.registeredCustomer")}
                <SearchableSelect
                  value={customerId}
                  onChange={(id) => {
                    setCustomerId(id);
                    setRedeemPointsInput("");
                  }}
                  options={customers.map((c) => ({ value: String(c.id), label: c.fullName }))}
                  emptyLabel={t("sales.noCustomer")}
                  placeholder={t("sales.searchCustomerPlaceholder")}
                />
              </label>
              {professionalSelected && (
                <p style={{ color: "var(--color-success)", fontSize: 13, margin: 0 }}>{t("quincaillerie.professionalSelected")}</p>
              )}

              {selectedCustomer && maxRedeemablePoints > 0 && (
                <label>
                  {t("sales.loyaltyPoints")} ({selectedCustomer.loyaltyPoints} {t("sales.loyaltyPointsAvailable")}{" "}
                  {formatAmount(maxRedeemablePoints)} {t("sales.pts")}
                  <input
                    style={inputStyle}
                    type="number"
                    min={0}
                    max={maxRedeemablePoints}
                    value={redeemPointsInput}
                    onChange={(e) => setRedeemPointsInput(e.target.value)}
                    placeholder="0"
                  />
                  {redeemPointsValue > 0 && (
                    <span style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
                      {t("sales.pointsReductionLabel")} {formatAmount(redemptionDiscount)}
                    </span>
                  )}
                </label>
              )}
              {!customerId && (
                <label>
                  {t("sales.orCustomerName")}
                  {needsCustomerIdentification ? t("sales.requiredForCredit") : t("sales.optional")}
                  <input
                    style={{
                      ...inputStyle,
                      border:
                        needsCustomerIdentification && !newCustomerName.trim()
                          ? "1px solid var(--color-danger)"
                          : inputStyle.border,
                    }}
                    value={newCustomerName}
                    onChange={(e) => setNewCustomerName(e.target.value)}
                    placeholder={t("sales.customerNamePlaceholder")}
                  />
                </label>
              )}

              <div role="group" aria-label={t("sales.paymentMethod")}>
                <div style={{ fontSize: 14, marginBottom: 6 }}>{t("sales.paymentMethod")}</div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 }}>
                  {paymentMethods.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      aria-pressed={paymentMethod === m.value}
                      onClick={() => handlePaymentMethodChange(m.value)}
                      style={{
                        height: 40,
                        border: "1px solid var(--color-text)",
                        borderRadius: "var(--radius-md)",
                        background: paymentMethod === m.value ? "var(--color-text)" : "transparent",
                        color: paymentMethod === m.value ? "var(--color-bg)" : "var(--color-text)",
                        fontSize: 14,
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              {prepaidByPanel > 0 && (
                <p role="status" style={{ margin: 0, fontWeight: 600 }}>
                  {t("habillement.vouchers.applied", { amount: formatMoney(prepaidByPanel), due: formatMoney(amountDue) })}
                </p>
              )}

              <label>
                {t("sales.amountPaid")}
                <input
                  style={{ ...inputStyle, ...amountStyle }}
                  type="number" step="any"
                  value={amountPaid}
                  onChange={(e) => setAmountPaid(e.target.value)}
                  placeholder={amountDue.toFixed(0)}
                />
              </label>

              {paymentMethod === "cash" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <label>
                    {t("sales.cashReceived")}
                    <input
                      style={{ ...inputStyle, ...amountStyle, textAlign: "right", fontSize: 20, fontWeight: 600 }}
                      type="number" step="any"
                      value={cashReceived}
                      onChange={(e) => setCashReceived(e.target.value)}
                      placeholder={amountDue.toFixed(0)}
                    />
                  </label>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {[null, ...getCurrency().cashQuickAmounts].map((bill) => {
                      const value = bill === null ? amountDue : bill;
                      const selected = amountDue > 0 && Number(cashReceived) === value;
                      return (
                        <button
                          key={bill ?? "exact"}
                          type="button"
                          onClick={() => setCashReceived(String(Math.round(value * 100) / 100))}
                          style={{
                            ...amountStyle,
                            height: 34,
                            padding: "0 12px",
                            border: "1px solid var(--color-rule-strong)",
                            borderRadius: "var(--radius-md)",
                            background: selected ? "var(--color-text)" : "var(--color-bg-elevated)",
                            color: selected ? "var(--color-bg)" : "var(--color-text)",
                            fontSize: 13,
                            fontWeight: 500,
                            cursor: "pointer",
                          }}
                        >
                          {bill === null ? t("sales.exactAmount") : formatAmount(bill).replace(/[.,]00$/, "")}
                        </button>
                      );
                    })}
                  </div>
                  {cashReceived !== "" && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        border: "2px solid var(--color-accent)",
                        borderRadius: "var(--radius-md)",
                        padding: "10px 14px",
                        color: "var(--color-accent)",
                      }}
                    >
                      <span style={{ fontSize: 15, fontWeight: 700 }}>{t("sales.changeDue")}</span>
                      <span style={{ ...amountStyle, fontSize: 26, fontWeight: 600 }}>{formatMoney(changeDue)}</span>
                    </div>
                  )}
                </div>
              )}

              {checkoutError && <p style={{ color: "var(--color-danger)" }}>{checkoutError}</p>}

              <button style={{ ...primaryButtonStyle, height: 56, fontSize: 18 }} onClick={handleCheckout} disabled={checkingOut}>
                {checkingOut ? t("sales.checkingOut") : t("sales.checkout")}
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

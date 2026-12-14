import { useApproval } from "../approval/ApprovalProvider";
import { ServiceIncidentsPanel } from "./ServiceIncidentsPanel";
import { formatAmount } from "../../lib/format";
import {
  cancelServiceOrder,
  computeExpressSurcharge,
  createServiceOrder,
  deriveOrderStatus,
  findServiceOrderByCode,
  getSettings,
  hasPermission,
  isRelayDevice,
  listCustomerCredits,
  listCustomers,
  listServiceOrderItems,
  listServiceOrderItemsForOrders,
  listServiceOrderReminders,
  listServiceTariffs,
  listAllVariants,
  listProducts,
  listPurchaseUnits,
  listServiceOrders,
  recordCreditRepayment,
  recordServiceOrderPayment,
  listServiceOrderBalancesDue,
  updateServiceOrder,
  updateServiceOrderItem,
  updateServiceOrderItemStatus,
  listLostItemIds,
  type ServiceOrderAggregateStatus,
  type ServiceOrderItemStatus,
  type ServiceOrderPaymentMethod,
  type ServiceReminder,
  type ServiceTariffUnit,
  todayISO,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import {
  buildGarmentLabelsEscPos,
  buildGarmentLabelsPdf,
  buildServiceOrderTicket,
  buildServiceOrderTicketPdf,
  type GarmentLabel,
  type ServiceOrderTicketData,
} from "@gestion-boutique/printer";
import { Fragment, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { openWhatsApp } from "../../lib/whatsapp";
import { openExternalUrl } from "../../lib/openExternalUrl";
import { saveGeneratedFile } from "../../lib/saveFile";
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
import { variantDisplayName } from "../../lib/variantLabel";
import { useAuth } from "../auth/useAuth";
import { PrinterPanel } from "../printer/PrinterPanel";
import { usePrinter } from "../printer/usePrinter";

type Customer = typeof schema.customers.$inferSelect;
type ServiceOrder = typeof schema.serviceOrders.$inferSelect;
type ServiceOrderItem = typeof schema.serviceOrderItems.$inferSelect;
type Credit = typeof schema.customerCredits.$inferSelect;
type ServiceTariff = typeof schema.serviceTariffs.$inferSelect;

interface OrderLine {
  key: number;
  // Tarif choisi (facultatif) — le prix de référence est relu côté serveur.
  tariffId?: number;
  description: string;
  unitPrice: number;
  quantity: number;
  taxRate: number;
  // Unité du tarif choisi : au kilo, la quantité est un poids (décimal).
  unit: ServiceTariffUnit;
  // État constaté à la réception (tache, accroc…), imprimé sur le ticket.
  conditionNotes: string;
}

interface EditableItem {
  id: number;
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
}

// Utilisé pour le nom du fichier PDF enregistré — inclut la date ET l'heure
// pour distinguer plusieurs tickets générés le même jour.
function timestampForFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

// Une étiquette par pièce repérée (les anciennes pièces, sans code, n'en ont pas).
function garmentLabels(
  items: { tagCode: string | null; description: string; conditionNotes: string | null }[],
  orderNumber: string,
  customerName: string | undefined,
  promisedDate: string | undefined,
  businessName?: string,
): GarmentLabel[] {
  return items
    .filter((i) => i.tagCode)
    .map((i) => ({
      tag: i.tagCode!,
      description: i.description,
      orderNumber,
      customerName,
      promisedDate,
      conditionNotes: i.conditionNotes ?? undefined,
      businessName,
    }));
}

const ITEM_STATUSES: ServiceOrderItemStatus[] = ["received", "in_progress", "ready", "picked_up"];

export function ServiceOrdersPage() {
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const { t } = useTranslation();
  const approval = useApproval();
  const printer = usePrinter();

  const PAYMENT_METHODS: { value: ServiceOrderPaymentMethod; label: string }[] = [
    { value: "cash", label: t("sales.paymentMethods.cash") },
    { value: "card", label: t("sales.paymentMethods.card") },
    { value: "mobile_money", label: t("sales.paymentMethods.mobile_money") },
    { value: "credit", label: t("serviceOrders.payLater") },
  ];

  const ITEM_STATUS_LABELS: Record<ServiceOrderItemStatus, string> = {
    received: t("serviceOrders.itemStatus.received"),
    in_progress: t("serviceOrders.itemStatus.in_progress"),
    ready: t("serviceOrders.itemStatus.ready"),
    picked_up: t("serviceOrders.itemStatus.picked_up"),
  };
  const AGGREGATE_STATUS_LABELS: Record<ServiceOrderAggregateStatus, string> = {
    received: t("serviceOrders.aggregateStatus.received"),
    in_progress: t("serviceOrders.aggregateStatus.in_progress"),
    ready: t("serviceOrders.aggregateStatus.ready"),
    partially_picked_up: t("serviceOrders.aggregateStatus.partially_picked_up"),
    closed: t("serviceOrders.aggregateStatus.closed"),
  };
  const PAYMENT_STATUS_LABELS: Record<string, string> = {
    paid: t("serviceOrders.paymentStatus.paid"),
    partial: t("serviceOrders.paymentStatus.partial"),
    credit: t("serviceOrders.paymentStatus.credit"),
    unpaid: t("serviceOrders.paymentStatus.unpaid"),
  };

  const [view, setView] = useState<"new" | "track" | "history">("new");
  // Panneau « pièces perdues ou abîmées » (ouvert au-dessus de la page).
  const [showIncidents, setShowIncidents] = useState(false);
  const [showPrinterPanel, setShowPrinterPanel] = useState(false);

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [tariffs, setTariffs] = useState<ServiceTariff[]>([]);
  // Quincaillerie : articles et cartons du catalogue, pour préremplir une ligne (aucun mouvement de stock).
  const [catalog, setCatalog] = useState<{ value: string; label: string; price: number; taxRate: number | null }[]>([]);
  const [businessSettings, setBusinessSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(
    null,
  );

  const [lines, setLines] = useState<OrderLine[]>([]);
  const [nextLineKey, setNextLineKey] = useState(1);
  const [customerId, setCustomerId] = useState("");
  const [newCustomerName, setNewCustomerName] = useState("");
  const [newCustomerPhone, setNewCustomerPhone] = useState("");
  const [promisedDate, setPromisedDate] = useState("");
  const [notes, setNotes] = useState("");
  const [express, setExpress] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<ServiceOrderPaymentMethod>("cash");
  const [amountPaid, setAmountPaid] = useState("");
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [checkingOut, setCheckingOut] = useState(false);
  const [lastOrderNumber, setLastOrderNumber] = useState<string | null>(null);
  const [lastTicket, setLastTicket] = useState<ServiceOrderTicketData | null>(null);
  const [printError, setPrintError] = useState<string | null>(null);
  // Étiquettes des pièces du dernier ticket enregistré (une par vêtement, à coller dessus).
  const [lastLabels, setLastLabels] = useState<GarmentLabel[]>([]);

  const [reminders, setReminders] = useState<ServiceReminder[]>([]);
  const [lookupCode, setLookupCode] = useState("");
  const [lookupMessage, setLookupMessage] = useState<string | null>(null);
  const [orders, setOrders] = useState<ServiceOrder[]>([]);
  const [credits, setCredits] = useState<Credit[]>([]);
  // Soldes « à payer » (ni encaissés ni encore transformés en créance), par ticket.
  const [dueByOrder, setDueByOrder] = useState<Map<number, number>>(new Map());
  const [payMethod, setPayMethod] = useState<ServiceOrderPaymentMethod>("cash");
  // Mode d'encaissement d'une créance née d'un ticket : remis à « espèces » à chaque ticket ouvert.
  const [repayMethod, setRepayMethod] = useState<ServiceOrderPaymentMethod>("cash");
  const [itemsByOrder, setItemsByOrder] = useState<Record<number, ServiceOrderItem[]>>({});
  const [expandedOrderId, setExpandedOrderId] = useState<number | null>(null);
  const [repayAmount, setRepayAmount] = useState("");
  const [repayError, setRepayError] = useState<string | null>(null);
  const [repaying, setRepaying] = useState(false);

  const [editCustomerId, setEditCustomerId] = useState("");
  const [editPromisedDate, setEditPromisedDate] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [editItems, setEditItems] = useState<EditableItem[]>([]);
  const [savingHistory, setSavingHistory] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const refreshCatalog = useCallback(async () => {
    const [customersRows, settings, tariffRows] = await Promise.all([listCustomers(db), getSettings(db), listServiceTariffs(db, { activeOnly: true })]);
    setCustomers(customersRows);
    setTariffs(tariffRows);
    setBusinessSettings(settings);
    if (settings.sectorType !== "quincaillerie") return setCatalog([]);
    const [products, variants, packs] = await Promise.all([listProducts(db), listAllVariants(db), listPurchaseUnits(db)]);
    const articles = variants.flatMap((v) => {
      const product = products.find((p) => p.id === v.productId);
      if (!product?.isActive) return [];
      const name = variantDisplayName(v, product.name);
      const own = { value: `v:${v.id}`, label: name, price: v.priceOverride ?? product.salePrice, taxRate: product.taxRate };
      const inPacks = packs
        .filter((u) => u.variantId === v.id && u.price != null)
        .map((u) => ({ value: `u:${u.id}`, label: `${name} — ${u.name} (${u.factor})`, price: u.price!, taxRate: product.taxRate }));
      return [own, ...inPacks];
    });
    setCatalog(articles);
  }, [db]);

  useEffect(() => {
    refreshCatalog();
  }, [refreshCatalog]);

  const refreshTrack = useCallback(async () => {
    const storeId = currentStoreId ?? undefined;
    const [orderRows, creditRows] = await Promise.all([
      listServiceOrders(db, { storeId }),
      listCustomerCredits(db, storeId),
    ]);
    const items = await listServiceOrderItemsForOrders(db, orderRows.map((o) => o.id));
    const grouped: Record<number, ServiceOrderItem[]> = {};
    for (const item of items) (grouped[item.serviceOrderId] ??= []).push(item);
    setItemsByOrder(grouped);
    setOrders(orderRows);
    setCredits(creditRows);
    setDueByOrder(await listServiceOrderBalancesDue(db));
    setReminders(await listServiceOrderReminders(db, { today: todayISO(), storeId }));
  }, [db, currentStoreId]);

  useEffect(() => {
    if (view === "track" || view === "history") refreshTrack();
  }, [view, refreshTrack]);

  const addManualLine = () => {
    setLines((prev) => [
      ...prev,
      {
        key: nextLineKey,
        description: "",
        unitPrice: 0,
        quantity: 1,
        unit: "piece",
        conditionNotes: "",
        taxRate: businessSettings?.taxEnabled ? (businessSettings.defaultTaxRate ?? 0) : 0,
      },
    ]);
    setNextLineKey((k) => k + 1);
  };

  const addCatalogLine = (item: (typeof catalog)[number]) => {
    setLines((prev) => [
      ...prev,
      {
        key: nextLineKey,
        description: item.label,
        unitPrice: item.price,
        quantity: 1,
        unit: "piece",
        conditionNotes: "",
        taxRate: businessSettings?.taxEnabled ? (item.taxRate ?? businessSettings.defaultTaxRate ?? 0) : 0,
      },
    ]);
    setNextLineKey((k) => k + 1);
  };

  const addTariffLine = (tariff: ServiceTariff) => {
    setLines((prev) => [
      ...prev,
      {
        key: nextLineKey,
        tariffId: tariff.id,
        description: tariff.name,
        unitPrice: tariff.price,
        quantity: 1,
        unit: tariff.unit === "kg" ? "kg" : "piece",
        conditionNotes: "",
        taxRate: businessSettings?.taxEnabled ? (businessSettings.defaultTaxRate ?? 0) : 0,
      },
    ]);
    setNextLineKey((k) => k + 1);
  };

  const updateLine = (key: number, patch: Partial<OrderLine>) => {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  };

  const removeLine = (key: number) => {
    setLines((prev) => prev.filter((line) => line.key !== key));
  };

  const handlePaymentMethodChange = (method: ServiceOrderPaymentMethod) => {
    setPaymentMethod(method);
    setAmountPaid(method === "credit" ? "0" : "");
  };

  // Prix TTC — voir SalesPage.tsx pour le détail du modèle.
  const subtotal = lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0);
  const taxBase = lines.reduce((sum, l) => {
    const gross = l.quantity * l.unitPrice;
    return sum + (l.taxRate > 0 ? gross * (l.taxRate / (100 + l.taxRate)) : 0);
  }, 0);
  // Express : majoration réglée dans Paramètres, appliquée au total des lignes (TVA contenue majorée d'autant).
  const expressPercent = express ? (businessSettings?.expressSurchargePercent ?? 0) : 0;
  const taxTotal = expressPercent > 0 ? taxBase * (1 + expressPercent / 100) : taxBase;
  const expressSurcharge = computeExpressSurcharge(subtotal, expressPercent);
  const total = subtotal + expressSurcharge;

  const paidValuePreview = amountPaid === "" ? total : Number(amountPaid);
  // Jamais de dépôt anonyme : le nom du client est toujours requis (traçabilité).
  const needsCustomerIdentification = true;

  const handleSubmit = async () => {
    setCheckoutError(null);
    if (!user) return;
    if (lines.length === 0) {
      setCheckoutError(t("serviceOrders.errors.itemRequired"));
      return;
    }
    if (!customerId && !newCustomerName.trim()) {
      setCheckoutError(t("serviceOrders.errors.customerRequired"));
      return;
    }
    if (lines.some((l) => !l.description.trim())) {
      setCheckoutError(t("serviceOrders.errors.descriptionRequired"));
      return;
    }

    setCheckingOut(true);
    try {
      const paidValue = amountPaid === "" ? total : Number(amountPaid);

      const order = await approval.run((a) => createServiceOrder(db, {
        approval: a,
        userId: user.id,
        customerId: customerId ? Number(customerId) : null,
        newCustomerName: customerId ? undefined : newCustomerName.trim() || undefined,
        newCustomerPhone: customerId ? undefined : newCustomerPhone.trim() || undefined,
        items: lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          taxRate: l.taxRate,
          tariffId: l.tariffId,
          conditionNotes: l.conditionNotes.trim() || undefined,
        })),
        express: express || undefined,
        promisedDate: promisedDate || undefined,
        notes: notes.trim() || undefined,
        paymentMethod,
        amountPaid: paidValue,
        storeId: currentStoreId ?? undefined,
      }, user.permissions));

      const selectedCustomer = customers.find((c) => c.id === Number(customerId));
      const customerName = selectedCustomer?.fullName || newCustomerName.trim() || undefined;
      const customerPhone = selectedCustomer?.phone ?? newCustomerPhone.trim() ?? undefined;

      // Codes des pièces attribués par le ticket (même ordre que les lignes saisies).
      const savedItems = await listServiceOrderItems(db, order.id);
      setLastLabels(
        garmentLabels(
          savedItems.map((i, index) => ({ ...i, conditionNotes: lines[index]?.conditionNotes.trim() || i.conditionNotes })),
          order.number,
          customerName,
          promisedDate || undefined,
        ),
      );
      setLastOrderNumber(order.number);
      setLastTicket({
        businessName: businessSettings?.businessName ?? undefined,
        businessAddress: businessSettings?.address ?? undefined,
        businessPhone: businessSettings?.phone ?? undefined,
        businessEmail: businessSettings?.email ?? undefined,
        logoDataUrl: businessSettings?.logoDataUrl ?? undefined,
        columns: businessSettings?.receiptColumns,
        orderNumber: order.number,
        date: new Date().toLocaleString("fr-FR"),
        customerName,
        customerPhone: customerPhone || undefined,
        lines: lines.map((l, index) => ({
          description: l.description,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          total: l.quantity * l.unitPrice,
          tag: savedItems[index]?.tagCode ?? undefined,
          conditionNotes: l.conditionNotes.trim() || undefined,
        })),
        subtotal,
        expressSurcharge: expressSurcharge > 0 ? expressSurcharge : undefined,
        tax: taxTotal,
        total,
        amountPaid: paidValue,
        promisedDate: promisedDate || undefined,
        showPromisedDate: businessSettings?.printPromisedDateOnTicket ?? true,
      });
      setPrintError(null);
      setLines([]);
      setCustomerId("");
      setNewCustomerName("");
      setNewCustomerPhone("");
      setPromisedDate("");
      setNotes("");
      setExpress(false);
      setAmountPaid("");
      setPaymentMethod("cash");
      await refreshCatalog();
    } catch (err) {
      setCheckoutError(err instanceof Error ? err.message : t("serviceOrders.errors.saveFailed"));
    } finally {
      setCheckingOut(false);
    }
  };

  const toggleExpand = async (orderId: number) => {
    if (expandedOrderId === orderId) {
      setExpandedOrderId(null);
      return;
    }
    setExpandedOrderId(orderId);
    setRepayAmount("");
    setRepayMethod("cash");
    setRepayError(null);
    if (!itemsByOrder[orderId]) {
      const items = await listServiceOrderItems(db, orderId);
      setItemsByOrder((prev) => ({ ...prev, [orderId]: items }));
    }
  };

  const [trackError, setTrackError] = useState<string | null>(null);

  // Ouvre le ticket d'une pièce retrouvée par son code (ou d'un ticket par son numéro).
  const openOrder = async (orderId: number) => {
    if (expandedOrderId === orderId) return;
    setExpandedOrderId(orderId);
    setRepayAmount("");
    setRepayMethod("cash");
    setRepayError(null);
    if (!itemsByOrder[orderId]) {
      const items = await listServiceOrderItems(db, orderId);
      setItemsByOrder((prev) => ({ ...prev, [orderId]: items }));
    }
  };

  const handleLookup = async () => {
    setLookupMessage(null);
    const found = await findServiceOrderByCode(db, lookupCode);
    if (!found) {
      setLookupMessage(t("serviceOrders.lookupNotFound"));
      return;
    }
    await openOrder(found.orderId);
    setLookupCode("");
  };

  const sendReminder = (r: ServiceReminder) => {
    if (!r.customerPhone) return;
    const message = t(r.kind === "overdue" ? "whatsapp.serviceOrderLate" : "whatsapp.serviceOrderReminder", {
      customerName: r.customerName ?? "",
      orderNumber: r.number,
      days: r.days,
      business: businessSettings?.businessName ?? t("whatsapp.defaultBusinessName"),
    });
    void openWhatsApp(r.customerPhone, businessSettings?.whatsappCountryCode, message);
  };

  // Pièces déclarées perdues : marquées et figées dans le détail (le service refuse de toute façon).
  const [lostItemIds, setLostItemIds] = useState<Set<number>>(new Set());
  useEffect(() => {
    void listLostItemIds(db).then(setLostItemIds);
  }, [db, itemsByOrder, showIncidents]);

  const handleStatusChange = async (item: ServiceOrderItem, status: ServiceOrderItemStatus) => {
    if (!user) return;
    setTrackError(null);
    try {
      // Retrait avec un solde dû, ou retour arrière d'un retrait : approbation d'un responsable.
      await approval.run((a) => updateServiceOrderItemStatus(db, { itemId: item.id, status, userId: user.id, approval: a }, user.permissions));
    } catch (err) {
      setTrackError(err instanceof Error ? err.message : t("serviceOrders.errors.saveFailed"));
    }
    const items = await listServiceOrderItems(db, item.serviceOrderId);
    setItemsByOrder((prev) => ({ ...prev, [item.serviceOrderId]: items }));
    await refreshTrack();
  };

  const historyToggleExpand = async (order: ServiceOrder) => {
    if (expandedOrderId === order.id) {
      setExpandedOrderId(null);
      return;
    }
    setExpandedOrderId(order.id);
    setHistoryError(null);
    setEditCustomerId(order.customerId ? String(order.customerId) : "");
    setEditPromisedDate(order.promisedDate ?? "");
    setEditNotes(order.notes ?? "");
    const items = itemsByOrder[order.id] ?? (await listServiceOrderItems(db, order.id));
    setItemsByOrder((prev) => ({ ...prev, [order.id]: items }));
    setEditItems(
      items.map((i) => ({
        id: i.id,
        description: i.description,
        quantity: i.quantity,
        unitPrice: i.unitPrice,
        taxRate: i.taxRate,
      })),
    );
  };

  const updateEditItem = (id: number, patch: Partial<EditableItem>) => {
    setEditItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
  };

  const handleSaveHistory = async (orderId: number) => {
    if (!user) return;
    setHistoryError(null);
    if (editItems.some((i) => !i.description.trim())) {
      setHistoryError(t("serviceOrders.errors.historyDescriptionRequired"));
      return;
    }
    setSavingHistory(true);
    try {
      await updateServiceOrder(
        db,
        orderId,
        {
          customerId: editCustomerId ? Number(editCustomerId) : null,
          promisedDate: editPromisedDate || null,
          notes: editNotes.trim() || null,
        },
        user.id,
        user.permissions,
      );
      // Seules les lignes réellement modifiées sont envoyées ; baisser le total
      // d'un ticket déjà encaissé exige l'approbation d'un responsable.
      const original = itemsByOrder[orderId] ?? [];
      const changed = editItems.filter((item) => {
        const o = original.find((x) => x.id === item.id);
        return !o || o.description !== item.description || o.quantity !== item.quantity || o.unitPrice !== item.unitPrice || o.taxRate !== item.taxRate;
      });
      for (const item of changed) {
        await approval.run((a) =>
          updateServiceOrderItem(
            db,
            item.id,
            { description: item.description, quantity: item.quantity, unitPrice: item.unitPrice, taxRate: item.taxRate },
            user.id,
            user.permissions,
            a,
          ),
        );
      }
      const items = await listServiceOrderItems(db, orderId);
      setItemsByOrder((prev) => ({ ...prev, [orderId]: items }));
      await refreshTrack();
      setExpandedOrderId(null);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : t("serviceOrders.errors.historySaveFailed"));
    } finally {
      setSavingHistory(false);
    }
  };

  const [cancelOrderId, setCancelOrderId] = useState<number | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelError, setCancelError] = useState<string | null>(null);

  const handleCancel = async (orderId: number) => {
    if (!user) return;
    setCancelError(null);
    try {
      await approval.run((a) => cancelServiceOrder(db, { orderId, userId: user.id, reason: cancelReason, approval: a }, user.permissions));
      setCancelOrderId(null);
      setCancelReason("");
      setExpandedOrderId(null);
      await refreshTrack();
    } catch (err) {
      setCancelError(err instanceof Error ? err.message : t("serviceOrders.errors.saveFailed"));
    }
  };

  const customerName = (id: number | null) => customers.find((c) => c.id === id)?.fullName ?? "—";
  const customerPhone = (id: number | null) => customers.find((c) => c.id === id)?.phone ?? null;
  const creditForOrder = (orderId: number) =>
    credits.find((c) => c.serviceOrderId === orderId && c.status !== "settled");

  const handlePayDue = async (orderId: number, due: number) => {
    if (!user) return;
    setRepayError(null);
    const value = repayAmount === "" ? due : Number(repayAmount);
    if (!value || value <= 0) {
      setRepayError(t("serviceOrders.errors.repayAmountPositive"));
      return;
    }
    setRepaying(true);
    try {
      await recordServiceOrderPayment(db, { orderId, amount: value, method: payMethod, userId: user.id }, user.permissions);
      setRepayAmount("");
      await refreshTrack();
    } catch (err) {
      setRepayError(err instanceof Error ? err.message : t("serviceOrders.errors.repayFailed"));
    } finally {
      setRepaying(false);
    }
  };

  const handleRepay = async (credit: Credit) => {
    if (!user) return;
    setRepayError(null);
    const value = Number(repayAmount);
    if (!value || value <= 0) {
      setRepayError(t("serviceOrders.errors.repayAmountPositive"));
      return;
    }
    setRepaying(true);
    try {
      await recordCreditRepayment(db, { creditId: credit.id, amount: value, method: repayMethod, userId: user.id }, user.permissions);
      setRepayAmount("");
      await refreshTrack();
    } catch (err) {
      setRepayError(err instanceof Error ? err.message : t("serviceOrders.errors.repayFailed"));
    } finally {
      setRepaying(false);
    }
  };

  return (
    <main style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h1>{t("serviceOrders.title")}</h1>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button
            onClick={() => setView("new")}
            style={{
              ...primaryButtonStyle,
              background: view === "new" ? "var(--gradient-accent)" : "transparent",
              color: view === "new" ? "var(--color-on-accent)" : "var(--color-text)",
              border: view === "new" ? "none" : "1px solid var(--color-border)",
            }}
          >
            {t("serviceOrders.newTicket")}
          </button>
          <button
            onClick={() => setView("track")}
            style={{
              ...primaryButtonStyle,
              background: view === "track" ? "var(--gradient-accent)" : "transparent",
              color: view === "track" ? "var(--color-on-accent)" : "var(--color-text)",
              border: view === "track" ? "none" : "1px solid var(--color-border)",
            }}
          >
            {t("serviceOrders.tracking")}
          </button>
          {user && hasPermission(user.permissions, "edit_service_orders") && (
            <button
              onClick={() => setView("history")}
              style={{
                ...primaryButtonStyle,
                background: view === "history" ? "var(--gradient-accent)" : "transparent",
                color: view === "history" ? "var(--color-on-accent)" : "var(--color-text)",
                border: view === "history" ? "none" : "1px solid var(--color-border)",
              }}
            >
              {t("serviceOrders.history")}
            </button>
          )}
          <button
            onClick={() => setShowPrinterPanel((v) => !v)}
            style={{
              background: "transparent",
              border: "1px solid var(--color-border)",
              color: "var(--color-text)",
              borderRadius: 8,
              padding: "0 16px",
            }}
          >
            {t("serviceOrders.printer")}
          </button>
          {user && hasPermission(user.permissions, "manage_service_incidents") && !isRelayDevice() && (
            <button onClick={() => setShowIncidents(true)} style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}>
              {t("serviceOrders.incidents.button")}
            </button>
          )}
        </div>
        {showIncidents && <ServiceIncidentsPanel onClose={() => setShowIncidents(false)} />}
      </div>

      {showPrinterPanel && <PrinterPanel />}

      {view === "new" && (
        <>
          {lastOrderNumber && (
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
                {t("serviceOrders.registered")} <strong>{lastOrderNumber}</strong>
              </span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <button
                  style={primaryButtonStyle}
                  disabled={!printer.connected || !lastTicket}
                  title={!printer.connected ? t("serviceOrders.printerRequiredTooltip") : undefined}
                  onClick={async () => {
                    if (!lastTicket) return;
                    setPrintError(null);
                    try {
                      await printer.print(await buildServiceOrderTicket(lastTicket));
                    } catch (err) {
                      setPrintError(err instanceof Error ? err.message : t("serviceOrders.printError"));
                    }
                  }}
                >
                  {t("serviceOrders.printTicket")}
                </button>
                <button
                  style={{
                    ...primaryButtonStyle,
                    background: "transparent",
                    border: "1px solid var(--color-border)",
                    color: "var(--color-text)",
                  }}
                  disabled={!lastTicket}
                  onClick={async () => {
                    if (!lastTicket) return;
                    const blob = buildServiceOrderTicketPdf(lastTicket);
                    await saveGeneratedFile(blob, `ticket-${lastOrderNumber}-${timestampForFilename()}.pdf`);
                  }}
                >
                  {t("serviceOrders.saveAsPdf")}
                </button>
                {lastLabels.length > 0 && (
                  <>
                    <button
                      style={primaryButtonStyle}
                      disabled={!printer.connected}
                      title={!printer.connected ? t("serviceOrders.printerRequiredTooltip") : undefined}
                      onClick={async () => {
                        setPrintError(null);
                        try {
                          await printer.print(buildGarmentLabelsEscPos(lastLabels));
                        } catch (err) {
                          setPrintError(err instanceof Error ? err.message : t("serviceOrders.printError"));
                        }
                      }}
                    >
                      {t("serviceOrders.labels.print", { count: lastLabels.length })}
                    </button>
                    <button
                      style={{
                        ...primaryButtonStyle,
                        background: "transparent",
                        border: "1px solid var(--color-border)",
                        color: "var(--color-text)",
                      }}
                      onClick={async () => {
                        await saveGeneratedFile(buildGarmentLabelsPdf(lastLabels), `etiquettes-${lastOrderNumber}-${timestampForFilename()}.pdf`);
                      }}
                    >
                      {t("serviceOrders.labels.pdf")}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
          {printError && <p style={{ color: "var(--color-danger)" }}>{printError}</p>}

          <div className="cart-layout-grid">
            <div style={cardStyle}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                <strong>{t("serviceOrders.depositedItems")}</strong>
                <button
                  type="button"
                  style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                  onClick={addManualLine}
                >
                  {t("serviceOrders.addItem")}
                </button>
              </div>
              <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>
                {t("serviceOrders.freeEntryHint")}
              </p>
              {catalog.length > 0 && (
                <label>
                  {t("serviceOrders.fromCatalog")}
                  <SearchableSelect
                    value=""
                    onChange={(value) => {
                      const item = catalog.find((c) => c.value === value);
                      if (item) addCatalogLine(item);
                    }}
                    options={catalog}
                    emptyLabel={t("serviceOrders.fromCatalogPlaceholder")}
                    placeholder={t("serviceOrders.fromCatalogPlaceholder")}
                  />
                </label>
              )}
              {tariffs.length > 0 && (
                <label>
                  {t("serviceOrders.tariff.choose")}
                  <select
                    style={inputStyle}
                    value=""
                    onChange={(e) => {
                      const tariff = tariffs.find((x) => String(x.id) === e.target.value);
                      if (tariff) addTariffLine(tariff);
                    }}
                  >
                    <option value="">{t("serviceOrders.tariff.manual")}</option>
                    {tariffs.map((tf) => (
                      <option key={tf.id} value={tf.id}>
                        {tf.name} — {formatAmount(tf.price)}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {lines.length === 0 ? (
                <p style={{ color: "var(--color-text-muted)" }}>{t("serviceOrders.emptyItems")}</p>
              ) : (
                <div className="table-scroll">
                  <table style={tableStyle}>
                    <thead>
                      <tr>
                        <th style={thStyle}>{t("serviceOrders.description")}</th>
                        <th style={thStyle}>{t("serviceOrders.quantity")}</th>
                        <th style={thStyle}>{t("serviceOrders.unitPrice")}</th>
                        <th style={thStyle}>{t("serviceOrders.total")}</th>
                        <th style={thStyle}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {lines.map((line) => (
                        <tr key={line.key}>
                          <td style={tdStyle}>
                            <input
                              style={{ ...inputStyle, marginTop: 0 }}
                              value={line.description}
                              onChange={(e) => updateLine(line.key, { description: e.target.value })}
                            />
                            <input
                              style={{ ...inputStyle, marginTop: 4, fontSize: 13 }}
                              value={line.conditionNotes}
                              placeholder={t("serviceOrders.conditionPlaceholder")}
                              aria-label={t("serviceOrders.condition")}
                              onChange={(e) => updateLine(line.key, { conditionNotes: e.target.value })}
                            />
                          </td>
                          <td style={tdStyle}>
                            <input
                              type="number"
                              min={line.unit === "kg" ? 0.1 : 1}
                              step={line.unit === "kg" ? "0.1" : "1"}
                              value={line.quantity}
                              onChange={(e) => updateLine(line.key, { quantity: Number(e.target.value) })}
                              style={{ ...inputStyle, width: line.unit === "kg" ? 80 : 60, marginTop: 0 }}
                            />
                            {line.unit === "kg" && <span style={{ marginLeft: 4, fontSize: 13 }}>{t("serviceTariffs.unitKgShort")}</span>}
                          </td>
                          <td style={tdStyle}>
                            <input
                              type="number" step="any"
                              min={0}
                              value={line.unitPrice}
                              onChange={(e) => updateLine(line.key, { unitPrice: Number(e.target.value) })}
                              style={{ ...inputStyle, width: 90, marginTop: 0 }}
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

              <label>
                {t("serviceOrders.promisedDate")}
                <input
                  style={inputStyle}
                  type="date"
                  value={promisedDate}
                  onChange={(e) => setPromisedDate(e.target.value)}
                />
              </label>
              <label>
                {t("serviceOrders.notes")}
                <textarea
                  style={{ ...inputStyle, minHeight: 60 }}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </label>
            </div>

            <div style={cardStyle}>
              <strong>{t("serviceOrders.customerAndPayment")}</strong>
              {(businessSettings?.expressSurchargePercent ?? 0) > 0 && (
                <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <input type="checkbox" checked={express} onChange={(e) => setExpress(e.target.checked)} />
                  {t("serviceOrders.express", { percent: businessSettings?.expressSurchargePercent ?? 0 })}
                </label>
              )}
              <div>
                <div>{t("serviceOrders.subtotal")} {formatAmount(subtotal)}</div>
                {expressSurcharge > 0 && (
                  <div>{t("serviceOrders.expressLine", { percent: expressPercent })} {formatAmount(expressSurcharge)}</div>
                )}
                <div>{t("serviceOrders.tax")} {formatAmount(taxTotal)}</div>
                <div style={{ fontWeight: 700, fontSize: 18 }}>{t("serviceOrders.totalLabel")} {formatAmount(total)}</div>
              </div>

              <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>
                {t("serviceOrders.optionalPaidHint")}
              </p>

              <label>
                {t("serviceOrders.registeredCustomer")}
                <SearchableSelect
                  value={customerId}
                  onChange={setCustomerId}
                  options={customers.map((c) => ({ value: String(c.id), label: c.fullName }))}
                  emptyLabel={t("serviceOrders.noCustomerOption")}
                  placeholder={t("serviceOrders.searchCustomerPlaceholder")}
                />
              </label>

              {!customerId && (
                <>
                  <label>
                    {t("serviceOrders.name")}{needsCustomerIdentification ? t("serviceOrders.requiredSuffix") : t("serviceOrders.optionalSuffix")}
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
                      placeholder={t("serviceOrders.namePlaceholder")}
                    />
                  </label>
                  <label>
                    {t("serviceOrders.phone")}
                    <input
                      style={inputStyle}
                      value={newCustomerPhone}
                      onChange={(e) => setNewCustomerPhone(e.target.value)}
                      placeholder={t("serviceOrders.phonePlaceholder")}
                    />
                  </label>
                </>
              )}

              <label>
                {t("serviceOrders.paymentMethod")}
                <select
                  style={inputStyle}
                  value={paymentMethod}
                  onChange={(e) => handlePaymentMethodChange(e.target.value as ServiceOrderPaymentMethod)}
                >
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m.value} value={m.value}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                {t("serviceOrders.amountPaid")}
                <input
                  style={inputStyle}
                  type="number" step="any"
                  value={amountPaid}
                  onChange={(e) => setAmountPaid(e.target.value)}
                  placeholder={total.toFixed(0)}
                />
              </label>

              {checkoutError && <p style={{ color: "var(--color-danger)" }}>{checkoutError}</p>}

              <button style={primaryButtonStyle} onClick={handleSubmit} disabled={checkingOut}>
                {checkingOut ? t("serviceOrders.saving") : t("serviceOrders.submitAndPrint")}
              </button>
            </div>
          </div>
        </>
      )}

      {view === "track" && (
        <div style={cardStyle}>
          {trackError && <p style={{ color: "var(--color-danger)", margin: 0 }}>{trackError}</p>}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ flex: "1 1 220px" }}>
              {t("serviceOrders.lookup")}
              <input
                style={inputStyle}
                value={lookupCode}
                placeholder={t("serviceOrders.lookupPlaceholder")}
                onChange={(e) => setLookupCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleLookup();
                }}
              />
            </label>
            <button style={primaryButtonStyle} onClick={() => void handleLookup()} disabled={!lookupCode.trim()}>
              {t("serviceOrders.lookupButton")}
            </button>
          </div>
          {lookupMessage && <p style={{ color: "var(--color-danger)", margin: 0, fontSize: 13 }}>{lookupMessage}</p>}

          {reminders.length > 0 && (
            <div style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 12, display: "grid", gap: 8 }}>
              <strong>{t("serviceOrders.reminders.title", { count: reminders.length })}</strong>
              {reminders.map((r) => (
                <div key={`${r.orderId}-${r.kind}`} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <span style={badgeStyle(r.kind === "overdue" ? "danger" : "warning")}>
                    {t(r.kind === "overdue" ? "serviceOrders.reminders.overdue" : "serviceOrders.reminders.readyWaiting", { days: r.days })}
                  </span>
                  <span style={{ flex: "1 1 200px" }}>
                    {r.number} — {r.customerName ?? "—"} · {t("serviceOrders.reminders.items", { count: r.itemCount })}
                    {r.balanceDue > 0.01 && <> · {t("serviceOrders.balanceDue")} {formatAmount(r.balanceDue)}</>}
                  </span>
                  <button
                    style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}
                    onClick={() => void openOrder(r.orderId)}
                  >
                    {t("serviceOrders.detail")}
                  </button>
                  <button
                    style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                    disabled={!r.customerPhone}
                    title={!r.customerPhone ? t("serviceOrders.reminders.noPhone") : undefined}
                    onClick={() => sendReminder(r)}
                  >
                    {t("serviceOrders.notifyWhatsapp")}
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="table-scroll">
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("serviceOrders.ticket")}</th>
                  <th style={thStyle}>{t("serviceOrders.customer")}</th>
                  <th style={thStyle}>{t("serviceOrders.status")}</th>
                  <th style={thStyle}>{t("serviceOrders.payment")}</th>
                  <th style={thStyle}></th>
                </tr>
              </thead>
              <tbody>
                {orders.filter((o) => !o.cancelledAt).map((order) => {
                  const items = itemsByOrder[order.id] ?? [];
                  const summary = deriveOrderStatus(items);
                  const credit = creditForOrder(order.id);
                  const due = dueByOrder.get(order.id) ?? 0;
                  const expanded = expandedOrderId === order.id;

                  return (
                    <Fragment key={order.id}>
                      <tr>
                        <td style={tdStyle}>{order.number}</td>
                        <td style={tdStyle}>{customerName(order.customerId)}</td>
                        <td style={tdStyle}>
                          {summary.totalCount > 0
                            ? `${AGGREGATE_STATUS_LABELS[summary.status]} (${summary.pickedUpCount}/${summary.totalCount})`
                            : order.closedAt
                              ? t("serviceOrders.closedStatus")
                              : "—"}
                        </td>
                        <td style={tdStyle}>
                          <span style={badgeStyle(order.paymentStatus === "paid" ? "ok" : "warning")}>
                            {PAYMENT_STATUS_LABELS[order.paymentStatus] ?? order.paymentStatus}
                          </span>
                        </td>
                        <td style={tdStyle}>
                          <button
                            style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                            onClick={() => toggleExpand(order.id)}
                          >
                            {expanded ? t("serviceOrders.close") : t("serviceOrders.detail")}
                          </button>
                        </td>
                      </tr>
                      {expanded && (
                        <tr>
                          <td style={tdStyle} colSpan={5}>
                            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                              {items.map((item) => (
                                <div
                                  key={item.id}
                                  style={{ display: "flex", alignItems: "center", gap: 12 }}
                                >
                                  <span style={{ flex: 1 }}>
                                    {item.quantity} x {item.description || t("serviceOrders.itemFallback")}
                                    {item.tagCode && (
                                      <span style={{ display: "block", fontSize: 12.5, color: "var(--color-text-muted)" }}>
                                        {t("serviceOrders.tagLabel")} <strong>{item.tagCode}</strong>
                                      </span>
                                    )}
                                    {lostItemIds.has(item.id) && (
                                      <span style={{ display: "block", marginTop: 4 }}>
                                        <span style={badgeStyle("warning")}>{t("serviceOrders.lostItem")}</span>
                                      </span>
                                    )}
                                    {item.conditionNotes && (
                                      <span style={{ display: "block", fontSize: 12.5, color: "var(--color-text-muted)" }}>
                                        {t("serviceOrders.condition")} : {item.conditionNotes}
                                      </span>
                                    )}
                                  </span>
                                  <select
                                    style={{ ...inputStyle, width: 160, marginTop: 0 }}
                                    value={item.status}
                                    disabled={lostItemIds.has(item.id)}
                                    onChange={(e) =>
                                      handleStatusChange(item, e.target.value as ServiceOrderItemStatus)
                                    }
                                  >
                                    {ITEM_STATUSES.map((s) => (
                                      <option key={s} value={s}>
                                        {ITEM_STATUS_LABELS[s]}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              ))}

                              {items.some((i) => i.tagCode) && (
                                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                                  <button
                                    style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                                    disabled={!printer.connected}
                                    title={!printer.connected ? t("serviceOrders.printerRequiredTooltip") : undefined}
                                    onClick={async () => {
                                      setTrackError(null);
                                      try {
                                        await printer.print(
                                          buildGarmentLabelsEscPos(
                                            garmentLabels(items, order.number, customerName(order.customerId), order.promisedDate ?? undefined, businessSettings?.businessName ?? undefined),
                                          ),
                                        );
                                      } catch (err) {
                                        setTrackError(err instanceof Error ? err.message : t("serviceOrders.printError"));
                                      }
                                    }}
                                  >
                                    {t("serviceOrders.labels.reprint")}
                                  </button>
                                  <button
                                    style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}
                                    onClick={async () => {
                                      await saveGeneratedFile(
                                        buildGarmentLabelsPdf(
                                          garmentLabels(items, order.number, customerName(order.customerId), order.promisedDate ?? undefined, businessSettings?.businessName ?? undefined),
                                        ),
                                        `etiquettes-${order.number}-${timestampForFilename()}.pdf`,
                                      );
                                    }}
                                  >
                                    {t("serviceOrders.labels.pdf")}
                                  </button>
                                </div>
                              )}

                              {summary.status === "ready" && customerPhone(order.customerId) && (
                                <button
                                  style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14, alignSelf: "flex-start" }}
                                  onClick={() => {
                                    const phone = customerPhone(order.customerId)!;
                                    const message = t("whatsapp.serviceOrderReady", {
                                      customerName: customerName(order.customerId),
                                      orderNumber: order.number,
                                      business: businessSettings?.businessName ?? t("whatsapp.defaultBusinessName"),
                                    });
                                    void openWhatsApp(phone, businessSettings?.whatsappCountryCode, message);
                                  }}
                                >
                                  {t("serviceOrders.notifyWhatsapp")}
                                </button>
                              )}

                              {order.notes && (
                                <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("serviceOrders.notesLabel")} {order.notes}</p>
                              )}
                              {order.promisedDate && (
                                <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
                                  {t("serviceOrders.promisedPickup")} {order.promisedDate}
                                </p>
                              )}

                              {due > 0.01 && (
                                <div
                                  style={{
                                    borderTop: "1px solid var(--color-border)",
                                    paddingTop: 12,
                                    display: "flex",
                                    alignItems: "center",
                                    gap: 8,
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <span>{t("serviceOrders.balanceDue")} {formatAmount(due)}</span>
                                  <input
                                    type="number" step="any"
                                    style={{ ...inputStyle, width: 90, marginTop: 0 }}
                                    value={repayAmount}
                                    onChange={(e) => setRepayAmount(e.target.value)}
                                    placeholder={String(due)}
                                  />
                                  <select style={{ ...inputStyle, width: "auto", marginTop: 0 }} value={payMethod} onChange={(e) => setPayMethod(e.target.value as ServiceOrderPaymentMethod)}>
                                    {PAYMENT_METHODS.filter((m) => m.value !== "credit").map((m) => (
                                      <option key={m.value} value={m.value}>{m.label}</option>
                                    ))}
                                  </select>
                                  <button
                                    style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                                    onClick={() => handlePayDue(order.id, due)}
                                    disabled={repaying}
                                  >
                                    {t("serviceOrders.collectDue")}
                                  </button>
                                  <span style={{ flexBasis: "100%", fontSize: 12.5, color: "var(--color-text-muted)" }}>{t("serviceOrders.dueHint")}</span>
                                </div>
                              )}

                              {credit && (
                                <div
                                  style={{
                                    borderTop: "1px solid var(--color-border)",
                                    paddingTop: 12,
                                    display: "flex",
                                    alignItems: "center",
                                    gap: 8,
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <span>{t("serviceOrders.remainingBalance")} {formatAmount(credit.remainingBalance)}</span>
                                  <input
                                    type="number" step="any"
                                    style={{ ...inputStyle, width: 90, marginTop: 0 }}
                                    value={repayAmount}
                                    onChange={(e) => setRepayAmount(e.target.value)}
                                    placeholder={credit.remainingBalance.toFixed(0)}
                                  />
                                  <select
                                    aria-label={t("serviceOrders.paymentMethod")}
                                    style={{ ...inputStyle, width: "auto", marginTop: 0 }}
                                    value={repayMethod}
                                    onChange={(e) => setRepayMethod(e.target.value as ServiceOrderPaymentMethod)}
                                  >
                                    {PAYMENT_METHODS.filter((m) => m.value !== "credit").map((m) => (
                                      <option key={m.value} value={m.value}>{m.label}</option>
                                    ))}
                                  </select>
                                  <button
                                    style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                                    onClick={() => handleRepay(credit)}
                                    disabled={repaying}
                                  >
                                    {t("serviceOrders.collectBalance")}
                                  </button>
                                </div>
                              )}
                              {repayError && <p style={{ color: "var(--color-danger)" }}>{repayError}</p>}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {orders.length === 0 && (
                  <tr>
                    <td style={tdStyle} colSpan={5}>
                      {t("serviceOrders.noTickets")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {view === "history" && (
        <div style={cardStyle}>
          <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>
            {t("serviceOrders.historyHint")}
          </p>
          <div className="table-scroll">
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("serviceOrders.ticket")}</th>
                  <th style={thStyle}>{t("serviceOrders.customer")}</th>
                  <th style={thStyle}>{t("serviceOrders.total")}</th>
                  <th style={thStyle}>{t("serviceOrders.payment")}</th>
                  <th style={thStyle}></th>
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => {
                  const expanded = expandedOrderId === order.id;

                  return (
                    <Fragment key={order.id}>
                      <tr>
                        <td style={tdStyle}>
                          {order.number}{" "}
                          {order.cancelledAt && <span style={badgeStyle("danger")}>{t("serviceOrders.cancel.tag")}</span>}
                        </td>
                        <td style={tdStyle}>{customerName(order.customerId)}</td>
                        <td style={tdStyle}>{formatAmount(order.total)}</td>
                        <td style={tdStyle}>
                          <span style={badgeStyle(order.paymentStatus === "paid" ? "ok" : "warning")}>
                            {PAYMENT_STATUS_LABELS[order.paymentStatus] ?? order.paymentStatus}
                          </span>
                        </td>
                        <td style={tdStyle}>
                          <button
                            style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                            disabled={!!order.cancelledAt}
                            onClick={() => historyToggleExpand(order)}
                          >
                            {expanded ? t("serviceOrders.close") : t("serviceOrders.correct")}
                          </button>
                        </td>
                      </tr>
                      {expanded && (
                        <tr>
                          <td style={tdStyle} colSpan={5}>
                            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                              <label>
                                {t("serviceOrders.customer")}
                                <SearchableSelect
                                  value={editCustomerId}
                                  onChange={setEditCustomerId}
                                  options={customers.map((c) => ({ value: String(c.id), label: c.fullName }))}
                                  emptyLabel={t("serviceOrders.noCustomerEditOption")}
                                  placeholder={t("serviceOrders.searchCustomerPlaceholder")}
                                />
                              </label>
                              <label>
                                {t("serviceOrders.promisedDate")}
                                <input
                                  style={inputStyle}
                                  type="date"
                                  value={editPromisedDate}
                                  onChange={(e) => setEditPromisedDate(e.target.value)}
                                />
                              </label>
                              <label>
                                {t("serviceOrders.notes")}
                                <textarea
                                  style={{ ...inputStyle, minHeight: 60 }}
                                  value={editNotes}
                                  onChange={(e) => setEditNotes(e.target.value)}
                                />
                              </label>

                              <div className="table-scroll">
                                <table style={tableStyle}>
                                  <thead>
                                    <tr>
                                      <th style={thStyle}>{t("serviceOrders.description")}</th>
                                      <th style={thStyle}>{t("serviceOrders.quantity")}</th>
                                      <th style={thStyle}>{t("serviceOrders.unitPrice")}</th>
                                      <th style={thStyle}>{t("serviceOrders.taxRatePercent")}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {editItems.map((item) => (
                                      <tr key={item.id}>
                                        <td style={tdStyle}>
                                          <input
                                            style={{ ...inputStyle, marginTop: 0 }}
                                            value={item.description}
                                            onChange={(e) =>
                                              updateEditItem(item.id, { description: e.target.value })
                                            }
                                          />
                                        </td>
                                        <td style={tdStyle}>
                                          <input
                                            type="number"
                                            min={1}
                                            value={item.quantity}
                                            onChange={(e) =>
                                              updateEditItem(item.id, { quantity: Number(e.target.value) })
                                            }
                                            style={{ ...inputStyle, width: 60, marginTop: 0 }}
                                          />
                                        </td>
                                        <td style={tdStyle}>
                                          <input
                                            type="number" step="any"
                                            min={0}
                                            value={item.unitPrice}
                                            onChange={(e) =>
                                              updateEditItem(item.id, { unitPrice: Number(e.target.value) })
                                            }
                                            style={{ ...inputStyle, width: 90, marginTop: 0 }}
                                          />
                                        </td>
                                        <td style={tdStyle}>
                                          <input
                                            type="number" step="any"
                                            min={0}
                                            value={item.taxRate}
                                            onChange={(e) =>
                                              updateEditItem(item.id, { taxRate: Number(e.target.value) })
                                            }
                                            style={{ ...inputStyle, width: 70, marginTop: 0 }}
                                          />
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>

                              {historyError && <p style={{ color: "var(--color-danger)" }}>{historyError}</p>}

                              <button
                                style={primaryButtonStyle}
                                onClick={() => handleSaveHistory(order.id)}
                                disabled={savingHistory}
                              >
                                {savingHistory ? t("serviceOrders.saving") : t("serviceOrders.save")}
                              </button>

                              {cancelOrderId === order.id ? (
                                <div style={{ display: "flex", flexDirection: "column", gap: 8, borderTop: "1px dashed var(--color-rule-strong)", paddingTop: 12 }}>
                                  <label>
                                    {t("serviceOrders.cancel.reason")}
                                    <input style={inputStyle} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
                                  </label>
                                  {cancelError && <p style={{ color: "var(--color-danger)", margin: 0 }}>{cancelError}</p>}
                                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                                    <button
                                      style={{ ...primaryButtonStyle, background: "var(--color-danger)" }}
                                      disabled={!cancelReason.trim()}
                                      onClick={() => handleCancel(order.id)}
                                    >
                                      {t("serviceOrders.cancel.confirm")}
                                    </button>
                                    <button
                                      style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}
                                      onClick={() => setCancelOrderId(null)}
                                    >
                                      {t("serviceOrders.close")}
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <button
                                  style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-danger)", color: "var(--color-danger)", alignSelf: "flex-start" }}
                                  onClick={() => {
                                    setCancelOrderId(order.id);
                                    setCancelReason("");
                                    setCancelError(null);
                                  }}
                                >
                                  {t("serviceOrders.cancel.button")}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                {orders.length === 0 && (
                  <tr>
                    <td style={tdStyle} colSpan={5}>
                      {t("serviceOrders.noTickets")}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </main>
  );
}

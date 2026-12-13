import { RefundModal } from "../journals/RefundModal";
import { serialReceiptNotes } from "../telephonie/serialNotes";
import { useAuth } from "../auth/useAuth";
import { formatAmount } from "../../lib/format";
import {
  getSettings,
  listAllVariants,
  listCustomers,
  listFneCreditNotesBySale,
  type FneCreditNote,
  listProducts,
  listSaleItems,
  listSalePayments,
  getPrepaidAmountForSale,
  listSaleSerials,
  listSales,
  listStores,
  listUsers,
  packTrace,
  type PaymentMethod,
  hasPermission,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { buildReceiptPdf, type ReceiptData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { FilterBar } from "../../components/FilterBar";
import { SearchableSelect } from "../../components/SearchableSelect";
import { inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { saveGeneratedFile } from "../../lib/saveFile";
import { formatDateTime } from "../../lib/dateTime";
import { variantDisplayName } from "../../lib/variantLabel";

type Sale = typeof schema.sales.$inferSelect;
type Payment = typeof schema.payments.$inferSelect;
type Product = typeof schema.products.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;
type Customer = typeof schema.customers.$inferSelect;
type User = Awaited<ReturnType<typeof listUsers>>[number];

function timestampForFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

interface FilterState {
  from: string;
  to: string;
  userId: string;
  storeId: string;
  customerId: string;
  paymentMethod: string;
  search: string;
}
const PAGE_SIZE = 100;
const EMPTY_FILTERS: FilterState = {
  from: "",
  to: "",
  userId: "",
  storeId: "",
  customerId: "",
  paymentMethod: "",
  search: "",
};

export function SalesHistoryPage() {
  const db = useDatabase();
  const { t } = useTranslation();
  const PAYMENT_STATUS_LABELS: Record<string, string> = {
    paid: t("common.paymentStatus.paid"),
    partial: t("common.paymentStatus.partial"),
    credit: t("common.paymentStatus.credit"),
  };
  const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
    cash: t("sales.paymentMethods.cash"),
    card: t("sales.paymentMethods.card"),
    mobile_money: t("sales.paymentMethods.mobile_money"),
    credit: t("sales.paymentMethods.credit"),
  };
  const [sales, setSales] = useState<Sale[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [creditNotes, setCreditNotes] = useState<Map<number, FneCreditNote[]>>(new Map());
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [stores, setStores] = useState<Awaited<ReturnType<typeof listStores>>>([]);
  const [multiStoreEnabled, setMultiStoreEnabled] = useState(false);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  const [reportError, setReportError] = useState<string | null>(null);
  const [generatingSaleId, setGeneratingSaleId] = useState<number | null>(null);
  const { user } = useAuth();
  const canRefund = !!user && hasPermission(user.permissions, "manage_refunds");
  const [refundingSale, setRefundingSale] = useState<Sale | null>(null);

  const refreshReference = useCallback(async () => {
    const [productRows, variantRows, userRows, customerRows, storeRows, businessSettings] =
      await Promise.all([
        listProducts(db),
        listAllVariants(db),
        listUsers(db),
        listCustomers(db),
        listStores(db),
        getSettings(db),
      ]);
    setProducts(productRows);
    setVariants(variantRows);
    setUsers(userRows);
    setCustomers(customerRows);
    setStores(storeRows);
    setSettings(businessSettings);
    setMultiStoreEnabled(businessSettings.multiStoreEnabled);
  }, [db]);

  useEffect(() => {
    refreshReference();
  }, [refreshReference]);

  // Les ventes s'affichent par pages (les plus récentes d'abord) : sur un historique de
  // plusieurs dizaines de milliers de ventes, tout charger et tout dessiner d'un coup
  // rendait la page lente. On lit une ligne de plus que la page pour savoir s'il y en a d'autres.
  const [pageLimit, setPageLimit] = useState(PAGE_SIZE);
  const [hasMore, setHasMore] = useState(false);

  const refreshSales = useCallback(async () => {
    const found = await listSales(db, {
      limit: pageLimit + 1,
      from: filters.from || undefined,
      to: filters.to || undefined,
      userId: filters.userId ? Number(filters.userId) : undefined,
      storeId: filters.storeId ? Number(filters.storeId) : undefined,
      customerId: filters.customerId ? Number(filters.customerId) : undefined,
      paymentMethod: filters.paymentMethod || undefined,
      search: filters.search || undefined,
    });
    const rows = found.slice(0, pageLimit);
    setHasMore(found.length > pageLimit);
    setPayments(await listSalePayments(db, rows.map((r) => r.id)));
    setCreditNotes(await listFneCreditNotesBySale(db, rows.map((r) => r.id)));
    setSales(rows);
  }, [db, filters, pageLimit]);

  // Un changement de filtre revient à la première page.
  useEffect(() => {
    setPageLimit(PAGE_SIZE);
  }, [filters]);

  useEffect(() => {
    refreshSales();
  }, [refreshSales]);

  const userName = (userId: number) => users.find((u) => u.id === userId)?.fullName ?? "—";
  const customerName = (customerId: number | null) => customers.find((c) => c.id === customerId)?.fullName ?? null;
  const storeName = (storeId: number | null) => stores.find((s) => s.id === storeId)?.name ?? "—";
  const variantLabel = (variantId: number) => {
    const variant = variants.find((v) => v.id === variantId);
    const product = products.find((p) => p.id === variant?.productId);
    return product?.name ?? "—";
  };
  const paymentBySaleId = useMemo(() => new Map(payments.map((p) => [p.referenceId, p] as const)), [payments]);
  const paymentForSale = (saleId: number) => paymentBySaleId.get(saleId);

  const customerOptions = useMemo(
    () => customers.map((c) => ({ value: String(c.id), label: c.fullName })),
    [customers],
  );

  const handleGenerateReport = async (sale: Sale) => {
    setReportError(null);
    setGeneratingSaleId(sale.id);
    try {
      const items = await listSaleItems(db, sale.id);
      const payment = paymentForSale(sale.id);
      // Acompte versé avant la vente (commande) : il fait partie de ce que le client a payé.
      const prepaid = await getPrepaidAmountForSale(db, sale.id);
      const serialNotes = serialReceiptNotes(t, await listSaleSerials(db, sale.id));
      const receiptData: ReceiptData = {
        businessName: settings?.businessName ?? undefined,
        businessAddress: settings?.address ?? undefined,
        businessPhone: settings?.phone ?? undefined,
        businessEmail: settings?.email ?? undefined,
        logoDataUrl: settings?.logoDataUrl ?? undefined,
        columns: settings?.receiptColumns,
        saleNumber: sale.number,
        date: formatDateTime(sale.createdAt),
        cashierName: userName(sale.userId),
        customerName: customerName(sale.customerId) ?? undefined,
        fneStatus: (sale.fneStatus as ReceiptData["fneStatus"]) ?? undefined,
        fneReference: sale.fneReference ?? undefined,
        prescriptionRef: sale.prescriptionRef ?? undefined,
        notes: serialNotes.length > 0 ? serialNotes : undefined,
        lines: items.map((item) => {
          // Ligne vendue en conditionnement : « 1 × carton », comme sur le ticket de caisse.
          const pack = packTrace(item, item.unitPrice);
          if (!pack) return { label: variantLabel(item.variantId), quantity: item.quantity, unitPrice: item.unitPrice, total: item.total };
          const variant = variants.find((v) => v.id === item.variantId);
          const product = variant ? variantDisplayName(variant, variantLabel(item.variantId)) : variantLabel(item.variantId);
          return { label: t("sales.packLineLabel", { product, pack: pack.name }), quantity: pack.count, unitPrice: pack.price, total: item.total };
        }),
        subtotal: sale.subtotal,
        discount: sale.discount,
        tax: sale.taxTotal,
        total: sale.total,
        paymentMethod: payment?.method ?? "cash",
        amountPaid: prepaid > 0 ? prepaid + (payment?.amount ?? 0) : (payment?.amount ?? sale.total),
      };
      const blob = buildReceiptPdf(receiptData);
      await saveGeneratedFile(blob, `rapport-vente-${sale.number}-${timestampForFilename()}.pdf`);
    } catch (err) {
      setReportError(err instanceof Error ? err.message : t("salesHistory.reportError"));
    } finally {
      setGeneratingSaleId(null);
    }
  };

  return (
    <main style={pageStyle}>
      <h1>{t("salesHistory.title")}</h1>

      {reportError && <div style={{ color: "var(--color-danger)" }}>{reportError}</div>}

      <FilterBar
        from={filters.from}
        onFromChange={(v) => setFilters((f) => ({ ...f, from: v }))}
        to={filters.to}
        onToChange={(v) => setFilters((f) => ({ ...f, to: v }))}
        search={filters.search}
        onSearchChange={(v) => setFilters((f) => ({ ...f, search: v }))}
        searchPlaceholder={t("salesHistory.searchPlaceholder")}
        onReset={() => setFilters(EMPTY_FILTERS)}
      >
        <label>
          {t("salesHistory.seller")}
          <select
            style={inputStyle}
            value={filters.userId}
            onChange={(e) => setFilters((f) => ({ ...f, userId: e.target.value }))}
          >
            <option value="">{t("salesHistory.all")}</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.fullName}
              </option>
            ))}
          </select>
        </label>
        {multiStoreEnabled && (
          <label>
            {t("salesHistory.store")}
            <select
              style={inputStyle}
              value={filters.storeId}
              onChange={(e) => setFilters((f) => ({ ...f, storeId: e.target.value }))}
            >
              <option value="">{t("salesHistory.allStores")}</option>
              {stores.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {t("salesHistory.paymentMethod")}
          <select
            style={inputStyle}
            value={filters.paymentMethod}
            onChange={(e) => setFilters((f) => ({ ...f, paymentMethod: e.target.value }))}
          >
            <option value="">{t("salesHistory.all")}</option>
            {Object.entries(PAYMENT_METHOD_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label style={{ minWidth: 220 }}>
          {t("salesHistory.customer")}
          <SearchableSelect
            options={customerOptions}
            value={filters.customerId}
            onChange={(v) => setFilters((f) => ({ ...f, customerId: v }))}
            placeholder={t("salesHistory.allCustomers")}
            emptyLabel={t("salesHistory.noCustomer")}
          />
        </label>
      </FilterBar>

      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("salesHistory.number")}</th>
              <th style={thStyle}>{t("salesHistory.date")}</th>
              <th style={thStyle}>{t("salesHistory.customer")}</th>
              {multiStoreEnabled && <th style={thStyle}>{t("salesHistory.store")}</th>}
              <th style={thStyle}>{t("salesHistory.seller")}</th>
              <th style={thStyle}>{t("salesHistory.paymentMethod")}</th>
              <th style={thStyle}>{t("salesHistory.total")}</th>
              <th style={thStyle}>{t("salesHistory.status")}</th>
              <th style={thStyle}>{t("salesHistory.report")}</th>
            </tr>
          </thead>
          <tbody>
            {sales.map((sale) => (
              <tr key={sale.id}>
                <td style={tdStyle}>{sale.number}</td>
                <td style={tdStyle}>{formatDateTime(sale.createdAt)}</td>
                <td style={tdStyle}>{customerName(sale.customerId) ?? "—"}</td>
                {multiStoreEnabled && <td style={tdStyle}>{storeName(sale.storeId)}</td>}
                <td style={tdStyle}>{userName(sale.userId)}</td>
                <td style={tdStyle}>
                  {(() => {
                    const method = paymentForSale(sale.id)?.method;
                    return method ? (PAYMENT_METHOD_LABELS[method as PaymentMethod] ?? method) : "—";
                  })()}
                </td>
                <td style={tdStyle}>{formatAmount(sale.total)}</td>
                <td style={tdStyle}>{sale.status === "refunded" ? t("salesHistory.refunded") : (PAYMENT_STATUS_LABELS[sale.paymentStatus] ?? sale.paymentStatus)}
                  {creditNotes.get(sale.id)?.map((note) => (
                    <div key={note.refundId} style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                      {note.status === "certified"
                        ? t("salesHistory.creditNoteCertified", { reference: note.reference })
                        : t(`salesHistory.creditNote.${note.status}`)}
                    </div>
                  ))}
                </td>
                <td style={tdStyle}>
                  <button
                    style={{ ...primaryButtonStyle, padding: "6px 12px" }}
                    disabled={generatingSaleId === sale.id}
                    onClick={() => handleGenerateReport(sale)}
                  >
                    {generatingSaleId === sale.id ? t("salesHistory.generating") : t("salesHistory.report")}
                  </button>
                  {canRefund && sale.status !== "refunded" && (
                    <button
                      style={{ ...primaryButtonStyle, padding: "6px 12px", marginLeft: 8, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}
                      onClick={() => setRefundingSale(sale)}
                    >
                      {t("journals.sales.refund")}
                    </button>
                  )}
                </td>
              </tr>
            ))}
            {sales.length === 0 && (
              <tr>
                <td style={tdStyle} colSpan={8 + (multiStoreEnabled ? 1 : 0)}>
                  {t("salesHistory.noSales")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {hasMore && (
        <div style={{ textAlign: "center", marginTop: 12 }}>
          <button
            type="button"
            style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}
            onClick={() => setPageLimit((n) => n + PAGE_SIZE)}
          >
            {t("salesHistory.loadMore")}
          </button>
        </div>
      )}
      {refundingSale && (
        <RefundModal
          sale={refundingSale}
          variantLabel={variantLabel}
          onClose={() => setRefundingSale(null)}
          onDone={refreshSales}
        />
      )}
    </main>
  );
}

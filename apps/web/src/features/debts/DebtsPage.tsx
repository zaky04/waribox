import { formatAmount } from "../../lib/format";
import {
  DEBT_PAYMENT_METHODS,
  getConsignmentTotals,
  getDebtPaymentHistory,
  listAllVariants,
  listProducts,
  listPurchases,
  listSupplierDebts,
  listSuppliers,
  recordDebtPayment,
  type DebtPaymentMethod,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { Fragment, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import {
  badgeStyle,
  inputStyle,
  pageStyle,
  primaryButtonStyle,
  secondaryButtonStyle,
  tableStyle,
  tdStyle,
  thStyle,
} from "../../components/sharedStyles";
import { PaymentHistoryModal } from "../../components/PaymentHistoryModal";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { formatDateTime } from "../../lib/dateTime";

type Debt = typeof schema.supplierDebts.$inferSelect;
type Supplier = typeof schema.suppliers.$inferSelect;
type Purchase = typeof schema.purchases.$inferSelect;
type PurchaseItem = typeof schema.purchaseItems.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;
type Product = typeof schema.products.$inferSelect;

export function DebtsPage() {
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const { t } = useTranslation();

  const STATUS_LABELS: Record<string, string> = {
    open: t("common.debtCreditStatus.open"),
    partial: t("common.debtCreditStatus.partial"),
    settled: t("common.debtCreditStatus.settled"),
  };

  const [debts, setDebts] = useState<Debt[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [purchaseItems, setPurchaseItems] = useState<PurchaseItem[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [showSettled, setShowSettled] = useState(false);
  // Ce qui est dû aux déposants (dépôt-vente) se règle sur sa propre page : signalé ici pour ne pas l'oublier.
  const [consignmentDue, setConsignmentDue] = useState(0);

  const [payingId, setPayingId] = useState<number | null>(null);
  const [historyId, setHistoryId] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<DebtPaymentMethod>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    const [debtRows, supplierRows, purchaseRows, purchaseItemRows, variantRows, productRows] =
      await Promise.all([
        listSupplierDebts(db, currentStoreId ?? undefined),
        listSuppliers(db),
        listPurchases(db, currentStoreId ?? undefined),
        db.select().from(schema.purchaseItems),
        listAllVariants(db),
        listProducts(db),
      ]);
    setConsignmentDue((await getConsignmentTotals(db, currentStoreId ?? undefined)).payable);
    setDebts(debtRows);
    setSuppliers(supplierRows);
    setPurchases(purchaseRows);
    setPurchaseItems(purchaseItemRows);
    setVariants(variantRows);
    setProducts(productRows);
  }, [db, currentStoreId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const supplierName = (id: number) => suppliers.find((s) => s.id === id)?.name ?? "—";
  const purchaseNumber = (id: number | null) => purchases.find((p) => p.id === id)?.number ?? "—";
  const articleSummary = (purchaseId: number | null) => {
    if (!purchaseId) return "—";
    const names = purchaseItems
      .filter((i) => i.purchaseId === purchaseId)
      .map((i) => {
        const variant = variants.find((v) => v.id === i.variantId);
        const product = variant ? products.find((p) => p.id === variant.productId) : undefined;
        return product?.name ?? "Article";
      });
    return names.length > 0 ? names.join(", ") : "—";
  };

  const visibleDebts = debts.filter((d) => showSettled || d.status !== "settled");

  // Retrouvée dans la liste de la boutique courante : un changement de boutique ferme le panneau.
  const historyDebt = debts.find((d) => d.id === historyId);
  const loadHistory = useCallback(async () => {
    if (!user || historyId === null) return { payments: [], reducedWithoutPayment: 0 };
    const payments = await getDebtPaymentHistory(db, historyId, user.permissions, currentStoreId ?? undefined);
    return { payments, reducedWithoutPayment: 0 };
  }, [db, historyId, user, currentStoreId]);

  const startPayment = (debt: Debt) => {
    setPayingId(debt.id);
    setAmount(String(debt.remainingBalance));
    setMethod("cash");
    setError(null);
  };

  const handleSubmit = async (debt: Debt) => {
    setError(null);
    if (!user) return;
    const value = Number(amount);
    if (!value || value <= 0) {
      setError(t("debts.errors.amountPositive"));
      return;
    }

    setSaving(true);
    try {
      await approval.run((a) => recordDebtPayment(db, { debtId: debt.id, amount: value, method, mobile: toMobileChannel(method, mobileChannel), userId: user.id, approval: a }, user.permissions));
      setPayingId(null);
      setAmount("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("debts.errors.paymentFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h1>{t("debts.title")}</h1>
        <button
          style={{
            ...primaryButtonStyle,
            background: showSettled ? "var(--gradient-accent)" : "transparent",
            color: showSettled ? "var(--color-on-accent)" : "var(--color-text)",
            border: showSettled ? "none" : "1px solid var(--color-border)",
          }}
          onClick={() => setShowSettled((v) => !v)}
        >
          {showSettled ? t("debts.hideSettled") : t("debts.showSettled")}
        </button>
      </div>

      {consignmentDue > 0 && <p>{t("consignment.debtsNotice", { amount: formatAmount(consignmentDue) })}</p>}

      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("debts.date")}</th>
              <th style={thStyle}>{t("debts.supplier")}</th>
              <th style={thStyle}>{t("debts.purchase")}</th>
              <th style={thStyle}>{t("debts.article")}</th>
              <th style={thStyle}>{t("debts.originalAmount")}</th>
              <th style={thStyle}>{t("debts.remainingBalance")}</th>
              <th style={thStyle}>{t("debts.status")}</th>
              <th style={thStyle}></th>
            </tr>
          </thead>
          <tbody>
            {visibleDebts.map((debt) => (
              <Fragment key={debt.id}>
                <tr>
                  <td style={tdStyle}>{formatDateTime(debt.createdAt)}</td>
                  <td style={tdStyle}>{supplierName(debt.supplierId)}</td>
                  <td style={tdStyle}>{purchaseNumber(debt.purchaseId)}</td>
                  <td style={tdStyle}>{articleSummary(debt.purchaseId)}</td>
                  <td style={tdStyle}>{formatAmount(debt.originalAmount)}</td>
                  <td style={tdStyle}>{formatAmount(debt.remainingBalance)}</td>
                  <td style={tdStyle}>
                    <span style={badgeStyle(debt.status === "settled" ? "ok" : "warning")}>
                      {STATUS_LABELS[debt.status] ?? debt.status}
                    </span>
                  </td>
                  <td style={tdStyle}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <button style={secondaryButtonStyle} onClick={() => setHistoryId(debt.id)}>
                        {t("paymentHistory.open")}
                      </button>
                      {debt.status !== "settled" && payingId !== debt.id && (
                        <button
                          style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                          onClick={() => startPayment(debt)}
                        >
                          {t("debts.recordPayment")}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
                {/* Sur sa propre ligne : dans la dernière colonne, le formulaire élargissait le tableau et sortait
                    d'un écran étroit. */}
                {debt.status !== "settled" && payingId === debt.id && (
                  <tr>
                    <td style={tdStyle} colSpan={8}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
                        <input
                          type="number" step="any"
                          style={{ ...inputStyle, width: 120, marginTop: 0 }}
                          value={amount}
                          onChange={(e) => setAmount(e.target.value)}
                        />
                        <select
                          style={{ ...inputStyle, width: "auto", marginTop: 0 }}
                          aria-label={t("debts.paymentMethod")}
                          value={method}
                          onChange={(e) => setMethod(e.target.value as DebtPaymentMethod)}
                        >
                          {DEBT_PAYMENT_METHODS.map((m) => (
                            <option key={m} value={m}>
                              {t(`expenses.paymentMethods.${m}`)}
                            </option>
                          ))}
                        </select>
                        <MobileAccountField method={method} value={mobileChannel} onChange={setMobileChannel} />
                        <button
                          style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                          onClick={() => handleSubmit(debt)}
                          disabled={saving}
                        >
                          {t("debts.confirm")}
                        </button>
                        <button
                          style={{ background: "transparent", border: "none", color: "var(--color-text-muted)", cursor: "pointer" }}
                          onClick={() => setPayingId(null)}
                        >
                          {t("debts.cancel")}
                        </button>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
            {visibleDebts.length === 0 && (
              <tr>
                <td style={tdStyle} colSpan={8}>
                  {t("debts.none")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {historyDebt && (
        <PaymentHistoryModal
          name={supplierName(historyDebt.supplierId)}
          direction="paid"
          load={loadHistory}
          onClose={() => setHistoryId(null)}
        />
      )}

      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
    </main>
  );
}

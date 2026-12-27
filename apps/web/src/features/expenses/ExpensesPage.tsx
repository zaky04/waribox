import { formatAmount } from "../../lib/format";
import {
  cancelExpense,
  createExpense,
  deleteExpense,
  getExpenseCategories,
  getExpenseCategoryDisplayName,
  getSettings,
  getExpensePhotoThreshold,
  getExpenseReceipt,
  hasPermission,
  listExpenses,
  listUsers,
  updateExpense,
  type ExpenseFilters,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { FilterBar } from "../../components/FilterBar";
import {
  cardStyle,
  inputStyle,
  pageStyle,
  primaryButtonStyle,
  tableStyle,
  tdStyle,
  thStyle,
} from "../../components/sharedStyles";
import { fileToThumbnail } from "../../lib/imageThumb";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

type Expense = Awaited<ReturnType<typeof listExpenses>>[number];
type User = { id: number; fullName: string };

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function ExpensesPage() {
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const { t } = useTranslation();
  const canManage = user ? hasPermission(user.permissions, "manage_expenses") : false;
  const canEdit = user ? hasPermission(user.permissions, "edit_expenses") : false;
  const canDelete = user ? hasPermission(user.permissions, "delete_expenses") : false;
  const approval = useApproval();

  const PAYMENT_METHODS: { value: string; label: string }[] = [
    { value: "cash", label: t("expenses.paymentMethods.cash") },
    { value: "card", label: t("expenses.paymentMethods.card") },
    { value: "mobile_money", label: t("expenses.paymentMethods.mobile_money") },
    { value: "bank_transfer", label: t("expenses.paymentMethods.bank_transfer") },
    { value: "other", label: t("expenses.paymentMethods.other") },
  ];

  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [users, setUsers] = useState<User[]>([]);

  const [filterFrom, setFilterFrom] = useState("");
  const [filterTo, setFilterTo] = useState("");
  const [filterCategory, setFilterCategory] = useState("");
  const [filterSearch, setFilterSearch] = useState("");

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [category, setCategory] = useState("");
  const [amount, setAmount] = useState("");
  const [expenseDate, setExpenseDate] = useState(isoDate(new Date()));
  const [paymentMethod, setPaymentMethod] = useState("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [note, setNote] = useState("");
  // Dépôt de gaz : photo du justificatif (prise à l'appareil), exigée au-dessus du seuil réglé dans Trésorerie.
  const [receipt, setReceipt] = useState("");
  const [photoThreshold, setPhotoThreshold] = useState(0);
  const [viewReceipt, setViewReceipt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Dépôt de gaz : une dépense s'annule avec un motif au lieu d'être supprimée.
  const [sector, setSector] = useState<string | null>(null);
  const [voiding, setVoiding] = useState<Expense | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [voidError, setVoidError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    const filters: ExpenseFilters = {
      from: filterFrom || undefined,
      to: filterTo || undefined,
      category: filterCategory || undefined,
      search: filterSearch || undefined,
      storeId: currentStoreId ?? undefined,
    };
    const [expenseRows, userRows] = await Promise.all([listExpenses(db, filters), listUsers(db)]);
    setExpenses(expenseRows);
    setUsers(userRows);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, filterFrom, filterTo, filterCategory, filterSearch, currentStoreId]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const userName = (id: number | null) => users.find((u) => u.id === id)?.fullName ?? "—";

  const resetForm = () => {
    setEditingId(null);
    setCategory("");
    setAmount("");
    setExpenseDate(isoDate(new Date()));
    setPaymentMethod("cash");
    setMobileChannel(NO_MOBILE_CHANNEL);
    setNote("");
    setReceipt("");
    setShowForm(false);
  };

  useEffect(() => {
    void getExpensePhotoThreshold(db).then(setPhotoThreshold, () => undefined);
    void getSettings(db).then((s) => setSector(s.sectorType), () => undefined);
  }, [db]);

  const startEdit = (expense: Expense) => {
    setEditingId(expense.id);
    setCategory(expense.category);
    setAmount(String(expense.amount));
    setExpenseDate(expense.expenseDate);
    setPaymentMethod(expense.paymentMethod ?? "cash");
    setMobileChannel(NO_MOBILE_CHANNEL);
    setNote(expense.note ?? "");
    setShowForm(true);
  };

  const handleSubmit = async () => {
    setError(null);
    if (!category.trim()) {
      setError(t("expenses.errors.categoryRequired"));
      return;
    }
    const value = Number(amount);
    if (!value || value <= 0) {
      setError(t("expenses.errors.amountPositive"));
      return;
    }

    setSaving(true);
    try {
      if (editingId) {
        await approval.run((a) =>
          updateExpense(db, editingId, {
            category: category.trim(),
            amount: value,
            expenseDate,
            paymentMethod,
            mobile: toMobileChannel(paymentMethod, mobileChannel),
            note: note.trim() || undefined,
            userId: user?.id,
            approval: a,
          }, user?.permissions ?? {}),
        );
      } else {
        await approval.run((a) =>
          createExpense(db, {
            category: category.trim(),
            amount: value,
            expenseDate,
            paymentMethod,
            mobile: toMobileChannel(paymentMethod, mobileChannel),
            note: note.trim() || undefined,
            receiptImage: receipt || undefined,
            userId: user?.id,
            storeId: currentStoreId ?? undefined,
            approval: a,
          }, user?.permissions ?? {}),
        );
      }
      resetForm();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("expenses.errors.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (expense: Expense) => {
    if (!window.confirm(t("expenses.confirmDelete", { category: expense.category, amount: expense.amount }))) {
      return;
    }
    try {
      await approval.run((a) => deleteExpense(db, expense.id, user?.permissions ?? {}, user?.id, a));
    } catch (err) {
      window.alert(err instanceof Error ? err.message : String(err));
    }
    await refresh();
  };

  const gasDepot = sector === "gaz";
  const categories = getExpenseCategories(sector);
  const closeVoid = () => {
    setVoiding(null);
    setVoidReason("");
    setVoidError(null);
  };

  const handleVoid = async () => {
    if (!voiding || !user) return;
    setVoidError(null);
    setSaving(true);
    try {
      await approval.run((a) => cancelExpense(db, { id: voiding.id, reason: voidReason, userId: user.id, approval: a }, user.permissions));
      closeVoid();
      await refresh();
    } catch (err) {
      setVoidError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h1>{t("expenses.title")}</h1>
        {canManage && (
          <button style={primaryButtonStyle} onClick={() => (showForm ? resetForm() : setShowForm(true))}>
            {showForm ? t("expenses.cancel") : t("expenses.new")}
          </button>
        )}
      </div>

      {showForm && (
        <div style={cardStyle}>
          <label>
            {t("expenses.category")}
            <input
              style={inputStyle}
              list="expense-categories"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder={t("expenses.categoryPlaceholder")}
            />
            <datalist id="expense-categories">
              {categories.map((c) => (
                <option key={c} value={c} label={getExpenseCategoryDisplayName(c)} />
              ))}
            </datalist>
          </label>
          <label>
            {t("expenses.amount")}
            <input
              style={inputStyle}
              type="number" step="any"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <label>
            {t("expenses.expenseDate")}
            <input
              style={inputStyle}
              type="date"
              value={expenseDate}
              onChange={(e) => setExpenseDate(e.target.value)}
            />
          </label>
          <label>
            {t("expenses.paymentMethod")}
            <select style={inputStyle} value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
              {PAYMENT_METHODS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
            <MobileAccountField method={paymentMethod} value={mobileChannel} onChange={setMobileChannel} optional={editingId != null} />
          </label>
          <label>
            {t("expenses.note")}
            <input style={inputStyle} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          {photoThreshold > 0 && !editingId && (
            <label>
              {t("gas.expenseReceipt.receipt")}
              {Number(amount) > photoThreshold && <small style={{ display: "block", color: "var(--color-danger)" }}>{t("gas.expenseReceipt.receiptRequired", { amount: formatAmount(photoThreshold) })}</small>}
              {/* `capture` ouvre directement l'appareil photo sur téléphone ; un ordinateur propose un fichier. */}
              <input
                style={inputStyle}
                type="file"
                accept="image/*"
                capture="environment"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void fileToThumbnail(file, 400).then(setReceipt, () => setError(t("coreErrors.products.imageInvalid")));
                }}
              />
              {receipt && <img src={receipt} alt={t("gas.expenseReceipt.receipt")} style={{ width: 120, height: 120, borderRadius: 6, marginTop: 6 }} />}
            </label>
          )}

          {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

          <button style={primaryButtonStyle} onClick={handleSubmit} disabled={saving}>
            {saving ? t("expenses.saving") : editingId ? t("expenses.saveChanges") : t("expenses.create")}
          </button>
        </div>
      )}

      <FilterBar
        from={filterFrom}
        onFromChange={setFilterFrom}
        to={filterTo}
        onToChange={setFilterTo}
        search={filterSearch}
        onSearchChange={setFilterSearch}
        searchPlaceholder={t("expenses.searchPlaceholder")}
        onReset={() => {
          setFilterFrom("");
          setFilterTo("");
          setFilterCategory("");
          setFilterSearch("");
        }}
      >
        <label>
          {t("expenses.category")}
          <select style={inputStyle} value={filterCategory} onChange={(e) => setFilterCategory(e.target.value)}>
            <option value="">{t("expenses.all")}</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {getExpenseCategoryDisplayName(c)}
              </option>
            ))}
          </select>
        </label>
      </FilterBar>

      {voiding && (
        <div style={cardStyle}>
          <strong>{t("expenses.voidTitle", { category: getExpenseCategoryDisplayName(voiding.category), amount: formatAmount(voiding.amount) })}</strong>
          <p>{t("expenses.voidHint")}</p>
          <label>
            {t("expenses.voidReason")}
            <input style={inputStyle} value={voidReason} onChange={(e) => setVoidReason(e.target.value)} autoFocus />
          </label>
          {voidError && <p style={{ color: "var(--color-danger)" }}>{voidError}</p>}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button style={primaryButtonStyle} onClick={() => void handleVoid()} disabled={saving || !voidReason.trim()}>{t("expenses.voidConfirm")}</button>
            <button style={primaryButtonStyle} onClick={closeVoid}>{t("expenses.voidClose")}</button>
          </div>
        </div>
      )}

      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("expenses.date")}</th>
              <th style={thStyle}>{t("expenses.category")}</th>
              <th style={thStyle}>{t("expenses.amount")}</th>
              <th style={thStyle}>{t("expenses.note")}</th>
              <th style={thStyle}>{t("expenses.user")}</th>
              <th style={thStyle}></th>
            </tr>
          </thead>
          <tbody>
            {expenses.map((expense) => (
              <tr key={expense.id}>
                <td style={tdStyle}>{expense.expenseDate}</td>
                <td style={tdStyle}>
                  {getExpenseCategoryDisplayName(expense.category)}
                  {expense.reversesExpenseId != null && <small style={{ display: "block", color: "var(--color-danger)" }}>{t("expenses.reversalTag")}</small>}
                  {expense.cancelledAt && <small style={{ display: "block", color: "var(--color-danger)" }}>{t("expenses.cancelled", { reason: expense.cancelReason ?? "" })}</small>}
                </td>
                <td style={{ ...tdStyle, textDecoration: expense.cancelledAt ? "line-through" : undefined }}>{formatAmount(expense.amount)}</td>
                <td style={tdStyle}>
                  {expense.note ?? "—"}
                  {expense.hasReceipt ? (
                    <>
                      {" "}
                      <button type="button" style={{ ...primaryButtonStyle, padding: "2px 8px", fontSize: 12 }} onClick={() => void getExpenseReceipt(db, expense.id).then(setViewReceipt)}>{t("gas.expenseReceipt.hasReceipt")}</button>
                    </>
                  ) : null}
                </td>
                <td style={tdStyle}>{userName(expense.userId)}</td>
                <td style={tdStyle}>
                  {(canEdit || canDelete) && !expense.cancelledAt && expense.reversesExpenseId == null && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {canEdit && (
                        <button
                          style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 14 }}
                          onClick={() => startEdit(expense)}
                        >
                          {t("expenses.edit")}
                        </button>
                      )}
                      {canDelete && (
                      <button
                        style={{
                          background: "transparent",
                          border: "1px solid var(--color-danger)",
                          color: "var(--color-danger)",
                          borderRadius: 8,
                          padding: "6px 12px",
                          fontSize: 14,
                          cursor: "pointer",
                        }}
                        onClick={() => {
                          if (!gasDepot) return void handleDelete(expense);
                          closeVoid();
                          setVoiding(expense);
                          window.scrollTo({ top: 0, behavior: "smooth" });
                        }}
                      >
                        {gasDepot ? t("expenses.void") : t("expenses.delete")}
                      </button>
                      )}
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {expenses.length === 0 && (
              <tr>
                <td style={tdStyle} colSpan={6}>
                  {t("expenses.none")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {viewReceipt && (
        <div role="dialog" style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", flexDirection: "column", gap: 12, zIndex: 50 }}>
          <img src={viewReceipt} alt={t("gas.expenseReceipt.receipt")} style={{ maxWidth: "90vw", maxHeight: "70vh", borderRadius: 8 }} />
          <button type="button" style={primaryButtonStyle} onClick={() => setViewReceipt(null)}>{t("gas.treasury.close")}</button>
        </div>
      )}
    </main>
  );
}

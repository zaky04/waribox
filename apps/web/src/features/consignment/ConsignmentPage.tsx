import {
  cancelConsignmentPayment,
  DEBT_PAYMENT_METHODS,
  getLocationDisplayName,
  hasPermission,
  listAllVariants,
  listConsignmentAccounts,
  listConsignmentPayments,
  listLocations,
  listProducts,
  listSuppliers,
  payConsignment,
  receiveConsignment,
  returnConsignment,
  type ConsignmentAccount,
  type DebtPaymentMethod,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { variantFullName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const row = { display: "flex", gap: 12, alignItems: "flex-end", flexWrap: "wrap" } as const;
const field = { flex: "1 1 160px", minWidth: 0 } as const;

interface DraftLine {
  variantId: string;
  quantity: string;
  unitCost: string;
  expiryDate: string;
}
const emptyLine = (): DraftLine => ({ variantId: "", quantity: "", unitCost: "", expiryDate: "" });

type Data = {
  accounts: ConsignmentAccount[];
  payments: Awaited<ReturnType<typeof listConsignmentPayments>>;
  suppliers: Awaited<ReturnType<typeof listSuppliers>>;
  locations: Awaited<ReturnType<typeof listLocations>>;
  articles: { value: string; label: string; tracksExpiry: boolean }[];
};

// Dépôt-vente fournisseur : marchandise confiée, payée une fois vendue, invendus rendus.
export function ConsignmentPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [creating, setCreating] = useState(false);
  const [supplierId, setSupplierId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [lines, setLines] = useState<DraftLine[]>([emptyLine()]);
  const [note, setNote] = useState("");

  // Un seul panneau ouvert à la fois : retour d'une ligne, règlement d'un déposant ou annulation d'un règlement.
  const [panel, setPanel] = useState<{ kind: "return" | "pay" | "cancel"; id: number } | null>(null);
  const [value, setValue] = useState("");
  const [method, setMethod] = useState<DebtPaymentMethod>("cash");

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [accounts, payments, suppliers, locations, products, variants] = await Promise.all([
      listConsignmentAccounts(db, currentStoreId),
      listConsignmentPayments(db, currentStoreId),
      listSuppliers(db),
      listLocations(db, currentStoreId),
      listProducts(db),
      listAllVariants(db),
    ]);
    const byId = new Map(products.map((p) => [p.id, p] as const));
    const articles = variants.flatMap((v) => {
      const product = byId.get(v.productId);
      return product ? [{ value: String(v.id), label: variantFullName(v, product.name), tracksExpiry: product.trackExpiry }] : [];
    });
    setData({ accounts, payments, suppliers, locations, articles });
  }, [db, currentStoreId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!user || !data) return <main style={pageStyle} />;
  const canReceive = hasPermission(user.permissions, "manage_purchases");
  const canPay = hasPermission(user.permissions, "manage_debts");
  const canCancel = canPay && hasPermission(user.permissions, "approve_actions");
  const surface = data.locations.find((l) => l.type.startsWith("surface_vente")) ?? data.locations[0];

  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    setSaving(true);
    try {
      await action();
      setPanel(null);
      setCreating(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const openCreate = () => {
    setSupplierId("");
    setLocationId(String(surface?.id ?? ""));
    setLines([emptyLine()]);
    setNote("");
    setError(null);
    setPanel(null);
    setCreating(true);
  };

  const submitDeposit = () =>
    run(() =>
      approval.run((a) =>
        receiveConsignment(
          db,
          {
            supplierId: Number(supplierId),
            storeId: currentStoreId!,
            locationId: Number(locationId),
            note,
            userId: user.id,
            approval: a,
            lines: lines
              .filter((l) => l.variantId)
              .map((l) => ({ variantId: Number(l.variantId), quantity: Number(l.quantity), unitCost: Number(l.unitCost), expiryDate: l.expiryDate || undefined })),
          },
          user.permissions,
        ),
      ),
    );

  const open = (kind: "return" | "pay" | "cancel", id: number, initial = "") => {
    setPanel({ kind, id });
    setValue(initial);
    setMethod("cash");
    setError(null);
    setCreating(false);
  };

  const setLine = (index: number, patch: Partial<DraftLine>) => setLines((current) => current.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  const closeButton = (
    <button style={secondaryButtonStyle} onClick={() => setPanel(null)}>
      {t("common.cancel")}
    </button>
  );

  return (
    <main style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h1>{t("consignment.title")}</h1>
        {canReceive && !creating && (
          <button style={primaryButtonStyle} onClick={openCreate}>
            {t("consignment.newDeposit")}
          </button>
        )}
      </div>
      <p style={hint}>{t("consignment.intro")}</p>
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

      {creating && (
        <section style={cardStyle}>
          <h2 style={{ margin: 0 }}>{t("consignment.newDeposit")}</h2>
          {data.suppliers.length === 0 && <p style={{ color: "var(--color-warning)" }}>{t("consignment.noSupplier")}</p>}
          <div style={row}>
            <label style={field}>
              {t("consignment.supplier")}
              <select style={inputStyle} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                <option value="">—</option>
                {data.suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label style={field}>
              {t("consignment.location")}
              <select style={inputStyle} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                {data.locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {getLocationDisplayName(l.name)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {lines.map((line, index) => (
            <div key={index} style={row}>
              <label style={{ ...field, flex: "3 1 220px" }}>
                {t("consignment.article")}
                <SearchableSelect options={data.articles} value={line.variantId} onChange={(v) => setLine(index, { variantId: v })} />
              </label>
              <label style={field}>
                {t("consignment.quantity")}
                <input type="number" step="any" min="0" style={inputStyle} value={line.quantity} onChange={(e) => setLine(index, { quantity: e.target.value })} />
              </label>
              <label style={field}>
                {t("consignment.unitCost")}
                <input type="number" step="any" min="0" style={inputStyle} value={line.unitCost} onChange={(e) => setLine(index, { unitCost: e.target.value })} />
              </label>
              {data.articles.find((a) => a.value === line.variantId)?.tracksExpiry && (
                <label style={field}>
                  {t("consignment.expiry")}
                  <input type="date" style={inputStyle} value={line.expiryDate} onChange={(e) => setLine(index, { expiryDate: e.target.value })} />
                </label>
              )}
              {lines.length > 1 && (
                <button style={secondaryButtonStyle} onClick={() => setLines((current) => current.filter((_, i) => i !== index))}>
                  {t("consignment.removeLine")}
                </button>
              )}
            </div>
          ))}
          <button style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => setLines((current) => [...current, emptyLine()])}>
            {t("consignment.addLine")}
          </button>
          <label>
            {t("consignment.note")}
            <input style={inputStyle} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <div style={row}>
            <button style={primaryButtonStyle} disabled={saving || !supplierId || !lines.some((l) => l.variantId)} onClick={submitDeposit}>
              {t("consignment.save")}
            </button>
            <button style={secondaryButtonStyle} onClick={() => setCreating(false)}>
              {t("common.cancel")}
            </button>
          </div>
        </section>
      )}

      {data.accounts.length === 0 && !creating && <p>{t("consignment.none")}</p>}

      {data.accounts.map((account) => (
        <section key={account.supplierId} style={cardStyle}>
          <h2 style={{ margin: 0 }}>{account.supplierName}</h2>
          <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
            {(
              [
                [t("consignment.totals.due"), account.due],
                [t("consignment.totals.paid"), account.paid],
                [account.balance < 0 ? t("consignment.totals.overpaid") : t("consignment.totals.balance"), Math.abs(account.balance)],
                [t("consignment.totals.stock"), account.stockValue],
              ] as const
            ).map(([label, amount]) => (
              <div key={label}>
                <div style={hint}>{label}</div>
                <strong>{formatMoney(amount)}</strong>
              </div>
            ))}
          </div>

          <div className="table-scroll">
            <table style={tableStyle}>
              <thead>
                <tr>
                  {["date", "article", "received", "returned", "inStock", "sold", "unitCost", "amount"].map((key) => (
                    <th key={key} style={thStyle}>
                      {t(`consignment.columns.${key}`)}
                    </th>
                  ))}
                  <th style={thStyle}></th>
                </tr>
              </thead>
              <tbody>
                {account.lines.map((line) => (
                  <tr key={line.id}>
                    <td style={tdStyle}>{formatDateTime(line.createdAt)}</td>
                    <td style={tdStyle}>{line.productName}</td>
                    <td style={tdStyle}>{line.quantity}</td>
                    <td style={tdStyle}>{line.returned}</td>
                    <td style={tdStyle}>{line.remaining}</td>
                    <td style={tdStyle}>{line.consumed}</td>
                    <td style={tdStyle}>{formatMoney(line.unitCost)}</td>
                    <td style={tdStyle}>{formatMoney(line.due)}</td>
                    <td style={tdStyle}>
                      {canReceive && line.remaining > 0 && (
                        <button style={secondaryButtonStyle} onClick={() => open("return", line.id, String(line.remaining))}>
                          {t("consignment.return")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {account.lines
            .filter((line) => panel?.kind === "return" && panel.id === line.id)
            .map((line) => (
              <div key={line.id} style={row}>
                <label style={field}>
                  {t("consignment.returnQuantity", { article: line.productName })}
                  <input type="number" step="any" min="0" style={inputStyle} value={value} onChange={(e) => setValue(e.target.value)} />
                </label>
                <button
                  style={primaryButtonStyle}
                  disabled={saving}
                  onClick={() => run(() => approval.run((a) => returnConsignment(db, { lineId: line.id, quantity: Number(value), userId: user.id, approval: a }, user.permissions)))}
                >
                  {t("consignment.confirmReturn")}
                </button>
                {closeButton}
              </div>
            ))}

          {canPay && account.balance > 0 && !(panel?.kind === "pay" && panel.id === account.supplierId) && (
            <button style={{ ...primaryButtonStyle, alignSelf: "flex-start" }} onClick={() => open("pay", account.supplierId, String(account.balance))}>
              {t("consignment.pay")}
            </button>
          )}
          {panel?.kind === "pay" && panel.id === account.supplierId && (
            <div style={row}>
              <label style={field}>
                {t("consignment.amountPaid")}
                <input type="number" step="any" min="0" style={inputStyle} value={value} onChange={(e) => setValue(e.target.value)} />
              </label>
              <label style={field}>
                {t("debts.paymentMethod")}
                <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as DebtPaymentMethod)}>
                  {DEBT_PAYMENT_METHODS.map((m) => (
                    <option key={m} value={m}>
                      {t(`expenses.paymentMethods.${m}`)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                style={primaryButtonStyle}
                disabled={saving}
                onClick={() =>
                  run(() =>
                    approval.run((a) =>
                      payConsignment(db, { supplierId: account.supplierId, storeId: account.storeId, amount: Number(value), method, userId: user.id, approval: a }, user.permissions),
                    ),
                  )
                }
              >
                {t("consignment.confirmPayment")}
              </button>
              {closeButton}
            </div>
          )}

          {data.payments
            .filter((p) => p.supplierId === account.supplierId)
            .map((p) => (
              <div key={p.id} style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", textDecoration: p.cancelledAt ? "line-through" : "none" }}>
                  <span>{formatDateTime(p.createdAt)}</span>
                  <strong>{formatMoney(p.amount)}</strong>
                  <span style={hint}>{t(`expenses.paymentMethods.${p.method}`)}</span>
                  {canCancel && !p.cancelledAt && !(panel?.kind === "cancel" && panel.id === p.id) && (
                    <button style={secondaryButtonStyle} onClick={() => open("cancel", p.id)}>
                      {t("consignment.cancelPayment")}
                    </button>
                  )}
                </div>
                {p.cancelledAt && <div style={hint}>{t("consignment.cancelled", { reason: p.cancelReason })}</div>}
                {panel?.kind === "cancel" && panel.id === p.id && (
                  <div style={row}>
                    <label style={field}>
                      {t("consignment.reason")}
                      <input style={inputStyle} value={value} onChange={(e) => setValue(e.target.value)} />
                    </label>
                    <button
                      style={primaryButtonStyle}
                      disabled={saving || !value.trim()}
                      onClick={() => run(() => cancelConsignmentPayment(db, { paymentId: p.id, reason: value, userId: user.id }, user.permissions))}
                    >
                      {t("consignment.confirmCancel")}
                    </button>
                    {closeButton}
                  </div>
                )}
              </div>
            ))}
        </section>
      ))}
    </main>
  );
}

import { adjustEmpties, listGasStock, listProducts, listSuppliers, removeGasProfile, returnEmptiesToSupplier, upsertGasProfile, type GasStockRow, type GasDepositMethod } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";

type Product = typeof schema.products.$inferSelect;
type Action = { kind: "adjust" | "supplier"; row: GasStockRow } | null;

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Stock de bouteilles : pleines (stock WariBox) et vides (grand livre gaz), par marque et contenance.
export function GasStockPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<GasStockRow[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<Action>(null);
  const [showForm, setShowForm] = useState(false);

  const [productId, setProductId] = useState("");
  const [brand, setBrand] = useState("");
  const [sizeKg, setSizeKg] = useState("12.5");
  const [deposit, setDeposit] = useState("0");
  const [qty, setQty] = useState("1");
  const [reason, setReason] = useState("");
  const [sign, setSign] = useState<1 | -1>(1);
  const [suppliers, setSuppliers] = useState<(typeof schema.suppliers.$inferSelect)[]>([]);
  // Vide = échange (la consigne reste chez le fournisseur) ; choisi = rendu définitif, consigne récupérée.
  const [recoverFrom, setRecoverFrom] = useState("");
  const [recoverMethod, setRecoverMethod] = useState<GasDepositMethod>("cash");

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [stock, allProducts, allSuppliers] = await Promise.all([listGasStock(db, storeId), listProducts(db), listSuppliers(db)]);
    setRows(stock);
    setSuppliers(allSuppliers);
    setProducts(allProducts);
  }, [db, storeId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (fn: () => Promise<unknown>, after: () => void) => {
    setError(null);
    try {
      await fn();
      after();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const gasIds = new Set(rows.map((r) => r.productId));
  const candidates = products.filter((p) => !gasIds.has(p.id) && p.isActive);

  const openEdit = (row: GasStockRow) => {
    setProductId(String(row.productId));
    setBrand(row.brand);
    setSizeKg(String(row.sizeKg));
    setDeposit(String(row.depositAmount));
    setShowForm(true);
  };

  return (
    <div style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>{t("gas.stock.title")}</h2>
        <button type="button" style={primaryButtonStyle} onClick={() => setShowForm((v) => !v)}>
          {showForm ? t("gas.common.close") : t("gas.stock.addProduct")}
        </button>
      </div>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.stock.hint")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      {showForm && (
        <form
          style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              () => upsertGasProfile(db, { productId: Number(productId), brand, sizeKg: Number(sizeKg), depositAmount: Number(deposit), userId: user?.id }, permissions),
              () => { setShowForm(false); setProductId(""); setBrand(""); },
            );
          }}
        >
          <select style={inputStyle} value={productId} onChange={(e) => setProductId(e.target.value)} required>
            <option value="">{t("gas.stock.pickProduct")}</option>
            {candidates.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            {gasIds.has(Number(productId)) && <option value={productId}>{rows.find((r) => r.productId === Number(productId))?.name}</option>}
          </select>
          <input style={inputStyle} placeholder={t("gas.stock.brand")} value={brand} onChange={(e) => setBrand(e.target.value)} />
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.sizeKg")}
            <input style={inputStyle} type="number" min="0" step="0.5" value={sizeKg} onChange={(e) => setSizeKg(e.target.value)} required />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.deposit")}
            <input style={inputStyle} type="number" min="0" step="1" value={deposit} onChange={(e) => setDeposit(e.target.value)} required />
          </label>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setShowForm(false)}>{t("gas.common.cancel")}</button>
          </div>
          <small style={{ color: "var(--color-text-muted)" }}>{t("gas.stock.formHint")}</small>
        </form>
      )}

      {rows.length === 0 ? (
        <p>{t("gas.stock.empty")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("gas.stock.product")}</th>
                <th style={thStyle}>{t("gas.stock.full")}</th>
                <th style={thStyle}>{t("gas.stock.emptyCol")}</th>
                <th style={thStyle}>{t("gas.stock.deposit")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.productId}>
                  <td style={tdStyle}>
                    <strong>{r.brand || r.name}</strong> · {r.sizeKg} kg
                    <div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>{r.name}</div>
                  </td>
                  <td style={tdStyle}>
                    <span style={badgeStyle(r.full <= r.lowStockThreshold ? "warning" : "ok")}>{r.full}</span>
                  </td>
                  <td style={tdStyle}>{r.empty}</td>
                  <td style={tdStyle}>{r.depositAmount}</td>
                  <td style={{ ...tdStyle, whiteSpace: "nowrap" }}>
                    <button type="button" style={secondaryButton} onClick={() => { setAction({ kind: "adjust", row: r }); setQty("1"); setReason(""); setSign(1); }}>{t("gas.stock.adjust")}</button>{" "}
                    <button type="button" style={secondaryButton} onClick={() => { setAction({ kind: "supplier", row: r }); setQty("1"); setReason(""); setRecoverFrom(""); }}>{t("gas.stock.toSupplier")}</button>{" "}
                    <button type="button" style={secondaryButton} onClick={() => openEdit(r)}>{t("gas.common.edit")}</button>{" "}
                    <button type="button" style={secondaryButton} onClick={() => void run(() => removeGasProfile(db, r.productId, permissions), () => undefined)}>{t("gas.common.remove")}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {action && storeId !== undefined && (
        <form
          style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginTop: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            const row = action.row;
            void run(
              () =>
                action.kind === "adjust"
                  ? adjustEmpties(db, { productId: row.productId, storeId, delta: sign * Number(qty), reason, userId: user?.id }, permissions)
                  : returnEmptiesToSupplier(
                      db,
                      {
                        productId: row.productId,
                        storeId,
                        quantity: Number(qty),
                        supplierName: suppliers.find((s) => String(s.id) === recoverFrom)?.name ?? (reason || undefined),
                        supplierId: recoverFrom ? Number(recoverFrom) : undefined,
                        method: recoverMethod,
                        userId: user?.id,
                      },
                      permissions,
                    ),
              () => setAction(null),
            );
          }}
        >
          <strong>{action.kind === "adjust" ? t("gas.stock.adjustTitle", { name: action.row.name }) : t("gas.stock.toSupplierTitle", { name: action.row.name })}</strong>
          {action.kind === "adjust" && (
            <select style={inputStyle} value={sign} onChange={(e) => setSign(Number(e.target.value) as 1 | -1)}>
              <option value={1}>{t("gas.stock.plus")}</option>
              <option value={-1}>{t("gas.stock.minus")}</option>
            </select>
          )}
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.common.bottles")}
            <input style={inputStyle} type="number" min="1" step="1" value={qty} onChange={(e) => setQty(e.target.value)} required />
          </label>
          {action.kind === "supplier" && (
            <>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
                {t("gas.stock.recoverFrom")}
                <select style={inputStyle} value={recoverFrom} onChange={(e) => setRecoverFrom(e.target.value)}>
                  <option value="">{t("gas.stock.noRecovery")}</option>
                  {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
              {recoverFrom && (
                <select style={inputStyle} aria-label={t("gas.receive.depositMethod")} value={recoverMethod} onChange={(e) => setRecoverMethod(e.target.value as GasDepositMethod)}>
                  <option value="cash">{t("gas.sale.cash")}</option>
                  <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
                  <option value="card">{t("gas.sale.card")}</option>
                </select>
              )}
            </>
          )}
          <input style={inputStyle} placeholder={action.kind === "adjust" ? t("gas.stock.reason") : t("gas.stock.supplierName")} value={reason} onChange={(e) => setReason(e.target.value)} required={action.kind === "adjust"} />
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setAction(null)}>{t("gas.common.cancel")}</button>
          </div>
        </form>
      )}
    </div>
  );
}

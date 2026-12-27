import { createPurchase, ensureLocationsForStore, hasPermission, listGasStock, listSuppliers, transferStock, type GasPurchaseData, type GasStockRow, type GasDepositMethod } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

type Supplier = typeof schema.suppliers.$inferSelect;

// Réception de gaz chez le fournisseur : pleines reçues, vides rendues en échange, payées comptant ou à crédit.
export function GasReceivePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<GasStockRow[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState("");
  const [productId, setProductId] = useState("");
  const [qty, setQty] = useState("1");
  const [cost, setCost] = useState("");
  const [empties, setEmpties] = useState("0");
  const [method, setMethod] = useState<"cash" | "card" | "mobile_money" | "credit">("cash");
  const [consigned, setConsigned] = useState("0");
  const [unitDeposit, setUnitDeposit] = useState("");
  const [depositMethod, setDepositMethod] = useState<GasDepositMethod>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [depositChannel, setDepositChannel] = useState(NO_MOBILE_CHANNEL);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [stock, sup] = await Promise.all([listGasStock(db, currentStoreId), listSuppliers(db)]);
    setRows(stock.filter((r) => r.variantId != null));
    setSuppliers(sup);
  }, [db, currentStoreId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const row = rows.find((r) => String(r.productId) === productId);
  const returned = Math.max(0, Math.floor(Number(empties) || 0));
  const bought = Math.max(0, Math.floor(Number(consigned) || 0));
  // Proposée : la consigne demandée aux clients ; le prix du fournisseur se corrige.
  const depositPrice = unitDeposit === "" ? (row?.depositAmount ?? 0) : Number(unitDeposit);

  // La vente ne prend que le rayon : par défaut le gaz reçu y passe tout de suite (sinon il reste en réserve).
  const [toShelf, setToShelf] = useState(true);
  const canTransfer = hasPermission(user?.permissions ?? {}, "transfer_stock");

  const submit = async () => {
    if (!row || row.variantId == null || !user || currentStoreId == null) return;
    setError(null);
    setNotice(null);
    try {
      const gas: GasPurchaseData = {
        lines: [{ variantId: row.variantId, emptiesReturned: returned, consigned: bought, unitDeposit: depositPrice }],
        depositMethod,
        depositMobile: toMobileChannel(depositMethod, depositChannel),
      };
      await createPurchase(
        db,
        {
          userId: user.id,
          supplierId: Number(supplierId),
          items: [{ variantId: row.variantId, quantity: Number(qty), unitCost: Number(cost) }],
          paymentMethod: method,
          mobile: toMobileChannel(method, mobileChannel),
          amountPaid: method === "credit" ? 0 : undefined,
          storeId: currentStoreId,
          extensions: { gaz: gas },
        },
        user.permissions,
      );
      const received = t("gas.receive.done", { full: qty, empty: returned });
      setNotice(received);
      if (toShelf && canTransfer) {
        // L'achat est déjà enregistré : un échec ici ne doit pas le faire ressaisir.
        try {
          const locations = await ensureLocationsForStore(db, currentStoreId);
          await transferStock(db, { variantId: row.variantId, quantity: Number(qty), fromLocationId: locations.reserve, toLocationId: locations.surface_vente, userId: user.id }, user.permissions);
        } catch (err) {
          setNotice(`${received} ${t("gas.receive.stayedInReserve", { reason: err instanceof Error ? err.message : String(err) })}`);
        }
      }
      setProductId("");
      setQty("1");
      setEmpties("0");
      setConsigned("0");
      setUnitDeposit("");
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.receive.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.receive.hint")}</p>
      {rows.length === 0 ? (
        <p>{t("gas.sale.noProducts")}</p>
      ) : (
        <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <select style={inputStyle} value={supplierId} onChange={(e) => setSupplierId(e.target.value)} required>
            <option value="">{t("gas.receive.pickSupplier")}</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <select style={inputStyle} value={productId} onChange={(e) => setProductId(e.target.value)} required>
            <option value="">{t("gas.sale.pickBottle")}</option>
            {rows.map((r) => <option key={r.productId} value={r.productId}>{`${r.brand || r.name} ${r.sizeKg} kg — ${t("gas.receive.emptiesHeld", { count: r.empty })}`}</option>)}
          </select>
          <label>{t("gas.receive.fullReceived")}<input style={inputStyle} type="number" min="1" step="1" value={qty} onChange={(e) => setQty(e.target.value)} required /></label>
          <label>{t("gas.receive.unitCost")}<input style={inputStyle} type="number" min="0" step="1" value={cost} onChange={(e) => setCost(e.target.value)} required /></label>
          <label>{t("gas.receive.emptiesReturned")}<input style={inputStyle} type="number" min="0" max={row?.empty ?? 0} step="1" value={empties} onChange={(e) => setEmpties(e.target.value)} /></label>
          <label>{t("gas.receive.consigned")}<input style={inputStyle} type="number" min="0" max={Math.floor(Number(qty) || 0)} step="1" value={consigned} onChange={(e) => setConsigned(e.target.value)} /></label>
          {bought > 0 && (
            <>
              <label>{t("gas.receive.unitDeposit")}<input style={inputStyle} type="number" min="0" step="1" value={unitDeposit === "" ? String(row?.depositAmount ?? 0) : unitDeposit} onChange={(e) => setUnitDeposit(e.target.value)} required /></label>
              <label>{t("gas.receive.depositMethod")}
                <select style={inputStyle} value={depositMethod} onChange={(e) => setDepositMethod(e.target.value as GasDepositMethod)}>
                  <option value="cash">{t("gas.sale.cash")}</option>
                  <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
                  <option value="card">{t("gas.sale.card")}</option>
                </select>
              </label>
              <MobileAccountField method={depositMethod} value={depositChannel} onChange={setDepositChannel} />
              <small style={{ color: "var(--color-text-muted)" }}>{t("gas.receive.depositTotal", { amount: formatMoney(bought * depositPrice) })}</small>
            </>
          )}
          <label style={{ fontSize: 13 }}>{t("gas.receive.purchaseMethod")}</label>
          <select style={inputStyle} aria-label={t("gas.receive.purchaseMethod")} value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
            <option value="cash">{t("gas.sale.cash")}</option>
            <option value="mobile_money">{t("gas.sale.mobileMoney")}</option>
            <option value="card">{t("gas.sale.card")}</option>
            <option value="credit">{t("gas.sale.credit")}</option>
          </select>
          <MobileAccountField method={method} value={mobileChannel} onChange={setMobileChannel} />
          {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)", margin: 0 }}>{error}</p>}
          {notice && <p style={{ margin: 0 }}>{notice}</p>}
          {canTransfer && <label style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 44 }}><input type="checkbox" checked={toShelf} onChange={(e) => setToShelf(e.target.checked)} /> {t("gas.receive.toShelf")}</label>}
          <button type="submit" style={primaryButtonStyle} disabled={!row}>{t("gas.receive.submit")}</button>
        </form>
      )}
    </div>
  );
}

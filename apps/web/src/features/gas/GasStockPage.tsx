import { adjustEmpties, declareDefective, listDefective, listGasPark, listProducts, listSuppliers, removeGasProfile, resolveDefective, returnEmptiesToSupplier, transferEmpties, listStores, upsertGasProfile, type GasContent, type GasDefectiveRow, type GasParkRow, type GasDepositMethod } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { EmptiesSheetForm } from "./EmptiesSheetForm";
import { useDatabase } from "../../app/DatabaseProvider";
import { formatDateTime } from "../../lib/dateTime";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { fileToThumbnail } from "../../lib/imageThumb";
import { useAuth } from "../auth/useAuth";
import { gasBrandColor } from "./gasColors";

type Product = typeof schema.products.$inferSelect;
type Action = { kind: "adjust" | "supplier" | "defective" | "transfer"; row: GasParkRow } | null;

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Stock de bouteilles : pleines (stock WariBox) et vides (grand livre gaz), par marque et contenance.
export function GasStockPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<GasParkRow[]>([]);
  const [defective, setDefective] = useState<GasDefectiveRow[]>([]);
  const [content, setContent] = useState<GasContent>("full");
  const [photo, setPhoto] = useState("");
  const [resolveNote, setResolveNote] = useState("");
  const [products, setProducts] = useState<Product[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [action, setAction] = useState<Action>(null);
  const [showForm, setShowForm] = useState(false);

  const [productId, setProductId] = useState("");
  const [brand, setBrand] = useState("");
  const [sizeKg, setSizeKg] = useState("12.5");
  const [deposit, setDeposit] = useState("0");
  const [surcharge, setSurcharge] = useState("0");
  const [refused, setRefused] = useState(false);
  // "" = couleur automatique.
  const [color, setColor] = useState("");
  const [wholesale, setWholesale] = useState("0");
  const [wholesaleQty, setWholesaleQty] = useState("0");
  const [official, setOfficial] = useState("0");
  const [emptiesSheet, setEmptiesSheet] = useState(false);
  const [qty, setQty] = useState("1");
  const [reason, setReason] = useState("");
  const [sign, setSign] = useState<1 | -1>(1);
  const [suppliers, setSuppliers] = useState<(typeof schema.suppliers.$inferSelect)[]>([]);
  // Vide = échange (la consigne reste chez le fournisseur) ; choisi = rendu définitif, consigne récupérée.
  const [recoverFrom, setRecoverFrom] = useState("");
  const [recoverMethod, setRecoverMethod] = useState<GasDepositMethod>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);

  const [stores, setStores] = useState<(typeof schema.stores.$inferSelect)[]>([]);
  const [toStore, setToStore] = useState("");

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [park, broken, allProducts, allSuppliers, allStores] = await Promise.all([listGasPark(db, storeId), listDefective(db, storeId), listProducts(db), listSuppliers(db), listStores(db)]);
    setStores(allStores.filter((s) => s.isActive && s.id !== storeId));
    setRows(park);
    setDefective(broken);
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

  const openEdit = (row: GasParkRow) => {
    setProductId(String(row.productId));
    setBrand(row.brand);
    setSizeKg(String(row.sizeKg));
    setDeposit(String(row.depositAmount));
    setSurcharge(String(row.trocSurcharge));
    setRefused(row.trocRefused);
    setColor(row.color ?? "");
    setWholesale(String(row.wholesalePrice));
    setWholesaleQty(String(row.wholesaleMinQty));
    setOfficial(String(row.officialPrice));
    setShowForm(true);
  };

  return (
    <div style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>{t("gas.stock.title")}</h2>
        <button type="button" style={primaryButtonStyle} onClick={() => { if (!showForm) { setProductId(""); setBrand(""); setSurcharge("0"); setRefused(false); setColor(""); setWholesale("0"); setWholesaleQty("0"); setOfficial("0"); } setShowForm((v) => !v); }}>
          {showForm ? t("gas.common.close") : t("gas.stock.addProduct")}
        </button>
      </div>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.stock.hint")}</p>
      {emptiesSheet ? (
        <EmptiesSheetForm rows={rows} onClose={() => setEmptiesSheet(false)} />
      ) : (
        rows.length > 0 && <button type="button" style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)", marginBottom: 12 }} onClick={() => setEmptiesSheet(true)}>{t("gas.stock.emptiesSheet")}</button>
      )}
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{error}</p>}

      {showForm && (
        <form
          style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              () => upsertGasProfile(db, { productId: Number(productId), brand, sizeKg: Number(sizeKg), depositAmount: Number(deposit), trocSurcharge: Number(surcharge), trocRefused: refused, color, wholesalePrice: Number(wholesale), wholesaleMinQty: Number(wholesaleQty), officialPrice: Number(official), userId: user?.id }, permissions),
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
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 13 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {t("gas.stock.color")}
              <input type="color" value={color || gasBrandColor(brand || products.find((p) => p.id === Number(productId))?.name || "")} onChange={(e) => setColor(e.target.value)} style={{ width: 56, height: 44 }} />
            </label>
            {color && <button type="button" style={secondaryButton} onClick={() => setColor("")}>{t("gas.stock.colorAuto")}</button>}
          </div>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.sizeKg")}
            <input style={inputStyle} type="number" min="0" step="0.5" value={sizeKg} onChange={(e) => setSizeKg(e.target.value)} required />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.deposit")}
            <input style={inputStyle} type="number" min="0" step="1" value={deposit} onChange={(e) => setDeposit(e.target.value)} required />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.wholesalePrice")}
            <input style={inputStyle} type="number" min="0" step="1" value={wholesale} onChange={(e) => setWholesale(e.target.value)} required />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.wholesaleMinQty")}
            <input style={inputStyle} type="number" min="0" step="1" value={wholesaleQty} onChange={(e) => setWholesaleQty(e.target.value)} required />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.officialPrice")}
            <input style={inputStyle} type="number" min="0" step="1" value={official} onChange={(e) => setOfficial(e.target.value)} required />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
            {t("gas.stock.trocSurcharge")}
            <input style={inputStyle} type="number" min="0" step="1" value={surcharge} onChange={(e) => setSurcharge(e.target.value)} disabled={refused} required />
          </label>
          <label><input type="checkbox" checked={refused} onChange={(e) => setRefused(e.target.checked)} /> {t("gas.stock.trocRefused")}</label>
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
                <th style={thStyle}>{t("gas.stock.defectiveCol")}</th>
                <th style={thStyle}>{t("gas.stock.atCustomers")}</th>
                <th style={thStyle}>{t("gas.stock.lent")}</th>
                <th style={thStyle}>{t("gas.stock.park")}</th>
                <th style={thStyle}>{t("gas.stock.trocNet")}</th>
                <th style={thStyle}>{t("gas.stock.deposit")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.productId}>
                  <td style={tdStyle}>
                    <span aria-hidden="true" style={{ display: "inline-block", width: 12, height: 12, borderRadius: 3, marginRight: 6, background: gasBrandColor(r.brand || r.name, r.color) }} />
                    <strong>{r.brand || r.name}</strong> · {r.sizeKg} kg
                    <div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>{r.name}</div>
                  </td>
                  <td style={tdStyle}>
                    <span style={badgeStyle(r.full <= r.lowStockThreshold ? "warning" : "ok")}>{r.full}</span>
                  </td>
                  <td style={tdStyle}>{r.empty}</td>
                  <td style={tdStyle}>{r.defective > 0 ? <span style={badgeStyle("warning")}>{r.defective}</span> : 0}</td>
                  <td style={tdStyle}>{r.atCustomers}</td>
                  <td style={tdStyle}>{r.lent}</td>
                  <td style={tdStyle}><strong>{r.park}</strong></td>
                  <td style={tdStyle}>{r.trocNet > 0 ? <span style={badgeStyle("warning")}>+{r.trocNet}</span> : r.trocNet}</td>
                  <td style={tdStyle}>{r.depositAmount}</td>
                  <td style={{ ...tdStyle, whiteSpace: "nowrap" }}>
                    <button type="button" style={secondaryButton} onClick={() => { setAction({ kind: "adjust", row: r }); setQty("1"); setReason(""); setSign(1); }}>{t("gas.stock.adjust")}</button>{" "}
                    <button type="button" style={secondaryButton} onClick={() => { setAction({ kind: "supplier", row: r }); setQty("1"); setReason(""); setRecoverFrom(""); }}>{t("gas.stock.toSupplier")}</button>{" "}
                    <button type="button" style={secondaryButton} onClick={() => { setAction({ kind: "defective", row: r }); setQty("1"); setReason(""); setPhoto(""); setContent("full"); }}>{t("gas.stock.declare")}</button>{" "}
                    {stores.length > 0 && <button type="button" style={secondaryButton} onClick={() => { setAction({ kind: "transfer", row: r }); setQty("1"); setReason(""); setToStore(""); }}>{t("gas.stock.transfer")}</button>}{" "}
                    <button type="button" style={secondaryButton} onClick={() => openEdit(r)}>{t("gas.common.edit")}</button>{" "}
                    <button type="button" style={secondaryButton} onClick={() => void run(() => removeGasProfile(db, r.productId, permissions), () => undefined)}>{t("gas.common.remove")}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {rows.some((r) => r.trocNet !== 0) && <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("gas.stock.trocHint")}</p>}

      {defective.length > 0 && storeId !== undefined && (
        <div style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginTop: 12 }}>
          <strong>{t("gas.stock.defectiveTitle")}</strong>
          {defective.map((d) => {
            const resolve = (outcome: "supplier_exchange" | "cancelled") =>
              void run(
                () => resolveDefective(db, { productId: d.productId, storeId, content: d.content, quantity: d.bottles, outcome, note: resolveNote || undefined, userId: user!.id }, permissions),
                () => setResolveNote(""),
              );
            return (
              <div key={`${d.productId}:${d.content}`} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                {d.photo && <img src={d.photo} alt={t("gas.stock.photoAlt")} style={{ width: 72, height: 72, borderRadius: 6 }} />}
                <span style={{ flex: 1, minWidth: 160 }}>
                  <strong>{d.bottles} × {rows.find((r) => r.productId === d.productId)?.name}</strong> · {t(d.content === "full" ? "gas.stock.contentFull" : "gas.stock.contentEmpty")}
                  <div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>{[d.declaredAt && formatDateTime(d.declaredAt), d.note].filter(Boolean).join(" · ")}</div>
                </span>
                <button type="button" style={primaryButtonStyle} onClick={() => resolve("supplier_exchange")}>{t("gas.stock.exchanged")}</button>
                <button type="button" style={secondaryButton} onClick={() => resolve("cancelled")}>{t("gas.stock.cancelDeclaration")}</button>
              </div>
            );
          })}
          <input style={inputStyle} aria-label={t("gas.stock.cancelReason")} placeholder={t("gas.stock.cancelReason")} value={resolveNote} onChange={(e) => setResolveNote(e.target.value)} />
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
                action.kind === "transfer"
                  ? transferEmpties(db, { productId: row.productId, fromStoreId: storeId, toStoreId: Number(toStore), quantity: Number(qty), note: reason || undefined, userId: user!.id }, permissions)
                  : action.kind === "defective"
                  ? declareDefective(db, { productId: row.productId, storeId, content, quantity: Number(qty), photo, note: reason || undefined, userId: user!.id }, permissions)
                  : action.kind === "adjust"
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
                        mobile: toMobileChannel(recoverMethod, mobileChannel),
                        userId: user?.id,
                      },
                      permissions,
                    ),
              () => setAction(null),
            );
          }}
        >
          <strong>{t(action.kind === "transfer" ? "gas.stock.transferTitle" : action.kind === "adjust" ? "gas.stock.adjustTitle" : action.kind === "supplier" ? "gas.stock.toSupplierTitle" : "gas.stock.declareTitle", { name: action.row.name })}</strong>
          {action.kind === "transfer" && (
            <select style={inputStyle} aria-label={t("gas.stock.toStore")} value={toStore} onChange={(e) => setToStore(e.target.value)} required>
              <option value="">{t("gas.stock.toStore")}</option>
              {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          )}
          {action.kind === "defective" && (
            <>
              <small style={{ color: "var(--color-text-muted)" }}>{t("gas.stock.declareHint")}</small>
              <select style={inputStyle} value={content} onChange={(e) => setContent(e.target.value as GasContent)}>
                <option value="full">{t("gas.stock.contentFull")}</option>
                <option value="empty">{t("gas.stock.contentEmpty")}</option>
              </select>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 13 }}>
                {t("gas.stock.photo")}
                {/* `capture` ouvre directement l'appareil photo sur téléphone ; un ordinateur propose un fichier. */}
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void fileToThumbnail(file, 400).then(setPhoto, () => setError(t("coreErrors.products.imageInvalid")));
                  }}
                />
              </label>
              {photo && <img src={photo} alt={t("gas.stock.photoAlt")} style={{ width: 120, height: 120, borderRadius: 6 }} />}
            </>
          )}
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
              {recoverFrom && <MobileAccountField method={recoverMethod} value={mobileChannel} onChange={setMobileChannel} />}
            </>
          )}
          <input style={inputStyle} placeholder={t(action.kind === "adjust" ? "gas.stock.reason" : action.kind === "supplier" ? "gas.stock.supplierName" : action.kind === "transfer" ? "gas.treasury.note" : "gas.stock.defectiveNote")} value={reason} onChange={(e) => setReason(e.target.value)} required={action.kind === "adjust"} />
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("gas.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setAction(null)}>{t("gas.common.cancel")}</button>
          </div>
        </form>
      )}
    </div>
  );
}

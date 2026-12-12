import {
  getHardwarePricing,
  listAllVariants,
  listProducts,
  removePackaging,
  removeWholesalePrice,
  savePackaging,
  setWholesalePrice,
  type Packaging,
  type Wholesale,
} from "@gestion-boutique/core";
import type { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { variantFullName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { unitLabel } from "../../lib/unitLabel";

type Variant = typeof schema.productVariants.$inferSelect;
type Product = typeof schema.products.$inferSelect;

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const fieldStyle = { flex: "1 1 130px", display: "flex", flexDirection: "column", fontSize: 13 } as const;
const emptyPack = { id: undefined as number | undefined, name: "", factor: "", price: "", barcode: "" };

// Conditionnements (carton, paquet, rouleau) et prix de gros d'un produit. Le stock reste en unité de base.
export function QuincailleriePricingPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const approval = useApproval();
  const permissions = user?.permissions ?? {};
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [packagings, setPackagings] = useState<Packaging[]>([]);
  const [wholesale, setWholesale] = useState<Wholesale[]>([]);
  const [variantId, setVariantId] = useState("");
  const [pack, setPack] = useState(emptyPack);
  const [minQuantity, setMinQuantity] = useState("");
  const [unitPrice, setUnitPrice] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [p, v, pricing] = await Promise.all([listProducts(db), listAllVariants(db), getHardwarePricing(db)]);
    setProducts(p);
    setVariants(v.filter((x) => x.isActive));
    setPackagings(pricing.packagings);
    setWholesale(pricing.wholesale);
  }, [db]);
  useEffect(() => { void refresh(); }, [refresh]);

  const variant = variants.find((v) => v.id === Number(variantId));
  const product = products.find((p) => p.id === variant?.productId);
  const unit = unitLabel(product?.unit ?? "");
  const retail = product ? (variant?.priceOverride ?? product.salePrice) : 0;
  const label = (id: number) => {
    const v = variants.find((x) => x.id === id);
    const p = products.find((x) => x.id === v?.productId);
    return v && p ? variantFullName(v, p.name) : `#${id}`;
  };

  const select = (id: string) => {
    setVariantId(id);
    setPack(emptyPack);
    const rule = wholesale.find((w) => w.variantId === Number(id));
    setMinQuantity(rule ? String(rule.minQuantity) : "");
    setUnitPrice(rule ? String(rule.unitPrice) : "");
    setError(null);
    setInfo(null);
  };

  const run = async (action: () => Promise<unknown>, after?: () => void) => {
    setError(null);
    setInfo(null);
    try {
      await action();
      after?.();
      setInfo(t("quincaillerie.saved"));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitPack = (e: React.FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        approval.run((a) =>
          savePackaging(
            db,
            { id: pack.id, variantId: Number(variantId), name: pack.name, factor: Number(pack.factor), price: Number(pack.price), barcode: pack.barcode, userId: user?.id, approval: a },
            permissions,
          ),
        ),
      () => setPack(emptyPack),
    );
  };

  const submitWholesale = (e: React.FormEvent) => {
    e.preventDefault();
    void run(() =>
      approval.run((a) =>
        setWholesalePrice(db, { variantId: Number(variantId), minQuantity: Number(minQuantity), unitPrice: Number(unitPrice), userId: user?.id, approval: a }, permissions),
      ),
    );
  };

  const ownPacks = packagings.filter((p) => p.variantId === Number(variantId));
  const ownRule = wholesale.find((w) => w.variantId === Number(variantId));
  const configured = [...new Set([...packagings.map((p) => p.variantId), ...wholesale.map((w) => w.variantId)])].sort((a, b) =>
    label(a).localeCompare(label(b)),
  );

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("quincaillerie.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("quincaillerie.hint")}</p>

      <div style={cardStyle}>
        <SearchableSelect
          value={variantId}
          onChange={select}
          options={variants.map((v) => ({ value: String(v.id), label: label(v.id) }))}
          emptyLabel={t("quincaillerie.pickProduct")}
          placeholder={t("quincaillerie.pickProduct")}
        />
      </div>

      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {info && <p role="status" style={{ color: "var(--color-success)" }}>{info}</p>}

      {variant && product && (
        <div style={{ ...cardStyle, marginTop: 12, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <strong>{label(variant.id)}</strong>
            <span style={{ fontSize: 13 }}>{t("quincaillerie.retail", { price: formatMoney(retail), unit })}</span>
            <button type="button" style={secondaryButton} onClick={() => select("")}>{t("quincaillerie.close")}</button>
          </div>

          <strong style={{ fontSize: 14 }}>{t("quincaillerie.packagingsTitle")}</strong>
          {ownPacks.length === 0 ? (
            <p style={{ margin: 0, color: "var(--color-text-muted)", fontSize: 13 }}>{t("quincaillerie.noPackaging")}</p>
          ) : (
            ownPacks.map((p) => (
              <div key={p.id} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <span style={{ flex: "1 1 220px" }}>
                  {t("quincaillerie.packLine", { name: p.name, factor: p.factor, unit, price: formatMoney(p.price) })}
                  {p.barcode ? ` — ${p.barcode}` : ""}
                </span>
                <button type="button" style={secondaryButton} onClick={() => setPack({ id: p.id, name: p.name, factor: String(p.factor), price: String(p.price), barcode: p.barcode ?? "" })}>
                  {t("quincaillerie.edit")}
                </button>
                <button type="button" style={secondaryButton} onClick={() => void run(() => removePackaging(db, p.id, permissions, user?.id), () => setPack(emptyPack))}>
                  {t("quincaillerie.remove")}
                </button>
              </div>
            ))
          )}
          <form onSubmit={submitPack} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={fieldStyle}>
              {t("quincaillerie.name")}
              <input style={inputStyle} value={pack.name} onChange={(e) => setPack({ ...pack, name: e.target.value })} required />
            </label>
            <label style={fieldStyle}>
              {t("quincaillerie.factor", { unit })}
              <input style={inputStyle} type="number" min="0" step="any" value={pack.factor} onChange={(e) => setPack({ ...pack, factor: e.target.value })} required />
            </label>
            <label style={fieldStyle}>
              {t("quincaillerie.packPrice")}
              <input style={inputStyle} type="number" min="0" step="any" value={pack.price} onChange={(e) => setPack({ ...pack, price: e.target.value })} required />
            </label>
            <label style={fieldStyle}>
              {t("quincaillerie.barcode")}
              <input style={inputStyle} value={pack.barcode} onChange={(e) => setPack({ ...pack, barcode: e.target.value })} />
            </label>
            <button type="submit" style={primaryButtonStyle}>{pack.id == null ? t("quincaillerie.add") : t("quincaillerie.update")}</button>
            {pack.id != null && (
              <button type="button" style={secondaryButton} onClick={() => setPack(emptyPack)}>{t("quincaillerie.cancel")}</button>
            )}
          </form>

          <strong style={{ fontSize: 14, marginTop: 8 }}>{t("quincaillerie.wholesaleTitle")}</strong>
          <p style={{ margin: 0, color: "var(--color-text-muted)", fontSize: 13 }}>{t("quincaillerie.wholesaleHint")}</p>
          <form onSubmit={submitWholesale} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={fieldStyle}>
              {t("quincaillerie.minQuantity", { unit })}
              <input style={inputStyle} type="number" min="0" step="any" value={minQuantity} onChange={(e) => setMinQuantity(e.target.value)} required />
            </label>
            <label style={fieldStyle}>
              {t("quincaillerie.wholesalePrice")}
              <input style={inputStyle} type="number" min="0" step="any" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} required />
            </label>
            <button type="submit" style={primaryButtonStyle}>{t("quincaillerie.update")}</button>
            {ownRule && (
              <button
                type="button"
                style={secondaryButton}
                onClick={() => void run(() => removeWholesalePrice(db, variant.id, permissions, user?.id), () => { setMinQuantity(""); setUnitPrice(""); })}
              >
                {t("quincaillerie.remove")}
              </button>
            )}
          </form>
        </div>
      )}

      <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
        <strong>{t("quincaillerie.listTitle")}</strong>
        {configured.length === 0 ? (
          <p>{t("quincaillerie.listEmpty")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("quincaillerie.product")}</th>
                <th style={thStyle}>{t("quincaillerie.packagingsTitle")}</th>
                <th style={thStyle}>{t("quincaillerie.wholesaleTitle")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {configured.map((id) => {
                const v = variants.find((x) => x.id === id);
                const rowUnit = unitLabel(products.find((p) => p.id === v?.productId)?.unit ?? "");
                const rule = wholesale.find((w) => w.variantId === id);
                return (
                  <tr key={id}>
                    <td style={tdStyle}>{label(id)}</td>
                    <td style={tdStyle}>
                      {packagings.filter((p) => p.variantId === id).map((p) => (
                        <div key={p.id}>{t("quincaillerie.packLine", { name: p.name, factor: p.factor, unit: rowUnit, price: formatMoney(p.price) })}</div>
                      ))}
                    </td>
                    <td style={tdStyle}>{rule ? t("quincaillerie.wholesaleSummary", { price: formatMoney(rule.unitPrice), min: rule.minQuantity, unit: rowUnit }) : "—"}</td>
                    <td style={tdStyle}>
                      <button type="button" style={secondaryButton} onClick={() => select(String(id))}>{t("quincaillerie.open")}</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

import { listAllVariants, listProducts, listQuantityOffers, removeQuantityOffer, setQuantityOffer, type QuantityOffer } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { errorStyle, okStyle, secondaryButton, variantLabel, type Product, type Variant } from "./common";

// Offres par quantité : « 3 pour 2 » ou « 3 pour 1 000 F », appliquées d'elles-mêmes à la caisse.
export function SupermarcheOffersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const permissions = user?.permissions ?? {};
  const [offers, setOffers] = useState<QuantityOffer[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [variantId, setVariantId] = useState("");
  const [kind, setKind] = useState<"pay" | "price">("pay");
  const [quantity, setQuantity] = useState("3");
  const [value, setValue] = useState("2");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [o, v, p] = await Promise.all([listQuantityOffers(db), listAllVariants(db), listProducts(db)]);
    setOffers(o);
    setVariants(v.filter((x) => x.isActive));
    setProducts(p);
  }, [db]);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (action: () => Promise<unknown>, done: string) => {
    setError(null);
    setInfo(null);
    try {
      await action();
      setInfo(done);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        setQuantityOffer(
          db,
          {
            variantId: Number(variantId),
            groupQuantity: Number(quantity),
            ...(kind === "pay" ? { payQuantity: Number(value) } : { groupPrice: Number(value) }),
            startDate: startDate || null,
            endDate: endDate || null,
            userId: user?.id,
          },
          permissions,
        ),
      t("supermarche.offers.saved"),
    );
  };

  const name = (id: number) => {
    const variant = variants.find((v) => v.id === id);
    return variant ? variantLabel(variant, products) : `#${id}`;
  };
  const describe = (o: QuantityOffer) =>
    o.payQuantity != null
      ? t("supermarche.offers.payDescription", { quantity: o.groupQuantity, pay: o.payQuantity })
      : t("supermarche.offers.priceDescription", { quantity: o.groupQuantity, price: formatMoney(o.groupPrice ?? 0) });

  const field = { display: "flex", flexDirection: "column", gap: 2, fontSize: 13, flex: "1 1 130px" } as const;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("supermarche.offers.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("supermarche.offers.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}
      {info && <p role="status" style={okStyle}>{info}</p>}

      <form onSubmit={save} style={{ ...cardStyle, display: "flex", flexDirection: "row", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
        <label style={{ ...field, flex: "2 1 200px" }}>
          {t("supermarche.offers.product")}
          <select style={inputStyle} value={variantId} onChange={(e) => setVariantId(e.target.value)} required>
            <option value="">{t("supermarche.scale.pickProduct")}</option>
            {variants.map((v) => <option key={v.id} value={v.id}>{variantLabel(v, products)}</option>)}
          </select>
        </label>
        <label style={{ ...field, flex: "2 1 200px" }}>
          {t("supermarche.offers.kind")}
          <select style={inputStyle} value={kind} onChange={(e) => { const next = e.target.value === "price" ? "price" : "pay"; setKind(next); setValue(next === "pay" ? "2" : ""); }}>
            <option value="pay">{t("supermarche.offers.kindPay")}</option>
            <option value="price">{t("supermarche.offers.kindPrice")}</option>
          </select>
        </label>
        <label style={field}>
          {t("supermarche.offers.quantity")}
          <input style={inputStyle} type="number" min="2" step="1" value={quantity} onChange={(e) => setQuantity(e.target.value)} required />
        </label>
        <label style={field}>
          {kind === "pay" ? t("supermarche.offers.payQuantity") : t("supermarche.offers.groupPrice")}
          <input style={inputStyle} type="number" min="1" step={kind === "pay" ? "1" : "any"} value={value} onChange={(e) => setValue(e.target.value)} required />
        </label>
        <label style={field}>
          {t("supermarche.offers.startDate")}
          <input style={inputStyle} type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
        </label>
        <label style={field}>
          {t("supermarche.offers.endDate")}
          <input style={inputStyle} type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
        </label>
        <button type="submit" style={primaryButtonStyle}>{t("supermarche.offers.save")}</button>
      </form>

      <div style={{ ...cardStyle, marginTop: 12, overflowX: "auto" }}>
        {offers.length === 0 ? (
          <p>{t("supermarche.offers.empty")}</p>
        ) : (
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("supermarche.offers.product")}</th>
                <th style={thStyle}>{t("supermarche.offers.offer")}</th>
                <th style={thStyle}>{t("supermarche.offers.period")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {offers.map((o) => (
                <tr key={o.id}>
                  <td style={tdStyle}>{name(o.variantId)}</td>
                  <td style={tdStyle}><strong>{describe(o)}</strong></td>
                  <td style={tdStyle}>{o.startDate || o.endDate ? `${o.startDate ?? "…"} → ${o.endDate ?? "…"}` : t("supermarche.offers.always")}</td>
                  <td style={tdStyle}>
                    <button type="button" style={secondaryButton} onClick={() => void run(() => removeQuantityOffer(db, o.variantId, permissions, user?.id), t("supermarche.offers.removed"))}>
                      {t("supermarche.offers.remove")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

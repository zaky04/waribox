import {
  hasPermission,
  isRelayDevice,
  listAllVariants,
  listProducts,
  listSerialProfiles,
  listSerialStock,
  listUnitsInStock,
  joinSerials,
  parseSerialList,
  registerSerials,
  removeUnit,
  saveSerialProfile,
  type SerialProfile,
  type SerialStockRow,
  type TelephonieUnit,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { variantDisplayName } from "../../lib/variantLabel";
import { useAuth } from "../auth/useAuth";
import { SerialTextInput } from "./SerialTextInput";

type Product = Awaited<ReturnType<typeof listProducts>>[number];
type Variant = Awaited<ReturnType<typeof listAllVariants>>[number];

export function SerialsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [products, setProducts] = useState<Product[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [profiles, setProfiles] = useState<SerialProfile[]>([]);
  const [rows, setRows] = useState<SerialStockRow[]>([]);
  const [productId, setProductId] = useState("");
  const [track, setTrack] = useState(true);
  const [months, setMonths] = useState("12");
  // Variante dont on affiche les numéros (null = aucune).
  const [open, setOpen] = useState<number | null>(null);
  const [units, setUnits] = useState<TelephonieUnit[]>([]);
  const [entry, setEntry] = useState("");
  const [removing, setRemoving] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const permissions = user?.permissions ?? {};
  const relay = isRelayDevice();
  const canProducts = hasPermission(permissions, "manage_products") && !relay;
  const canStock = hasPermission(permissions, "manage_stock") && !relay;

  const refresh = useCallback(async () => {
    const [p, v, pr, stock] = await Promise.all([listProducts(db), listAllVariants(db), listSerialProfiles(db), listSerialStock(db)]);
    setProducts(p);
    setVariants(v);
    setProfiles(pr);
    setRows(stock);
  }, [db]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openVariant = async (variantId: number | null) => {
    setOpen(variantId);
    setEntry("");
    setRemoving(null);
    setError(null);
    setUnits(variantId === null ? [] : await listUnitsInStock(db, variantId));
  };

  const run = async (fn: () => Promise<string>) => {
    setError(null);
    setNotice(null);
    try {
      const message = await fn();
      await refresh();
      setNotice(message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const pickProduct = (id: string) => {
    setProductId(id);
    const profile = profiles.find((p) => p.productId === Number(id));
    setTrack(profile?.trackSerial ?? true);
    setMonths(String(profile?.warrantyMonths ?? 12));
  };

  const nameOf = (row: SerialStockRow) => {
    const variant = variants.find((v) => v.id === row.variantId);
    const product = products.find((p) => p.id === row.productId);
    return variant && product ? variantDisplayName(variant, product.name) : "?";
  };
  const warrantyOnly = profiles.filter((p) => !p.trackSerial && p.warrantyMonths > 0);

  return (
    <main style={pageStyle}>
      <h1>{t("telephonie.serials.title")}</h1>
      {relay && <p style={{ color: "var(--color-warning)" }}>{t("telephonie.common.masterOnly")}</p>}
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {notice && <p style={{ color: "var(--color-success)" }}>{notice}</p>}

      {canProducts && (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user || !productId) return;
            void run(async () => {
              await saveSerialProfile(db, { productId: Number(productId), trackSerial: track, warrantyMonths: Number(months || 0), userId: user.id }, permissions);
              setProductId("");
              return t("telephonie.serials.profileSaved");
            });
          }}
        >
          <strong>{t("telephonie.serials.profileTitle")}</strong>
          <label>
            {t("telephonie.serials.product")}
            <SearchableSelect
              value={productId}
              onChange={pickProduct}
              options={products.filter((p) => p.isActive).map((p) => ({ value: String(p.id), label: p.name }))}
              emptyLabel={t("telephonie.serials.chooseProduct")}
              placeholder={t("telephonie.serials.chooseProduct")}
            />
          </label>
          {productId && (
            <>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={track} onChange={(e) => setTrack(e.target.checked)} />
                {t("telephonie.serials.track")}
              </label>
              <label>
                {t("telephonie.serials.warrantyMonths")}
                <input style={inputStyle} type="number" min={0} max={120} step={1} value={months} onChange={(e) => setMonths(e.target.value)} />
              </label>
              {!track && Number(months) > 0 && <p style={{ margin: 0, fontSize: 13, color: "var(--color-warning)" }}>{t("telephonie.serials.warrantyNeedsTracking")}</p>}
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" style={primaryButtonStyle}>{t("telephonie.common.save")}</button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setProductId("")}>{t("telephonie.common.cancel")}</button>
              </div>
            </>
          )}
        </form>
      )}

      <h2>{t("telephonie.serials.stockTitle")}</h2>
      {rows.length === 0 && <p>{t("telephonie.serials.empty")}</p>}
      {rows.map((row) => {
        const missing = row.stock - row.registered;
        const profile = profiles.find((p) => p.productId === row.productId);
        return (
          <div key={row.variantId} style={cardStyle}>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                <strong>{nameOf(row)}</strong>
                <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
                  {t("telephonie.serials.stockLine", { stock: row.stock, registered: row.registered, months: profile?.warrantyMonths ?? 0 })}
                </div>
              </div>
              {missing > 0 && <span style={badgeStyle("warning")}>{t("telephonie.serials.missing", { count: missing })}</span>}
              {missing < 0 && <span style={badgeStyle("danger")}>{t("telephonie.serials.excess", { count: -missing })}</span>}
              <button type="button" style={secondaryButtonStyle} onClick={() => void openVariant(open === row.variantId ? null : row.variantId)}>
                {open === row.variantId ? t("telephonie.common.close") : t("telephonie.serials.show")}
              </button>
            </div>
            {open === row.variantId && (
              <>
                {missing > 0 && !relay && (
                  <>
                    <SerialTextInput value={entry} onChange={setEntry} expected={missing} label={t("telephonie.serials.register")} />
                    <button
                      type="button"
                      style={primaryButtonStyle}
                      disabled={parseSerialList(entry).length === 0}
                      onClick={() => {
                        if (!user) return;
                        void run(async () => {
                          await registerSerials(db, { variantId: row.variantId, serials: parseSerialList(entry), userId: user.id }, permissions);
                          await openVariant(row.variantId);
                          return t("telephonie.serials.registered");
                        });
                      }}
                    >
                      {t("telephonie.common.save")}
                    </button>
                  </>
                )}
                {units.map((unit) => (
                  <div key={unit.id} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <span style={{ fontFamily: "var(--font-mono)", flex: "1 1 180px" }}>{joinSerials(unit.serial, unit.serial2)}</span>
                    {canStock && removing !== unit.id && (
                      <button type="button" style={secondaryButtonStyle} onClick={() => { setRemoving(unit.id); setReason(""); }}>
                        {t("telephonie.serials.remove")}
                      </button>
                    )}
                    {removing === unit.id && (
                      <form
                        style={{ display: "flex", gap: 8, flexWrap: "wrap", flex: "2 1 260px" }}
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!user) return;
                          void run(async () => {
                            await removeUnit(db, { unitId: unit.id, reason, userId: user.id }, permissions);
                            await openVariant(row.variantId);
                            return t("telephonie.serials.removed");
                          });
                        }}
                      >
                        <input style={{ ...inputStyle, marginTop: 0, flex: 1 }} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t("telephonie.serials.reason")} required />
                        <button type="submit" style={secondaryButtonStyle}>{t("telephonie.common.confirm")}</button>
                        <button type="button" style={secondaryButtonStyle} onClick={() => setRemoving(null)}>{t("telephonie.common.cancel")}</button>
                      </form>
                    )}
                  </div>
                ))}
              </>
            )}
          </div>
        );
      })}
      {warrantyOnly.length > 0 && <p style={{ fontSize: 13, color: "var(--color-warning)" }}>{t("telephonie.serials.warrantyNeedsTracking")}</p>}
    </main>
  );
}

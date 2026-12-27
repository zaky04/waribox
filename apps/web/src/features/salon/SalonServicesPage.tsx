import {
  createSalonService,
  getSettings,
  getStockExemptVariants,
  hasPermission,
  listAllVariants,
  listProducts,
  listSalonServices,
  listServiceProducts,
  listWashSizePrices,
  listWashSizes,
  setServiceProducts,
  updateSalonService,
  type SalonServiceEntry,
  type ServiceProduct,
  type WashSize,
  type WashSizePrice,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { unitLabel } from "../../lib/unitLabel";
import { variantDisplayName } from "../../lib/variantLabel";
import { WashLoyaltyCard, WashSizesCard, WashSizePricesForm } from "../lavage/WashTariffs";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const EMPTY = { name: "", price: "", duration: "30" };
const EMPTY_LINE = { variantId: "", quantity: "" };

interface StockedProduct {
  variantId: number;
  name: string;
  unit: string;
}

export function SalonServicesPage() {
  const { t, i18n } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user } = useAuth();
  const [services, setServices] = useState<SalonServiceEntry[]>([]);
  // null = formulaire fermé ; "new" = création ; sinon la prestation corrigée.
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const canEdit = hasPermission(user?.permissions ?? {}, "manage_products");
  const [sheets, setSheets] = useState<ServiceProduct[]>([]);
  const [stocked, setStocked] = useState<StockedProduct[]>([]);
  // Prestation dont on corrige les produits consommés.
  const [sheet, setSheet] = useState<{ service: SalonServiceEntry; lines: { variantId: string; quantity: string }[] } | null>(null);

  // Lavage auto seulement : tarifs par gabarit et lavage offert.
  const [isWash, setIsWash] = useState(false);
  const [sizes, setSizes] = useState<WashSize[]>([]);
  const [sizePrices, setSizePrices] = useState<WashSizePrice[]>([]);
  const [pricing, setPricing] = useState<SalonServiceEntry | null>(null);

  const refresh = useCallback(async () => {
    const [list, consumed, products, variants] = await Promise.all([listSalonServices(db), listServiceProducts(db), listProducts(db), listAllVariants(db)]);
    const exempt = await getStockExemptVariants(db, variants.map((v) => v.id));
    setServices(list.filter((s) => !s.sizeName));
    const wash = (await getSettings(db)).sectorType === "lavage";
    setIsWash(wash);
    if (wash) {
      setSizes(await listWashSizes(db));
      setSizePrices(await listWashSizePrices(db));
    }
    setSheets(consumed);
    setStocked(
      variants
        .filter((v) => v.isActive && !exempt.has(v.id))
        .flatMap((v) => {
          const product = products.find((p) => p.id === v.productId && p.isActive);
          return product ? [{ variantId: v.id, name: variantDisplayName(v, product.name), unit: product.unit }] : [];
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
  }, [db]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const linesOf = (service: SalonServiceEntry) => sheets.filter((l) => l.serviceVariantId === service.variantId);

  const openSheet = (service: SalonServiceEntry) => {
    const lines = linesOf(service).map((l) => ({ variantId: String(l.variantId), quantity: String(l.quantity) }));
    setEditing(null);
    setPricing(null);
    setError(null);
    setSheet({ service, lines: lines.length ? lines : [EMPTY_LINE] });
  };

  const setLine = (index: number, patch: Partial<typeof EMPTY_LINE>) =>
    setSheet((s) => s && { ...s, lines: s.lines.map((l, i) => (i === index ? { ...l, ...patch } : l)) });

  const saveSheet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !sheet) return;
    setSaving(true);
    setError(null);
    try {
      const items = sheet.lines.filter((l) => l.variantId).map((l) => ({ variantId: Number(l.variantId), quantity: Number(l.quantity) }));
      await setServiceProducts(db, { serviceVariantId: sheet.service.variantId, items, userId: user.id }, user.permissions);
      setSheet(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("salon.services.failed"));
    } finally {
      setSaving(false);
    }
  };

  const open = (service: SalonServiceEntry | null) => {
    setSheet(null);
    setPricing(null);
    setEditing(service ? service.variantId : "new");
    setForm(service ? { name: service.name, price: String(service.price), duration: String(service.durationMinutes) } : EMPTY);
    setError(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSaving(true);
    setError(null);
    try {
      const values = { name: form.name, price: Number(form.price), durationMinutes: Number(form.duration) };
      if (editing === "new") await createSalonService(db, { ...values, createdBy: user.id }, user.permissions);
      else await approval.run((a) => updateSalonService(db, { ...values, variantId: editing!, userId: user.id, approval: a }, user.permissions));
      setEditing(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("salon.services.failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main style={pageStyle}>
      <h2>{t("salon.services.title")}</h2>
      <p style={{ color: "var(--color-text-muted)" }}>{t("salon.services.hint")}</p>
      {pricing && (
        <WashSizePricesForm
          service={pricing}
          sizes={sizes}
          prices={sizePrices}
          onClose={() => setPricing(null)}
          onSaved={async () => {
            setPricing(null);
            await refresh();
          }}
        />
      )}
      {canEdit && editing === null && sheet === null && pricing === null && (
        <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>
          {t("salon.services.new")}
        </button>
      )}
      {editing !== null && (
        <form style={cardStyle} onSubmit={submit}>
          <label>
            {t("salon.services.name")}
            <input style={inputStyle} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required autoFocus />
          </label>
          <label>
            {t("salon.services.price")}
            <input style={inputStyle} type="number" min="0" step="any" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} required />
          </label>
          <label>
            {t("salon.services.duration")}
            <input style={inputStyle} type="number" min="1" max="1440" step="1" value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.value })} required />
          </label>
          {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving}>
              {t("salon.common.save")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setEditing(null)}>
              {t("salon.common.cancel")}
            </button>
          </div>
        </form>
      )}
      {sheet && (
        <form style={{ ...cardStyle, alignItems: "stretch" }} onSubmit={saveSheet}>
          <h3 style={{ margin: 0 }}>{t("salon.services.productsOf", { name: sheet.service.name })}</h3>
          <small style={{ color: "var(--color-text-muted)" }}>{t("salon.services.productsHint")}</small>
          {sheet.lines.map((line, i) => (
            <div key={i} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <select
                style={{ ...inputStyle, flex: "2 1 180px", marginTop: 0 }}
                aria-label={t("salon.services.pickProduct")}
                value={line.variantId}
                onChange={(e) => setLine(i, { variantId: e.target.value })}
              >
                <option value="">{t("salon.services.pickProduct")}</option>
                {stocked.map((p) => (
                  <option key={p.variantId} value={p.variantId}>
                    {p.name}
                  </option>
                ))}
              </select>
              <input
                style={{ ...inputStyle, flex: "1 1 90px", marginTop: 0 }}
                type="number"
                min="0"
                step="any"
                aria-label={t("salon.services.quantity")}
                placeholder={t("salon.services.quantity")}
                value={line.quantity}
                required={line.variantId !== ""}
                onChange={(e) => setLine(i, { quantity: e.target.value })}
              />
              <span style={{ minWidth: 40, color: "var(--color-text-muted)" }}>{unitLabel(stocked.find((p) => String(p.variantId) === line.variantId)?.unit ?? "")}</span>
              <button type="button" style={secondaryButtonStyle} onClick={() => setSheet({ ...sheet, lines: sheet.lines.filter((_, k) => k !== i) })}>
                {t("salon.services.removeProduct")}
              </button>
            </div>
          ))}
          <div>
            <button type="button" style={secondaryButtonStyle} onClick={() => setSheet({ ...sheet, lines: [...sheet.lines, EMPTY_LINE] })}>
              {t("salon.services.addProduct")}
            </button>
          </div>
          {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving}>
              {t("salon.common.save")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setSheet(null)}>
              {t("salon.common.cancel")}
            </button>
          </div>
        </form>
      )}
      {services.length === 0 ? (
        <p style={{ color: "var(--color-text-muted)" }}>{t("salon.services.empty")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("salon.services.name")}</th>
                <th style={thStyle}>{t("salon.services.price")}</th>
                <th style={thStyle}>{t("salon.services.duration")}</th>
                <th style={thStyle}>{t("salon.services.products")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {services.map((s) => (
                <tr key={s.variantId}>
                  <td style={tdStyle}>{s.name}</td>
                  <td style={tdStyle}>
                    {formatMoney(s.price)}
                    {sizePrices
                      .filter((p) => p.serviceVariantId === s.variantId)
                      .map((p) => (
                        <div key={p.sizeId} style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
                          {sizes.find((z) => z.id === p.sizeId)?.name} : {formatMoney(p.price)}
                        </div>
                      ))}
                  </td>
                  <td style={tdStyle}>{t("salon.services.minutes", { count: s.durationMinutes })}</td>
                  <td style={tdStyle}>
                    {linesOf(s).length === 0 ? (
                      "—"
                    ) : (
                      <>
                        {linesOf(s).map((l) => `${l.name} : ${l.quantity.toLocaleString(i18n.language)} ${unitLabel(l.unit)}`).join(", ")}
                        <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
                          {t("salon.services.estimatedCost", { amount: formatMoney(linesOf(s).reduce((sum, l) => sum + l.quantity * l.unitCost, 0)) })}
                        </div>
                      </>
                    )}
                  </td>
                  <td style={tdStyle}>
                    {canEdit && (
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        <button type="button" style={secondaryButtonStyle} onClick={() => open(s)}>
                          {t("salon.common.edit")}
                        </button>
                        <button type="button" style={secondaryButtonStyle} onClick={() => openSheet(s)}>
                          {t("salon.services.editProducts")}
                        </button>
                        {isWash && sizes.length > 0 && hasPermission(user?.permissions ?? {}, "edit_product_prices") && (
                          <button
                            type="button"
                            style={secondaryButtonStyle}
                            onClick={() => {
                              setEditing(null);
                              setSheet(null);
                              setPricing(s);
                              window.scrollTo(0, 0);
                            }}
                          >
                            {t("lavage.sizes.editPrices")}
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {isWash && <WashSizesCard sizes={sizes} canEdit={canEdit} onChanged={refresh} />}
      {isWash && <WashLoyaltyCard />}
    </main>
  );
}

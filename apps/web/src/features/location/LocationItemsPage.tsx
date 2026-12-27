import {
  getAvailability,
  getInRepairQuantities,
  getSettings,
  hasPermission,
  isRelayDevice,
  listAllVariants,
  listLocationItems,
  listProducts,
  saveLocationItem,
  todayISO,
  updateSettings,
  type Availability,
  type LocationItem,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { variantFullName } from "../../lib/variantLabel";
import { useAuth } from "../auth/useAuth";

const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const column = { display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
const small = { ...inputStyle, width: 165, marginTop: 0 } as const;

type Form = { variantId: number; dailyRate: string; caution: string; replacement: string; active: boolean };

// Le parc loué : tarif, caution et prix de remplacement par article, et ce qui est libre sur une période.
export function LocationItemsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [articles, setArticles] = useState<{ variantId: number; label: string }[]>([]);
  const [items, setItems] = useState<LocationItem[]>([]);
  const [free, setFree] = useState<Map<number, Availability>>(new Map());
  const [from, setFrom] = useState(todayISO());
  const [to, setTo] = useState(todayISO());
  const [inRepair, setInRepair] = useState<Map<number, number>>(new Map());
  const [latePercent, setLatePercent] = useState("100");
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const permissions = user?.permissions ?? {};
  const canEdit = !isRelayDevice() && hasPermission(permissions, "edit_product_prices");

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [products, variants, rows, settings] = await Promise.all([listProducts(db), listAllVariants(db), listLocationItems(db), getSettings(db)]);
    const names = new Map(products.filter((p) => p.isActive).map((p) => [p.id, p.name]));
    const list = variants
      .filter((v) => names.has(v.productId))
      .map((v) => ({ variantId: v.id, label: variantFullName(v, names.get(v.productId)!) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    setArticles(list);
    setItems(rows);
    setInRepair(await getInRepairQuantities(db, currentStoreId));
    setLatePercent(String(settings.locationLatePercent));
  }, [db, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (currentStoreId == null || items.length === 0 || !from || to < from) return;
    void getAvailability(db, { storeId: currentStoreId, from, to, variantIds: items.map((i) => i.variantId) }).then(setFree);
  }, [db, currentStoreId, items, from, to]);

  const run = async (action: () => Promise<void>) => {
    setError(null);
    setNotice(null);
    try {
      await action();
      await refresh();
      setNotice(t("location.items.saved"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const edit = (variantId: number) => {
    const item = items.find((i) => i.variantId === variantId);
    setError(null);
    setNotice(null);
    setForm({
      variantId,
      dailyRate: item ? String(item.dailyRate) : "",
      caution: String(item?.cautionPerUnit ?? 0),
      replacement: String(item?.replacementPrice ?? 0),
      active: item?.active ?? true,
    });
  };

  const amountField = (label: string, value: string, onChange: (v: string) => void) => (
    <label style={column}>
      {label}
      <input style={small} type="number" min="0" step="any" value={value} onChange={(e) => onChange(e.target.value)} required />
    </label>
  );

  return (
    <main style={pageStyle}>
      <h1>{t("location.items.title")}</h1>
      <p style={hint}>{t("location.items.intro")}</p>
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {notice && <p role="status">{notice}</p>}

      {hasPermission(permissions, "manage_settings") && !isRelayDevice() && (
        <form
          style={{ ...cardStyle, ...row, flexDirection: "row" }}
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => updateSettings(db, { locationLatePercent: Number(latePercent) }, permissions).then(() => undefined));
          }}
        >
          {amountField(t("location.items.latePercent"), latePercent, setLatePercent)}
          <button type="submit" style={secondaryButtonStyle}>{t("location.items.save")}</button>
        </form>
      )}

      {items.length > 0 && (
        <div style={row}>
          <strong>{t("location.items.availability")}</strong>
          <label style={column}>{t("location.items.from")}<input style={small} type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
          <label style={column}>{t("location.items.to")}<input style={small} type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
        </div>
      )}

      {articles.length === 0 && <p style={hint}>{t("location.items.noProducts")}</p>}
      {articles.map(({ variantId, label }) => {
        const item = items.find((i) => i.variantId === variantId);
        const stock = free.get(variantId);
        return (
          <section key={variantId} style={cardStyle}>
            <div style={{ ...row, justifyContent: "space-between", alignItems: "center" }}>
              <strong>{label}</strong>
              {item && stock && (
                <span style={hint}>
                  {t("location.items.owned")} : {stock.owned} · {t("location.items.free")} : <strong>{stock.available}</strong>
                  {inRepair.has(variantId) ? ` · ${t("location.items.inRepair", { count: inRepair.get(variantId) })}` : ""}
                </span>
              )}
            </div>
            {item && (
              <span style={hint}>
                {t("location.items.dailyRate")} {formatMoney(item.dailyRate)} · {t("location.items.caution")} {formatMoney(item.cautionPerUnit)} · {t("location.items.replacement")}{" "}
                {formatMoney(item.replacementPrice)}
              </span>
            )}
            {form?.variantId === variantId ? (
              <form
                style={row}
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!user) return;
                  void run(async () => {
                    await saveLocationItem(
                      db,
                      { variantId, dailyRate: Number(form.dailyRate), cautionPerUnit: Number(form.caution), replacementPrice: Number(form.replacement), active: form.active, userId: user.id },
                      permissions,
                    );
                    setForm(null);
                  });
                }}
              >
                {amountField(t("location.items.dailyRate"), form.dailyRate, (dailyRate) => setForm({ ...form, dailyRate }))}
                {amountField(t("location.items.caution"), form.caution, (caution) => setForm({ ...form, caution }))}
                {amountField(t("location.items.replacement"), form.replacement, (replacement) => setForm({ ...form, replacement }))}
                <label style={{ display: "flex", gap: 6, fontSize: 13 }}>
                  <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
                  {t("location.items.active")}
                </label>
                <button type="submit" style={primaryButtonStyle}>{t("location.items.save")}</button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setForm(null)}>{t("location.cancel")}</button>
              </form>
            ) : (
              canEdit && (
                <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => edit(variantId)}>
                  {item ? t("location.items.edit") : t("location.items.create")}
                </button>
              )
            )}
          </section>
        );
      })}
    </main>
  );
}

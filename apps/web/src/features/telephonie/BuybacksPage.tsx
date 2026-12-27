import {
  createBuyback,
  isRelayDevice,
  listAllVariants,
  listBuybacks,
  listProducts,
  listSerialProfiles,
  payOutTradeIn,
  splitDualSerial,
  type Buyback,
  type BuybackMethod,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const METHODS: BuybackMethod[] = ["cash", "mobile_money", "card", "trade_in"];
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const control = { ...inputStyle, marginTop: 0 };

const emptyForm = () => ({
  variantId: "",
  serial: "",
  sellerName: "",
  sellerPhone: "",
  sellerIdType: "",
  sellerIdNumber: "",
  conditionNotes: "",
  price: "",
  method: "cash" as BuybackMethod,
});

export function BuybacksPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [rows, setRows] = useState<Buyback[]>([]);
  const [choices, setChoices] = useState<{ variantId: number; label: string }[]>([]);
  // null = formulaire fermé.
  const [form, setForm] = useState<ReturnType<typeof emptyForm> | null>(null);
  const [paying, setPaying] = useState<{ id: number; method: "cash" | "mobile_money" | "card" } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [list, products, variants, profiles] = await Promise.all([listBuybacks(db, storeId), listProducts(db), listAllVariants(db), listSerialProfiles(db)]);
    const tracked = new Set(profiles.filter((p) => p.trackSerial).map((p) => p.productId));
    const byId = new Map(products.map((p) => [p.id, p] as const));
    setChoices(
      variants.flatMap((v) => {
        const product = byId.get(v.productId);
        return product?.isActive && tracked.has(product.id) ? [{ variantId: v.id, label: variantDisplayName(v, product.name) }] : [];
      }),
    );
    setRows(list);
  }, [db, storeId]);
  useEffect(() => {
    void refresh().catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, [refresh]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    setMessage(null);
    setBusy(true);
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const set = (patch: Partial<ReturnType<typeof emptyForm>>) => setForm((f) => (f ? { ...f, ...patch } : f));
  const field = (label: string, child: React.ReactNode, basis = "1 1 180px") => (
    <label style={{ flex: basis, display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>
      {label}
      {child}
    </label>
  );
  const input = (value: string, key: keyof ReturnType<typeof emptyForm>, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input style={control} value={value} onChange={(e) => set({ [key]: e.target.value })} {...extra} />
  );
  const variantName = (id: number) => choices.find((c) => c.variantId === id)?.label ?? `#${id}`;
  const methodName = (m: string) => (m === "trade_in" ? t("telephonie.buybacks.tradeIn") : t(`sales.paymentMethods.${m}`));
  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger)", margin: 0 }}>{error}</p>;

  return (
    <main style={pageStyle}>
      <h1>{t("telephonie.buybacks.title")}</h1>
      {relay && <p style={{ color: "var(--color-warning)" }}>{t("telephonie.common.masterOnly")}</p>}
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("telephonie.buybacks.hint")}</p>
      {choices.length === 0 && <p>{t("telephonie.buybacks.noTracked")}</p>}
      {message && <p role="status" style={{ color: "var(--color-success)" }}>{message}</p>}
      {!relay && !form && choices.length > 0 && (
        <button type="button" style={primaryButtonStyle} onClick={() => { setError(null); setMessage(null); setForm(emptyForm()); }}>{t("telephonie.buybacks.new")}</button>
      )}

      {form && (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user || storeId === undefined) return;
            void run(async () => {
              const row = await approval.run((a) =>
                createBuyback(db, { ...form, storeId, variantId: Number(form.variantId), price: Number(form.price), userId: user.id, approval: a }, permissions),
              );
              setForm(null);
              setMessage(t(row.method === "trade_in" ? "telephonie.buybacks.savedTradeIn" : "telephonie.buybacks.saved", { number: row.number }));
            });
          }}
        >
          <strong>{t("telephonie.buybacks.new")}</strong>
          <div style={rowStyle}>
            {field(t("telephonie.buybacks.product"), (
              <select style={control} value={form.variantId} onChange={(e) => set({ variantId: e.target.value })} required>
                <option value="">{t("telephonie.buybacks.chooseProduct")}</option>
                {choices.map((c) => (
                  <option key={c.variantId} value={c.variantId}>{c.label}</option>
                ))}
              </select>
            ))}
            {field(t("telephonie.buybacks.serial"), input(form.serial, "serial", { required: true }))}
          </div>
          <div style={rowStyle}>
            {field(t("telephonie.buybacks.sellerName"), input(form.sellerName, "sellerName", { required: true }))}
            {field(t("telephonie.buybacks.sellerPhone"), input(form.sellerPhone, "sellerPhone", { type: "tel" }))}
          </div>
          <div style={rowStyle}>
            {field(t("telephonie.buybacks.sellerIdType"), input(form.sellerIdType, "sellerIdType"))}
            {field(t("telephonie.buybacks.sellerIdNumber"), input(form.sellerIdNumber, "sellerIdNumber", { required: true }))}
          </div>
          {field(t("telephonie.buybacks.condition"), input(form.conditionNotes, "conditionNotes"), "none")}
          <div style={rowStyle}>
            {field(t("telephonie.buybacks.price"), input(form.price, "price", { type: "number", min: 0, step: "any", required: true }))}
            {field(t("telephonie.buybacks.method"), (
              <select style={control} value={form.method} onChange={(e) => set({ method: e.target.value as BuybackMethod })}>
                {METHODS.map((m) => (
                  <option key={m} value={m}>{methodName(m)}</option>
                ))}
              </select>
            ))}
          </div>
          {errorLine}
          <div style={rowStyle}>
            <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("telephonie.buybacks.save")}</button>
            <button type="button" style={secondaryButtonStyle} onClick={() => { setForm(null); setError(null); }}>{t("telephonie.common.cancel")}</button>
          </div>
        </form>
      )}

      <h2>{t("telephonie.buybacks.list")}</h2>
      {!form && !paying && errorLine}
      {rows.length === 0 && <p>{t("telephonie.buybacks.empty")}</p>}
      {rows.map((r) => (
        <div key={r.id} style={cardStyle}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "space-between" }}>
            <strong>{r.number} — {variantName(r.variantId)} — {formatMoney(r.price)}</strong>
            {r.method === "trade_in" && (
              <span style={badgeStyle(r.closedAt ? "ok" : "warning")}>
                {t(!r.closedAt ? "telephonie.buybacks.pending" : r.saleId != null ? "telephonie.buybacks.used" : "telephonie.buybacks.paidOut")}
              </span>
            )}
          </div>
          <div style={{ fontFamily: "var(--font-mono)", overflowWrap: "anywhere" }}>{splitDualSerial([r.serial, r.serial2].filter(Boolean).join("+")).join(" / ")}</div>
          <div>{t("telephonie.buybacks.sellerLine", { name: r.sellerName, idType: r.sellerIdType ?? "", idNumber: r.sellerIdNumber })}{r.sellerPhone ? ` (${r.sellerPhone})` : ""}</div>
          <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
            {formatDateTime(r.createdAt)} · {methodName(r.method)}{r.conditionNotes ? ` · ${r.conditionNotes}` : ""}
          </div>
          {!relay && r.method === "trade_in" && !r.closedAt && paying?.id !== r.id && (
            <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => { setError(null); setPaying({ id: r.id, method: "cash" }); }}>
              {t("telephonie.buybacks.payOut")}
            </button>
          )}
          {paying?.id === r.id && (
            <form
              style={rowStyle}
              onSubmit={(e) => {
                e.preventDefault();
                if (!user) return;
                void run(async () => {
                  await payOutTradeIn(db, { buybackId: r.id, method: paying.method, userId: user.id }, permissions);
                  setPaying(null);
                });
              }}
            >
              {field(t("telephonie.buybacks.method"), (
                <select style={control} value={paying.method} onChange={(e) => setPaying({ id: r.id, method: e.target.value as "cash" })}>
                  {(["cash", "mobile_money", "card"] as const).map((m) => (
                    <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>
                  ))}
                </select>
              ))}
              <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("telephonie.common.confirm")}</button>
              <button type="button" style={secondaryButtonStyle} onClick={() => setPaying(null)}>{t("telephonie.common.cancel")}</button>
              {errorLine}
            </form>
          )}
        </div>
      ))}
    </main>
  );
}

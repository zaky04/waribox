import {
  getActivePromotionsWithProducts,
  getActiveSession,
  getSettings,
  getStockExemptVariants,
  listAllVariants,
  listProducts,
  priceCheckout,
  type ActivePromotionWithProducts,
  type PaymentMethod,
  type SalonServiceEntry,
  type ServiceCheckoutOptions,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatAmount, formatMoney } from "../../lib/format";
import { variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const METHODS: PaymentMethod[] = ["cash", "mobile_money", "card", "credit"];

/** Ce qu'on encaisse : un rendez-vous du salon ou un véhicule du lavage. */
export interface ServiceBooking {
  storeId: number;
  customerId: number | null;
  /** Nom déjà saisi pour un client non enregistré (proposé pour un crédit). */
  clientName: string | null;
  services: { variantId: number; quantity: number; name: string; price: number }[];
  /** Prestation dont une unité est offerte (fidélité lavage). */
  freeLine?: number;
}

interface Props {
  title: string;
  booking: ServiceBooking;
  services: SalonServiceEntry[];
  customers: (typeof schema.customers.$inferSelect)[];
  checkout: (options: Omit<ServiceCheckoutOptions, "userId">) => Promise<{ id: number; number: string }>;
  onClose: () => void;
  onDone: (sale: { id: number; number: string }) => void;
}

export function SalonCheckoutPanel({ title, booking, services, customers, checkout, onClose, onDone }: Props) {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user } = useAuth();
  const [catalogue, setCatalogue] = useState<{ variantId: number; productId: number; name: string; price: number }[]>([]);
  const [allVariants, setAllVariants] = useState<{ id: number; productId: number }[]>([]);
  const [promotions, setPromotions] = useState<ActivePromotionWithProducts[]>([]);
  const [promotionIds, setPromotionIds] = useState<number[]>([]);
  const [loyaltyRatio, setLoyaltyRatio] = useState(0);
  const [points, setPoints] = useState("");
  const [products, setProducts] = useState<{ variantId: number; quantity: number }[]>([]);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [discount, setDiscount] = useState("");
  const [amountPaid, setAmountPaid] = useState("");
  const [customerId, setCustomerId] = useState(booking.customerId ? String(booking.customerId) : "");
  const [newName, setNewName] = useState(booking.clientName ?? "");
  const [sessionOpen, setSessionOpen] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (user) void getActiveSession(db, user.id, booking.storeId).then((s) => setSessionOpen(!!s));
  }, [db, user, booking.storeId]);

  // Les produits en plus : tout le catalogue vendable sauf les prestations (et autres articles sans stock).
  useEffect(() => {
    void (async () => {
      const [rows, variants] = await Promise.all([listProducts(db), listAllVariants(db)]);
      const exempt = await getStockExemptVariants(db, variants.map((v) => v.id));
      setCatalogue(
        variants.flatMap((v) => {
          const product = rows.find((p) => p.id === v.productId);
          if (!product?.isActive || !v.isActive || exempt.has(v.id)) return [];
          return [{ variantId: v.id, productId: v.productId, name: variantDisplayName(v, product.name), price: v.priceOverride ?? product.salePrice }];
        }),
      );
      setAllVariants(variants.map((v) => ({ id: v.id, productId: v.productId })));
      const settings = await getSettings(db);
      setLoyaltyRatio(settings.loyaltyPointsRatio);
      // Comme à la caisse : les promotions en cours sont cochées d'avance, le caissier peut les décocher.
      const active = settings.enablePromotions ? await getActivePromotionsWithProducts(db) : [];
      setPromotions(active);
      setPromotionIds(active.map((p) => p.id));
    })();
  }, [db]);

  const productIdOf = (variantId: number) => allVariants.find((v) => v.id === variantId)?.productId ?? 0;
  const customer = customers.find((c) => c.id === Number(customerId));
  const price = priceCheckout({
    lines: [
      ...booking.services.map((s) => ({
        productId: productIdOf(s.variantId),
        quantity: s.quantity,
        unitPrice: services.find((x) => x.variantId === s.variantId)?.price ?? s.price,
      })),
      ...products.map((p) => ({
        productId: productIdOf(p.variantId),
        quantity: p.quantity,
        unitPrice: catalogue.find((c) => c.variantId === p.variantId)?.price ?? 0,
      })),
    ],
    promotions,
    promotionIds,
    discount: Number(discount) || 0,
    redeemPoints: Number(points) || 0,
    availablePoints: customer?.loyaltyPoints ?? 0,
    loyaltyRatio,
    freeLine: booking.freeLine,
  });
  const total = price.total;
  const promoDiscount = price.lineDiscounts.reduce((sum, d) => sum + d, 0) + price.invoicePromoDiscount - price.freeAmount;
  const paid = method === "credit" ? Number(amountPaid) || 0 : amountPaid === "" ? total : Number(amountPaid);
  const onCredit = paid < total;

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    if (onCredit && !customerId && !newName.trim()) {
      setError(t("salon.checkout.needCustomer"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const sale = await approval.run((a) =>
        checkout({
          paymentMethod: method,
          amountPaid: method === "credit" || amountPaid !== "" ? Math.min(paid, total) : undefined,
          discount: Number(discount) || undefined,
          promotionIds,
          redeemPoints: price.redeemPoints || undefined,
          customerId: customerId ? Number(customerId) : null,
          newCustomerName: onCredit && !customerId ? newName : undefined,
          products,
          approval: a,
        }),
      );
      onDone(sale);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("salon.appointments.failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form style={cardStyle} onSubmit={confirm}>
      <h3 style={{ margin: 0 }}>
        {title}
      </h3>
      <div>
        {booking.services.map((s) => (
          <div key={s.variantId}>
            {s.quantity} × {s.name}
          </div>
        ))}
      </div>
      <div>
        {t("salon.checkout.products")}
        {products.map((line) => {
          const name = catalogue.find((c) => c.variantId === line.variantId)?.name ?? `#${line.variantId}`;
          return (
            <div key={line.variantId} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6 }}>
              <span style={{ flex: 1 }}>{name}</span>
              <input
                type="number"
                min="1"
                step="1"
                style={{ ...inputStyle, width: 80, marginTop: 0 }}
                aria-label={t("salon.appointments.quantityOf", { name })}
                value={line.quantity}
                onChange={(e) => setProducts(products.map((p) => (p.variantId === line.variantId ? { ...p, quantity: Number(e.target.value) } : p)))}
              />
              <button
                type="button"
                style={secondaryButtonStyle}
                aria-label={t("salon.appointments.remove", { name })}
                onClick={() => setProducts(products.filter((p) => p.variantId !== line.variantId))}
              >
                ×
              </button>
            </div>
          );
        })}
        <select
          style={inputStyle}
          value=""
          onChange={(e) => {
            const variantId = Number(e.target.value);
            if (variantId && !products.some((p) => p.variantId === variantId)) setProducts([...products, { variantId, quantity: 1 }]);
          }}
        >
          <option value="">{t("salon.checkout.addProduct")}</option>
          {catalogue.map((c) => (
            <option key={c.variantId} value={c.variantId}>
              {c.name} — {formatMoney(c.price)}
            </option>
          ))}
        </select>
      </div>
      {promotions.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <strong style={{ fontSize: 13 }}>{t("sales.activePromotions")}</strong>
          {promotions.map((promo) => (
            <label key={promo.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13 }}>
              <input
                type="checkbox"
                checked={promotionIds.includes(promo.id)}
                onChange={(e) => setPromotionIds(e.target.checked ? [...promotionIds, promo.id] : promotionIds.filter((id) => id !== promo.id))}
              />
              {promo.name} — -{promo.discountPercent}% ({promo.scope === "product" ? t("sales.promoScopeProduct") : t("sales.promoScopeInvoice")})
            </label>
          ))}
        </div>
      )}
      <label>
        {t("salon.appointments.customer")}
        <select
          style={inputStyle}
          value={customerId}
          onChange={(e) => {
            setCustomerId(e.target.value);
            setPoints("");
          }}
        >
          <option value="">{t("salon.appointments.noCustomer")}</option>
          {customers.map((c) => (
            <option key={c.id} value={c.id}>
              {c.fullName}
            </option>
          ))}
        </select>
      </label>
      {customer && loyaltyRatio > 0 && customer.loyaltyPoints > 0 && (
        <label>
          {t("sales.loyaltyPoints")} ({customer.loyaltyPoints} {t("sales.loyaltyPointsAvailable")})
          <input type="number" min="0" max={customer.loyaltyPoints} step="1" style={inputStyle} value={points} placeholder="0" onChange={(e) => setPoints(e.target.value)} />
          {price.redeemPoints > 0 && (
            <span style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
              {t("sales.pointsReductionLabel")} {formatAmount(price.pointsDiscount)}
            </span>
          )}
        </label>
      )}
      <label>
        {t("salon.checkout.discount")}
        <input type="number" min="0" step="any" style={inputStyle} value={discount} onChange={(e) => setDiscount(e.target.value)} />
      </label>
      {promoDiscount > 0 && <span style={{ color: "var(--color-success)", fontSize: 13 }}>{t("salon.checkout.promoDiscount", { amount: formatMoney(promoDiscount) })}</span>}
      {price.freeAmount > 0 && (
        <span style={{ color: "var(--color-success)", fontWeight: 700 }}>
          {t("lavage.queue.freeNow")} : -{formatMoney(price.freeAmount)}
        </span>
      )}
      <strong>{t("salon.checkout.total", { amount: formatMoney(total) })}</strong>
      <label>
        {t("salon.checkout.method")}
        <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
          {METHODS.map((m) => (
            <option key={m} value={m}>
              {m === "credit" ? t("salon.checkout.creditMethod") : t(`salon.checkout.${m}`)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("salon.checkout.amountPaid")}
        <input
          type="number"
          min="0"
          step="any"
          style={inputStyle}
          value={amountPaid}
          placeholder={String(method === "credit" ? 0 : total)}
          onChange={(e) => setAmountPaid(e.target.value)}
        />
      </label>
      {onCredit && (
        <>
          <p style={{ color: "var(--color-warning)", margin: 0 }}>{t("salon.checkout.credit")}</p>
          {!customerId && (
            <label>
              {t("salon.appointments.clientName")}
              <input style={inputStyle} value={newName} onChange={(e) => setNewName(e.target.value)} />
            </label>
          )}
        </>
      )}
      {sessionOpen === false && <p style={{ color: "var(--color-warning)" }}>{t("salon.checkout.sessionClosed")}</p>}
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="submit" style={primaryButtonStyle} disabled={saving || sessionOpen !== true}>
          {t("salon.checkout.confirm")}
        </button>
        <button type="button" style={secondaryButtonStyle} onClick={onClose}>
          {t("salon.common.cancel")}
        </button>
      </div>
    </form>
  );
}

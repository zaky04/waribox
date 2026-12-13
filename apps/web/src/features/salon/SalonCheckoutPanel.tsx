import {
  checkoutAppointment,
  getActiveSession,
  getStockExemptVariants,
  listAllVariants,
  listProducts,
  type PaymentMethod,
  type SalonAppointment,
  type SalonServiceEntry,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const METHODS: PaymentMethod[] = ["cash", "mobile_money", "card", "credit"];

interface Props {
  appointment: SalonAppointment;
  clientName: string;
  services: SalonServiceEntry[];
  customers: (typeof schema.customers.$inferSelect)[];
  onClose: () => void;
  onDone: (saleNumber: string) => void;
}

export function SalonCheckoutPanel({ appointment, clientName, services, customers, onClose, onDone }: Props) {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user } = useAuth();
  const [catalogue, setCatalogue] = useState<{ variantId: number; name: string; price: number }[]>([]);
  const [products, setProducts] = useState<{ variantId: number; quantity: number }[]>([]);
  const [method, setMethod] = useState<PaymentMethod>("cash");
  const [discount, setDiscount] = useState("");
  const [amountPaid, setAmountPaid] = useState("");
  const [customerId, setCustomerId] = useState(appointment.customerId ? String(appointment.customerId) : "");
  const [newName, setNewName] = useState(appointment.clientName ?? "");
  const [sessionOpen, setSessionOpen] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (user) void getActiveSession(db, user.id, appointment.storeId).then((s) => setSessionOpen(!!s));
  }, [db, user, appointment.storeId]);

  // Les produits en plus : tout le catalogue vendable sauf les prestations (et autres articles sans stock).
  useEffect(() => {
    void (async () => {
      const [rows, variants] = await Promise.all([listProducts(db), listAllVariants(db)]);
      const exempt = await getStockExemptVariants(db, variants.map((v) => v.id));
      setCatalogue(
        variants.flatMap((v) => {
          const product = rows.find((p) => p.id === v.productId);
          if (!product?.isActive || !v.isActive || exempt.has(v.id)) return [];
          return [{ variantId: v.id, name: variantDisplayName(v, product.name), price: v.priceOverride ?? product.salePrice }];
        }),
      );
    })();
  }, [db]);

  const priceOf = (variantId: number) => catalogue.find((c) => c.variantId === variantId)?.price ?? 0;
  const subtotal =
    appointment.services.reduce((sum, s) => sum + (services.find((x) => x.variantId === s.variantId)?.price ?? s.price) * s.quantity, 0) +
    products.reduce((sum, p) => sum + priceOf(p.variantId) * p.quantity, 0);
  const total = Math.max(0, subtotal - (Number(discount) || 0));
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
        checkoutAppointment(
          db,
          {
            appointmentId: appointment.id,
            userId: user.id,
            paymentMethod: method,
            amountPaid: method === "credit" || amountPaid !== "" ? Math.min(paid, total) : undefined,
            discount: Number(discount) || undefined,
            customerId: customerId ? Number(customerId) : null,
            newCustomerName: onCredit && !customerId ? newName : undefined,
            products,
            approval: a,
          },
          user.permissions,
        ),
      );
      onDone(sale.number);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("salon.appointments.failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form style={cardStyle} onSubmit={confirm}>
      <h3 style={{ margin: 0 }}>
        {t("salon.checkout.title")} — {clientName}
      </h3>
      <div>
        {appointment.services.map((s) => (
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
      <label>
        {t("salon.checkout.discount")}
        <input type="number" min="0" step="any" style={inputStyle} value={discount} onChange={(e) => setDiscount(e.target.value)} />
      </label>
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
          <label>
            {t("salon.appointments.customer")}
            <select style={inputStyle} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">{t("salon.appointments.noCustomer")}</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.fullName}
                </option>
              ))}
            </select>
          </label>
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

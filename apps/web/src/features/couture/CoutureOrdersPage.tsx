import {
  addCoutureDeposit,
  cancelCoutureOrder,
  coutureTotal,
  deliverCoutureOrder,
  dueState,
  ensureLocationsForStore,
  GARMENT_STAGES,
  getCoutureInvoice,
  getSettings,
  getStockLevels,
  hasPermission,
  isOrderReady,
  isRelayDevice,
  listAllVariants,
  listCoutureOrders,
  listCustomers,
  listMeasurements,
  listProducts,
  listTailors,
  saveCoutureOrder,
  setGarmentStage,
  todayISO,
  type CoutureOrderWithItems,
  type CouturePaymentMethod,
  type GarmentStage,
  type MeasurementSheet,
  type Tailor,
} from "@gestion-boutique/core";
import { buildReceipt, buildReceiptPdf, type ReceiptData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { fileToThumbnail } from "../../lib/imageThumb";
import { saveGeneratedFile } from "../../lib/saveFile";
import { variantDisplayName } from "../../lib/variantLabel";
import { openWhatsApp } from "../../lib/whatsapp";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";
import { control, fieldStyle, muted, rowStyle, secondaryButton } from "./styles";

const METHODS: CouturePaymentMethod[] = ["cash", "card", "mobile_money"];
type DeliveryMethod = CouturePaymentMethod | "credit";

interface Fabric {
  variantId: number;
  label: string;
  price: number;
  stock: number;
}

interface FormLine {
  key: string;
  id?: number;
  kind: "garment" | "fabric";
  variantId: string;
  label: string;
  quantity: string;
  unitPrice: string;
  person: string;
  measurementId: string;
  measurements: string | null;
  customerFabric: string;
  modelImage: string | null;
  tailorId: string;
  pieceRate: string;
}

type Panel =
  | { kind: "edit"; order: CoutureOrderWithItems | null }
  | { kind: "deposit" | "deliver" | "cancel"; order: CoutureOrderWithItems }
  | { kind: "delivered"; order: CoutureOrderWithItems }
  | null;

const newLine = (kind: "garment" | "fabric"): FormLine => ({
  key: crypto.randomUUID(), kind, variantId: "", label: "", quantity: "1", unitPrice: "", person: "",
  measurementId: "", measurements: null, customerFabric: "", modelImage: null, tailorId: "", pieceRate: "",
});

export function CoutureOrdersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const printer = usePrinter();
  const [list, setList] = useState<{ open: CoutureOrderWithItems[]; closed: CoutureOrderWithItems[] }>({ open: [], closed: [] });
  const [customers, setCustomers] = useState<Awaited<ReturnType<typeof listCustomers>>>([]);
  const [sheets, setSheets] = useState<MeasurementSheet[]>([]);
  const [tailors, setTailors] = useState<Tailor[]>([]);
  const [fabrics, setFabrics] = useState<Fabric[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [customerId, setCustomerId] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [phone, setPhone] = useState("");
  const [promised, setPromised] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<FormLine[]>([]);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<DeliveryMethod>("cash");
  // Aucun choix d'acompte n'est coché d'avance : l'annulation doit dire explicitement ce que devient l'argent.
  const [outcome, setOutcome] = useState<"refund" | "keep" | "">("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canRefund = hasPermission(permissions, "manage_refunds");
  const today = todayISO();

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [orders, people, measurements, staff, s, products, variants, levels, locations] = await Promise.all([
      listCoutureOrders(db, storeId),
      listCustomers(db),
      listMeasurements(db),
      listTailors(db, storeId),
      getSettings(db),
      listProducts(db),
      listAllVariants(db),
      getStockLevels(db, storeId),
      ensureLocationsForStore(db, storeId),
    ]);
    setList(orders);
    setCustomers(people);
    setSheets(measurements);
    setTailors(staff);
    setSettings(s);
    const byId = new Map(products.map((p) => [p.id, p] as const));
    setFabrics(
      variants.flatMap((v) => {
        const product = byId.get(v.productId);
        if (!product?.isActive || v.id === s.coutureLaborVariantId) return [];
        const stock = levels.find((l) => l.variantId === v.id && l.locationId === locations.surface_vente)?.quantity ?? 0;
        return [{ variantId: v.id, label: variantDisplayName(v, product.name), price: v.priceOverride ?? product.salePrice, stock }];
      }),
    );
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  const open = (next: Panel) => {
    setError(null);
    setOutcome("");
    setMethod("cash");
    setAmount("");
    if (next?.kind === "edit") {
      const o = next.order;
      setCustomerId(o ? String(o.customerId) : "");
      setCustomerName("");
      setPhone("");
      setPromised(o?.promisedDate ?? "");
      setNotes(o?.notes ?? "");
      setLines(
        o?.items.map((i) => ({
          ...newLine(i.kind as "garment" | "fabric"),
          key: String(i.id),
          id: i.id,
          variantId: i.variantId == null ? "" : String(i.variantId),
          label: i.kind === "garment" ? i.label : "",
          quantity: String(i.quantity),
          unitPrice: String(i.unitPrice),
          person: i.person ?? "",
          measurements: i.measurements,
          customerFabric: i.customerFabric ?? "",
          modelImage: i.modelImage,
          tailorId: i.tailorId == null ? "" : String(i.tailorId),
          pieceRate: i.pieceRate ? String(i.pieceRate) : "",
        })) ?? [newLine("garment")],
      );
    }
    setPanel(next);
  };

  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  const run = async (fn: () => Promise<Panel | void>) => {
    setError(null);
    setBusy(true);
    try {
      const next = await fn();
      await refresh();
      setPanel(next ?? null);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const receipt = async (o: CoutureOrderWithItems): Promise<ReceiptData | null> => {
    const invoice = await getCoutureInvoice(db, o.id);
    if (!invoice) return null;
    return {
      businessName: settings?.businessName ?? undefined,
      businessAddress: settings?.address ?? undefined,
      businessPhone: settings?.phone ?? undefined,
      businessEmail: settings?.email ?? undefined,
      logoDataUrl: settings?.logoDataUrl ?? undefined,
      columns: settings?.receiptColumns,
      saleNumber: invoice.sale.number,
      date: formatDateTime(invoice.sale.createdAt),
      cashierName: user?.fullName ?? "",
      customerName: invoice.order.customerName,
      lines: invoice.order.items.map((i) => ({ label: i.label, quantity: i.quantity, unitPrice: i.unitPrice, total: coutureTotal([i]) })),
      subtotal: invoice.sale.subtotal,
      discount: invoice.sale.discount,
      tax: invoice.sale.taxTotal,
      total: invoice.sale.total,
      paymentMethod: invoice.paymentMethod,
      amountPaid: invoice.amountPaid,
      notes: [invoice.order.number],
    };
  };

  const ticketButtons = (o: CoutureOrderWithItems) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButton} onClick={() => void receipt(o).then(async (data) => data && printer.print(await buildReceipt(data))).catch(fail)}>
          {t("couture.orders.ticketPrint")}
        </button>
      )}
      <button type="button" style={secondaryButton} onClick={() => void receipt(o).then((data) => data && saveGeneratedFile(buildReceiptPdf(data), `couture-${o.number}.pdf`)).catch(fail)}>
        {t("couture.orders.ticketPdf")}
      </button>
    </>
  );

  const methodSelect = (value: DeliveryMethod, onChange: (m: DeliveryMethod) => void, options: DeliveryMethod[] = METHODS) => (
    <select style={{ ...control, width: "auto" }} aria-label={t("couture.orders.method")} value={value} onChange={(e) => onChange(e.target.value as DeliveryMethod)}>
      {options.map((m) => <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>)}
    </select>
  );

  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>;
  const setLine = (key: string, patch: Partial<FormLine>) => setLines((all) => all.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const photoStyle = { width: 56, height: 56, objectFit: "cover", borderRadius: 6 } as const;

  const garmentFields = (line: FormLine) => {
    const own = sheets.filter((s) => String(s.customerId) === customerId);
    return (
      <>
        <label style={{ ...fieldStyle, flex: "3 1 180px" }}>
          {t("couture.orders.garment")}
          <input style={control} value={line.label} onChange={(e) => setLine(line.key, { label: e.target.value })} required />
        </label>
        <label style={fieldStyle}>
          {t("couture.orders.person")}
          <input style={control} value={line.person} onChange={(e) => setLine(line.key, { person: e.target.value })} />
        </label>
        <label style={{ ...fieldStyle, flex: "2 1 180px" }}>
          {t("couture.orders.measures")}
          <select style={control} value={line.measurementId} onChange={(e) => setLine(line.key, { measurementId: e.target.value })}>
            <option value="">{line.measurements ? t("couture.orders.keepMeasures", { measures: line.measurements }) : t("couture.orders.noMeasures")}</option>
            {own.map((s) => <option key={s.id} value={s.id}>{s.person || t("couture.orders.measuresSelf")}</option>)}
          </select>
          {own.length === 0 && <small style={muted}>{t("couture.orders.noSheet")}</small>}
        </label>
        <label style={{ ...fieldStyle, flex: "2 1 180px" }}>
          {t("couture.orders.customerFabric")}
          <input style={control} value={line.customerFabric} onChange={(e) => setLine(line.key, { customerFabric: e.target.value })} />
        </label>
        <label style={fieldStyle}>
          {t("couture.orders.tailor")}
          <select style={control} value={line.tailorId} onChange={(e) => setLine(line.key, { tailorId: e.target.value })}>
            <option value="">{t("couture.orders.noTailor")}</option>
            {tailors.filter((x) => x.isActive || String(x.id) === line.tailorId).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </label>
        <label style={{ ...fieldStyle, flex: "1 1 110px" }}>
          {t("couture.orders.rate")}
          <input style={control} type="number" min="0" step="any" value={line.pieceRate} onChange={(e) => setLine(line.key, { pieceRate: e.target.value })} />
        </label>
        <label style={fieldStyle}>
          {t("couture.orders.photo")}
          <input
            type="file"
            accept="image/*"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void fileToThumbnail(file, 400).then((image) => setLine(line.key, { modelImage: image }), () => setError(t("coreErrors.products.imageInvalid")));
            }}
          />
        </label>
        {line.modelImage && (
          <>
            <img src={line.modelImage} alt={t("couture.orders.photo")} style={photoStyle} />
            <button type="button" style={secondaryButton} onClick={() => setLine(line.key, { modelImage: null })}>{t("couture.orders.removePhoto")}</button>
          </>
        )}
      </>
    );
  };

  const fabricFields = (line: FormLine) => {
    const chosen = fabrics.find((f) => String(f.variantId) === line.variantId);
    return (
      <label style={{ ...fieldStyle, flex: "3 1 220px" }}>
        {t("couture.orders.fabric")}{chosen ? ` · ${t("couture.orders.stock", { count: chosen.stock })}` : ""}
        <select
          style={control}
          value={line.variantId}
          required
          onChange={(e) => {
            const next = fabrics.find((f) => String(f.variantId) === e.target.value);
            setLine(line.key, { variantId: e.target.value, unitPrice: next ? String(next.price) : "" });
          }}
        >
          <option value="">{t("couture.orders.choose")}</option>
          {fabrics.map((f) => <option key={f.variantId} value={f.variantId}>{f.label}</option>)}
        </select>
      </label>
    );
  };

  const orderForm = (editing: CoutureOrderWithItems | null) => (
    <form
      style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (storeId === undefined || !user) return;
        void run(async () => {
          await saveCoutureOrder(
            db,
            {
              orderId: editing?.id,
              storeId,
              customerId: customerId ? Number(customerId) : undefined,
              customerName,
              customerPhone: phone,
              promisedDate: promised,
              notes,
              items: lines.map((l) => ({
                id: l.id,
                kind: l.kind,
                variantId: l.variantId ? Number(l.variantId) : undefined,
                label: l.label,
                quantity: Number(l.quantity),
                unitPrice: Number(l.unitPrice || 0),
                person: l.person,
                measurementId: l.measurementId ? Number(l.measurementId) : undefined,
                customerFabric: l.customerFabric,
                modelImage: l.modelImage,
                tailorId: l.tailorId ? Number(l.tailorId) : null,
                pieceRate: Number(l.pieceRate || 0),
              })),
              userId: user.id,
            },
            permissions,
          );
        });
      }}
    >
      <strong>{editing ? `${editing.number} — ${editing.customerName}` : t("couture.orders.new")}</strong>
      <div style={rowStyle}>
        {!editing && (
          <label style={fieldStyle}>
            {t("couture.orders.customer")}
            <select style={control} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
              <option value="">{t("couture.orders.newCustomer")}</option>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}{c.phone ? ` · ${c.phone}` : ""}</option>)}
            </select>
          </label>
        )}
        {!editing && !customerId && (
          <>
            <label style={fieldStyle}>
              {t("couture.orders.customerName")}
              <input style={control} value={customerName} onChange={(e) => setCustomerName(e.target.value)} required />
            </label>
            <label style={fieldStyle}>
              {t("couture.orders.phone")}
              <input style={control} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </label>
          </>
        )}
        <label style={fieldStyle}>
          {t("couture.orders.promised")}
          <input style={control} type="date" value={promised} onChange={(e) => setPromised(e.target.value)} required />
        </label>
      </div>
      <label style={fieldStyle}>
        {t("couture.orders.notes")}
        <textarea style={control} rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </label>
      {lines.map((line) => (
        <div key={line.key} style={{ ...rowStyle, alignItems: "flex-end", borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
          {line.kind === "garment" ? garmentFields(line) : fabricFields(line)}
          <label style={{ ...fieldStyle, flex: "1 1 80px" }}>
            {t("couture.orders.quantity")}
            <input style={control} type="number" min="0" step="any" value={line.quantity} onChange={(e) => setLine(line.key, { quantity: e.target.value })} required />
          </label>
          <label style={{ ...fieldStyle, flex: "1 1 100px" }}>
            {t("couture.orders.unitPrice")}
            <input style={control} type="number" min="0" step="any" value={line.unitPrice} onChange={(e) => setLine(line.key, { unitPrice: e.target.value })} required />
          </label>
          <button type="button" style={secondaryButton} onClick={() => setLines((all) => all.filter((l) => l.key !== line.key))}>{t("couture.orders.remove")}</button>
        </div>
      ))}
      <div style={rowStyle}>
        <button type="button" style={secondaryButton} onClick={() => setLines((all) => [...all, newLine("garment")])}>{t("couture.orders.addGarment")}</button>
        <button type="button" style={secondaryButton} onClick={() => setLines((all) => [...all, newLine("fabric")])}>{t("couture.orders.addFabric")}</button>
        <strong>{t("couture.orders.total", { total: formatMoney(coutureTotal(lines.map((l) => ({ quantity: Number(l.quantity || 0), unitPrice: Number(l.unitPrice || 0) })))) })}</strong>
      </div>
      {errorLine}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("couture.common.save")}</button>
        <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("couture.common.cancel")}</button>
      </div>
    </form>
  );

  const actionPanel = (o: CoutureOrderWithItems) => {
    const balance = o.total - o.deposit;
    const box = { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 } as const;
    const back = <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("couture.common.back")}</button>;
    if (panel?.kind === "deposit") {
      return (
        <div style={box}>
          <div style={rowStyle}>
            <input style={{ ...control, width: 180 }} type="number" min="0" step="any" aria-label={t("couture.orders.depositAmount")} placeholder={t("couture.orders.depositAmount")} value={amount} onChange={(e) => setAmount(e.target.value)} />
            {methodSelect(method, setMethod)}
            <button
              type="button"
              style={primaryButtonStyle}
              disabled={busy || !(Number(amount) > 0)}
              onClick={() => user && void run(() => addCoutureDeposit(db, { orderId: o.id, amount: Number(amount), method: method as CouturePaymentMethod, userId: user.id }, permissions))}
            >
              {t("couture.orders.depositConfirm")}
            </button>
            {back}
          </div>
          {errorLine}
        </div>
      );
    }
    if (panel?.kind === "deliver") {
      const left = balance - Number(amount || 0);
      return (
        <div style={box}>
          <strong>{t("couture.orders.deliverTitle", { balance: formatMoney(Math.max(0, left)) })}</strong>
          <label style={{ ...fieldStyle, flex: "0 1 220px" }}>
            {t("couture.orders.discount")}
            <input style={control} type="number" min="0" max={balance} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <div style={rowStyle}>
            {left > 0 && methodSelect(method, setMethod, hasPermission(permissions, "sell_on_credit") ? [...METHODS, "credit"] : METHODS)}
            <button
              type="button"
              style={primaryButtonStyle}
              disabled={busy}
              onClick={() => user && void run(async () => {
                await approval.run((granted) => deliverCoutureOrder(db, { orderId: o.id, paymentMethod: method, userId: user.id, discount: Number(amount || 0), approval: granted }, permissions));
                return { kind: "delivered", order: o };
              })}
            >
              {t("couture.orders.deliverConfirm")}
            </button>
            {back}
          </div>
          {errorLine}
        </div>
      );
    }
    return (
      <div style={box}>
        <strong>{t("couture.orders.cancelTitle", { number: o.number })}</strong>
        {o.deposit > 0 ? (
          <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            <legend>{t("couture.orders.cancelChoose", { amount: formatMoney(o.deposit) })}</legend>
            <label><input type="radio" name="deposit" disabled={!canRefund} checked={outcome === "refund"} onChange={() => setOutcome("refund")} /> {t("couture.orders.cancelRefund")}</label>
            {!canRefund && <small style={muted}>{t("couture.orders.cancelNoRefundRight")}</small>}
            <label><input type="radio" name="deposit" checked={outcome === "keep"} onChange={() => setOutcome("keep")} /> {t("couture.orders.cancelKeep")}</label>
            {outcome === "refund" && <div>{methodSelect(method, setMethod)}</div>}
          </fieldset>
        ) : (
          <span>{t("couture.orders.cancelNoDeposit")}</span>
        )}
        {errorLine}
        <div style={rowStyle}>
          <button
            type="button"
            style={primaryButtonStyle}
            disabled={busy || (o.deposit > 0 && !outcome)}
            onClick={() => user && void run(async () => {
              await approval.run((granted) =>
                cancelCoutureOrder(db, { orderId: o.id, deposit: outcome || undefined, refundMethod: method as CouturePaymentMethod, userId: user.id, approval: granted }, permissions),
              );
            })}
          >
            {t("couture.orders.cancelConfirm")}
          </button>
          {back}
        </div>
      </div>
    );
  };

  const itemList = (o: CoutureOrderWithItems) => (
    <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6 }}>
      {o.items.map((i) => (
        <li key={i.id} style={{ ...rowStyle, alignItems: "flex-start" }}>
          {i.modelImage && <img src={i.modelImage} alt={t("couture.orders.photo")} style={photoStyle} />}
          <div style={{ flex: "1 1 200px" }}>
            <div>{i.quantity} × {i.label}{i.person ? ` (${i.person})` : ""} — {formatMoney(coutureTotal([i]))}</div>
            {i.kind === "garment" && (
              <div style={muted}>
                {[tailors.find((x) => x.id === i.tailorId)?.name, i.customerFabric, i.measurements].filter(Boolean).join(" · ")}
              </div>
            )}
          </div>
          {i.kind === "garment" && (
            <select
              style={{ ...control, width: "auto" }}
              aria-label={t("couture.orders.stageLabel", { label: i.label })}
              value={i.stage ?? "to_cut"}
              disabled={busy || relay}
              onChange={(e) => user && void run(() => setGarmentStage(db, { itemId: i.id, stage: e.target.value as GarmentStage, userId: user.id }, permissions))}
            >
              {GARMENT_STAGES.map((s) => <option key={s} value={s}>{t(`couture.stage.${s}`)}</option>)}
            </select>
          )}
        </li>
      ))}
    </ul>
  );

  const orderCard = (o: CoutureOrderWithItems) => {
    const ready = isOrderReady(o.items);
    const state = dueState(o.promisedDate, ready, today);
    return (
      <div key={o.id} style={{ ...cardStyle, alignItems: "stretch", gap: 6 }}>
        <div style={{ ...rowStyle, justifyContent: "space-between" }}>
          <strong>{o.customerName}</strong>
          <span style={muted}>{o.number}{o.customerPhone ? ` · ${o.customerPhone}` : ""}</span>
        </div>
        <div style={rowStyle}>
          <span>{t("couture.orders.promisedFor", { date: new Date(`${o.promisedDate}T12:00:00`).toLocaleDateString() })}</span>
          {state && <span style={badgeStyle("danger")}>{t(`couture.orders.${state}`)}</span>}
          {ready && <span style={badgeStyle("ok")}>{t("couture.orders.ready")}</span>}
        </div>
        {o.notes && <div style={{ whiteSpace: "pre-wrap" }}>{o.notes}</div>}
        {itemList(o)}
        <small>{t("couture.orders.summary", { total: formatMoney(o.total), deposit: formatMoney(o.deposit), balance: formatMoney(o.total - o.deposit) })}</small>
        {panel && (panel.kind === "deposit" || panel.kind === "deliver" || panel.kind === "cancel") && panel.order.id === o.id ? (
          actionPanel(o)
        ) : (
          <div style={rowStyle}>
            {ready && o.customerPhone && (
              <button
                type="button"
                style={secondaryButton}
                onClick={() => void openWhatsApp(o.customerPhone!, settings?.whatsappCountryCode, t("couture.orders.whatsapp", { name: o.customerName, number: o.number, business: settings?.businessName ?? "" })).catch(fail)}
              >
                {t("couture.orders.message")}
              </button>
            )}
            {!relay && ready && <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "deliver", order: o })}>{t("couture.orders.deliver")}</button>}
            {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "edit", order: o })}>{t("couture.orders.edit")}</button>}
            {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "deposit", order: o })}>{t("couture.orders.deposit")}</button>}
            {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "cancel", order: o })}>{t("couture.orders.cancelOrder")}</button>}
          </div>
        )}
      </div>
    );
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("couture.orders.title")}</h2>
      <p style={muted}>{t(relay ? "couture.orders.relay" : "couture.orders.hint")}</p>
      {!relay && panel === null && <div><button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "edit", order: null })}>{t("couture.orders.new")}</button></div>}
      {panel === null && errorLine}
      {panel?.kind === "edit" && panel.order === null && orderForm(null)}
      {panel?.kind === "delivered" && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <strong>{t("couture.orders.delivered", { number: panel.order.number })}</strong>
          {errorLine}
          <div style={rowStyle}>
            {ticketButtons(panel.order)}
            <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>{t("couture.common.close")}</button>
          </div>
        </div>
      )}

      {list.open.length === 0 && <p>{t("couture.orders.empty")}</p>}
      {list.open.map((o) => (panel?.kind === "edit" && panel.order?.id === o.id ? <div key={o.id}>{orderForm(o)}</div> : orderCard(o)))}

      {list.closed.length > 0 && (
        <>
          <h3 style={{ marginTop: 24 }}>{t("couture.orders.history")}</h3>
          {list.closed.map((o) => (
            <div key={o.id} style={{ ...rowStyle, justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
              <span>
                {o.number} · {o.customerName}{" "}
                <span style={badgeStyle(o.status === "delivered" ? "ok" : "danger")}>{t(`couture.status.${o.status}`)}</span>
              </span>
              <span style={rowStyle}>
                <span style={muted}>
                  {formatMoney(o.total)}
                  {o.depositOutcome ? ` · ${t(`couture.orders.${o.depositOutcome}`)} (${formatMoney(o.deposit)})` : ""}
                </span>
                {o.status === "delivered" && ticketButtons(o)}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

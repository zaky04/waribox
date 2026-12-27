import {
  addCoutureDeposit,
  cancelCoutureOrder,
  coutureBalance,
  coutureTotal,
  daysSinceReady,
  deliverCoutureOrder,
  dueState,
  ensureLocationsForStore,
  fittingState,
  GARMENT_STAGES,
  getCoutureInvoice,
  getCoutureOrder,
  getSettings,
  getStockLevels,
  hasDeliverableGarment,
  hasPermission,
  isOrderReady,
  isRelayDevice,
  listCoutureDeposits,
  listAllVariants,
  listCoutureOrders,
  listCustomers,
  listMeasurements,
  listProducts,
  listTailors,
  markCoutureReminded,
  needsCutDeclaration,
  planDelivery,
  remainingQuantity,
  saveCoutureOrder,
  setGarmentStage,
  todayISO,
  UNCOLLECTED_DAYS,
  type CoutureOrderWithItems,
  type CouturePaymentMethod,
  type GarmentStage,
  type Measure,
  type MeasurementSheet,
  type Tailor,
} from "@gestion-boutique/core";
import { buildCoutureOrderTicket, buildCoutureOrderTicketPdf, buildReceipt, buildReceiptPdf, type CoutureOrderTicketData, type ReceiptData } from "@gestion-boutique/printer";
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
  /** Saisie en cours dans la commande ; `null` = aucune. */
  newMeasures: Measure[] | null;
  customerFabric: string;
  modelImage: string | null;
  tailorId: string;
  pieceRate: string;
}

type Panel =
  | { kind: "edit"; order: CoutureOrderWithItems | null }
  | { kind: "deposit" | "deliver" | "cancel"; order: CoutureOrderWithItems }
  | { kind: "delivered" | "saved" | "depositSaved"; order: CoutureOrderWithItems }
  | null;

// Les dates de la commande sont des jours locaux « AAAA-MM-JJ » : midi évite tout décalage de fuseau.
const showDay = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString();

const newLine = (kind: "garment" | "fabric"): FormLine => ({
  key: crypto.randomUUID(), kind, variantId: "", label: "", quantity: "1", unitPrice: "", person: "",
  measurementId: "", measurements: null, newMeasures: null, customerFabric: "", modelImage: null, tailorId: "", pieceRate: "",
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
  const [fitting, setFitting] = useState("");
  const [toCollectOnly, setToCollectOnly] = useState(false);
  const [lines, setLines] = useState<FormLine[]>([]);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<DeliveryMethod>("cash");
  // Aucun choix d'acompte n'est coché d'avance : l'annulation doit dire explicitement ce que devient l'argent.
  const [outcome, setOutcome] = useState<"refund" | "keep" | "">("");
  // Quantités saisies par ligne : ce qui part (livraison) ou le tissu déjà coupé (annulation).
  const [quantities, setQuantities] = useState<Record<number, string>>({});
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
    if (next?.kind === "deliver" || next?.kind === "cancel") {
      const o = next.order;
      const left = o.items.filter((i) => remainingQuantity(i) > 0);
      // Livraison : les vêtements prêts, et le tissu si tous les vêtements restants partent. Annulation : tout le tissu.
      const all = left.every((i) => i.kind !== "garment" || i.stage === "ready");
      setQuantities(
        Object.fromEntries(
          left.map((i) => {
            const take = i.kind === "garment" ? next.kind === "deliver" && i.stage === "ready" : next.kind === "cancel" || all;
            return [i.id, take ? String(remainingQuantity(i)) : "0"];
          }),
        ),
      );
    }
    if (next?.kind === "edit") {
      const o = next.order;
      setCustomerId(o ? String(o.customerId) : "");
      setCustomerName("");
      setPhone("");
      setPromised(o?.promisedDate ?? "");
      setNotes(o?.notes ?? "");
      setFitting(o?.fittingDate ?? "");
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

  const receipt = async (o: CoutureOrderWithItems, saleId?: number): Promise<ReceiptData | null> => {
    const invoice = await getCoutureInvoice(db, o.id, saleId);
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
      lines: invoice.lines,
      subtotal: invoice.sale.subtotal,
      discount: invoice.sale.discount,
      tax: invoice.sale.taxTotal,
      total: invoice.sale.total,
      paymentMethod: invoice.paymentMethod,
      amountPaid: invoice.amountPaid,
      notes: [invoice.order.number],
    };
  };

  const slip = async (id: number): Promise<CoutureOrderTicketData> => {
    const [o, deposits] = await Promise.all([getCoutureOrder(db, id), listCoutureDeposits(db, id)]);
    const order = o!;
    return {
      businessName: settings?.businessName ?? undefined,
      businessAddress: settings?.address ?? undefined,
      businessPhone: settings?.phone ?? undefined,
      columns: settings?.receiptColumns,
      orderNumber: order.number,
      date: formatDateTime(order.createdAt),
      customerName: order.customerName,
      customerPhone: order.customerPhone ?? undefined,
      promisedDate: showDay(order.promisedDate),
      fittingDate: order.fittingDate ? showDay(order.fittingDate) : undefined,
      lines: order.items.map((i) => ({
        label: i.label,
        quantity: i.quantity,
        total: coutureTotal([i]),
        delivered: i.deliveredQuantity || undefined,
        person: i.person ?? undefined,
        customerFabric: i.customerFabric ?? undefined,
      })),
      total: order.total,
      balance: order.deliveries.length > 0 ? coutureBalance(order) : undefined,
      deposits: deposits.map((d) => ({ date: formatDateTime(d.createdAt), amount: d.amount })),
    };
  };

  const slipButtons = (o: CoutureOrderWithItems) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButton} onClick={() => void slip(o.id).then((data) => printer.print(buildCoutureOrderTicket(data))).catch(fail)}>
          {t("couture.orders.slipPrint")}
        </button>
      )}
      <button type="button" style={secondaryButton} onClick={() => void slip(o.id).then((data) => saveGeneratedFile(buildCoutureOrderTicketPdf(data), `commande-${o.number}.pdf`)).catch(fail)}>
        {t("couture.orders.slipPdf")}
      </button>
    </>
  );

  const ticketButtons = (o: CoutureOrderWithItems, saleId?: number) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButton} onClick={() => void receipt(o, saleId).then(async (data) => data && printer.print(await buildReceipt(data))).catch(fail)}>
          {t("couture.orders.ticketPrint")}
        </button>
      )}
      <button type="button" style={secondaryButton} onClick={() => void receipt(o, saleId).then((data) => data && saveGeneratedFile(buildReceiptPdf(data), `couture-${o.number}.pdf`)).catch(fail)}>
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

  // La fiche choisie, sinon celle qui porte déjà ce nom : on part de ses valeurs pour ne pas l'écraser à l'aveugle.
  const typeMeasures = (line: FormLine, own: MeasurementSheet[]) => {
    const sheet = own.find((s) => String(s.id) === line.measurementId) ?? own.find((s) => s.person === line.person.trim());
    const values = sheet?.values ?? t("couture.measures.defaults").split("|").map((name) => ({ name, value: "" }));
    setLine(line.key, { newMeasures: [...values, { name: "", value: "" }], person: sheet ? sheet.person : line.person, measurementId: "" });
  };

  const measureFields = (line: FormLine, values: Measure[]) => {
    const setValue = (index: number, patch: Partial<Measure>) =>
      setLine(line.key, { newMeasures: values.map((v, i) => (i === index ? { ...v, ...patch } : v)) });
    return (
      <fieldset style={{ flex: "1 1 100%", minWidth: 0, border: "1px solid var(--color-border)", borderRadius: 8, display: "flex", flexDirection: "column", gap: 6 }}>
        <legend>{t("couture.orders.measures")}</legend>
        <small style={muted}>{t("couture.orders.measuresSaved")}</small>
        {values.map((v, i) => (
          <div key={i} style={{ ...rowStyle, flexWrap: "nowrap" }}>
            <input style={{ ...control, width: "auto", minWidth: 0, flex: "0 1 220px" }} aria-label={t("couture.measures.name")} placeholder={t("couture.measures.name")} value={v.name} onChange={(e) => setValue(i, { name: e.target.value })} />
            <input style={{ ...control, width: "auto", minWidth: 0, flex: "0 1 110px" }} aria-label={`${t("couture.measures.value")} ${v.name}`} placeholder={t("couture.measures.value")} inputMode="decimal" value={v.value} onChange={(e) => setValue(i, { value: e.target.value })} />
          </div>
        ))}
        <div style={rowStyle}>
          <button type="button" style={secondaryButton} onClick={() => setLine(line.key, { newMeasures: [...values, { name: "", value: "" }] })}>{t("couture.measures.add")}</button>
          <button type="button" style={secondaryButton} onClick={() => setLine(line.key, { newMeasures: null })}>{t("couture.orders.dropMeasures")}</button>
        </div>
      </fieldset>
    );
  };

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
        {line.newMeasures ? null : (
          <div style={{ ...fieldStyle, flex: "2 1 180px" }}>
            <label style={fieldStyle}>
              {t("couture.orders.measures")}
              <select style={control} value={line.measurementId} onChange={(e) => setLine(line.key, { measurementId: e.target.value })}>
                <option value="">{line.measurements ? t("couture.orders.keepMeasures", { measures: line.measurements }) : t("couture.orders.noMeasures")}</option>
                {own.map((s) => <option key={s.id} value={s.id}>{s.person || t("couture.orders.measuresSelf")}</option>)}
              </select>
            </label>
            <button type="button" style={secondaryButton} onClick={() => typeMeasures(line, own)}>
              {t(line.measurementId || own.some((s) => s.person === line.person.trim()) ? "couture.orders.editMeasures" : "couture.orders.typeMeasures")}
            </button>
            {own.length === 0 && <small style={muted}>{t("couture.orders.noSheet")}</small>}
          </div>
        )}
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
        {line.newMeasures && measureFields(line, line.newMeasures)}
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
          const saved = await saveCoutureOrder(
            db,
            {
              orderId: editing?.id,
              storeId,
              customerId: customerId ? Number(customerId) : undefined,
              customerName,
              customerPhone: phone,
              promisedDate: promised,
              fittingDate: fitting,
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
                newMeasures: l.newMeasures ?? undefined,
                customerFabric: l.customerFabric,
                modelImage: l.modelImage,
                tailorId: l.tailorId ? Number(l.tailorId) : null,
                pieceRate: Number(l.pieceRate || 0),
              })),
              userId: user.id,
            },
            permissions,
          );
          return editing ? null : { kind: "saved", order: saved };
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
        <label style={fieldStyle}>
          {t("couture.orders.fitting")}
          <input style={control} type="date" max={promised || undefined} value={fitting} onChange={(e) => setFitting(e.target.value)} />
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

  const quantityField = (itemId: number, label: string, max: number, disabled = false) => (
    <label key={itemId} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <span style={{ flex: "1 1 160px", minWidth: 0 }}>{label}</span>
      <input
        style={{ ...control, width: 100 }}
        type="number"
        min="0"
        max={max}
        step="any"
        disabled={disabled}
        value={quantities[itemId] ?? "0"}
        onChange={(e) => setQuantities((all) => ({ ...all, [itemId]: e.target.value }))}
      />
    </label>
  );
  const chosen = () => Object.entries(quantities).map(([itemId, q]) => ({ itemId: Number(itemId), quantity: Number(q || 0) }));

  const actionPanel = (o: CoutureOrderWithItems) => {
    const held = o.deposit - o.depositApplied;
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
              onClick={() => user && void run(async () => {
                await addCoutureDeposit(db, { orderId: o.id, amount: Number(amount), method: method as CouturePaymentMethod, userId: user.id }, permissions);
                return { kind: "depositSaved", order: o };
              })}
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
      // Le même calcul qu'à la validation : ce qu'il affiche est ce qui sera encaissé.
      let plan: ReturnType<typeof planDelivery> | null = null;
      let problem: string | null = null;
      try {
        plan = planDelivery(o, o.items, chosen(), Number(amount || 0));
      } catch (err) {
        problem = err instanceof Error ? err.message : String(err);
      }
      const left = plan ? plan.value - plan.discount - plan.depositApplied : 0;
      return (
        <div style={box}>
          <strong>{t("couture.orders.deliverWhat")}</strong>
          {o.items.filter((i) => remainingQuantity(i) > 0).map((i) => {
            const waiting = i.kind === "garment" && i.stage !== "ready";
            const label = t("couture.orders.deliverLine", { label: i.person ? `${i.label} (${i.person})` : i.label, count: remainingQuantity(i) });
            return quantityField(i.id, waiting ? `${label} · ${t("couture.orders.notReadyLine")}` : label, remainingQuantity(i), waiting);
          })}
          <label style={{ ...fieldStyle, flex: "0 1 220px" }}>
            {t("couture.orders.discount")}
            <input style={control} type="number" min="0" step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          {plan ? (
            <>
              {plan.depositApplied > 0 && <span style={muted}>{t("couture.orders.depositUsed", { amount: formatMoney(plan.depositApplied) })}</span>}
              <strong>{t("couture.orders.deliverTitle", { balance: formatMoney(Math.max(0, left)) })}</strong>
            </>
          ) : (
            <span style={muted}>{problem}</span>
          )}
          <div style={rowStyle}>
            {left > 0 && methodSelect(method, setMethod, hasPermission(permissions, "sell_on_credit") ? [...METHODS, "credit"] : METHODS)}
            <button
              type="button"
              style={primaryButtonStyle}
              disabled={busy || !plan}
              onClick={() => user && void run(async () => {
                await approval.run((granted) => deliverCoutureOrder(db, { orderId: o.id, lines: chosen(), paymentMethod: method, userId: user.id, discount: Number(amount || 0), approval: granted }, permissions));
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
    const cut = needsCutDeclaration(o);
    const cutSomething = cut && chosen().some((l) => l.quantity > 0);
    const canLose = hasPermission(permissions, "record_stock_losses");
    return (
      <div style={box}>
        <strong>{t("couture.orders.cancelTitle", { number: o.number })}</strong>
        {held > 0 ? (
          <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            <legend>{t("couture.orders.cancelChoose", { amount: formatMoney(held) })}</legend>
            <label><input type="radio" name="deposit" disabled={!canRefund} checked={outcome === "refund"} onChange={() => setOutcome("refund")} /> {t("couture.orders.cancelRefund")}</label>
            {!canRefund && <small style={muted}>{t("couture.orders.cancelNoRefundRight")}</small>}
            <label><input type="radio" name="deposit" checked={outcome === "keep"} onChange={() => setOutcome("keep")} /> {t("couture.orders.cancelKeep")}</label>
            {outcome === "refund" && <div>{methodSelect(method, setMethod)}</div>}
          </fieldset>
        ) : (
          <span>{t("couture.orders.cancelNoDeposit")}</span>
        )}
        {cut && (
          <fieldset style={{ minWidth: 0, border: "1px solid var(--color-border)", borderRadius: 8, display: "flex", flexDirection: "column", gap: 6 }}>
            <legend>{t("couture.orders.cutTitle")}</legend>
            {o.items.filter((i) => i.kind === "fabric" && remainingQuantity(i) > 0).map((i) =>
              quantityField(i.id, t("couture.orders.cutQuantity", { label: i.label, count: remainingQuantity(i) }), remainingQuantity(i)),
            )}
            {cutSomething && !canLose && <small style={muted}>{t("couture.orders.cutNoRight")}</small>}
          </fieldset>
        )}
        {errorLine}
        <div style={rowStyle}>
          <button
            type="button"
            style={primaryButtonStyle}
            disabled={busy || (held > 0 && !outcome) || (cutSomething && !canLose)}
            onClick={() => user && void run(async () => {
              await approval.run((granted) =>
                cancelCoutureOrder(db, { orderId: o.id, deposit: outcome || undefined, refundMethod: method as CouturePaymentMethod, cutFabric: cut ? chosen() : undefined, userId: user.id, approval: granted }, permissions),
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
            {i.deliveredQuantity > 0 && <div style={muted}>{t("couture.orders.deliveredQuantity", { count: i.deliveredQuantity })}</div>}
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
              disabled={busy || relay || remainingQuantity(i) <= 0}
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
    const fit = fittingState(o.fittingDate, o.items, today);
    const waited = daysSinceReady(o.readyAt, today);
    return (
      <div key={o.id} style={{ ...cardStyle, alignItems: "stretch", gap: 6 }}>
        <div style={{ ...rowStyle, justifyContent: "space-between" }}>
          <strong>{o.customerName}</strong>
          <span style={muted}>{o.number}{o.customerPhone ? ` · ${o.customerPhone}` : ""}</span>
        </div>
        <div style={rowStyle}>
          <span>{t("couture.orders.promisedFor", { date: showDay(o.promisedDate) })}</span>
          {o.fittingDate && !ready && <span>{t("couture.orders.fittingFor", { date: showDay(o.fittingDate) })}</span>}
          {fit && <span style={badgeStyle("danger")}>{t(`couture.orders.fitting_${fit}`)}</span>}
          {state && <span style={badgeStyle("danger")}>{t(`couture.orders.${state}`)}</span>}
          {ready && <span style={badgeStyle("ok")}>{t("couture.orders.ready")}</span>}
          {waited != null && waited > 0 && <span>{t("couture.orders.readySince", { count: waited })}</span>}
          {waited != null && waited >= UNCOLLECTED_DAYS && <span style={badgeStyle("danger")}>{t("couture.orders.uncollected")}</span>}
          {o.remindedAt && <span style={muted}>{t("couture.orders.reminded", { date: formatDateTime(o.remindedAt) })}</span>}
        </div>
        {o.notes && <div style={{ whiteSpace: "pre-wrap" }}>{o.notes}</div>}
        {itemList(o)}
        <small>
          {o.deliveries.length > 0
            ? t("couture.orders.partSummary", {
                total: formatMoney(o.total),
                delivered: formatMoney(coutureTotal(o.items.map((i) => ({ quantity: i.deliveredQuantity, unitPrice: i.unitPrice })))),
                deposit: formatMoney(o.deposit - o.depositApplied),
                balance: formatMoney(coutureBalance(o)),
              })
            : t("couture.orders.summary", { total: formatMoney(o.total), deposit: formatMoney(o.deposit), balance: formatMoney(o.total - o.deposit) })}
        </small>
        {o.deliveries.map((d) => (
          <div key={d.id} style={rowStyle}>
            <span style={muted}>{t("couture.orders.deliveredPart", { date: formatDateTime(d.createdAt) })}</span>
            {ticketButtons(o, d.saleId)}
          </div>
        ))}
        {panel?.kind === "depositSaved" && panel.order.id === o.id ? (
          <div style={rowStyle}>
            <strong>{t("couture.orders.depositSaved", { number: o.number })}</strong>
            {errorLine}
            {slipButtons(o)}
            <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>{t("couture.common.close")}</button>
          </div>
        ) : panel && (panel.kind === "deposit" || panel.kind === "deliver" || panel.kind === "cancel") && panel.order.id === o.id ? (
          actionPanel(o)
        ) : (
          <div style={rowStyle}>
            {ready && o.customerPhone && (
              <button
                type="button"
                style={secondaryButton}
                onClick={() => void openWhatsApp(o.customerPhone!, settings?.whatsappCountryCode, t("couture.orders.whatsapp", { name: o.customerName, number: o.number, business: settings?.businessName ?? "" }))
                  .then(async () => {
                    if (relay || !user) return;
                    await markCoutureReminded(db, { orderId: o.id, userId: user.id }, permissions);
                    await refresh();
                  })
                  .catch(fail)}
              >
                {t("couture.orders.message")}
              </button>
            )}
            {!ready && o.customerPhone && o.fittingDate && o.fittingDate >= today && (
              <button
                type="button"
                style={secondaryButton}
                onClick={() => void openWhatsApp(o.customerPhone!, settings?.whatsappCountryCode, t("couture.orders.fittingWhatsapp", { name: o.customerName, number: o.number, date: showDay(o.fittingDate!), business: settings?.businessName ?? "" })).catch(fail)}
              >
                {t("couture.orders.fittingMessage")}
              </button>
            )}
            {slipButtons(o)}
            {!relay && hasDeliverableGarment(o.items) && <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "deliver", order: o })}>{t("couture.orders.deliver")}</button>}
            {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "edit", order: o })}>{t("couture.orders.edit")}</button>}
            {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "deposit", order: o })}>{t("couture.orders.deposit")}</button>}
            {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "cancel", order: o })}>{t("couture.orders.cancelOrder")}</button>}
          </div>
        )}
      </div>
    );
  };

  // « À retirer » : les commandes prêtes, la plus ancienne d'abord (celles à relancer).
  const toCollect = list.open.filter((o) => o.readyAt).sort((a, b) => a.readyAt!.localeCompare(b.readyAt!));
  const shown = toCollectOnly ? toCollect : list.open;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("couture.orders.title")}</h2>
      <p style={muted}>{t(relay ? "couture.orders.relay" : "couture.orders.hint")}</p>
      {!relay && panel === null && <div><button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "edit", order: null })}>{t("couture.orders.new")}</button></div>}
      {panel === null && errorLine}
      {panel?.kind === "edit" && panel.order === null && orderForm(null)}
      {panel?.kind === "delivered" && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <strong>{t(list.open.some((o) => o.id === panel.order.id) ? "couture.orders.partDelivered" : "couture.orders.delivered", { number: panel.order.number })}</strong>
          {errorLine}
          <div style={rowStyle}>
            {ticketButtons(panel.order)}
            <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>{t("couture.common.close")}</button>
          </div>
        </div>
      )}

      {panel?.kind === "saved" && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <strong>{t("couture.orders.saved", { number: panel.order.number })}</strong>
          {errorLine}
          <div style={rowStyle}>
            {slipButtons(panel.order)}
            <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>{t("couture.common.close")}</button>
          </div>
        </div>
      )}

      {(toCollect.length > 0 || toCollectOnly) && (
        <div style={rowStyle}>
          <button type="button" aria-pressed={!toCollectOnly} style={toCollectOnly ? secondaryButton : primaryButtonStyle} onClick={() => setToCollectOnly(false)}>{t("couture.orders.allOrders")}</button>
          <button type="button" aria-pressed={toCollectOnly} style={toCollectOnly ? primaryButtonStyle : secondaryButton} onClick={() => setToCollectOnly(true)}>{t("couture.orders.toCollect", { count: toCollect.length })}</button>
        </div>
      )}
      {shown.length === 0 && <p>{t(toCollectOnly ? "couture.orders.noneToCollect" : "couture.orders.empty")}</p>}
      {shown.map((o) => (panel?.kind === "edit" && panel.order?.id === o.id ? <div key={o.id}>{orderForm(o)}</div> : orderCard(o)))}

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
                  {o.depositOutcome ? ` · ${t(`couture.orders.${o.depositOutcome}`)} (${formatMoney(o.depositOutcome === "kept" ? (o.deliveries.at(-1)?.depositApplied ?? o.deposit) : o.deposit - o.depositApplied)})` : ""}
                </span>
                {/* Une commande annulée après une livraison partielle garde les tickets de ce qui est parti. */}
                {o.deliveries
                  .filter((d) => !(o.depositOutcome === "kept" && d.saleId === o.saleId))
                  .map((d) => <span key={d.id} style={rowStyle}>{ticketButtons(o, d.saleId)}</span>)}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

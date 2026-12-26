import {
  addGarageDeposit,
  cancelRepairOrder,
  ensureLocationsForStore,
  getActiveWarranties,
  getRepairInvoice,
  getReservedParts,
  getSettings,
  getStockLevels,
  hasPermission,
  invoiceRepairOrder,
  isRelayDevice,
  listAllVariants,
  listProducts,
  listRepairOrders,
  listSalonStaff,
  listVehicles,
  OPEN_GARAGE_STATUSES,
  repairTotal,
  saveRepairOrder,
  setGarageStatus,
  todayISO,
  warrantyNote,
  type GaragePaymentMethod,
  type OpenGarageStatus,
  type RepairOrderWithLines,
  type SalonStaff,
  type Vehicle,
} from "@gestion-boutique/core";
import { buildQuotePdf, buildReceipt, buildReceiptPdf, type ReceiptData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;
const fieldStyle = { flex: "1 1 130px", display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
const control = { ...inputStyle, marginTop: 0 } as const;
// Champ seul dans une colonne : la base flexible de `fieldStyle` y deviendrait une hauteur.
const blockStyle = { ...fieldStyle, flex: "none" } as const;
const METHODS: GaragePaymentMethod[] = ["cash", "card", "mobile_money"];
type InvoiceMethod = GaragePaymentMethod | "credit";

interface Part {
  variantId: number;
  label: string;
  price: number;
  stock: number;
  reserve: number;
}

interface FormLine {
  key: string;
  kind: "part" | "labor";
  variantId: string;
  label: string;
  quantity: string;
  unitPrice: string;
  fromReserve: boolean;
}

type Panel =
  | { kind: "edit"; order: RepairOrderWithLines | null }
  | { kind: "deposit" | "invoice" | "cancel"; order: RepairOrderWithLines }
  | { kind: "invoiced"; order: RepairOrderWithLines }
  | null;

const newLine = (kind: "part" | "labor"): FormLine => ({ key: crypto.randomUUID(), kind, variantId: "", label: "", quantity: "1", unitPrice: "", fromReserve: false });
const lineAmounts = (lines: FormLine[]) => lines.map((l) => ({ quantity: Number(l.quantity || 0), unitPrice: Number(l.unitPrice || 0) }));

export function GarageOrdersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const printer = usePrinter();
  const [staff, setStaff] = useState<SalonStaff[]>([]);
  const [reserved, setReserved] = useState<Awaited<ReturnType<typeof getReservedParts>>>([]);
  const [warranties, setWarranties] = useState<RepairOrderWithLines[]>([]);
  const [mechanicId, setMechanicId] = useState("");
  const [reason, setReason] = useState("");
  // Quantité posée par ligne de pièce, à l'annulation.
  const [usedQty, setUsedQty] = useState<Record<number, string>>({});
  const [warrantyMonths, setWarrantyMonths] = useState("");
  const [warrantyKm, setWarrantyKm] = useState("");
  const [nextDate, setNextDate] = useState("");
  const [nextNote, setNextNote] = useState("");
  const [list, setList] = useState<{ open: RepairOrderWithLines[]; closed: RepairOrderWithLines[] }>({ open: [], closed: [] });
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [parts, setParts] = useState<Part[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [vehicleId, setVehicleId] = useState("");
  const [description, setDescription] = useState("");
  const [mileage, setMileage] = useState("");
  const [lines, setLines] = useState<FormLine[]>([]);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<InvoiceMethod>("cash");
  // Aucun choix d'acompte n'est coché d'avance : l'annulation doit dire explicitement ce que devient l'argent.
  const [outcome, setOutcome] = useState<"refund" | "keep" | "">("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canRefund = hasPermission(permissions, "manage_refunds");

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [orders, cars, s, products, variants, levels, locations, people, held] = await Promise.all([
      listRepairOrders(db, storeId),
      listVehicles(db),
      getSettings(db),
      listProducts(db),
      listAllVariants(db),
      getStockLevels(db, storeId),
      ensureLocationsForStore(db, storeId),
      listSalonStaff(db, storeId, true),
      getReservedParts(db, storeId),
    ]);
    setStaff(people);
    setReserved(held);
    setList(orders);
    setVehicles(cars);
    setSettings(s);
    const byId = new Map(products.map((p) => [p.id, p] as const));
    setParts(
      variants.flatMap((v) => {
        const product = byId.get(v.productId);
        if (!product?.isActive || v.id === s.garageLaborVariantId) return [];
        const at = (locationId: number) => levels.find((l) => l.variantId === v.id && l.locationId === locationId)?.quantity ?? 0;
        return [{ variantId: v.id, label: variantDisplayName(v, product.name), price: v.priceOverride ?? product.salePrice, stock: at(locations.surface_vente), reserve: at(locations.reserve) }];
      }),
    );
  }, [db, storeId]);
  useEffect(() => { void refresh(); }, [refresh]);

  // Véhicule encore sous garantie au moment d'ouvrir un devis (ou de le corriger).
  const panelVehicle = panel?.kind === "edit" ? (panel.order?.vehicleId ?? (vehicleId ? Number(vehicleId) : null)) : null;
  useEffect(() => {
    if (panelVehicle == null) return setWarranties([]);
    void getActiveWarranties(db, panelVehicle, todayISO(), mileage === "" ? null : Number(mileage)).then(setWarranties);
  }, [db, panelVehicle, mileage]);

  const open = (next: Panel) => {
    setError(null);
    setOutcome("");
    setMethod("cash");
    setAmount("");
    setReason("");
    setWarrantyMonths("");
    setWarrantyKm("");
    setNextDate("");
    setNextNote("");
    if (next?.kind === "invoice") setMechanicId(next.order.mechanicId == null ? "" : String(next.order.mechanicId));
    if (next?.kind === "cancel") {
      // Travaux commencés : les pièces sont supposées posées, à corriger ligne par ligne.
      setUsedQty(Object.fromEntries(next.order.lines.filter((l) => l.kind === "part").map((l) => [l.id, next.order.startedAt ? String(l.quantity) : "0"])));
    }
    if (next?.kind === "edit") {
      const o = next.order;
      setVehicleId(o ? String(o.vehicleId) : "");
      setDescription(o?.description ?? "");
      setMileage(o?.mileage != null ? String(o.mileage) : "");
      setMechanicId(o?.mechanicId == null ? "" : String(o.mechanicId));
      setLines(
        o?.lines.map((l) => ({
          key: String(l.id),
          kind: l.kind as "part" | "labor",
          variantId: l.variantId == null ? "" : String(l.variantId),
          label: l.kind === "labor" ? l.label : "",
          quantity: String(l.quantity),
          unitPrice: String(l.unitPrice),
          fromReserve: l.fromReserve,
        })) ?? [],
      );
    }
    setPanel(next);
  };

  const run = async (fn: () => Promise<Panel | void>) => {
    setError(null);
    setBusy(true);
    try {
      const next = await fn();
      await refresh();
      setPanel(next ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const vehicleName = (id: number) => {
    const v = vehicles.find((x) => x.id === id);
    return v ? `${v.plate} — ${v.model}` : "";
  };

  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));

  const quotePdf = (o: RepairOrderWithLines) =>
    saveGeneratedFile(
      buildQuotePdf({
        businessName: settings?.businessName ?? undefined,
        businessAddress: settings?.address ?? undefined,
        businessPhone: settings?.phone ?? undefined,
        businessEmail: settings?.email ?? undefined,
        quoteNumber: o.number,
        date: formatDateTime(o.createdAt),
        customerName: `${o.customerName} — ${vehicleName(o.vehicleId)}`,
        lines: o.lines.map((l) => ({ description: l.label, quantity: l.quantity, unitPrice: l.unitPrice, total: repairTotal([l]) })),
        subtotal: o.total,
        tax: 0,
        total: o.total,
      }),
      `devis-${o.number}.pdf`,
    ).catch(fail);

  const receipt = async (o: RepairOrderWithLines): Promise<ReceiptData | null> => {
    const invoice = await getRepairInvoice(db, o.id);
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
      lines: invoice.order.lines.map((l) => ({ label: l.label, quantity: l.quantity, unitPrice: l.unitPrice, total: repairTotal([l]) })),
      subtotal: invoice.sale.subtotal,
      discount: invoice.sale.discount,
      tax: invoice.sale.taxTotal,
      total: invoice.sale.total,
      paymentMethod: invoice.paymentMethod,
      amountPaid: invoice.amountPaid,
      notes: [`${o.number} · ${vehicleName(o.vehicleId)}`, ...[warrantyNote(invoice.order)].filter((n): n is string => n != null)],
    };
  };

  const ticketButtons = (o: RepairOrderWithLines) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButton} onClick={() => void receipt(o).then(async (data) => data && printer.print(await buildReceipt(data))).catch(fail)}>
          {t("garage.orders.ticketPrint")}
        </button>
      )}
      <button type="button" style={secondaryButton} onClick={() => void receipt(o).then((data) => data && saveGeneratedFile(buildReceiptPdf(data), `facture-${o.number}.pdf`)).catch(fail)}>
        {t("garage.orders.ticketPdf")}
      </button>
    </>
  );

  const methodSelect = (value: InvoiceMethod, onChange: (m: InvoiceMethod) => void, options: InvoiceMethod[] = METHODS) => (
    <select style={{ ...control, width: "auto" }} aria-label={t("garage.orders.method")} value={value} onChange={(e) => onChange(e.target.value as InvoiceMethod)}>
      {options.map((m) => <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>)}
    </select>
  );

  const mechanicSelect = (current: number | null) => {
    const options = staff.filter((m) => m.isActive || m.id === current);
    if (options.length === 0) return null;
    return (
      <label style={fieldStyle}>
        {t("garage.orders.mechanic")}
        <select style={control} value={mechanicId} onChange={(e) => setMechanicId(e.target.value)}>
          <option value="">{t("garage.orders.noMechanic")}</option>
          {options.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
        </select>
      </label>
    );
  };

  // Quantité de l'article retenue par d'autres ordres au même emplacement.
  const heldElsewhere = (variantId: number, fromReserve: boolean, exceptOrderId?: number) =>
    reserved.filter((r) => r.variantId === variantId && r.fromReserve === fromReserve && r.orderId !== exceptOrderId).reduce((sum, r) => sum + r.quantity, 0);

  const showDay = (day: string) => day.split("-").reverse().join("/");

  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>;

  const setLine = (key: string, patch: Partial<FormLine>) => setLines((all) => all.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const orderForm = (editing: RepairOrderWithLines | null) => (
    <form
      style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (storeId === undefined || !user) return;
        void run(async () => {
          await saveRepairOrder(
            db,
            {
              orderId: editing?.id,
              storeId,
              vehicleId: Number(vehicleId),
              description,
              mileage: mileage === "" ? null : Number(mileage),
              mechanicId: mechanicId ? Number(mechanicId) : null,
              reason,
              lines: lines.map((l) => ({
                kind: l.kind,
                variantId: l.variantId ? Number(l.variantId) : undefined,
                label: l.label,
                quantity: Number(l.quantity),
                unitPrice: Number(l.unitPrice || 0),
                fromReserve: l.fromReserve,
              })),
              userId: user.id,
            },
            permissions,
          );
        });
      }}
    >
      <strong>{editing ? `${editing.number} — ${editing.customerName} — ${vehicleName(editing.vehicleId)}` : t("garage.orders.new")}</strong>
      <div style={rowStyle}>
        {!editing && (
          <label style={fieldStyle}>
            {t("garage.orders.vehicle")}
            <select style={control} value={vehicleId} onChange={(e) => setVehicleId(e.target.value)} required>
              <option value="">{t("garage.orders.choose")}</option>
              {vehicles.map((v) => <option key={v.id} value={v.id}>{v.plate} — {v.model} ({v.customerName})</option>)}
            </select>
          </label>
        )}
        <label style={fieldStyle}>
          {t("garage.orders.mileage")}
          <input style={control} type="number" min="0" step="1" value={mileage} onChange={(e) => setMileage(e.target.value)} />
        </label>
        {mechanicSelect(editing?.mechanicId ?? null)}
      </div>
      {warranties.filter((w) => w.id !== editing?.id).map((w) => (
        <p key={w.id} role="status" style={{ margin: 0, color: "var(--color-warning)" }}>
          {t("garage.orders.underWarranty", { number: w.number, date: showDay(w.warrantyUntil!), description: w.description })}
        </p>
      ))}
      {!editing && vehicles.length === 0 && <small style={{ color: "var(--color-text-muted)" }}>{t("garage.orders.noVehicle")}</small>}
      <label style={blockStyle}>
        {t("garage.orders.description")}
        <textarea style={control} rows={2} value={description} onChange={(e) => setDescription(e.target.value)} required />
      </label>
      {lines.map((line) => {
        const part = parts.find((p) => String(p.variantId) === line.variantId);
        return (
          <div key={line.key} style={{ ...rowStyle, alignItems: "flex-end" }}>
            {line.kind === "part" ? (
              <label style={{ ...fieldStyle, flex: "3 1 200px" }}>
                {t("garage.orders.part")}{part ? ` · ${line.fromReserve ? t("garage.orders.stockReserve", { count: part.reserve }) : t("garage.orders.stock", { count: part.stock })}` : ""}
                {part && heldElsewhere(part.variantId, line.fromReserve, editing?.id) > 0 ? ` · ${t("garage.orders.reserved", { count: heldElsewhere(part.variantId, line.fromReserve, editing?.id) })}` : ""}
                <select
                  style={control}
                  value={line.variantId}
                  required
                  onChange={(e) => {
                    const chosen = parts.find((p) => String(p.variantId) === e.target.value);
                    setLine(line.key, { variantId: e.target.value, unitPrice: chosen ? String(chosen.price) : "" });
                  }}
                >
                  <option value="">{t("garage.orders.choose")}</option>
                  {parts.map((p) => <option key={p.variantId} value={p.variantId}>{p.label}</option>)}
                </select>
              </label>
            ) : (
              <label style={{ ...fieldStyle, flex: "3 1 200px" }}>
                {t("garage.orders.laborLabel")}
                <input style={control} value={line.label} onChange={(e) => setLine(line.key, { label: e.target.value })} required />
              </label>
            )}
            {line.kind === "part" && (
              <label style={{ ...fieldStyle, flex: "1 1 120px" }}>
                {t("garage.orders.source")}
                <select style={control} value={line.fromReserve ? "reserve" : "surface"} onChange={(e) => setLine(line.key, { fromReserve: e.target.value === "reserve" })}>
                  <option value="surface">{t("garage.orders.sourceSurface")}</option>
                  <option value="reserve">{t("garage.orders.sourceReserve")}</option>
                </select>
              </label>
            )}
            <label style={{ ...fieldStyle, flex: "1 1 80px" }}>
              {t("garage.orders.quantity")}
              <input style={control} type="number" min="0" step="any" value={line.quantity} onChange={(e) => setLine(line.key, { quantity: e.target.value })} required />
            </label>
            <label style={{ ...fieldStyle, flex: "1 1 100px" }}>
              {t("garage.orders.unitPrice")}
              <input style={control} type="number" min="0" step="any" value={line.unitPrice} onChange={(e) => setLine(line.key, { unitPrice: e.target.value })} required />
            </label>
            <button type="button" style={secondaryButton} onClick={() => setLines((all) => all.filter((l) => l.key !== line.key))}>{t("garage.orders.remove")}</button>
          </div>
        );
      })}
      <div style={rowStyle}>
        <button type="button" style={secondaryButton} onClick={() => setLines((all) => [...all, newLine("part")])}>{t("garage.orders.addPart")}</button>
        <button type="button" style={secondaryButton} onClick={() => setLines((all) => [...all, newLine("labor")])}>{t("garage.orders.addLabor")}</button>
        <strong>{t("garage.orders.total", { total: formatMoney(repairTotal(lineAmounts(lines))) })}</strong>
      </div>
      {editing?.startedAt && (
        <label style={blockStyle}>
          {t("garage.orders.reason")}
          <input style={control} value={reason} onChange={(e) => setReason(e.target.value)} />
          <small style={{ color: "var(--color-text-muted)" }}>{t("garage.orders.startedHint")}</small>
        </label>
      )}
      {errorLine}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("garage.common.save")}</button>
        <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("garage.common.cancel")}</button>
      </div>
    </form>
  );

  const actionPanel = (o: RepairOrderWithLines) => {
    const balance = o.total - o.deposit;
    const box = { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 } as const;
    const back = <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("garage.orders.back")}</button>;
    if (panel?.kind === "deposit") {
      return (
        <div style={box}>
          <div style={rowStyle}>
            <input style={{ ...control, width: 140 }} type="number" min="0" step="any" aria-label={t("garage.orders.depositAmount")} placeholder={t("garage.orders.depositAmount")} value={amount} onChange={(e) => setAmount(e.target.value)} />
            {methodSelect(method, setMethod)}
            <button
              type="button"
              style={primaryButtonStyle}
              disabled={busy || !(Number(amount) > 0)}
              onClick={() => user && void run(() => addGarageDeposit(db, { orderId: o.id, amount: Number(amount), method: method as GaragePaymentMethod, userId: user.id }, permissions))}
            >
              {t("garage.orders.depositConfirm")}
            </button>
            {back}
          </div>
          {errorLine}
        </div>
      );
    }
    if (panel?.kind === "invoice") {
      return (
        <div style={box}>
          <strong>{t("garage.orders.invoiceTitle", { balance: formatMoney(Math.max(0, balance - Number(amount || 0))) })}</strong>
          <label style={{ ...blockStyle, maxWidth: 220 }}>
            {t("garage.orders.discount")}
            <input style={control} type="number" min="0" max={balance} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </label>
          <div style={rowStyle}>
            {mechanicSelect(o.mechanicId)}
            <label style={fieldStyle}>
              {t("garage.orders.warrantyMonths")}
              <input style={control} type="number" min="0" max="60" step="1" value={warrantyMonths} onChange={(e) => setWarrantyMonths(e.target.value)} />
            </label>
            {Number(warrantyMonths) > 0 && (
              <label style={fieldStyle}>
                {t("garage.orders.warrantyKm")}
                <input style={control} type="number" min="1" step="1" value={warrantyKm} onChange={(e) => setWarrantyKm(e.target.value)} />
              </label>
            )}
          </div>
          <div style={rowStyle}>
            <label style={fieldStyle}>
              {t("garage.orders.nextService")}
              <input style={control} type="date" value={nextDate} onChange={(e) => setNextDate(e.target.value)} />
            </label>
            {nextDate && (
              <label style={fieldStyle}>
                {t("garage.orders.nextServiceNote")}
                <input style={control} value={nextNote} onChange={(e) => setNextNote(e.target.value)} />
              </label>
            )}
          </div>
          {staff.length > 0 && <small style={{ color: "var(--color-text-muted)" }}>{t("garage.orders.mechanicHint")}</small>}
          <div style={rowStyle}>
            {balance - Number(amount || 0) > 0 && methodSelect(method, setMethod, hasPermission(permissions, "sell_on_credit") ? [...METHODS, "credit"] : METHODS)}
            <button
              type="button"
              style={primaryButtonStyle}
              disabled={busy}
              onClick={() => user && void run(async () => {
                await approval.run((granted) =>
                  invoiceRepairOrder(
                    db,
                    {
                      orderId: o.id,
                      paymentMethod: method,
                      userId: user.id,
                      discount: Number(amount || 0),
                      approval: granted,
                      mechanicId: mechanicId ? Number(mechanicId) : null,
                      warrantyMonths: Number(warrantyMonths || 0),
                      warrantyKm: Number(warrantyMonths) > 0 && warrantyKm ? Number(warrantyKm) : null,
                      nextServiceDate: nextDate || undefined,
                      nextServiceNote: nextNote,
                    },
                    permissions,
                  ),
                );
                return { kind: "invoiced", order: o };
              })}
            >
              {t("garage.orders.invoiceConfirm")}
            </button>
            {back}
          </div>
          {errorLine}
        </div>
      );
    }
    return (
      <div style={box}>
        <strong>{t("garage.orders.cancelTitle", { number: o.number })}</strong>
        {o.deposit > 0 ? (
          <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            <legend>{t("garage.orders.cancelChoose", { amount: formatMoney(o.deposit) })}</legend>
            <label><input type="radio" name="deposit" disabled={!canRefund} checked={outcome === "refund"} onChange={() => setOutcome("refund")} /> {t("garage.orders.cancelRefund")}</label>
            {!canRefund && <small style={{ color: "var(--color-text-muted)" }}>{t("garage.orders.cancelNoRefundRight")}</small>}
            <label><input type="radio" name="deposit" checked={outcome === "keep"} onChange={() => setOutcome("keep")} /> {t("garage.orders.cancelKeep")}</label>
            {outcome === "refund" && <div>{methodSelect(method, setMethod)}</div>}
          </fieldset>
        ) : (
          <span>{t("garage.orders.cancelNoDeposit")}</span>
        )}
        <label style={blockStyle}>
          {t("garage.orders.reason")}
          <input style={control} value={reason} onChange={(e) => setReason(e.target.value)} required />
        </label>
        {o.status !== "quote" || o.startedAt ? (
          o.lines.some((l) => l.kind === "part") && (
            <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
              <legend>{t("garage.orders.usedTitle")}</legend>
              {o.lines.filter((l) => l.kind === "part").map((l) => (
                <label key={l.id} style={rowStyle}>
                  <span style={{ flex: "1 1 160px" }}>{l.label} ({l.quantity})</span>
                  <input style={{ ...control, width: 90 }} type="number" min="0" max={l.quantity} step="any" value={usedQty[l.id] ?? ""} onChange={(e) => setUsedQty((all) => ({ ...all, [l.id]: e.target.value }))} />
                </label>
              ))}
              <small style={{ color: "var(--color-text-muted)" }}>{t("garage.orders.usedHint")}</small>
            </fieldset>
          )
        ) : null}
        {errorLine}
        <div style={rowStyle}>
          <button
            type="button"
            style={primaryButtonStyle}
            disabled={busy || !reason.trim() || (o.deposit > 0 && !outcome)}
            onClick={() => user && void run(async () => {
              await approval.run((granted) =>
                cancelRepairOrder(
                  db,
                  {
                    orderId: o.id,
                    reason,
                    usedParts: Object.entries(usedQty).map(([lineId, quantity]) => ({ lineId: Number(lineId), quantity: Number(quantity || 0) })),
                    deposit: outcome || undefined,
                    refundMethod: method as GaragePaymentMethod,
                    userId: user.id,
                    approval: granted,
                  },
                  permissions,
                ),
              );
            })}
          >
            {t("garage.orders.cancelConfirm")}
          </button>
          {back}
        </div>
      </div>
    );
  };

  const lineList = (o: RepairOrderWithLines) => (
    <ul style={{ margin: 0, paddingLeft: 18 }}>
      {o.lines.map((l) => <li key={l.id}>{l.quantity} × {l.label} — {formatMoney(repairTotal([l]))}</li>)}
    </ul>
  );

  const orderCard = (o: RepairOrderWithLines) => (
    <div key={o.id} style={{ ...cardStyle, alignItems: "stretch", gap: 6 }}>
      <div style={{ ...rowStyle, justifyContent: "space-between" }}>
        <strong>{vehicleName(o.vehicleId)}</strong>
        <span style={{ color: "var(--color-text-muted)" }}>{o.number} · {o.customerName}{o.customerPhone ? ` · ${o.customerPhone}` : ""}</span>
      </div>
      <div style={rowStyle}>
        <span style={badgeStyle(o.status === "done" ? "ok" : "info")}>{t(`garage.status.${o.status}`)}</span>
        <span style={{ whiteSpace: "pre-wrap" }}>{o.description}</span>
      </div>
      {o.mechanicId != null && <small>{t("garage.orders.mechanic")} : {staff.find((m) => m.id === o.mechanicId)?.name ?? ""}</small>}
      {lineList(o)}
      <small>{t("garage.orders.summary", { total: formatMoney(o.total), deposit: formatMoney(o.deposit), balance: formatMoney(o.total - o.deposit) })}</small>
      {panel && (panel.kind === "deposit" || panel.kind === "invoice" || panel.kind === "cancel") && panel.order.id === o.id ? (
        actionPanel(o)
      ) : (
        <div style={rowStyle}>
          {!relay && (o.status === "quote" ? (
            <button
              type="button"
              style={primaryButtonStyle}
              disabled={busy}
              onClick={() => user && void run(() => setGarageStatus(db, { orderId: o.id, status: "accepted", userId: user.id }, permissions))}
            >
              {t("garage.orders.accept")}
            </button>
          ) : (
            <>
              <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "invoice", order: o })}>{t("garage.orders.invoice")}</button>
              <select
                style={{ ...control, width: "auto" }}
                aria-label={t("garage.orders.statusLabel")}
                value={o.status}
                disabled={busy}
                onChange={(e) => user && void run(() => setGarageStatus(db, { orderId: o.id, status: e.target.value as OpenGarageStatus, userId: user.id }, permissions))}
              >
                {OPEN_GARAGE_STATUSES.map((s) => <option key={s} value={s}>{t(`garage.status.${s}`)}</option>)}
              </select>
            </>
          ))}
          {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "edit", order: o })}>{t("garage.orders.edit")}</button>}
          {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "deposit", order: o })}>{t("garage.orders.deposit")}</button>}
          <button type="button" style={secondaryButton} onClick={() => void quotePdf(o)}>{t("garage.orders.quotePdf")}</button>
          {!relay && <button type="button" style={secondaryButton} onClick={() => open({ kind: "cancel", order: o })}>{t("garage.orders.cancelOrder")}</button>}
        </div>
      )}
    </div>
  );

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("garage.orders.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t(relay ? "garage.orders.relay" : "garage.orders.hint")}</p>
      {!relay && panel === null && <div><button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "edit", order: null })}>{t("garage.orders.new")}</button></div>}
      {panel?.kind === "edit" && panel.order === null && orderForm(null)}
      {panel?.kind === "invoiced" && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          {list.closed.filter((o) => o.id === panel.order.id).map((o) => (
            <strong key={o.id}>{t("garage.orders.invoiced", { number: o.number })}</strong>
          ))}
          {errorLine}
          <div style={rowStyle}>
            {ticketButtons(panel.order)}
            <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>{t("garage.common.close")}</button>
          </div>
        </div>
      )}

      {list.open.length === 0 && <p>{t("garage.orders.empty")}</p>}
      {list.open.map((o) => (panel?.kind === "edit" && panel.order?.id === o.id ? <div key={o.id}>{orderForm(o)}</div> : orderCard(o)))}

      {list.closed.length > 0 && (
        <>
          <h3 style={{ marginTop: 24 }}>{t("garage.orders.history")}</h3>
          {list.closed.map((o) => (
            <div key={o.id} style={{ ...rowStyle, justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
              <span>
                {o.number} · {o.customerName} · {vehicleName(o.vehicleId)}{" "}
                <span style={badgeStyle(o.status === "invoiced" ? "ok" : "danger")}>{t(`garage.status.${o.status}`)}</span>
              </span>
              <span style={rowStyle}>
                <span style={{ color: "var(--color-text-muted)" }}>
                  {formatMoney(o.total)}
                  {o.depositOutcome ? ` · ${t(`garage.orders.${o.depositOutcome}`)} (${formatMoney(o.deposit)})` : ""}
                  {o.warrantyUntil ? ` · ${t("garage.orders.warrantyUntil", { date: showDay(o.warrantyUntil) })}` : ""}
                  {o.cancelReason ? ` · ${t("garage.orders.cancelledReason", { reason: o.cancelReason })}` : ""}
                </span>
                {o.status === "invoiced" && ticketButtons(o)}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

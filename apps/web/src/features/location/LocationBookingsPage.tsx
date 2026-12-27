import {
  addBookingAdvance,
  billedDays,
  cancelBooking,
  closeBooking,
  createBooking,
  departBooking,
  getAvailability,
  getSettings,
  hasPermission,
  isRelayDevice,
  listBookings,
  listCustomers,
  listLocationItems,
  recordReturn,
  resolveRepair,
  todayISO,
  updateBooking,
  type Availability,
  type BookingList,
  type BookingView,
  type LocationItem,
  type LocationPaymentMethod,
} from "@gestion-boutique/core";
import { buildRentalContractPdf, buildRentalSlip, buildRentalSlipPdf, type RentalContractData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";

const METHODS: LocationPaymentMethod[] = ["cash", "card", "mobile_money"];
const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const column = { display: "flex", flexDirection: "column", gap: 2, fontSize: 13, flex: "1 1 140px" } as const;
const control = { ...inputStyle, marginTop: 0 } as const;

type Panel = { kind: "create" } | { kind: "edit" | "advance" | "depart" | "return" | "close" | "cancel"; id: number } | null;
type Items = (LocationItem & { label: string })[];

const money = (value: string) => Number(value || 0);
const showDay = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString();

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={column}>
      {label}
      {children}
    </label>
  );
}

function Amount({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label}>
      <input style={control} type="number" min="0" step="any" value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function Method({ label, value, onChange }: { label: string; value: LocationPaymentMethod; onChange: (m: LocationPaymentMethod) => void }) {
  const { t } = useTranslation();
  return (
    <Field label={label}>
      <select style={control} value={value} onChange={(e) => onChange(e.target.value as LocationPaymentMethod)}>
        {METHODS.map((m) => (
          <option key={m} value={m}>
            {t(`sales.paymentMethods.${m}`)}
          </option>
        ))}
      </select>
    </Field>
  );
}

// Réservations : par date, sortie contre caution, retours pointés, clôture.
export function LocationBookingsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [list, setList] = useState<BookingList>({ out: [], reserved: [], done: [], repairs: [] });
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const printer = usePrinter();
  const [items, setItems] = useState<Items>([]);
  const [customers, setCustomers] = useState<{ id: number; fullName: string }[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [bookings, sheets, rows, config] = await Promise.all([listBookings(db, currentStoreId), listLocationItems(db), listCustomers(db), getSettings(db)]);
    setSettings(config);
    setList(bookings);
    setItems(sheets);
    setCustomers(rows);
  }, [db, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const open = (next: Panel) => {
    setError(null);
    setPanel(next);
  };
  // Une erreur garde le panneau ouvert avec la saisie.
  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await action();
      setPanel(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const errorLine = error && (
    <p role="alert" style={{ color: "var(--color-danger)", margin: 0 }}>
      {error}
    </p>
  );
  const panelProps = { run, busy, errorLine, onBack: () => open(null) };
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : String(err));
  const offered = items.filter((s) => s.active);

  const paper = (b: BookingView): RentalContractData & { columns?: number } => ({
    businessName: settings?.businessName ?? undefined,
    businessAddress: settings?.address ?? undefined,
    businessPhone: settings?.phone ?? undefined,
    columns: settings?.receiptColumns,
    number: b.number,
    date: formatDateTime(b.createdAt),
    customerName: b.customerName,
    customerPhone: b.customerPhone ?? undefined,
    idDocument: b.idDocument ?? undefined,
    start: showDay(b.startDate),
    end: showDay(b.endDate),
    note: b.note ?? undefined,
    days: b.days,
    lines: b.lines,
    deliveryFee: b.deliveryFee,
    setupFee: b.setupFee,
    total: b.rentalTotal,
    advance: b.advance,
    // Avant la sortie : la caution conseillée d'après les fiches.
    caution: b.status === "reserved" ? b.lines.reduce((n, l) => n + l.quantity * l.cautionPerUnit, 0) : b.caution,
    latePercent: settings?.locationLatePercent ?? 0,
  });
  const documentButtons = (b: BookingView) => (
    <>
      <button type="button" style={secondaryButtonStyle} onClick={() => void saveGeneratedFile(buildRentalContractPdf(paper(b)), `contrat-${b.number}.pdf`).catch(fail)}>
        {t("location.contract")}
      </button>
      <button type="button" style={secondaryButtonStyle} onClick={() => void saveGeneratedFile(buildRentalSlipPdf(paper(b)), `bon-sortie-${b.number}.pdf`).catch(fail)}>
        {t("location.slip")}
      </button>
      {printer.connected && (
        <button type="button" style={secondaryButtonStyle} onClick={() => void printer.print(buildRentalSlip(paper(b))).catch(fail)}>
          {t("location.slipPrint")}
        </button>
      )}
    </>
  );

  const card = (b: BookingView) => (
    <section key={b.id} style={cardStyle}>
      <div style={{ ...row, justifyContent: "space-between", alignItems: "center" }}>
        <strong>
          {b.customerName}
          {b.customerPhone ? ` · ${b.customerPhone}` : ""}
        </strong>
        <span style={hint}>
          {b.number} · {t("location.period", { start: b.startDate, end: b.endDate })}
        </span>
      </div>
      {b.lateDays > 0 && <span style={badgeStyle("danger")}>{t("location.late", { count: b.lateDays })}</span>}
      {b.lines.map((l) => (
        <div key={l.lineId} style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <span>{t("location.lineSummary", { name: l.label, quantity: l.quantity })}</span>
          {l.good + l.repair + l.broken + l.missing > 0 && (
            <span style={hint}>{t("location.backSummary", { good: l.good, repair: l.repair, broken: l.broken, missing: l.missing })}</span>
          )}
        </div>
      ))}
      <span style={hint}>
        {t("location.summary", { total: formatMoney(b.rentalTotal), advance: formatMoney(b.advance) })}
        {b.deliveryFee + b.setupFee > 0 ? ` · ${t("location.fees", { delivery: formatMoney(b.deliveryFee), setup: formatMoney(b.setupFee) })}` : ""}
        {b.status === "out" && b.caution > 0 ? ` · ${t("location.cautionHeld", { amount: formatMoney(b.caution) })}` : ""}
      </span>
      {b.note && <span style={hint}>{b.note}</span>}
      {panel && panel.kind !== "create" && panel.id === b.id ? (
        panel.kind === "edit" ? (
          <BookingForm booking={b} items={items} customers={customers} {...panelProps} />
        ) : panel.kind === "advance" ? (
          <AdvancePanel booking={b} {...panelProps} />
        ) : panel.kind === "depart" ? (
          <DepartPanel booking={b} {...panelProps} />
        ) : panel.kind === "return" ? (
          <ReturnPanel booking={b} {...panelProps} />
        ) : panel.kind === "close" ? (
          <ClosePanel booking={b} {...panelProps} />
        ) : (
          <CancelPanel booking={b} {...panelProps} />
        )
      ) : (
        <div style={row}>
          {!relay && b.status === "reserved" && (
            <>
              <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "depart", id: b.id })}>
                {t("location.depart")}
              </button>
              <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "edit", id: b.id })}>
                {t("location.edit")}
              </button>
              {b.advance < b.rentalTotal && (
                <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "advance", id: b.id })}>
                  {t("location.addAdvance")}
                </button>
              )}
              <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "cancel", id: b.id })}>
                {t("location.cancelBooking")}
              </button>
            </>
          )}
          {!relay && b.status === "out" && b.lines.some((l) => l.outstanding > 0) && (
            <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "return", id: b.id })}>
              {t("location.returnAction")}
            </button>
          )}
          {!relay && b.status === "out" && b.lines.every((l) => l.outstanding <= 0) && (
            <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "close", id: b.id })}>
              {t("location.close")}
            </button>
          )}
          {documentButtons(b)}
          {b.status === "out" && b.rentalSaleId != null && <SaleReceiptButtons saleId={b.rentalSaleId} />}
        </div>
      )}
    </section>
  );

  return (
    <main style={pageStyle}>
      <h1>{t("location.title")}</h1>
      <p style={hint}>{t(relay ? "location.relay" : "location.intro")}</p>
      {!relay && offered.length === 0 && <p style={hint}>{t("location.noItems")}</p>}
      {!relay && offered.length > 0 && panel?.kind !== "create" && (
        <button type="button" style={{ ...primaryButtonStyle, alignSelf: "flex-start" }} onClick={() => open({ kind: "create" })}>
          {t("location.new")}
        </button>
      )}
      {panel?.kind === "create" && <BookingForm items={items} customers={customers} {...panelProps} />}
      {panel == null && errorLine}

      {list.out.length + list.reserved.length === 0 && <p style={hint}>{t("location.empty")}</p>}
      {list.out.length > 0 && <h2>{t("location.out")}</h2>}
      {list.out.map(card)}
      {list.reserved.length > 0 && <h2>{t("location.reserved")}</h2>}
      {list.reserved.map(card)}

      {list.repairs.length > 0 && (
        <>
          <h2>{t("location.repairs")}</h2>
          <p style={{ ...hint, margin: 0 }}>{t("location.repairHint")}</p>
          {list.repairs.map((r) => (
            <RepairRow key={r.returnId} repair={r} relay={relay} onDone={refresh} />
          ))}
        </>
      )}

      {list.done.length > 0 && <h2>{t("location.done")}</h2>}
      {list.done.map((b) => (
        <div key={b.id} style={{ ...row, justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid var(--color-border)", padding: "6px 0" }}>
          <span>
            {b.number} · {b.customerName} · {formatMoney(b.rentalTotal)}{" "}
            <span style={badgeStyle(b.status === "closed" ? "ok" : "danger")}>{t(`location.status.${b.status}`)}</span>
          </span>
          {b.chargesSaleId != null && <SaleReceiptButtons saleId={b.chargesSaleId} />}
        </div>
      ))}
    </main>
  );
}

interface PanelProps {
  run: (action: () => Promise<unknown>) => Promise<void>;
  busy: boolean;
  errorLine: ReactNode;
  onBack: () => void;
}

function Actions({ confirm, disabled, busy, errorLine, onBack }: { confirm: string; disabled?: boolean } & Omit<PanelProps, "run">) {
  const { t } = useTranslation();
  return (
    <>
      {errorLine}
      <div style={row}>
        <button type="submit" style={primaryButtonStyle} disabled={busy || disabled}>
          {confirm}
        </button>
        <button type="button" style={secondaryButtonStyle} onClick={onBack}>
          {t("location.back")}
        </button>
      </div>
    </>
  );
}

const formStyle = { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 } as const;

// Nouvelle réservation, ou modification d'une réservation pas encore sortie (le client ne change pas).
function BookingForm({ booking, items, customers, ...props }: PanelProps & { booking?: BookingView; items: Items; customers: { id: number; fullName: string }[] }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [customerId, setCustomerId] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [start, setStart] = useState(booking?.startDate ?? todayISO());
  const [end, setEnd] = useState(booking?.endDate ?? todayISO());
  const [days, setDays] = useState(booking && booking.days !== billedDays(booking.startDate, booking.endDate) ? String(booking.days) : "");
  const [lines, setLines] = useState(
    booking
      ? booking.lines.map((l) => ({ variantId: String(l.variantId), quantity: String(l.quantity), rate: "" }))
      : [{ variantId: "", quantity: "", rate: "" }],
  );
  const [deliveryFee, setDeliveryFee] = useState(String(booking?.deliveryFee ?? 0));
  const [setupFee, setSetupFee] = useState(String(booking?.setupFee ?? 0));
  const [idDocument, setIdDocument] = useState(booking?.idDocument ?? "");
  const [refundMethod, setRefundMethod] = useState<LocationPaymentMethod>("cash");
  const [advance, setAdvance] = useState("0");
  const [method, setMethod] = useState<LocationPaymentMethod>("cash");
  const [note, setNote] = useState(booking?.note ?? "");
  const [free, setFree] = useState<Map<number, Availability>>(new Map());

  useEffect(() => {
    if (currentStoreId == null || !start || end < start) return;
    void getAvailability(db, { storeId: currentStoreId, from: start, to: end, variantIds: items.map((i) => i.variantId), exceptBookingId: booking?.id }).then(setFree);
  }, [db, currentStoreId, items, start, end, booking?.id]);

  const billed = days ? Number(days) : start && end >= start ? billedDays(start, end) : 1;
  // Le tarif figé d'une ligne déjà réservée reste acquis.
  const keptRate = (variantId: number) => booking?.lines.find((l) => l.variantId === variantId)?.dailyRate;
  const chosen = lines.flatMap((l) => {
    const item = items.find((i) => String(i.variantId) === l.variantId);
    return item ? [{ item, quantity: money(l.quantity), rate: l.rate === "" ? (keptRate(item.variantId) ?? item.dailyRate) : Number(l.rate) }] : [];
  });
  const total = chosen.reduce((n, l) => n + l.quantity * l.rate * billed, 0) + money(deliveryFee) + money(setupFee);
  const surplus = booking ? Math.max(0, booking.advance - total) : 0;
  const caution = chosen.reduce((n, l) => n + l.quantity * l.item.cautionPerUnit, 0);
  const canLower = hasPermission(user?.permissions ?? {}, "approve_actions");
  const setLine = (index: number, patch: Partial<(typeof lines)[number]>) => setLines(lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));

  return (
    <form
      style={booking ? formStyle : { ...cardStyle, ...formStyle }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user || currentStoreId == null) return;
        const common = {
          startDate: start,
          endDate: end,
          days: billed,
          lines: lines
            .filter((l) => l.variantId)
            .map((l) => ({ variantId: Number(l.variantId), quantity: money(l.quantity), dailyRate: l.rate === "" ? undefined : Number(l.rate) })),
          deliveryFee: money(deliveryFee),
          setupFee: money(setupFee),
          idDocument,
          note,
          userId: user.id,
        };
        void props.run(() =>
          booking
            ? approval.run((granted) =>
                updateBooking(db, { ...common, bookingId: booking.id, refundMethod: surplus > 0 ? refundMethod : undefined, approval: granted }, user.permissions),
              )
            : createBooking(
                db,
                {
                  ...common,
                  storeId: currentStoreId,
                  customerId: customerId ? Number(customerId) : undefined,
                  customerName: customerId ? undefined : name,
                  customerPhone: phone,
                  advance: money(advance),
                  advanceMethod: method,
                },
                user.permissions,
              ),
        );
      }}
    >
      <strong>{booking ? t("location.editTitle", { number: booking.number }) : t("location.new")}</strong>
      {!booking && (
      <div style={row}>
        <Field label={t("location.customer")}>
          <select style={control} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">{t("location.newCustomer")}</option>
            {customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.fullName}
              </option>
            ))}
          </select>
        </Field>
        {!customerId && (
          <>
            <Field label={t("location.customerName")}>
              <input style={control} value={name} onChange={(e) => setName(e.target.value)} required />
            </Field>
            <Field label={t("location.phone")}>
              <input style={control} type="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </Field>
          </>
        )}
      </div>
      )}
      <div style={row}>
        <Field label={t("location.start")}>
          <input style={control} type="date" min={booking && booking.startDate < todayISO() ? booking.startDate : todayISO()} value={start} onChange={(e) => { setStart(e.target.value); if (end < e.target.value) setEnd(e.target.value); }} required />
        </Field>
        <Field label={t("location.end")}>
          <input style={control} type="date" min={start} value={end} onChange={(e) => setEnd(e.target.value)} required />
        </Field>
        <Field label={t("location.days")}>
          <input style={control} type="number" min="1" step="1" placeholder={String(billed)} value={days} onChange={(e) => setDays(e.target.value)} />
        </Field>
      </div>
      {lines.map((line, index) => {
        const item = items.find((i) => String(i.variantId) === line.variantId);
        return (
          <div key={index} style={row}>
            <Field label={t("location.item")}>
              <select style={control} value={line.variantId} onChange={(e) => setLine(index, { variantId: e.target.value, rate: "" })} required>
                <option value="">{t("location.choose")}</option>
                {items
                  .filter((i) => String(i.variantId) === line.variantId || (i.active && !lines.some((l) => l.variantId === String(i.variantId))))
                  .map((i) => (
                    <option key={i.variantId} value={i.variantId}>
                      {i.label}
                    </option>
                  ))}
              </select>
              {item && <span style={hint}>{t("location.available", { count: free.get(item.variantId)?.available ?? 0 })}</span>}
            </Field>
            <Amount label={t("location.quantity")} value={line.quantity} onChange={(quantity) => setLine(index, { quantity })} />
            <Field label={t("location.rate")}>
              <input style={control} type="number" min="0" step="any" disabled={!canLower} placeholder={item ? String(keptRate(item.variantId) ?? item.dailyRate) : ""} value={line.rate} onChange={(e) => setLine(index, { rate: e.target.value })} />
            </Field>
            {lines.length > 1 && (
              <button type="button" style={secondaryButtonStyle} onClick={() => setLines(lines.filter((_, i) => i !== index))}>
                {t("location.removeLine")}
              </button>
            )}
          </div>
        );
      })}
      <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => setLines([...lines, { variantId: "", quantity: "", rate: "" }])}>
        {t("location.addLine")}
      </button>
      <div style={row}>
        <Amount label={t("location.deliveryFee")} value={deliveryFee} onChange={setDeliveryFee} />
        <Amount label={t("location.setupFee")} value={setupFee} onChange={setSetupFee} />
      </div>
      <strong>{t("location.total", { total: formatMoney(total) })}</strong>
      {caution > 0 && <span style={hint}>{t("location.suggestedCaution", { amount: formatMoney(caution) })}</span>}
      <div style={row}>
        {!booking && <Amount label={t("location.advance")} value={advance} onChange={setAdvance} />}
        {!booking && money(advance) > 0 && <Method label={t("location.method")} value={method} onChange={setMethod} />}
        <Field label={t("location.idDocument")}>
          <input style={control} value={idDocument} maxLength={80} autoComplete="off" onChange={(e) => setIdDocument(e.target.value)} />
          <span style={hint}>{t("location.idHint")}</span>
        </Field>
        <Field label={t("location.note")}>
          <input style={control} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      {surplus > 0 && (
        <div style={row}>
          <strong>{t("location.surplus", { amount: formatMoney(surplus) })}</strong>
          <Method label={t("location.method")} value={refundMethod} onChange={setRefundMethod} />
        </div>
      )}
      <Actions confirm={t("location.save")} {...props} />
    </form>
  );
}

function AdvancePanel({ booking, ...props }: PanelProps & { booking: BookingView }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<LocationPaymentMethod>("cash");
  const rest = booking.rentalTotal - booking.advance;

  return (
    <form
      style={formStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        void props.run(() => addBookingAdvance(db, { bookingId: booking.id, amount: money(amount), method, userId: user.id }, user.permissions));
      }}
    >
      <strong>{t("location.addAdvanceTitle", { number: booking.number, rest: formatMoney(rest) })}</strong>
      <div style={row}>
        <Amount label={t("location.amount")} value={amount} onChange={setAmount} />
        <Method label={t("location.method")} value={method} onChange={setMethod} />
      </div>
      <Actions confirm={t("location.advanceConfirm")} disabled={!(money(amount) > 0)} {...props} />
    </form>
  );
}

function RepairRow({ repair, relay, onDone }: { repair: BookingList["repairs"][number]; relay: boolean; onDone: () => Promise<void> }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [quantity, setQuantity] = useState(String(repair.quantity));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resolve = async (kind: "repaired" | "scrapped") => {
    if (!user) return;
    setError(null);
    setBusy(true);
    try {
      await resolveRepair(db, { returnId: repair.returnId, repaired: 0, scrapped: 0, [kind]: money(quantity), userId: user.id }, user.permissions);
      await onDone();
      setQuantity(String(repair.quantity - money(quantity)));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section style={cardStyle}>
      <span>{t("location.repairLine", { name: repair.label, quantity: repair.quantity, number: repair.number, customer: repair.customerName })}</span>
      {!relay && (
        <div style={row}>
          <Amount label={t("location.repairQuantity")} value={quantity} onChange={setQuantity} />
          <button type="button" style={primaryButtonStyle} disabled={busy} onClick={() => void resolve("repaired")}>
            {t("location.repaired")}
          </button>
          <button type="button" style={secondaryButtonStyle} disabled={busy} onClick={() => void resolve("scrapped")}>
            {t("location.scrap")}
          </button>
        </div>
      )}
      {error && (
        <p role="alert" style={{ color: "var(--color-danger)", margin: 0 }}>
          {error}
        </p>
      )}
    </section>
  );
}

function DepartPanel({ booking, ...props }: PanelProps & { booking: BookingView }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const approval = useApproval();
  const balance = booking.rentalTotal - booking.advance;
  const [caution, setCaution] = useState(String(booking.lines.reduce((n, l) => n + l.quantity * l.cautionPerUnit, 0)));
  const [cautionMethod, setCautionMethod] = useState<LocationPaymentMethod>("cash");
  const [method, setMethod] = useState<LocationPaymentMethod>("cash");
  const [paid, setPaid] = useState("");
  const [idDocument, setIdDocument] = useState(booking.idDocument ?? "");

  return (
    <form
      style={formStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        // La vente peut demander un code (crédit au-delà du plafond).
        void props.run(() =>
          approval.run(() =>
            departBooking(
              db,
              { bookingId: booking.id, caution: money(caution), cautionMethod, paymentMethod: method, amountPaid: paid === "" ? undefined : Number(paid), idDocument, userId: user.id },
              user.permissions,
            ),
          ),
        );
      }}
    >
      <strong>{t("location.departTitle", { balance: formatMoney(balance) })}</strong>
      <div style={row}>
        <Amount label={t("location.caution")} value={caution} onChange={setCaution} />
        <Method label={t("location.cautionMethod")} value={cautionMethod} onChange={setCautionMethod} />
        {balance > 0 && (
          <>
            <Field label={t("location.paidNow")}>
              <input style={control} type="number" min="0" max={balance} step="any" placeholder={String(balance)} value={paid} onChange={(e) => setPaid(e.target.value)} />
            </Field>
            <Method label={t("location.method")} value={method} onChange={setMethod} />
          </>
        )}
      </div>
      {balance > 0 && <span style={hint}>{t("location.paidHint")}</span>}
      <Field label={t("location.idDocument")}>
        <input style={control} value={idDocument} maxLength={80} autoComplete="off" onChange={(e) => setIdDocument(e.target.value)} />
        <span style={hint}>{t("location.idHint")}</span>
      </Field>
      <Actions confirm={t("location.departConfirm")} {...props} />
    </form>
  );
}

function ReturnPanel({ booking, ...props }: PanelProps & { booking: BookingView }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [values, setValues] = useState<Record<string, string>>({});
  const outstanding = booking.lines.filter((l) => l.outstanding > 0);
  const lines = outstanding.map((l) => ({
    lineId: l.lineId,
    good: money(values[`${l.lineId}-good`] ?? ""),
    repair: money(values[`${l.lineId}-repair`] ?? ""),
    repairFee: money(values[`${l.lineId}-repair`] ?? "") ? money(values[`${l.lineId}-repairFee`] ?? "") : 0,
    broken: money(values[`${l.lineId}-broken`] ?? ""),
    missing: money(values[`${l.lineId}-missing`] ?? ""),
  }));

  return (
    <form
      style={formStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        void props.run(() => recordReturn(db, { bookingId: booking.id, lines, userId: user.id }, user.permissions));
      }}
    >
      <strong>{t("location.returnTitle")}</strong>
      {outstanding.map((l) => (
        <fieldset key={l.lineId} style={{ border: "none", borderBottom: "1px solid var(--color-border)", padding: "0 0 8px", margin: 0, minWidth: 0 }}>
          <legend style={{ padding: 0 }}>
            <strong>{l.label}</strong> <span style={hint}>· {t("location.stillOut")} : {l.outstanding}</span>
          </legend>
          <div style={row}>
            {(["good", "repair", "repairFee", "broken", "missing"] as const).map((kind) => (
              <Field key={kind} label={t(`location.${kind}`)}>
                <input
                  style={control}
                  type="number"
                  min="0"
                  max={kind === "repairFee" ? undefined : l.outstanding}
                  disabled={kind === "repairFee" && !money(values[`${l.lineId}-repair`] ?? "")}
                  step="any"
                  aria-label={`${t(`location.${kind}`)} ${l.label}`}
                  value={values[`${l.lineId}-${kind}`] ?? ""}
                  onChange={(e) => setValues({ ...values, [`${l.lineId}-${kind}`]: e.target.value })}
                />
              </Field>
            ))}
          </div>
        </fieldset>
      ))}
      <button
        type="button"
        style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }}
        onClick={() => setValues(Object.fromEntries(outstanding.map((l) => [`${l.lineId}-good`, String(l.outstanding)])))}
      >
        {t("location.allGood")}
      </button>
      <Actions confirm={t("location.returnConfirm")} disabled={!lines.some((l) => l.good || l.repair || l.broken || l.missing)} {...props} />
    </form>
  );
}

function ClosePanel({ booking, ...props }: PanelProps & { booking: BookingView }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const approval = useApproval();
  const [penalty, setPenalty] = useState(String(booking.charges.penalty));
  const [damages, setDamages] = useState(String(booking.charges.damages));
  const [method, setMethod] = useState<LocationPaymentMethod>("cash");
  const total = money(penalty) + money(damages);
  const used = Math.min(booking.caution, total);
  const lower = money(penalty) < booking.charges.penalty || money(damages) < booking.charges.damages;

  return (
    <form
      style={formStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        void props.run(() =>
          approval.run(() => closeBooking(db, { bookingId: booking.id, penalty: money(penalty), damages: money(damages), paymentMethod: method, userId: user.id }, user.permissions)),
        );
      }}
    >
      <strong>{t("location.closeTitle", { number: booking.number })}</strong>
      <div style={row}>
        <Amount label={t("location.penalty")} value={penalty} onChange={setPenalty} />
        <Amount label={t("location.damages")} value={damages} onChange={setDamages} />
        <Method label={t("location.closeMethod")} value={method} onChange={setMethod} />
      </div>
      {lower && <span style={hint}>{t("location.lower")}</span>}
      {used > 0 && <span>{t("location.fromCaution", { amount: formatMoney(used) })}</span>}
      {booking.caution - used > 0 && <strong>{t("location.refundCaution", { amount: formatMoney(booking.caution - used) })}</strong>}
      {total - used > 0 && <strong style={{ color: "var(--color-danger)" }}>{t("location.collect", { amount: formatMoney(total - used) })}</strong>}
      <Actions confirm={t("location.closeConfirm")} {...props} />
    </form>
  );
}

function CancelPanel({ booking, ...props }: PanelProps & { booking: BookingView }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const approval = useApproval();
  // Rien de coché d'avance : l'annulation dit explicitement ce que devient l'argent.
  const [outcome, setOutcome] = useState<"refund" | "keep" | "">("");
  const [method, setMethod] = useState<LocationPaymentMethod>("cash");
  const canRefund = hasPermission(user?.permissions ?? {}, "manage_refunds");

  return (
    <form
      style={formStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user) return;
        void props.run(() =>
          approval.run((granted) =>
            cancelBooking(db, { bookingId: booking.id, advance: outcome || undefined, refundMethod: method, userId: user.id, approval: granted }, user.permissions),
          ),
        );
      }}
    >
      <strong>{t("location.cancelTitle", { number: booking.number })}</strong>
      {booking.advance > 0 ? (
        <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
          <legend>{t("location.advanceChoose", { amount: formatMoney(booking.advance) })}</legend>
          <label>
            <input type="radio" name="advance" disabled={!canRefund} checked={outcome === "refund"} onChange={() => setOutcome("refund")} /> {t("location.refund")}
          </label>
          {!canRefund && <small style={hint}>{t("location.noRefundRight")}</small>}
          <label>
            <input type="radio" name="advance" checked={outcome === "keep"} onChange={() => setOutcome("keep")} /> {t("location.keep")}
          </label>
          {outcome === "refund" && <Method label={t("location.method")} value={method} onChange={setMethod} />}
        </fieldset>
      ) : (
        <span>{t("location.noAdvance")}</span>
      )}
      <Actions confirm={t("location.cancelConfirm")} disabled={booking.advance > 0 && !outcome} {...props} />
    </form>
  );
}

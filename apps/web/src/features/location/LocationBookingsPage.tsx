import {
  billedDays,
  cancelBooking,
  closeBooking,
  createBooking,
  departBooking,
  getAvailability,
  hasPermission,
  isRelayDevice,
  listBookings,
  listCustomers,
  listLocationItems,
  recordReturn,
  todayISO,
  type Availability,
  type BookingList,
  type BookingView,
  type LocationItem,
  type LocationPaymentMethod,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const METHODS: LocationPaymentMethod[] = ["cash", "card", "mobile_money"];
const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const column = { display: "flex", flexDirection: "column", gap: 2, fontSize: 13, flex: "1 1 140px" } as const;
const control = { ...inputStyle, marginTop: 0 } as const;

type Panel = { kind: "create" } | { kind: "depart" | "return" | "close" | "cancel"; id: number } | null;
type Items = (LocationItem & { label: string })[];

const money = (value: string) => Number(value || 0);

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
  const [list, setList] = useState<BookingList>({ out: [], reserved: [], done: [] });
  const [items, setItems] = useState<Items>([]);
  const [customers, setCustomers] = useState<{ id: number; fullName: string }[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [bookings, sheets, rows] = await Promise.all([listBookings(db, currentStoreId), listLocationItems(db), listCustomers(db)]);
    setList(bookings);
    setItems(sheets.filter((s) => s.active));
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
          {l.good + l.broken + l.missing > 0 && <span style={hint}>{t("location.backSummary", { good: l.good, broken: l.broken, missing: l.missing })}</span>}
        </div>
      ))}
      <span style={hint}>
        {t("location.summary", { total: formatMoney(b.rentalTotal), advance: formatMoney(b.advance) })}
        {b.status === "out" && b.caution > 0 ? ` · ${t("location.cautionHeld", { amount: formatMoney(b.caution) })}` : ""}
      </span>
      {b.note && <span style={hint}>{b.note}</span>}
      {panel && panel.kind !== "create" && panel.id === b.id ? (
        panel.kind === "depart" ? (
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
          {b.status === "out" && b.rentalSaleId != null && <SaleReceiptButtons saleId={b.rentalSaleId} />}
        </div>
      )}
    </section>
  );

  return (
    <main style={pageStyle}>
      <h1>{t("location.title")}</h1>
      <p style={hint}>{t(relay ? "location.relay" : "location.intro")}</p>
      {!relay && items.length === 0 && <p style={hint}>{t("location.noItems")}</p>}
      {!relay && items.length > 0 && panel?.kind !== "create" && (
        <button type="button" style={{ ...primaryButtonStyle, alignSelf: "flex-start" }} onClick={() => open({ kind: "create" })}>
          {t("location.new")}
        </button>
      )}
      {panel?.kind === "create" && <CreatePanel items={items} customers={customers} {...panelProps} />}

      {list.out.length + list.reserved.length === 0 && <p style={hint}>{t("location.empty")}</p>}
      {list.out.length > 0 && <h2>{t("location.out")}</h2>}
      {list.out.map(card)}
      {list.reserved.length > 0 && <h2>{t("location.reserved")}</h2>}
      {list.reserved.map(card)}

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

function CreatePanel({ items, customers, ...props }: PanelProps & { items: Items; customers: { id: number; fullName: string }[] }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [customerId, setCustomerId] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [start, setStart] = useState(todayISO());
  const [end, setEnd] = useState(todayISO());
  const [days, setDays] = useState("");
  const [lines, setLines] = useState([{ variantId: "", quantity: "", rate: "" }]);
  const [advance, setAdvance] = useState("0");
  const [method, setMethod] = useState<LocationPaymentMethod>("cash");
  const [note, setNote] = useState("");
  const [free, setFree] = useState<Map<number, Availability>>(new Map());

  useEffect(() => {
    if (currentStoreId == null || !start || end < start) return;
    void getAvailability(db, { storeId: currentStoreId, from: start, to: end, variantIds: items.map((i) => i.variantId) }).then(setFree);
  }, [db, currentStoreId, items, start, end]);

  const billed = days ? Number(days) : start && end >= start ? billedDays(start, end) : 1;
  const chosen = lines.flatMap((l) => {
    const item = items.find((i) => String(i.variantId) === l.variantId);
    return item ? [{ item, quantity: money(l.quantity), rate: l.rate === "" ? item.dailyRate : Number(l.rate) }] : [];
  });
  const total = chosen.reduce((n, l) => n + l.quantity * l.rate * billed, 0);
  const caution = chosen.reduce((n, l) => n + l.quantity * l.item.cautionPerUnit, 0);
  const canLower = hasPermission(user?.permissions ?? {}, "approve_actions");
  const setLine = (index: number, patch: Partial<(typeof lines)[number]>) => setLines(lines.map((l, i) => (i === index ? { ...l, ...patch } : l)));

  return (
    <form
      style={{ ...cardStyle, ...formStyle }}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user || currentStoreId == null) return;
        void props.run(() =>
          createBooking(
            db,
            {
              storeId: currentStoreId,
              customerId: customerId ? Number(customerId) : undefined,
              customerName: customerId ? undefined : name,
              customerPhone: phone,
              startDate: start,
              endDate: end,
              days: billed,
              lines: lines
                .filter((l) => l.variantId)
                .map((l) => ({ variantId: Number(l.variantId), quantity: money(l.quantity), dailyRate: l.rate === "" ? undefined : Number(l.rate) })),
              advance: money(advance),
              advanceMethod: method,
              note,
              userId: user.id,
            },
            user.permissions,
          ),
        );
      }}
    >
      <strong>{t("location.new")}</strong>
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
      <div style={row}>
        <Field label={t("location.start")}>
          <input style={control} type="date" min={todayISO()} value={start} onChange={(e) => { setStart(e.target.value); if (end < e.target.value) setEnd(e.target.value); }} required />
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
                  .filter((i) => String(i.variantId) === line.variantId || !lines.some((l) => l.variantId === String(i.variantId)))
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
              <input style={control} type="number" min="0" step="any" disabled={!canLower} placeholder={item ? String(item.dailyRate) : ""} value={line.rate} onChange={(e) => setLine(index, { rate: e.target.value })} />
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
      <strong>{t("location.total", { total: formatMoney(total) })}</strong>
      {caution > 0 && <span style={hint}>{t("location.suggestedCaution", { amount: formatMoney(caution) })}</span>}
      <div style={row}>
        <Amount label={t("location.advance")} value={advance} onChange={setAdvance} />
        {money(advance) > 0 && <Method label={t("location.method")} value={method} onChange={setMethod} />}
        <Field label={t("location.note")}>
          <input style={control} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <Actions confirm={t("location.save")} {...props} />
    </form>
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
              { bookingId: booking.id, caution: money(caution), cautionMethod, paymentMethod: method, amountPaid: paid === "" ? undefined : Number(paid), userId: user.id },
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
      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              {["item", "stillOut", "good", "broken", "missing"].map((key) => (
                <th key={key} style={thStyle}>
                  {t(`location.${key}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {outstanding.map((l) => (
              <tr key={l.lineId}>
                <td style={tdStyle}>{l.label}</td>
                <td style={tdStyle}>{l.outstanding}</td>
                {(["good", "broken", "missing"] as const).map((kind) => (
                  <td key={kind} style={tdStyle}>
                    <input
                      style={{ ...control, width: 90 }}
                      type="number"
                      min="0"
                      max={l.outstanding}
                      step="any"
                      aria-label={`${t(`location.${kind}`)} ${l.label}`}
                      value={values[`${l.lineId}-${kind}`] ?? ""}
                      onChange={(e) => setValues({ ...values, [`${l.lineId}-${kind}`]: e.target.value })}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <button
        type="button"
        style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }}
        onClick={() => setValues(Object.fromEntries(outstanding.map((l) => [`${l.lineId}-good`, String(l.outstanding)])))}
      >
        {t("location.allGood")}
      </button>
      <Actions confirm={t("location.returnConfirm")} disabled={!lines.some((l) => l.good || l.broken || l.missing)} {...props} />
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

import {
  addRoomBookingDeposit,
  cancelRoomBooking,
  checkInRoomBooking,
  createRoomBooking,
  hasPermission,
  isRelayDevice,
  listRooms,
  listRoomBookings,
  roomBookingTotal,
  shiftDay,
  todayISO,
  updateRoomBooking,
  type AubergePaymentMethod,
  type RoomBookingWithRoom,
  type RoomState,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";

const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const fieldStyle = { flex: "1 1 140px", display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
const control = { ...inputStyle, marginTop: 0 } as const;
const muted = { color: "var(--color-text-muted)" } as const;
const formStyle = { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 } as const;
const METHODS: AubergePaymentMethod[] = ["cash", "card", "mobile_money"];
const displayDay = (day: string) => day.split("-").reverse().join("/");

type Panel = { kind: "new" } | { kind: "edit" | "deposit" | "cancel"; id: number } | null;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={fieldStyle}>
      {label}
      {children}
    </label>
  );
}

export function AubergeBookingsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const { session, open: openCash } = useCashSession(currentStoreId);
  const [bookings, setBookings] = useState<RoomBookingWithRoom[]>([]);
  const [rooms, setRooms] = useState<RoomState[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canSupervise = hasPermission(permissions, "approve_actions");
  const canRefund = hasPermission(permissions, "manage_refunds");
  const today = todayISO();
  const bookable = rooms.filter((r) => r.isActive && r.nightPrice > 0);

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [list, roomList] = await Promise.all([listRoomBookings(db, storeId), listRooms(db, storeId)]);
    setBookings(list);
    setRooms(roomList);
  }, [db, storeId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const set = (name: string, value: string) => setForm((f) => ({ ...f, [name]: value }));
  const value = (name: string) => form[name] ?? "";
  const input = (name: string, props: InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input style={control} value={value(name)} onChange={(e) => set(name, e.target.value)} {...props} />
  );

  const open = (next: Panel, initial: Record<string, string> = {}) => {
    setError(null);
    setForm(initial);
    setPanel(next);
  };

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      setForm({});
      setPanel(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const submit = (fn: (userId: number) => Promise<unknown>) => (e: FormEvent) => {
    e.preventDefault();
    if (user) void run(() => fn(user.id));
  };

  const errorLine = error && (
    <p role="alert" style={{ color: "var(--color-danger)", margin: 0 }}>
      {error}
    </p>
  );
  const buttons = (label: string, disabled = false, back = t("auberge.common.cancel")) => (
    <>
      {errorLine}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy || disabled}>
          {label}
        </button>
        <button type="button" style={secondaryButtonStyle} onClick={() => open(null)}>
          {back}
        </button>
      </div>
    </>
  );

  const methodSelect = (
    <Field label={t("auberge.rooms.method")}>
      <select style={control} value={value("method") || "cash"} onChange={(e) => set("method", e.target.value)}>
        {METHODS.map((m) => (
          <option key={m} value={m}>
            {t(`sales.paymentMethods.${m}`)}
          </option>
        ))}
      </select>
    </Field>
  );
  const method = () => (value("method") || "cash") as AubergePaymentMethod;

  const bookingFields = () => ({
    roomId: Number(value("roomId") || bookable[0]?.id),
    arrivalDay: value("arrivalDay"),
    nights: Number(value("nights") || 1),
    guestName: value("guestName"),
    guestPhone: value("guestPhone"),
    guestIdNumber: value("guestIdNumber"),
    guests: Number(value("guests") || 1),
    note: value("note"),
  });

  const bookingForm = (booking: RoomBookingWithRoom | null) => (
    <form
      style={booking ? formStyle : { ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={submit(async (userId) => {
        if (storeId === undefined) return;
        if (booking) await updateRoomBooking(db, { ...bookingFields(), bookingId: booking.id, userId }, permissions);
        else await createRoomBooking(db, { ...bookingFields(), storeId, deposit: Number(value("deposit") || 0), method: method(), userId }, permissions);
      })}
    >
      {!booking && <strong>{t("auberge.bookings.add")}</strong>}
      <div style={rowStyle}>
        <Field label={t("auberge.rooms.room")}>
          <select style={control} value={value("roomId") || String(bookable[0]?.id ?? "")} onChange={(e) => set("roomId", e.target.value)}>
            {bookable.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name} — {formatMoney(r.nightPrice)}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t("auberge.bookings.arrivalDay")}>{input("arrivalDay", { type: "date", required: true, min: booking ? undefined : today })}</Field>
        <Field label={t("auberge.rooms.nights")}>{input("nights", { type: "number", min: 1, step: 1, placeholder: "1" })}</Field>
      </div>
      <div style={rowStyle}>
        <Field label={t("auberge.rooms.guestName")}>{input("guestName", { required: true })}</Field>
        <Field label={t("auberge.rooms.guestPhone")}>{input("guestPhone", { type: "tel" })}</Field>
        <Field label={t("auberge.rooms.guestId")}>{input("guestIdNumber")}</Field>
        <Field label={t("auberge.rooms.guests")}>{input("guests", { type: "number", min: 1, step: 1, placeholder: "1" })}</Field>
        <Field label={t("auberge.rooms.note")}>{input("note")}</Field>
      </div>
      {!booking && (
        <div style={rowStyle}>
          <Field label={t("auberge.bookings.deposit")}>{input("deposit", { type: "number", min: 0, step: "any", placeholder: "0" })}</Field>
          {methodSelect}
        </div>
      )}
      {buttons(booking ? t("auberge.common.save") : t("auberge.bookings.confirm"))}
    </form>
  );

  const actions = (b: RoomBookingWithRoom) => {
    if (panel && panel.kind !== "new" && panel.id === b.id) {
      if (panel.kind === "edit") return bookingForm(b);
      if (panel.kind === "deposit") {
        return (
          <form
            style={formStyle}
            onSubmit={submit((userId) => addRoomBookingDeposit(db, { bookingId: b.id, amount: Number(value("amount")), method: method(), userId }, permissions))}
          >
            <div style={rowStyle}>
              <Field label={t("auberge.rooms.depositAmount")}>{input("amount", { type: "number", min: 0, step: "any", required: true })}</Field>
              {methodSelect}
            </div>
            {buttons(t("auberge.rooms.depositConfirm"), !(Number(value("amount")) > 0))}
          </form>
        );
      }
      return (
        <form
          style={formStyle}
          onSubmit={submit((userId) =>
            approval.run((granted) =>
              cancelRoomBooking(
                db,
                { bookingId: b.id, reason: value("reason"), deposit: (value("outcome") || undefined) as "refund" | "keep" | undefined, refundMethod: method(), userId, approval: granted },
                permissions,
              ),
            ),
          )}
        >
          <Field label={t("auberge.rooms.cancelReason")}>{input("reason", { required: true })}</Field>
          {b.deposit > 0 && (
            <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
              <legend>{t("auberge.rooms.cancelChoose", { amount: formatMoney(b.deposit) })}</legend>
              <label>
                <input type="radio" name="outcome" disabled={!canRefund} checked={value("outcome") === "refund"} onChange={() => set("outcome", "refund")} />{" "}
                {t("auberge.rooms.cancelRefund")}
              </label>
              <label>
                <input type="radio" name="outcome" checked={value("outcome") === "keep"} onChange={() => set("outcome", "keep")} /> {t("auberge.rooms.cancelKeep")}
              </label>
              {value("outcome") === "refund" && methodSelect}
            </fieldset>
          )}
          {buttons(t("auberge.rooms.cancelConfirm"), b.deposit > 0 && !value("outcome"), t("auberge.common.back"))}
        </form>
      );
    }
    if (relay) return null;
    const due = b.arrivalDay <= today && today < shiftDay(b.arrivalDay, b.nights);
    return (
      <div style={rowStyle}>
        {due && (
          <button
            type="button"
            style={primaryButtonStyle}
            disabled={busy}
            onClick={() => user && void run(() => checkInRoomBooking(db, { bookingId: b.id, userId: user.id }, permissions))}
          >
            {t("auberge.bookings.arrive")}
          </button>
        )}
        <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "deposit", id: b.id })}>
          {t("auberge.bookings.addDeposit")}
        </button>
        <button
          type="button"
          style={secondaryButtonStyle}
          onClick={() =>
            open(
              { kind: "edit", id: b.id },
              {
                roomId: String(b.roomId),
                arrivalDay: b.arrivalDay,
                nights: String(b.nights),
                guestName: b.guestName,
                guestPhone: b.guestPhone ?? "",
                guestIdNumber: b.guestIdNumber ?? "",
                guests: String(b.guests),
                note: b.note ?? "",
              },
            )
          }
        >
          {t("auberge.common.edit")}
        </button>
        {(b.deposit === 0 || canSupervise) && (
          <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "cancel", id: b.id })}>
            {t("auberge.bookings.cancel")}
          </button>
        )}
      </div>
    );
  };

  // Une avance passe par le tiroir : sans caisse ouverte, les espèces ne seraient comptées nulle part.
  if (!relay && session === undefined) return <div style={{ padding: 24 }}>{t("sales.loading")}</div>;
  if (!relay && !session) return <OpenCashSessionScreen onOpen={openCash} />;

  const waiting = bookings.filter((b) => b.status === "booked");
  const closed = bookings.filter((b) => b.status !== "booked");
  const state = (b: RoomBookingWithRoom) => {
    if (b.status === "arrived") return { key: "arrived", tone: "ok" } as const;
    if (b.status === "cancelled") return { key: "cancelled", tone: "danger" } as const;
    if (today >= shiftDay(b.arrivalDay, b.nights)) return { key: "over", tone: "danger" } as const;
    if (today >= b.arrivalDay) return { key: "late", tone: "warning" } as const;
    return { key: "booked", tone: "info" } as const;
  };

  const card = (b: RoomBookingWithRoom) => (
    <div key={b.id} style={{ ...cardStyle, alignItems: "stretch", gap: 6 }}>
      <div style={{ ...rowStyle, justifyContent: "space-between", alignItems: "center" }}>
        <strong>
          {t("auberge.rooms.room")} {b.roomName} · {b.guestName}
        </strong>
        <span style={badgeStyle(state(b).tone)}>{t(`auberge.bookings.${state(b).key}`)}</span>
      </div>
      <small style={muted}>
        {b.number} · {displayDay(b.arrivalDay)} · {t("auberge.rooms.plannedNights", { count: b.nights })} ·{" "}
        {t("auberge.bookings.departure", { date: displayDay(shiftDay(b.arrivalDay, b.nights)) })}
        {b.guestPhone ? ` · ${b.guestPhone}` : ""}
      </small>
      <small>{t("auberge.bookings.total", { total: formatMoney(roomBookingTotal(b)), deposit: formatMoney(b.deposit) })}</small>
      {b.status === "booked" && actions(b)}
      {b.saleId != null && <SaleReceiptButtons saleId={b.saleId} />}
    </div>
  );
  const grid = { display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fill, minmax(min(320px, 100%), 1fr))", alignItems: "start" } as const;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("auberge.bookings.title")}</h2>
      <p style={{ ...muted, fontSize: 13 }}>{t(relay ? "auberge.bookings.relay" : "auberge.bookings.hint")}</p>
      {!relay && panel === null && bookable.length > 0 && (
        <div>
          <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "new" }, { arrivalDay: today })}>
            {t("auberge.bookings.add")}
          </button>
        </div>
      )}
      {!relay && rooms.length > 0 && bookable.length === 0 && <p>{t("auberge.bookings.noRoom")}</p>}
      {panel?.kind === "new" && bookingForm(null)}
      {panel === null && errorLine}
      {waiting.length === 0 && <p>{t("auberge.bookings.empty")}</p>}
      <div style={grid}>{waiting.map(card)}</div>
      {closed.length > 0 && (
        <>
          <h3>{t("auberge.bookings.history")}</h3>
          <div style={grid}>{closed.map(card)}</div>
        </>
      )}
    </div>
  );
}

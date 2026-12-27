import {
  addStayDeposit,
  addStayItem,
  cancelStay,
  checkIn,
  checkoutStay,
  convertToNight,
  elapsedUnits,
  getIngredientVariants,
  getSettings,
  getStockLevels,
  ensureLocationsForStore,
  hasPermission,
  isLateDeparture,
  isRelayDevice,
  listAllVariants,
  listProducts,
  listRooms,
  refundStayDeposit,
  removeStayItem,
  saveAubergeSettings,
  saveRoom,
  setRoomCleaned,
  shiftDay,
  stayTotal,
  todayISO,
  touristTaxTotal,
  updateStay,
  utcToLocalDay,
  type AubergePaymentMethod,
  type RoomState,
  type StayKind,
  type StayWithItems,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { OpenCashSessionScreen } from "../sales/OpenCashSessionScreen";
import { useCashSession } from "../sales/useCashSession";

const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const fieldStyle = { flex: "1 1 140px", display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
const control = { ...inputStyle, marginTop: 0 } as const;
const muted = { color: "var(--color-text-muted)" } as const;
const METHODS: AubergePaymentMethod[] = ["cash", "card", "mobile_money"];
type Method = AubergePaymentMethod | "credit";

interface Article {
  variantId: number;
  label: string;
  price: number;
  stock: number;
}

type Panel =
  | { kind: "room"; room: RoomState | null }
  | { kind: "settings" }
  | { kind: "checkin" | "item" | "deposit" | "stay" | "checkout" | "cancel" | "convert"; roomId: number }
  | { kind: "paid"; number: string; saleId: number }
  | null;

const displayDay = (day: string) => day.split("-").reverse().join("/");

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label style={fieldStyle}>
      {label}
      {children}
    </label>
  );
}

export function AubergeRoomsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const { session, open: openCash } = useCashSession(currentStoreId);
  const [rooms, setRooms] = useState<RoomState[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [settings, setSettings] = useState({ checkoutTime: "", lateFee: 0, touristTax: 0 });
  const [panel, setPanel] = useState<Panel>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canConfigure = !relay && hasPermission(permissions, "manage_products");
  const canSupervise = hasPermission(permissions, "approve_actions");
  const canRefund = hasPermission(permissions, "manage_refunds");

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [list, products, variants, levels, locations, hidden, business] = await Promise.all([
      listRooms(db, storeId),
      listProducts(db),
      listAllVariants(db),
      getStockLevels(db, storeId),
      ensureLocationsForStore(db, storeId),
      getIngredientVariants(db),
      getSettings(db),
    ]);
    setRooms(list);
    setSettings({ checkoutTime: business.aubergeCheckoutTime ?? "", lateFee: business.aubergeLateFee, touristTax: business.aubergeTouristTax });
    const byId = new Map(products.map((p) => [p.id, p] as const));
    setArticles(
      variants.flatMap((v) => {
        const product = byId.get(v.productId);
        const price = v.priceOverride ?? product?.salePrice ?? 0;
        if (!product?.isActive || !(price > 0) || hidden.has(v.id)) return [];
        const stock = levels.find((l) => l.variantId === v.id && l.locationId === locations.surface_vente)?.quantity ?? 0;
        return [{ variantId: v.id, label: variantDisplayName(v, product.name), price, stock }];
      }),
    );
  }, [db, storeId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const set = (name: string, value: string) => setForm((f) => ({ ...f, [name]: value }));
  const value = (name: string) => form[name] ?? "";
  const input = (name: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input style={control} value={value(name)} onChange={(e) => set(name, e.target.value)} {...props} />
  );

  const open = (next: Panel, initial: Record<string, string> = {}) => {
    setError(null);
    setForm(initial);
    setPanel(next);
  };

  const run = async (fn: () => Promise<Panel | void>) => {
    setError(null);
    setBusy(true);
    try {
      const next = await fn();
      await refresh();
      setForm({});
      setPanel(next ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const submit = (fn: (userId: number) => Promise<Panel | void>) => (e: FormEvent) => {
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
  const formStyle = { display: "flex", flexDirection: "column", gap: 8, borderTop: "1px solid var(--color-border)", paddingTop: 8 } as const;

  const methodSelect = (options: Method[]) => (
    <Field label={t("auberge.rooms.method")}>
      <select style={control} value={value("method") || "cash"} onChange={(e) => set("method", e.target.value)}>
        {options.map((m) => (
          <option key={m} value={m}>
            {t(`sales.paymentMethods.${m}`)}
          </option>
        ))}
      </select>
    </Field>
  );
  const method = () => (value("method") || "cash") as AubergePaymentMethod;

  const roomForm = (room: RoomState | null) => (
    <form
      style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={submit(async (userId) => {
        if (storeId === undefined) return;
        await saveRoom(
          db,
          {
            id: room?.id,
            storeId,
            name: value("name"),
            roomType: value("roomType"),
            nightPrice: Number(value("nightPrice") || 0),
            passagePrice: Number(value("passagePrice") || 0),
            passageHours: Number(value("passageHours") || 0),
            isActive: value("active") !== "no",
            userId,
          },
          permissions,
        );
      })}
    >
      <strong>{room ? t("auberge.rooms.edit") : t("auberge.rooms.add")}</strong>
      <div style={rowStyle}>
        <Field label={t("auberge.rooms.name")}>{input("name", { required: true })}</Field>
        <Field label={t("auberge.rooms.type")}>{input("roomType")}</Field>
        <Field label={t("auberge.rooms.nightPrice")}>{input("nightPrice", { type: "number", min: 0, step: "any" })}</Field>
        <Field label={t("auberge.rooms.passagePrice")}>{input("passagePrice", { type: "number", min: 0, step: "any" })}</Field>
        <Field label={t("auberge.rooms.passageHours")}>{input("passageHours", { type: "number", min: 1, step: 1, required: true })}</Field>
      </div>
      {room && (
        <label style={{ fontSize: 13 }}>
          <input type="checkbox" checked={value("active") !== "no"} onChange={(e) => set("active", e.target.checked ? "yes" : "no")} /> {t("auberge.rooms.active")}
        </label>
      )}
      {buttons(t("auberge.common.save"))}
    </form>
  );

  const settingsForm = (
    <form
      style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
      onSubmit={submit(async (userId) => {
        await saveAubergeSettings(
          db,
          { checkoutTime: value("checkoutTime"), lateFee: Number(value("lateFee") || 0), touristTax: Number(value("touristTax") || 0), userId },
          permissions,
        );
      })}
    >
      <strong>{t("auberge.rooms.settings")}</strong>
      <div style={rowStyle}>
        <Field label={t("auberge.rooms.checkoutTime")}>{input("checkoutTime", { type: "time" })}</Field>
        <Field label={t("auberge.rooms.lateFee")}>{input("lateFee", { type: "number", min: 0, step: "any" })}</Field>
        <Field label={t("auberge.rooms.touristTax")}>{input("touristTax", { type: "number", min: 0, step: "any" })}</Field>
      </div>
      <small style={muted}>{t("auberge.rooms.taxHint")}</small>
      {buttons(t("auberge.common.save"))}
    </form>
  );

  const openRoomForm = (room: RoomState | null) =>
    open(
      { kind: "room", room },
      room
        ? {
            name: room.name,
            roomType: room.roomType ?? "",
            nightPrice: String(room.nightPrice),
            passagePrice: String(room.passagePrice),
            passageHours: String(room.passageHours),
            active: room.isActive ? "yes" : "no",
          }
        : { passagePrice: "0", passageHours: "3" },
    );

  const guestFields = (kind: StayKind) => (
    <div style={rowStyle}>
      <Field label={t("auberge.rooms.guestName")}>{input("guestName", { required: kind === "night" })}</Field>
      <Field label={t("auberge.rooms.guestPhone")}>{input("guestPhone", { type: "tel" })}</Field>
      <Field label={t("auberge.rooms.guestId")}>{input("guestIdNumber")}</Field>
      <Field label={t("auberge.rooms.guests")}>{input("guests", { type: "number", min: 1, step: 1 })}</Field>
      <Field label={t("auberge.rooms.note")}>{input("note")}</Field>
    </div>
  );
  const guest = () => ({
    guestName: value("guestName"),
    guestPhone: value("guestPhone"),
    guestIdNumber: value("guestIdNumber"),
    guests: Number(value("guests") || 1),
    note: value("note"),
  });
  const unitsLabel = (kind: string) => t(kind === "night" ? "auberge.rooms.nights" : "auberge.rooms.passages");

  const checkInForm = (room: RoomState) => {
    const kind = (value("kind") || (room.nightPrice > 0 ? "night" : "passage")) as StayKind;
    return (
      <form
        style={formStyle}
        onSubmit={submit(async (userId) => {
          if (storeId === undefined) return;
          await checkIn(db, { ...guest(), storeId, roomId: room.id, kind, units: Number(value("units") || 1), userId }, permissions);
        })}
      >
        <div style={rowStyle}>
          <Field label={t("auberge.rooms.kind")}>
            <select style={control} value={kind} onChange={(e) => set("kind", e.target.value)}>
              {room.nightPrice > 0 && <option value="night">{t("auberge.rooms.night")}</option>}
              {room.passagePrice > 0 && <option value="passage">{t("auberge.rooms.passage")}</option>}
            </select>
          </Field>
          <Field label={unitsLabel(kind)}>{input("units", { type: "number", min: 1, step: 1, placeholder: "1" })}</Field>
        </div>
        {guestFields(kind)}
        {buttons(t("auberge.rooms.checkIn"))}
      </form>
    );
  };

  const stayPanel = (room: RoomState, stay: StayWithItems) => {
    const kind = stay.kind as StayKind;
    const elapsed = elapsedUnits(kind, stay.checkInAt, stay.passageHours);
    if (panel?.kind === "item") {
      return (
        <form
          style={formStyle}
          onSubmit={submit(async (userId) => {
            await addStayItem(db, { stayId: stay.id, variantId: Number(value("variantId")), quantity: Number(value("quantity") || 1), userId }, permissions);
            // Le panneau reste ouvert : on porte souvent plusieurs articles à la suite.
            return { kind: "item", roomId: room.id };
          })}
        >
          <div style={rowStyle}>
            <Field label={t("auberge.rooms.product")}>
              <select style={control} value={value("variantId")} required onChange={(e) => set("variantId", e.target.value)}>
                <option value="">{t("auberge.rooms.choose")}</option>
                {articles.map((a) => (
                  <option key={a.variantId} value={a.variantId}>
                    {a.label} — {formatMoney(a.price)} ({a.stock})
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t("auberge.rooms.quantity")}>{input("quantity", { type: "number", min: 0, step: "any", placeholder: "1" })}</Field>
          </div>
          {buttons(t("auberge.rooms.addConfirm"), false, t("auberge.common.close"))}
        </form>
      );
    }
    if (panel?.kind === "deposit") {
      const amount = Number(value("amount"));
      return (
        <form
          style={formStyle}
          onSubmit={submit(async (userId) => {
            await addStayDeposit(db, { stayId: stay.id, amount, method: method(), userId }, permissions);
          })}
        >
          <div style={rowStyle}>
            <Field label={t("auberge.rooms.depositAmount")}>{input("amount", { type: "number", min: 0, step: "any" })}</Field>
            {methodSelect(METHODS)}
          </div>
          {buttons(t("auberge.rooms.depositConfirm"), !(amount > 0))}
          {canRefund && stay.deposit > 0 && (
            <button
              type="button"
              style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }}
              disabled={busy || !(amount > 0)}
              onClick={() =>
                user &&
                void run(async () => {
                  await approval.run((granted) => refundStayDeposit(db, { stayId: stay.id, amount, method: method(), userId: user.id, approval: granted }, permissions));
                })
              }
            >
              {t("auberge.rooms.refundConfirm")}
            </button>
          )}
        </form>
      );
    }
    if (panel?.kind === "stay") {
      return (
        <form
          style={formStyle}
          onSubmit={submit(async (userId) => {
            await updateStay(db, { ...guest(), stayId: stay.id, units: Number(value("units")), roomId: Number(value("roomId")), userId }, permissions);
          })}
        >
          <div style={rowStyle}>
            <Field label={t("auberge.rooms.room")}>
              <select style={control} value={value("roomId")} onChange={(e) => set("roomId", e.target.value)}>
                {rooms
                  .filter((r) => r.id === room.id || (r.isActive && !r.stay))
                  .map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label={unitsLabel(kind)}>{input("units", { type: "number", min: 1, step: 1, required: true })}</Field>
          </div>
          {guestFields(kind)}
          {buttons(t("auberge.common.save"))}
        </form>
      );
    }
    if (panel?.kind === "convert") {
      return (
        <form
          style={formStyle}
          onSubmit={submit(async (userId) => {
            await convertToNight(db, { stayId: stay.id, units: Number(value("units") || 1), guestName: value("guestName"), guestIdNumber: value("guestIdNumber"), userId }, permissions);
          })}
        >
          <small style={muted}>{t("auberge.rooms.convertHint", { price: formatMoney(room.nightPrice) })}</small>
          <div style={rowStyle}>
            <Field label={t("auberge.rooms.nights")}>{input("units", { type: "number", min: 1, step: 1, placeholder: "1" })}</Field>
            <Field label={t("auberge.rooms.guestName")}>{input("guestName", { required: true })}</Field>
            <Field label={t("auberge.rooms.guestId")}>{input("guestIdNumber")}</Field>
          </div>
          {buttons(t("auberge.rooms.convertConfirm"))}
        </form>
      );
    }
    if (panel?.kind === "checkout") {
      const units = Number(value("units") || 0);
      const discount = Number(value("discount") || 0);
      const late = settings.lateFee > 0 && isLateDeparture(kind, stay.checkInAt, settings.checkoutTime);
      const charged = late && value("waive") !== "yes" ? settings.lateFee : 0;
      const tax = touristTaxTotal(kind, stay.touristTax, stay.guests, units);
      const balance = stayTotal(units, stay.unitPrice, stay.items) + tax + charged - discount - stay.deposit;
      return (
        <form
          style={formStyle}
          onSubmit={submit(async (userId) => {
            const sale = await approval.run((granted) =>
              checkoutStay(
                db,
                {
                  stayId: stay.id,
                  units,
                  paymentMethod: balance > 0 ? ((value("method") || "cash") as Method) : "cash",
                  userId,
                  discount,
                  waiveLateFee: value("waive") === "yes",
                  approval: granted,
                },
                permissions,
              ),
            );
            return sale ? { kind: "paid", number: stay.number, saleId: sale.id } : { kind: "checkout", roomId: room.id };
          })}
        >
          <div style={rowStyle}>
            <Field label={t(kind === "night" ? "auberge.rooms.billedNights" : "auberge.rooms.billedPassages")}>
              {input("units", { type: "number", min: canSupervise ? 1 : elapsed, step: 1, required: true })}
            </Field>
            <Field label={t("auberge.rooms.discount")}>{input("discount", { type: "number", min: 0, step: "any" })}</Field>
            {balance > 0 && methodSelect(hasPermission(permissions, "sell_on_credit") ? [...METHODS, "credit"] : METHODS)}
          </div>
          <small style={muted}>
            {t("auberge.rooms.elapsed", { count: elapsed })}. {!canSupervise && t("auberge.rooms.elapsedRight")}
          </small>
          {late && (
            <label style={{ fontSize: 13 }}>
              <input type="checkbox" checked={value("waive") !== "yes"} disabled={!canSupervise} onChange={(e) => set("waive", e.target.checked ? "no" : "yes")} />{" "}
              {t("auberge.rooms.chargeLate", { price: formatMoney(settings.lateFee) })}
            </label>
          )}
          {tax > 0 && <small>{t("auberge.rooms.taxLine", { amount: formatMoney(tax) })}</small>}
          <strong>{t("auberge.rooms.balance", { balance: formatMoney(Math.max(0, balance)) })}</strong>
          {buttons(t("auberge.rooms.checkoutConfirm"))}
        </form>
      );
    }
    if (panel?.kind === "cancel") {
      return (
        <form
          style={formStyle}
          onSubmit={submit(async (userId) => {
            await approval.run((granted) =>
              cancelStay(
                db,
                { stayId: stay.id, reason: value("reason"), deposit: (value("outcome") || undefined) as "refund" | "keep" | undefined, refundMethod: method(), userId, approval: granted },
                permissions,
              ),
            );
          })}
        >
          <Field label={t("auberge.rooms.cancelReason")}>{input("reason", { required: true })}</Field>
          {stay.deposit > 0 && (
            <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
              <legend>{t("auberge.rooms.cancelChoose", { amount: formatMoney(stay.deposit) })}</legend>
              <label>
                <input type="radio" name="outcome" disabled={!canRefund} checked={value("outcome") === "refund"} onChange={() => set("outcome", "refund")} />{" "}
                {t("auberge.rooms.cancelRefund")}
              </label>
              <label>
                <input type="radio" name="outcome" checked={value("outcome") === "keep"} onChange={() => set("outcome", "keep")} /> {t("auberge.rooms.cancelKeep")}
              </label>
              {value("outcome") === "refund" && methodSelect(METHODS)}
            </fieldset>
          )}
          {buttons(t("auberge.rooms.cancelConfirm"), stay.deposit > 0 && !value("outcome"), t("auberge.common.back"))}
        </form>
      );
    }
    return null;
  };

  const stayCard = (room: RoomState, stay: StayWithItems) => {
    const kind = stay.kind as StayKind;
    const elapsed = elapsedUnits(kind, stay.checkInAt, stay.passageHours);
    const billed = Math.max(stay.plannedUnits, elapsed);
    const total = stayTotal(billed, stay.unitPrice, stay.items) + touristTaxTotal(kind, stay.touristTax, stay.guests, billed);
    const departure = shiftDay(utcToLocalDay(stay.checkInAt), stay.plannedUnits);
    const late = isLateDeparture(kind, stay.checkInAt, settings.checkoutTime);
    const mine = panel && "roomId" in panel && panel.roomId === room.id;
    return (
      <>
        <strong>{stay.guestName ?? t("auberge.rooms.anonymous")}{stay.guestPhone ? ` · ${stay.guestPhone}` : ""}</strong>
        <small style={muted}>
          {stay.number} · {t("auberge.rooms.arrived", { date: formatDateTime(stay.checkInAt) })} ·{" "}
          {t(kind === "night" ? "auberge.rooms.plannedNights" : "auberge.rooms.plannedPassages", { count: stay.plannedUnits })}
        </small>
        {kind === "night" && (
          <small style={muted}>
            {settings.checkoutTime
              ? t("auberge.rooms.departureBy", { date: displayDay(departure), time: settings.checkoutTime })
              : t("auberge.rooms.departureOn", { date: displayDay(departure) })}
          </small>
        )}
        {elapsed > stay.plannedUnits && <span style={{ ...badgeStyle("warning"), alignSelf: "flex-start" }}>{t("auberge.rooms.overdue")}</span>}
        {late && <span style={{ ...badgeStyle("warning"), alignSelf: "flex-start" }}>{t("auberge.rooms.lateDeparture")}</span>}
        {stay.items.length > 0 && (
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {stay.items.map((item) => (
              <li key={item.id}>
                {item.quantity} × {item.label} — {formatMoney(item.quantity * item.unitPrice)}{" "}
                {canSupervise && !relay && (
                  <button
                    type="button"
                    style={{ ...secondaryButtonStyle, padding: "2px 8px" }}
                    disabled={busy}
                    onClick={() => user && void run(() => removeStayItem(db, { itemId: item.id, userId: user.id }, permissions))}
                  >
                    {t("auberge.rooms.remove")}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        <small>{t("auberge.rooms.total", { total: formatMoney(total), deposit: formatMoney(stay.deposit), balance: formatMoney(Math.max(0, total - stay.deposit)) })}</small>
        {mine
          ? stayPanel(room, stay)
          : !relay && (
              <div style={rowStyle}>
                <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "item", roomId: room.id })}>
                  {t("auberge.rooms.addItem")}
                </button>
                <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "checkout", roomId: room.id }, { units: String(Math.max(stay.plannedUnits, elapsed)) })}>
                  {t("auberge.rooms.checkout")}
                </button>
                {kind === "passage" && room.nightPrice > 0 && (
                  <button
                    type="button"
                    style={secondaryButtonStyle}
                    onClick={() => open({ kind: "convert", roomId: room.id }, { units: "1", guestName: stay.guestName ?? "", guestIdNumber: stay.guestIdNumber ?? "" })}
                  >
                    {t("auberge.rooms.convert")}
                  </button>
                )}
                <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "deposit", roomId: room.id })}>
                  {t("auberge.rooms.deposit")}
                </button>
                <button
                  type="button"
                  style={secondaryButtonStyle}
                  onClick={() =>
                    open(
                      { kind: "stay", roomId: room.id },
                      {
                        roomId: String(room.id),
                        units: String(stay.plannedUnits),
                        guestName: stay.guestName ?? "",
                        guestPhone: stay.guestPhone ?? "",
                        guestIdNumber: stay.guestIdNumber ?? "",
                        guests: String(stay.guests),
                        note: stay.note ?? "",
                      },
                    )
                  }
                >
                  {t("auberge.rooms.editStay")}
                </button>
                {canSupervise && (
                  <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "cancel", roomId: room.id })}>
                    {t("auberge.rooms.cancelStay")}
                  </button>
                )}
              </div>
            )}
      </>
    );
  };

  const roomCard = (room: RoomState) => {
    if (panel?.kind === "room" && panel.room?.id === room.id) return <div key={room.id}>{roomForm(room)}</div>;
    const state = room.stay ? "occupied" : !room.isActive ? "retired" : room.needsCleaning ? "toClean" : "free";
    const tone = { occupied: "info", retired: "danger", toClean: "warning", free: "ok" } as const;
    return (
      <div key={room.id} style={{ ...cardStyle, alignItems: "stretch", gap: 6 }}>
        <div style={{ ...rowStyle, justifyContent: "space-between", alignItems: "center" }}>
          <strong>
            {room.name}
            {room.roomType ? ` · ${room.roomType}` : ""}
          </strong>
          <span style={badgeStyle(tone[state])}>{t(`auberge.rooms.${state}`)}</span>
        </div>
        <small style={muted}>
          {[
            room.nightPrice > 0 && t("auberge.rooms.priceNight", { price: formatMoney(room.nightPrice) }),
            room.passagePrice > 0 && t("auberge.rooms.pricePassage", { price: formatMoney(room.passagePrice), hours: room.passageHours }),
          ]
            .filter(Boolean)
            .join(" · ")}
        </small>
        {room.nextBooking && (
          <small style={{ color: "var(--color-primary)" }}>
            {room.nextBooking.arrivalDay <= todayISO()
              ? t("auberge.rooms.reservedToday", { name: room.nextBooking.guestName, number: room.nextBooking.number })
              : t("auberge.rooms.reservedFrom", { date: displayDay(room.nextBooking.arrivalDay), name: room.nextBooking.guestName })}
          </small>
        )}
        {room.stay ? (
          stayCard(room, room.stay)
        ) : panel?.kind === "checkin" && panel.roomId === room.id ? (
          checkInForm(room)
        ) : (
          <div style={rowStyle}>
            {!relay && room.isActive && (
              <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "checkin", roomId: room.id })}>
                {t("auberge.rooms.checkIn")}
              </button>
            )}
            {!relay && room.needsCleaning && (
              <button
                type="button"
                style={secondaryButtonStyle}
                disabled={busy}
                onClick={() => user && void run(() => setRoomCleaned(db, { roomId: room.id, userId: user.id }, permissions))}
              >
                {t("auberge.rooms.cleaned")}
              </button>
            )}
            {canConfigure && (
              <button type="button" style={secondaryButtonStyle} onClick={() => openRoomForm(room)}>
                {t("auberge.rooms.edit")}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  // Avances et départs passent par le tiroir : sans caisse ouverte, les espèces ne seraient comptées nulle part.
  if (!relay && session === undefined) return <div style={{ padding: 24 }}>{t("sales.loading")}</div>;
  if (!relay && !session) return <OpenCashSessionScreen onOpen={openCash} />;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("auberge.rooms.title")}</h2>
      <p style={{ ...muted, fontSize: 13 }}>{t(relay ? "auberge.rooms.relay" : "auberge.rooms.hint")}</p>
      {rooms.length > 0 && <p>{t("auberge.rooms.summary", { occupied: rooms.filter((r) => r.stay).length, total: rooms.filter((r) => r.isActive).length })}</p>}
      {!relay && panel === null && (canConfigure || hasPermission(permissions, "manage_settings")) && (
        <div style={rowStyle}>
          {canConfigure && (
            <button type="button" style={primaryButtonStyle} onClick={() => openRoomForm(null)}>
              {t("auberge.rooms.add")}
            </button>
          )}
          {hasPermission(permissions, "manage_settings") && (
            <button
              type="button"
              style={secondaryButtonStyle}
              onClick={() =>
                open({ kind: "settings" }, { checkoutTime: settings.checkoutTime, lateFee: String(settings.lateFee), touristTax: String(settings.touristTax) })
              }
            >
              {t("auberge.rooms.settings")}
            </button>
          )}
        </div>
      )}
      {panel?.kind === "settings" && settingsForm}
      {panel?.kind === "room" && panel.room === null && roomForm(null)}
      {panel?.kind === "paid" && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <strong>{t("auberge.rooms.invoiced", { number: panel.number })}</strong>
          <div style={rowStyle}>
            <SaleReceiptButtons saleId={panel.saleId} />
            <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>
              {t("auberge.common.close")}
            </button>
          </div>
        </div>
      )}
      {error && panel === null && errorLine}
      {rooms.length === 0 && <p>{t("auberge.rooms.empty")}</p>}
      <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fill, minmax(min(320px, 100%), 1fr))", alignItems: "start" }}>{rooms.map(roomCard)}</div>
    </div>
  );
}

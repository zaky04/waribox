import {
  getSettings,
  getVehicleHistory,
  isRelayDevice,
  listCustomers,
  listServiceReminders,
  listVehicles,
  markServiceReminded,
  saveVehicle,
  setServiceReminder,
  todayISO,
  type RepairOrderWithLines,
  type Vehicle,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { openWhatsApp } from "../../lib/whatsapp";
import { useAuth } from "../auth/useAuth";

const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;
const fieldStyle = { flex: "1 1 150px", display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
const control = { ...inputStyle, marginTop: 0 } as const;

const emptyForm = { customerId: "", customerName: "", phone: "", plate: "", model: "", mileage: "", notes: "" };

export function GarageVehiclesPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [vehicles, setVehicles] = useState<Vehicle[]>([]);
  const [customers, setCustomers] = useState<{ id: number; fullName: string }[]>([]);
  const [search, setSearch] = useState("");
  // null = aucun formulaire ; "new" ou le véhicule corrigé.
  const [editing, setEditing] = useState<Vehicle | "new" | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [history, setHistory] = useState<{ vehicleId: number; orders: RepairOrderWithLines[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reminders, setReminders] = useState<Vehicle[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  // Véhicule dont le rappel est en cours de saisie.
  const [reminder, setReminder] = useState<{ vehicleId: number; date: string; note: string } | null>(null);

  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    const [rows, people, due, s] = await Promise.all([listVehicles(db), listCustomers(db), listServiceReminders(db), getSettings(db)]);
    setReminders(due);
    setSettings(s);
    setVehicles(rows);
    setCustomers(people);
  }, [db]);
  useEffect(() => { void refresh(); }, [refresh]);

  const open = (next: Vehicle | "new" | null) => {
    setError(null);
    setEditing(next);
    if (next === "new") setForm(emptyForm);
    else if (next) {
      setForm({
        customerId: String(next.customerId),
        customerName: next.customerName,
        phone: next.customerPhone ?? "",
        plate: next.plate,
        model: next.model,
        mileage: next.mileage == null ? "" : String(next.mileage),
        notes: next.notes ?? "",
      });
    }
  };

  const submit = async () => {
    if (!user || !editing) return;
    setError(null);
    setBusy(true);
    try {
      await saveVehicle(
        db,
        {
          vehicleId: editing === "new" ? undefined : editing.id,
          customerId: form.customerId ? Number(form.customerId) : undefined,
          customerName: form.customerId ? undefined : form.customerName,
          customerPhone: form.phone,
          plate: form.plate,
          model: form.model,
          mileage: form.mileage === "" ? null : Number(form.mileage),
          notes: form.notes,
          userId: user.id,
        },
        user.permissions,
      );
      await refresh();
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleHistory = async (vehicleId: number) => {
    if (history?.vehicleId === vehicleId) return setHistory(null);
    setHistory({ vehicleId, orders: await getVehicleHistory(db, vehicleId) });
  };

  const set = (patch: Partial<typeof emptyForm>) => setForm((f) => ({ ...f, ...patch }));

  const vehicleForm = (
    <form style={{ ...cardStyle, alignItems: "stretch", gap: 8 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <strong>{editing === "new" ? t("garage.vehicles.new") : editing?.plate}</strong>
      <div style={rowStyle}>
        <label style={fieldStyle}>
          {t("garage.vehicles.customer")}
          <select style={control} value={form.customerId} onChange={(e) => set({ customerId: e.target.value, phone: "" })}>
            <option value="">{t("garage.vehicles.newCustomer")}</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}</option>)}
          </select>
        </label>
        {!form.customerId && (
          <label style={fieldStyle}>
            {t("garage.vehicles.customerName")}
            <input style={control} value={form.customerName} onChange={(e) => set({ customerName: e.target.value })} required />
          </label>
        )}
        <label style={fieldStyle}>
          {t("garage.vehicles.phone")}
          <input style={control} type="tel" value={form.phone} onChange={(e) => set({ phone: e.target.value })} />
        </label>
      </div>
      <div style={rowStyle}>
        <label style={fieldStyle}>
          {t("garage.vehicles.plate")}
          <input style={control} value={form.plate} onChange={(e) => set({ plate: e.target.value })} required />
        </label>
        <label style={fieldStyle}>
          {t("garage.vehicles.model")}
          <input style={control} value={form.model} onChange={(e) => set({ model: e.target.value })} required />
        </label>
        <label style={fieldStyle}>
          {t("garage.vehicles.mileage")}
          <input style={control} type="number" min="0" step="1" value={form.mileage} onChange={(e) => set({ mileage: e.target.value })} />
        </label>
      </div>
      <label style={{ ...fieldStyle, flex: "none" }}>
        {t("garage.vehicles.notes")}
        <textarea style={control} rows={2} value={form.notes} onChange={(e) => set({ notes: e.target.value })} />
      </label>
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      <div style={rowStyle}>
        <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("garage.common.save")}</button>
        <button type="button" style={secondaryButton} onClick={() => open(null)}>{t("garage.common.cancel")}</button>
      </div>
    </form>
  );

  const showDay = (day: string) => day.split("-").reverse().join("/");

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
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

  const message = (v: Vehicle) =>
    act(async () => {
      await openWhatsApp(
        v.customerPhone!,
        settings?.whatsappCountryCode,
        t("garage.vehicles.whatsapp", {
          name: v.customerName,
          plate: v.plate,
          note: v.nextServiceNote || t("garage.vehicles.defaultNote"),
          date: showDay(v.nextServiceDate!),
          business: settings?.businessName ?? "",
        }),
      );
      await markServiceReminded(db, v.id, user!.permissions);
    });

  const reminderForm = (vehicleId: number) => (
    <form
      style={rowStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (!user || !reminder) return;
        void act(async () => {
          await setServiceReminder(db, { vehicleId, date: reminder.date, note: reminder.note, userId: user.id }, user.permissions);
          setReminder(null);
        });
      }}
    >
      <label style={fieldStyle}>
        {t("garage.vehicles.nextService")}
        <input style={control} type="date" value={reminder?.date ?? ""} onChange={(e) => setReminder((r) => r && { ...r, date: e.target.value })} required />
      </label>
      <label style={fieldStyle}>
        {t("garage.vehicles.nextServiceNote")}
        <input style={control} value={reminder?.note ?? ""} onChange={(e) => setReminder((r) => r && { ...r, note: e.target.value })} />
      </label>
      <button type="submit" style={primaryButtonStyle} disabled={busy}>{t("garage.common.save")}</button>
      <button type="button" style={secondaryButton} onClick={() => setReminder(null)}>{t("garage.common.cancel")}</button>
    </form>
  );

  const needle = search.trim().toLowerCase();
  const shown = needle ? vehicles.filter((v) => `${v.plate} ${v.plateKey} ${v.model} ${v.customerName}`.toLowerCase().includes(needle)) : vehicles;

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("garage.vehicles.title")}</h2>
      {relay && <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("garage.orders.relay")}</p>}
      {!relay && editing === null && <div><button type="button" style={primaryButtonStyle} onClick={() => open("new")}>{t("garage.vehicles.new")}</button></div>}
      {editing === "new" && vehicleForm}
      {error && editing === null && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
      {reminders.length > 0 && (
        <div style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}>
          <strong>{t("garage.vehicles.reminders")}</strong>
          {reminders.map((v) => (
            <div key={v.id} style={{ ...rowStyle, justifyContent: "space-between", borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
              <span>
                <strong>{v.plate}</strong> · {v.customerName}{v.customerPhone ? ` · ${v.customerPhone}` : ""}{v.nextServiceNote ? ` · ${v.nextServiceNote}` : ""}
                <br />
                <small style={{ color: v.nextServiceDate! < todayISO() ? "var(--color-danger)" : "var(--color-text-muted)" }}>
                  {t(v.nextServiceDate! < todayISO() ? "garage.vehicles.overdue" : "garage.vehicles.due", { date: showDay(v.nextServiceDate!) })}
                  {v.remindedAt ? ` · ${t("garage.vehicles.reminded", { date: formatDateTime(v.remindedAt) })}` : ""}
                </small>
              </span>
              {!relay && (
                <span style={rowStyle}>
                  {v.customerPhone && <button type="button" style={secondaryButton} disabled={busy} onClick={() => void message(v)}>{t("garage.vehicles.message")}</button>}
                  <button type="button" style={secondaryButton} disabled={busy} onClick={() => user && void act(() => setServiceReminder(db, { vehicleId: v.id, date: null, userId: user.id }, user.permissions))}>
                    {t("garage.vehicles.done")}
                  </button>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      <input style={control} aria-label={t("garage.vehicles.search")} placeholder={t("garage.vehicles.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
      {shown.length === 0 && <p>{t("garage.vehicles.empty")}</p>}
      {shown.map((v) =>
        editing !== null && editing !== "new" && editing.id === v.id ? (
          <div key={v.id}>{vehicleForm}</div>
        ) : (
          <div key={v.id} style={{ ...cardStyle, alignItems: "stretch", gap: 6 }}>
            <div style={{ ...rowStyle, justifyContent: "space-between" }}>
              <strong>{v.plate} — {v.model}</strong>
              <span style={{ color: "var(--color-text-muted)" }}>
                {v.customerName}{v.customerPhone ? ` · ${v.customerPhone}` : ""}{v.mileage != null ? ` · ${t("garage.vehicles.km", { km: v.mileage })}` : ""}
              </span>
            </div>
            {v.notes && <small style={{ whiteSpace: "pre-wrap" }}>{v.notes}</small>}
            <div style={rowStyle}>
              <button type="button" style={secondaryButton} onClick={() => void toggleHistory(v.id)}>
                {history?.vehicleId === v.id ? t("garage.common.close") : t("garage.vehicles.history")}
              </button>
              {!relay && <button type="button" style={secondaryButton} onClick={() => open(v)}>{t("garage.vehicles.edit")}</button>}
              {!relay && (
                <button type="button" style={secondaryButton} onClick={() => setReminder({ vehicleId: v.id, date: v.nextServiceDate ?? "", note: v.nextServiceNote ?? "" })}>
                  {t("garage.vehicles.reminder")}{v.nextServiceDate ? ` · ${showDay(v.nextServiceDate)}` : ""}
                </button>
              )}
            </div>
            {reminder?.vehicleId === v.id && reminderForm(v.id)}
            {history?.vehicleId === v.id && (
              <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 8 }}>
                {history.orders.length === 0 && <span>{t("garage.vehicles.noHistory")}</span>}
                {history.orders.map((o) => (
                  <div key={o.id}>
                    <div style={{ ...rowStyle, justifyContent: "space-between" }}>
                      <span>
                        {formatDateTime(o.createdAt)} · {o.number} <span style={badgeStyle(o.status === "invoiced" ? "ok" : "info")}>{t(`garage.status.${o.status}`)}</span>
                        {o.mileage != null ? ` · ${t("garage.vehicles.km", { km: o.mileage })}` : ""}
                      </span>
                      <strong>{formatMoney(o.total)}</strong>
                    </div>
                    <div>{o.description}</div>
                    {o.warrantyUntil && <small>{t("garage.orders.warrantyUntil", { date: showDay(o.warrantyUntil) })}</small>}
                    <small style={{ color: "var(--color-text-muted)" }}>{o.lines.map((l) => `${l.quantity} × ${l.label}`).join(", ")}</small>
                  </div>
                ))}
              </div>
            )}
          </div>
        ),
      )}
    </div>
  );
}

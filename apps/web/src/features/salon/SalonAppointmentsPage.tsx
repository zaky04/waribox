import {
  checkoutAppointment,
  getSettings,
  listAppointmentReminders,
  listAppointments,
  listCustomers,
  listSalonServices,
  listSalonStaff,
  markAppointmentReminded,
  nextStatuses,
  saveAppointment,
  setAppointmentStatus,
  todayISO,
  type AppointmentReminder,
  type AppointmentStatus,
  type SalonAppointment,
  type SalonServiceEntry,
  type SalonStaff,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { formatDateTime } from "../../lib/dateTime";
import { isWhatsAppNumberUsable, openWhatsApp } from "../../lib/whatsapp";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { useAuth } from "../auth/useAuth";
import { SalonCheckoutPanel } from "./SalonCheckoutPanel";

type Customer = typeof schema.customers.$inferSelect;

const BADGE: Record<AppointmentStatus, "ok" | "warning" | "danger" | "info"> = {
  booked: "info",
  arrived: "warning",
  done: "ok",
  cancelled: "danger",
  noshow: "danger",
};

const shiftDay = (day: string, delta: number) => {
  const [y, m, d] = day.split("-").map(Number);
  return todayISO(new Date(y!, m! - 1, d! + delta));
};

const endTime = (start: string, minutes: number) => {
  const total = (Number(start.slice(0, 2)) * 60 + Number(start.slice(3, 5)) + minutes) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
};

interface FormState {
  id?: number;
  staffId: string;
  startTime: string;
  customerId: string;
  clientName: string;
  clientPhone: string;
  note: string;
  services: { variantId: number; quantity: number }[];
}

export function SalonAppointmentsPage() {
  const { t, i18n } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId: storeId } = useAuth();
  const [day, setDay] = useState(() => todayISO());
  const [appointments, setAppointments] = useState<SalonAppointment[]>([]);
  const [staff, setStaff] = useState<SalonStaff[]>([]);
  const [services, setServices] = useState<SalonServiceEntry[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [form, setForm] = useState<FormState | null>(null);
  const [charging, setCharging] = useState<SalonAppointment | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [lastSaleId, setLastSaleId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [reminders, setReminders] = useState<AppointmentReminder[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);

  const refresh = useCallback(async () => {
    if (!storeId) return;
    const [a, s, p, c, r, config] = await Promise.all([
      listAppointments(db, { storeId, day }),
      listSalonStaff(db, storeId, true),
      listSalonServices(db),
      listCustomers(db),
      listAppointmentReminders(db, { storeId }),
      getSettings(db),
    ]);
    setReminders(r);
    setSettings(config);
    setAppointments(a);
    setStaff(s);
    setServices(p);
    setCustomers(c);
  }, [db, storeId, day]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const activeStaff = staff.filter((s) => s.isActive);
  const staffName = (id: number) => staff.find((s) => s.id === id)?.name ?? `#${id}`;
  const clientLabel = (a: SalonAppointment) => customers.find((c) => c.id === a.customerId)?.fullName ?? a.clientName ?? t("salon.appointments.walkIn");
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : t("salon.appointments.failed"));
  const phoneOf = (a: SalonAppointment) => customers.find((c) => c.id === a.customerId)?.phone || a.clientPhone;
  const showDay = (value: string) => {
    const [y, m, d] = value.split("-").map(Number);
    return new Date(y!, m! - 1, d!).toLocaleDateString(i18n.language, { weekday: "long", day: "numeric", month: "long" });
  };

  // Le message s'ouvre dans WhatsApp : rien n'est envoyé seul. Noté « préparé » seulement si le numéro est utilisable.
  const remind = async (r: AppointmentReminder) => {
    if (!user) return;
    setError(null);
    try {
      const countryCode = settings?.whatsappCountryCode;
      await openWhatsApp(
        r.phone,
        countryCode,
        t("salon.reminders.message", {
          name: r.clientName ? ` ${r.clientName}` : "",
          date: showDay(r.day),
          time: r.startTime,
          services: r.services.join(", "),
          business: settings?.businessName || t("whatsapp.defaultBusinessName"),
        }),
      );
      if (isWhatsAppNumberUsable(r.phone, countryCode)) await markAppointmentReminded(db, { appointmentId: r.id, userId: user.id }, user.permissions);
    } catch (err) {
      fail(err);
    }
    await refresh();
  };

  const openForm = (a: SalonAppointment | null) => {
    const now = new Date();
    setCharging(null);
    setError(null);
    setMessage(null);
    setForm(
      a
        ? {
            id: a.id,
            staffId: String(a.staffId),
            startTime: a.startTime,
            customerId: a.customerId ? String(a.customerId) : "",
            clientName: a.clientName ?? "",
            clientPhone: a.clientPhone ?? "",
            note: a.note ?? "",
            services: a.services.map((s) => ({ variantId: s.variantId, quantity: s.quantity })),
          }
        : {
            staffId: activeStaff[0] ? String(activeStaff[0].id) : "",
            startTime: `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`,
            customerId: "",
            clientName: "",
            clientPhone: "",
            note: "",
            services: [],
          },
    );
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !storeId || !form) return;
    setSaving(true);
    setError(null);
    try {
      await saveAppointment(
        db,
        {
          id: form.id,
          storeId,
          staffId: Number(form.staffId),
          day,
          startTime: form.startTime,
          customerId: form.customerId ? Number(form.customerId) : null,
          clientName: form.clientName,
          clientPhone: form.clientPhone,
          note: form.note,
          services: form.services,
          userId: user.id,
        },
        user.permissions,
      );
      setForm(null);
      await refresh();
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  };

  const changeStatus = async (appointmentId: number, status: AppointmentStatus) => {
    if (!user) return;
    setError(null);
    setMessage(null);
    try {
      await setAppointmentStatus(db, { appointmentId, status, userId: user.id }, user.permissions);
    } catch (err) {
      fail(err);
    }
    await refresh();
  };

  const addService = (variantId: number) => {
    if (!form) return;
    const existing = form.services.find((s) => s.variantId === variantId);
    setForm({
      ...form,
      services: existing
        ? form.services.map((s) => (s.variantId === variantId ? { ...s, quantity: s.quantity + 1 } : s))
        : [...form.services, { variantId, quantity: 1 }],
    });
  };

  return (
    <main style={pageStyle}>
      <h2>{t("salon.appointments.title")}</h2>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
        <button type="button" style={secondaryButtonStyle} aria-label={t("salon.appointments.previousDay")} onClick={() => setDay(shiftDay(day, -1))}>
          ‹
        </button>
        <label>
          {t("salon.appointments.day")}
          <input type="date" style={inputStyle} value={day} onChange={(e) => e.target.value && setDay(e.target.value)} />
        </label>
        <button type="button" style={secondaryButtonStyle} aria-label={t("salon.appointments.nextDay")} onClick={() => setDay(shiftDay(day, 1))}>
          ›
        </button>
        <button type="button" style={secondaryButtonStyle} onClick={() => setDay(todayISO())}>
          {t("salon.appointments.today")}
        </button>
        {!form && !charging && (
          <button type="button" style={primaryButtonStyle} disabled={activeStaff.length === 0 || services.length === 0} onClick={() => openForm(null)}>
            {t("salon.appointments.new")}
          </button>
        )}
      </div>
      {activeStaff.length === 0 && <p style={{ color: "var(--color-warning)" }}>{t("salon.appointments.noStaff")}</p>}
      {services.length === 0 && <p style={{ color: "var(--color-warning)" }}>{t("salon.appointments.noService")}</p>}
      {message && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <p style={{ color: "var(--color-success)", margin: 0 }}>{message}</p>
          {lastSaleId != null && <SaleReceiptButtons saleId={lastSaleId} />}
        </div>
      )}
      {error && !form && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

      {!form && !charging && reminders.length > 0 && (
        <section style={{ ...cardStyle, gap: 8, padding: 16, alignItems: "stretch" }}>
          <strong>{t("salon.reminders.title", { count: reminders.length })}</strong>
          <small style={{ color: "var(--color-text-muted)" }}>{t("salon.reminders.hint")}</small>
          {reminders.map((r) => (
            <div key={r.id} style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <span style={{ flex: "1 1 200px" }}>
                {showDay(r.day)}, {r.startTime} — {r.clientName ?? t("salon.appointments.walkIn")} ({r.services.join(", ")})
              </span>
              <button type="button" style={secondaryButtonStyle} onClick={() => void remind(r)}>
                {t("salon.reminders.prepare")}
              </button>
            </div>
          ))}
        </section>
      )}

      {form && (
        <form style={cardStyle} onSubmit={submit}>
          <label>
            {t("salon.appointments.staff")}
            <select style={inputStyle} value={form.staffId} onChange={(e) => setForm({ ...form, staffId: e.target.value })} required>
              {activeStaff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("salon.appointments.time")}
            <input type="time" style={inputStyle} value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} required />
          </label>
          <label>
            {t("salon.appointments.customer")}
            <SearchableSelect
              options={[{ value: "", label: t("salon.appointments.noCustomer") }, ...customers.map((c) => ({ value: String(c.id), label: c.fullName, sublabel: c.phone ?? undefined }))]}
              value={form.customerId}
              onChange={(customerId) => setForm((f) => f && { ...f, customerId })}
              emptyLabel={t("salon.appointments.noCustomer")}
            />
          </label>
          {!form.customerId && (
            <>
              <label>
                {t("salon.appointments.clientName")}
                <input style={inputStyle} value={form.clientName} onChange={(e) => setForm({ ...form, clientName: e.target.value })} />
              </label>
              <label>
                {t("salon.appointments.clientPhone")}
                <input style={inputStyle} type="tel" value={form.clientPhone} onChange={(e) => setForm({ ...form, clientPhone: e.target.value })} />
              </label>
            </>
          )}
          <div>
            {t("salon.appointments.services")}
            {form.services.map((line) => {
              const name = services.find((s) => s.variantId === line.variantId)?.name ?? `#${line.variantId}`;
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
                    onChange={(e) =>
                      setForm({ ...form, services: form.services.map((s) => (s.variantId === line.variantId ? { ...s, quantity: Number(e.target.value) } : s)) })
                    }
                  />
                  <button
                    type="button"
                    style={secondaryButtonStyle}
                    aria-label={t("salon.appointments.remove", { name })}
                    onClick={() => setForm({ ...form, services: form.services.filter((s) => s.variantId !== line.variantId) })}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            <select style={inputStyle} value="" onChange={(e) => e.target.value && addService(Number(e.target.value))}>
              <option value="">{t("salon.appointments.addService")}</option>
              {services.map((s) => (
                <option key={s.variantId} value={s.variantId}>
                  {s.name} — {formatMoney(s.price)}
                </option>
              ))}
            </select>
          </div>
          <label>
            {t("salon.appointments.note")}
            <input style={inputStyle} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </label>
          {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving}>
              {t("salon.common.save")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setForm(null)}>
              {t("salon.common.cancel")}
            </button>
          </div>
        </form>
      )}

      {charging && (
        <SalonCheckoutPanel
          title={`${t("salon.checkout.title")} — ${clientLabel(charging)}`}
          booking={charging}
          services={services}
          customers={customers}
          checkout={(options) => checkoutAppointment(db, { ...options, appointmentId: charging.id, userId: user!.id }, user!.permissions)}
          onClose={() => setCharging(null)}
          onDone={async (sale) => {
            setCharging(null);
            setLastSaleId(sale.id);
            setMessage(t("salon.appointments.reprint", { number: sale.number }));
            await refresh();
          }}
        />
      )}

      {appointments.length === 0 && <p style={{ color: "var(--color-text-muted)" }}>{t("salon.appointments.empty")}</p>}
      {appointments.map((a) => {
        const status = a.status as AppointmentStatus;
        return (
          <div key={a.id} style={{ ...cardStyle, gap: 8, padding: 16 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <strong>
                {a.startTime} – {endTime(a.startTime, a.durationMinutes)}
              </strong>
              <span>{staffName(a.staffId)}</span>
              <span style={badgeStyle(BADGE[status])}>{t(`salon.appointments.status.${status}`)}</span>
              {a.overlaps && <span style={badgeStyle("warning")}>{t("salon.appointments.overlap")}</span>}
              <span style={{ marginLeft: "auto", fontWeight: 700 }}>{formatMoney(a.total)}</span>
            </div>
            <div>
              {clientLabel(a)}
              {a.clientPhone && <span style={{ color: "var(--color-text-muted)" }}> · {a.clientPhone}</span>}
            </div>
            <div style={{ color: "var(--color-text-muted)" }}>
              {a.services.map((s) => (s.quantity > 1 ? `${s.quantity} × ${s.name}` : s.name)).join(", ")}
              {a.note && ` — ${a.note}`}
            </div>
            {a.remindedAt && (
              <small style={{ color: "var(--color-text-muted)" }}>{t("salon.reminders.prepared", { date: formatDateTime(a.remindedAt) })}</small>
            )}
            {a.saleId != null && <SaleReceiptButtons saleId={a.saleId} />}
            {(status === "booked" || status === "arrived" || nextStatuses(status).length > 0) && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {(status === "booked" || status === "arrived") && (
                  <>
                    <button
                      type="button"
                      style={primaryButtonStyle}
                      onClick={() => {
                        setForm(null);
                        setError(null);
                        setMessage(null);
                        setCharging(a);
                      }}
                    >
                      {t("salon.appointments.checkout")}
                    </button>
                    {status === "booked" && a.day >= todayISO() && phoneOf(a) && (
                      <button
                        type="button"
                        style={secondaryButtonStyle}
                        onClick={() =>
                          void remind({
                            id: a.id,
                            day: a.day,
                            startTime: a.startTime,
                            clientName: customers.find((c) => c.id === a.customerId)?.fullName ?? a.clientName,
                            phone: phoneOf(a)!,
                            services: a.services.map((s) => s.name),
                          })
                        }
                      >
                        {t("salon.reminders.prepare")}
                      </button>
                    )}
                    <button type="button" style={secondaryButtonStyle} onClick={() => openForm(a)}>
                      {t("salon.common.edit")}
                    </button>
                  </>
                )}
                {nextStatuses(status).map((next) => (
                  <button key={next} type="button" style={secondaryButtonStyle} onClick={() => void changeStatus(a.id, next)}>
                    {t(`salon.appointments.setStatus.${next as Exclude<AppointmentStatus, "done">}`)}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </main>
  );
}

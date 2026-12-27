import {
  checkoutWashTicket,
  findKnownVehicle,
  freeLineIndex,
  getWashBaseVariants,
  hasPermission,
  listCustomers,
  listSalonServices,
  listSalonStaff,
  listWashSizePrices,
  listWashSizes,
  listWashTickets,
  nextWashStatuses,
  saveWashTicket,
  setWashStatus,
  type KnownVehicle,
  type SalonServiceEntry,
  type SalonStaff,
  type WashSize,
  type WashSizePrice,
  type WashStatus,
  type WashTicket,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { SearchableSelect } from "../../components/SearchableSelect";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { SalonCheckoutPanel } from "../salon/SalonCheckoutPanel";
import { WashDayReportPanel } from "./WashDayReportPanel";

type Customer = typeof schema.customers.$inferSelect;

const BADGE: Record<WashStatus, "ok" | "warning" | "danger" | "info"> = {
  waiting: "info",
  washing: "warning",
  done: "ok",
  paid: "ok",
  cancelled: "danger",
};

interface FormState {
  id?: number;
  plate: string;
  vehicle: string;
  washers: { staffId: number; share: string }[];
  sizeId: string;
  customerId: string;
  clientName: string;
  clientPhone: string;
  note: string;
  services: { variantId: number; quantity: number }[];
}

const EMPTY_FORM: FormState = { plate: "", vehicle: "", washers: [], sizeId: "", customerId: "", clientName: "", clientPhone: "", note: "", services: [] };

export function WashQueuePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId: storeId } = useAuth();
  const [queue, setQueue] = useState<WashTicket[]>([]);
  const [closed, setClosed] = useState<WashTicket[]>([]);
  const [staff, setStaff] = useState<SalonStaff[]>([]);
  const [services, setServices] = useState<SalonServiceEntry[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [sizes, setSizes] = useState<WashSize[]>([]);
  const [sizePrices, setSizePrices] = useState<WashSizePrice[]>([]);
  // Variante d'un tarif par gabarit → prestation de base (le formulaire ne manie que les prestations de base).
  const [baseOf, setBaseOf] = useState<Map<number, number>>(new Map());
  const [form, setForm] = useState<FormState | null>(null);
  const [known, setKnown] = useState<KnownVehicle | null>(null);
  const [charging, setCharging] = useState<WashTicket | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [lastSaleId, setLastSaleId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState<{ ticketId: number; reason: string } | null>(null);
  const [showReport, setShowReport] = useState(false);
  const canSupervise = !!user && hasPermission(user.permissions, "approve_actions");
  const prepaidForm = form?.id != null && queue.some((q) => q.id === form.id && q.saleId != null);

  const refresh = useCallback(async () => {
    if (!storeId) return;
    const [list, s, p, c, z, prices, bases] = await Promise.all([
      listWashTickets(db, storeId),
      listSalonStaff(db, storeId, true),
      listSalonServices(db, { includeRetired: true }),
      listCustomers(db),
      listWashSizes(db),
      listWashSizePrices(db),
      getWashBaseVariants(db),
    ]);
    setSizes(z);
    setSizePrices(prices);
    setBaseOf(bases);
    setQueue(list.queue);
    setClosed(list.closedToday);
    setStaff(s);
    setServices(p);
    setCustomers(c);
  }, [db, storeId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const activeStaff = staff.filter((s) => s.isActive);
  const baseServices = services.filter((s) => !s.sizeName && s.isActive);
  const sizeName = (id: number | null) => sizes.find((s) => s.id === id)?.name;
  const priceFor = (variantId: number, sizeId: string) =>
    sizePrices.find((p) => p.serviceVariantId === variantId && p.sizeId === Number(sizeId))?.price ?? services.find((s) => s.variantId === variantId)?.price ?? 0;
  const staffName = (id: number) => staff.find((s) => s.id === id)?.name ?? `#${id}`;
  const clientLabel = (ticket: WashTicket) => customers.find((c) => c.id === ticket.customerId)?.fullName ?? ticket.clientName ?? t("salon.appointments.walkIn");
  const vehicleLabel = (ticket: WashTicket) => [ticket.plate, ticket.vehicle].filter(Boolean).join(" · ");
  const fail = (err: unknown) => setError(err instanceof Error ? err.message : t("salon.appointments.failed"));

  const openForm = (ticket: WashTicket | null) => {
    setCharging(null);
    setError(null);
    setMessage(null);
    setKnown(null);
    setForm(
      ticket
        ? {
            id: ticket.id,
            plate: ticket.plate ?? "",
            vehicle: ticket.vehicle ?? "",
            washers: ticket.washers.map((x) => ({ staffId: x.staffId, share: x.share == null ? "" : String(x.share) })),
            sizeId: sizeName(ticket.sizeId) ? String(ticket.sizeId) : "",
            customerId: ticket.customerId ? String(ticket.customerId) : "",
            clientName: ticket.clientName ?? "",
            clientPhone: ticket.clientPhone ?? "",
            note: ticket.note ?? "",
            services: ticket.services.map((s) => ({ variantId: baseOf.get(s.variantId) ?? s.variantId, quantity: s.quantity })),
          }
        : EMPTY_FORM,
    );
  };

  // Véhicule déjà venu : on complète seulement les champs restés vides.
  const recall = async () => {
    if (!storeId || !form || form.id) return;
    const found = await findKnownVehicle(db, storeId, form.plate);
    setKnown(found);
    if (!found) return;
    setForm((f) =>
      f && {
        ...f,
        vehicle: f.vehicle || (found.vehicle ?? ""),
        customerId: f.customerId || (found.customerId ? String(found.customerId) : ""),
        sizeId: f.sizeId || (sizeName(found.sizeId) ? String(found.sizeId) : ""),
        clientName: f.clientName || (found.clientName ?? ""),
        clientPhone: f.clientPhone || (found.clientPhone ?? ""),
      },
    );
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !storeId || !form) return;
    setSaving(true);
    setError(null);
    try {
      await saveWashTicket(
        db,
        {
          id: form.id,
          storeId,
          plate: form.plate,
          vehicle: form.vehicle,
          washers: form.washers.map((x) => ({ staffId: x.staffId, share: x.share === "" ? null : Number(x.share) })),
          sizeId: form.sizeId ? Number(form.sizeId) : null,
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

  const changeStatus = async (ticketId: number, status: WashStatus, staffId?: number, reason?: string) => {
    if (!user) return;
    setError(null);
    setMessage(null);
    try {
      await setWashStatus(db, { ticketId, status, staffId, reason, userId: user.id }, user.permissions);
      setCancelling(null);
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

  const card = (ticket: WashTicket) => {
    const status = ticket.status as WashStatus;
    const open = status !== "paid" && status !== "cancelled";
    const prepaid = ticket.saleId != null;
    // Annuler un lavage commencé demande un responsable ; un ticket remboursé et annulé ne se rouvre pas.
    const nexts = nextWashStatuses(status)
      .filter((next) => !(next === "washing" && ticket.staffId == null))
      .filter((next) => !(next === "cancelled" && ticket.startedAt != null && !canSupervise))
      .filter((next) => !(status === "cancelled" && prepaid));
    return (
      <div key={ticket.id} style={{ ...cardStyle, gap: 8, padding: 16 }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <strong>
            {t("lavage.queue.number", { number: ticket.number })} — {vehicleLabel(ticket)}
          </strong>
          <span style={badgeStyle(BADGE[status])}>{t(`lavage.queue.status.${status}`)}</span>
          {prepaid && open && <span style={badgeStyle("ok")}>{t("lavage.queue.prepaid")}</span>}
          {ticket.freeAmount != null && <span style={badgeStyle("ok")}>{t("lavage.queue.freeBadge", { amount: formatMoney(ticket.freeAmount) })}</span>}
          <span style={{ marginLeft: "auto", fontWeight: 700 }}>{formatMoney(ticket.total)}</span>
        </div>
        <div>
          {clientLabel(ticket)}
          {ticket.clientPhone && <span style={{ color: "var(--color-text-muted)" }}> · {ticket.clientPhone}</span>}
        </div>
        <div style={{ color: "var(--color-text-muted)" }}>
          {ticket.services.map((s) => (s.quantity > 1 ? `${s.quantity} × ${s.name}` : s.name)).join(", ")}
          {ticket.note && ` — ${ticket.note}`}
        </div>
        <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
          {t("lavage.queue.arrived", { at: formatDateTime(ticket.createdAt) })}
          {sizeName(ticket.sizeId) && ` · ${sizeName(ticket.sizeId)}`}
          {ticket.washers.length > 0 &&
            ` · ${ticket.washers.map((x) => (x.share == null ? staffName(x.staffId) : `${staffName(x.staffId)} ${x.share} %`)).join(", ")}`}
        </div>
        {open && ticket.loyalty && (
          <div style={{ fontSize: 13, color: ticket.loyalty.free ? "var(--color-success)" : "var(--color-text-muted)", fontWeight: ticket.loyalty.free ? 700 : 400 }}>
            {ticket.loyalty.free ? t("lavage.queue.freeNow") : t("lavage.queue.loyalty", { paid: ticket.loyalty.paid, every: ticket.loyalty.every })}
          </div>
        )}
        {ticket.saleId != null && <SaleReceiptButtons saleId={ticket.saleId} />}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {status === "waiting" && ticket.staffId == null && (
            <select
              style={{ ...inputStyle, width: "auto", marginTop: 0 }}
              aria-label={t("lavage.queue.assign")}
              value=""
              onChange={(e) => e.target.value && void changeStatus(ticket.id, "washing", Number(e.target.value))}
            >
              <option value="">{t("lavage.queue.assign")}</option>
              {activeStaff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
          {open && !prepaid && ticket.staffId != null && (
            <button
              type="button"
              style={primaryButtonStyle}
              onClick={() => {
                setForm(null);
                setError(null);
                setMessage(null);
                setCharging(ticket);
              }}
            >
              {t("salon.appointments.checkout")}
            </button>
          )}
          {nexts.map((next) => (
            <button
              key={next}
              type="button"
              style={secondaryButtonStyle}
              onClick={() => (next === "cancelled" ? setCancelling({ ticketId: ticket.id, reason: "" }) : void changeStatus(ticket.id, next))}
            >
              {t(`lavage.queue.setStatus.${next as Exclude<WashStatus, "paid">}`)}
            </button>
          ))}
          {open && (
            <button type="button" style={secondaryButtonStyle} onClick={() => openForm(ticket)}>
              {t("salon.common.edit")}
            </button>
          )}
        </div>
        {status === "cancelled" && ticket.cancelReason && <div style={{ color: "var(--color-text-muted)" }}>{ticket.cancelReason}</div>}
        {open && ticket.startedAt != null && !canSupervise && <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("lavage.queue.cancelNeedsManager")}</div>}
        {cancelling?.ticketId === ticket.id && (
          <form
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}
            onSubmit={(e) => {
              e.preventDefault();
              void changeStatus(ticket.id, "cancelled", undefined, cancelling.reason);
            }}
          >
            <label style={{ flex: 1, minWidth: 200 }}>
              {t("lavage.queue.cancelReason")}
              <input style={inputStyle} autoFocus required value={cancelling.reason} onChange={(e) => setCancelling({ ticketId: ticket.id, reason: e.target.value })} />
            </label>
            <button type="submit" style={primaryButtonStyle}>
              {t("lavage.queue.confirmCancel")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling(null)}>
              {t("lavage.queue.back")}
            </button>
          </form>
        )}
      </div>
    );
  };

  return (
    <main style={pageStyle}>
      <h2>{t("lavage.queue.title")}</h2>
      {!form && !charging && canSupervise && !showReport && (
        <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => setShowReport(true)}>
          {t("lavage.report.title")}
        </button>
      )}
      {showReport && canSupervise && <WashDayReportPanel onClose={() => setShowReport(false)} />}
      {!form && !charging && (
        <button type="button" style={{ ...primaryButtonStyle, alignSelf: "flex-start" }} disabled={baseServices.length === 0} onClick={() => openForm(null)}>
          {t("lavage.queue.new")}
        </button>
      )}
      {activeStaff.length === 0 && <p style={{ color: "var(--color-warning)" }}>{t("lavage.queue.noStaff")}</p>}
      {baseServices.length === 0 && <p style={{ color: "var(--color-warning)" }}>{t("salon.appointments.noService")}</p>}
      {message && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <p style={{ color: "var(--color-success)", margin: 0 }}>{message}</p>
          {lastSaleId != null && <SaleReceiptButtons saleId={lastSaleId} />}
        </div>
      )}
      {error && !form && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

      {form && (
        <form style={cardStyle} onSubmit={submit}>
          <label>
            {t("lavage.queue.plate")}
            <input style={inputStyle} value={form.plate} onChange={(e) => setForm({ ...form, plate: e.target.value })} onBlur={() => void recall()} autoCapitalize="characters" />
          </label>
          {known && <span style={{ color: "var(--color-success)", fontSize: 13 }}>{t("lavage.queue.known", { count: known.visits })}</span>}
          <label>
            {t("lavage.queue.vehicle")}
            <input style={inputStyle} value={form.vehicle} placeholder={t("lavage.queue.vehicleHint")} onChange={(e) => setForm({ ...form, vehicle: e.target.value })} />
          </label>
          {sizes.length > 0 && (
            <label>
              {t("lavage.queue.size")}
              <select style={inputStyle} disabled={prepaidForm} value={form.sizeId} onChange={(e) => setForm({ ...form, sizeId: e.target.value })}>
                <option value="">{t("lavage.queue.noSize")}</option>
                {sizes.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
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
                    disabled={prepaidForm}
                    aria-label={t("salon.appointments.quantityOf", { name })}
                    value={line.quantity}
                    onChange={(e) =>
                      setForm({ ...form, services: form.services.map((s) => (s.variantId === line.variantId ? { ...s, quantity: Number(e.target.value) } : s)) })
                    }
                  />
                  <button
                    type="button"
                    style={secondaryButtonStyle}
                    disabled={prepaidForm}
                    aria-label={t("salon.appointments.remove", { name })}
                    onClick={() => setForm({ ...form, services: form.services.filter((s) => s.variantId !== line.variantId) })}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            <select style={inputStyle} disabled={prepaidForm} value="" onChange={(e) => e.target.value && addService(Number(e.target.value))}>
              <option value="">{t("salon.appointments.addService")}</option>
              {baseServices.map((s) => (
                <option key={s.variantId} value={s.variantId}>
                  {s.name} — {formatMoney(priceFor(s.variantId, form.sizeId))}
                </option>
              ))}
            </select>
          </div>
          <div>
            {t("lavage.queue.washers")}
            {form.washers.map((w) => (
              <div key={w.staffId} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 6 }}>
                <span style={{ flex: 1, minWidth: 100 }}>{staffName(w.staffId)}</span>
                {form.washers.length > 1 && (
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="any"
                    style={{ ...inputStyle, width: 100, marginTop: 0 }}
                    disabled={prepaidForm}
                    placeholder={t("lavage.queue.share")}
                    aria-label={t("lavage.queue.shareOf", { name: staffName(w.staffId) })}
                    value={w.share}
                    onChange={(e) => setForm({ ...form, washers: form.washers.map((x) => (x.staffId === w.staffId ? { ...x, share: e.target.value } : x)) })}
                  />
                )}
                <button
                  type="button"
                  style={secondaryButtonStyle}
                  disabled={prepaidForm}
                  aria-label={t("lavage.queue.removeWasher", { name: staffName(w.staffId) })}
                  onClick={() => setForm({ ...form, washers: form.washers.filter((x) => x.staffId !== w.staffId) })}
                >
                  ×
                </button>
              </div>
            ))}
            <select
              style={inputStyle}
              disabled={prepaidForm}
              aria-label={t("lavage.queue.addWasher")}
              value=""
              onChange={(e) => e.target.value && setForm({ ...form, washers: [...form.washers, { staffId: Number(e.target.value), share: "" }] })}
            >
              <option value="">{form.washers.length === 0 ? t("lavage.queue.later") : t("lavage.queue.addWasher")}</option>
              {activeStaff
                .filter((s) => !form.washers.some((x) => x.staffId === s.id))
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
            </select>
            {form.washers.length > 1 && <span style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("lavage.queue.sharesHint")}</span>}
          </div>
          {prepaidForm && <span style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("lavage.errors.prepaidLocked")}</span>}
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

      {charging && charging.staffId != null && (
        <SalonCheckoutPanel
          title={`${t("lavage.queue.checkoutTitle")} — ${vehicleLabel(charging)}`}
          booking={
            charging.loyalty?.free
              ? { ...charging, freeLine: freeLineIndex(charging.services, (v) => services.find((s) => s.variantId === v)?.price ?? 0) }
              : charging
          }
          services={services}
          customers={customers}
          checkout={(options) => checkoutWashTicket(db, { ...options, ticketId: charging.id, userId: user!.id }, user!.permissions)}
          onClose={() => setCharging(null)}
          onDone={async (sale) => {
            setCharging(null);
            setLastSaleId(sale.id);
            setMessage(t("salon.appointments.reprint", { number: sale.number }));
            await refresh();
          }}
        />
      )}

      {queue.length === 0 && <p style={{ color: "var(--color-text-muted)" }}>{t("lavage.queue.empty")}</p>}
      {queue.map(card)}
      {closed.length > 0 && <h3>{t("lavage.queue.closedToday")}</h3>}
      {closed.map(card)}
    </main>
  );
}

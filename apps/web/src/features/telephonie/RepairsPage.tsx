import {
  addRepairDeposit,
  cancelRepair,
  createRepair,
  createWarrantyRepair,
  isUncollected,
  listTechnicians,
  markRepairReminded,
  todayISO,
  UNCOLLECTED_REPAIR_DAYS,
  type Technician,
  getSettings,
  getStockLevels,
  listAllVariants,
  listProducts,
  listRepairParts,
  setRepairParts,
  splitDualSerial,
  deliverRepair,
  hasPermission,
  isRelayDevice,
  listCustomers,
  listRepairs,
  OPEN_REPAIR_STATUSES,
  setRepairStatus,
  updateRepair,
  type OpenRepairStatus,
  type Repair,
  type RepairList,
  type RepairPaymentMethod,
} from "@gestion-boutique/core";
import { buildRepairTicket, buildRepairTicketPdf, type RepairTicketData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { variantDisplayName } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";
import { openWhatsApp } from "../../lib/whatsapp";
import { formatDay } from "./serialNotes";

const METHODS: RepairPaymentMethod[] = ["cash", "card", "mobile_money"];
const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;

type Panel = { kind: "create" } | { kind: "edit" | "parts" | "deposit" | "deliver" | "cancel" | "warranty"; repair: Repair } | null;

const emptyForm = () => ({
  customerId: "",
  customerName: "",
  phone: "",
  device: "",
  serial: "",
  problem: "",
  intakeNotes: "",
  quote: "",
  deposit: "",
  method: "cash" as RepairPaymentMethod,
  warrantyDays: "",
  technicianId: "",
});

export function RepairsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [parts, setParts] = useState<Awaited<ReturnType<typeof listRepairParts>>>([]);
  const [choices, setChoices] = useState<{ variantId: number; label: string; stock: number }[]>([]);
  const [draft, setDraft] = useState<{ variantId: number; quantity: string }[]>([]);
  const printer = usePrinter();
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [list, setList] = useState<RepairList>({ open: [], closed: [] });
  const [customers, setCustomers] = useState<{ id: number; fullName: string }[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [form, setForm] = useState(emptyForm);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState<RepairPaymentMethod>("cash");
  // Aucun choix d'acompte n'est coché d'avance : l'annulation doit dire explicitement ce que devient l'argent.
  const [outcome, setOutcome] = useState<"refund" | "keep" | "">("");
  const [reason, setReason] = useState("");
  // Pièces restées montées : aucune valeur d'avance, la personne doit répondre (0 compris).
  const [mounted, setMounted] = useState<Record<number, string>>({});
  const [warrantyDays, setWarrantyDays] = useState("");
  const [problem, setProblem] = useState("");
  const [technicians, setTechnicians] = useState<Technician[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const permissions = user?.permissions ?? {};
  const storeId = currentStoreId ?? undefined;
  const relay = isRelayDevice();
  const canRefund = hasPermission(permissions, "manage_refunds");

  const refresh = useCallback(async () => {
    if (storeId === undefined) return;
    const [repairs, rows, s] = await Promise.all([listRepairs(db, storeId), listCustomers(db), getSettings(db)]);
    setSettings(s);
    const [used, products, variants, levels] = await Promise.all([
      listRepairParts(db, [...repairs.open, ...repairs.closed].map((r) => r.id)),
      listProducts(db),
      listAllVariants(db),
      getStockLevels(db, storeId),
    ]);
    setParts(used);
    const byId = new Map(products.map((p) => [p.id, p] as const));
    setChoices(
      variants.flatMap((v) => {
        const product = byId.get(v.productId);
        if (!product?.isActive || v.id === s.telephonieRepairVariantId) return [];
        const stock = levels.filter((l) => l.variantId === v.id).reduce((n, l) => n + l.quantity, 0);
        return [{ variantId: v.id, label: variantDisplayName(v, product.name), stock }];
      }),
    );
    setList(repairs);
    setTechnicians(await listTechnicians(db, storeId, true));
    setCustomers(rows);
  }, [db, storeId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const partName = (variantId: number) => choices.find((c) => c.variantId === variantId)?.label ?? `#${variantId}`;

  const open = (next: Panel) => {
    if (next?.kind === "parts") setDraft(parts.filter((x) => x.repairId === next.repair.id).map((x) => ({ variantId: x.variantId, quantity: String(x.quantity) })));
    setError(null);
    setOutcome("");
    setReason("");
    setMounted({});
    setProblem("");
    setWarrantyDays(next?.kind === "deliver" ? String(next.repair.warrantyDays) : "");
    setMethod("cash");
    setAmount("");
    if (next?.kind === "create") setForm(emptyForm());
    if (next?.kind === "edit") {
      const r = next.repair;
      setForm({
        ...emptyForm(),
        device: r.device,
        serial: r.serial ?? "",
        problem: r.problem,
        intakeNotes: r.intakeNotes ?? "",
        quote: r.quote == null ? "" : String(r.quote),
        warrantyDays: r.warrantyDays ? String(r.warrantyDays) : "",
        technicianId: r.technicianId == null ? "" : String(r.technicianId),
      });
    }
    setPanel(next);
  };

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      await refresh();
      setPanel(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const set = (patch: Partial<ReturnType<typeof emptyForm>>) => setForm((f) => ({ ...f, ...patch }));
  const field = (label: string, control: React.ReactNode, basis = "1 1 160px") => (
    <label style={{ flex: basis, display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>
      {label}
      {control}
    </label>
  );
  const input = (value: string, key: keyof ReturnType<typeof emptyForm>, extra: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input style={{ ...inputStyle, marginTop: 0 }} value={value} onChange={(e) => set({ [key]: e.target.value })} {...extra} />
  );
  const methodSelect = (value: RepairPaymentMethod, onChange: (m: RepairPaymentMethod) => void) => (
    <select style={{ ...inputStyle, marginTop: 0 }} value={value} onChange={(e) => onChange(e.target.value as RepairPaymentMethod)}>
      {METHODS.map((m) => (
        <option key={m} value={m}>{t(`sales.paymentMethods.${m}`)}</option>
      ))}
    </select>
  );
  const errorLine = error && <p role="alert" style={{ color: "var(--color-danger)", margin: 0 }}>{error}</p>;
  const panelButtons = (submitLabel: string, disabled = false) => (
    <div style={rowStyle}>
      <button type="submit" style={primaryButtonStyle} disabled={busy || disabled}>{submitLabel}</button>
      <button type="button" style={secondaryButtonStyle} onClick={() => open(null)}>{t("telephonie.common.cancel")}</button>
    </div>
  );

  const repairForm = (editing: Repair | null) => (
    <form
      style={cardStyle}
      onSubmit={(e) => {
        e.preventDefault();
        if (storeId === undefined || !user) return;
        const fields = {
          device: form.device,
          serial: form.serial,
          problem: form.problem,
          intakeNotes: form.intakeNotes,
          quote: form.quote === "" ? null : Number(form.quote),
          warrantyDays: Number(form.warrantyDays || 0),
          technicianId: form.technicianId ? Number(form.technicianId) : null,
        };
        void run(() =>
          editing
            ? approval.run((a) => updateRepair(db, { ...fields, repairId: editing.id, userId: user.id, approval: a }, permissions))
            : createRepair(
                db,
                {
                  ...fields,
                  storeId,
                  customerId: form.customerId ? Number(form.customerId) : undefined,
                  customerName: form.customerId ? undefined : form.customerName,
                  customerPhone: form.phone,
                  deposit: Number(form.deposit || 0),
                  depositMethod: form.method,
                  userId: user.id,
                },
                permissions,
              ),
        );
      }}
    >
      <strong>{editing ? `${editing.number} — ${editing.customerName}` : t("telephonie.repairs.new")}</strong>
      {!editing && (
        <div style={rowStyle}>
          {field(t("telephonie.repairs.customer"), (
            <select style={{ ...inputStyle, marginTop: 0 }} value={form.customerId} onChange={(e) => set({ customerId: e.target.value })}>
              <option value="">{t("telephonie.repairs.newCustomer")}</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>{c.fullName}</option>
              ))}
            </select>
          ))}
          {!form.customerId && field(t("telephonie.repairs.customerName"), input(form.customerName, "customerName", { required: true }))}
          {field(t("telephonie.repairs.phone"), input(form.phone, "phone", { type: "tel" }))}
        </div>
      )}
      <div style={rowStyle}>
        {field(t("telephonie.repairs.device"), input(form.device, "device", { required: true }))}
        {field(t("telephonie.repairs.serial"), input(form.serial, "serial"))}
      </div>
      {field(t("telephonie.repairs.problem"), input(form.problem, "problem", { required: true }), "none")}
      {field(t("telephonie.repairs.intakeNotes"), input(form.intakeNotes, "intakeNotes"), "none")}
      <div style={rowStyle}>
        {field(t("telephonie.repairs.quote"), input(form.quote, "quote", { type: "number", min: 0, step: "any" }))}
        {!editing && field(t("telephonie.repairs.deposit"), input(form.deposit, "deposit", { type: "number", min: 0, step: "any" }))}
        {!editing && Number(form.deposit) > 0 && field(t("telephonie.repairs.method"), methodSelect(form.method, (m) => set({ method: m })))}
      </div>
      <div style={rowStyle}>
        {field(t("telephonie.repairs.technician"), (
          <select style={{ ...inputStyle, marginTop: 0 }} value={form.technicianId} onChange={(e) => set({ technicianId: e.target.value })}>
            <option value="">{t("telephonie.repairs.noTechnician")}</option>
            {technicians.filter((x) => x.isActive || x.id === editing?.technicianId).map((x) => (
              <option key={x.id} value={x.id}>{x.name}</option>
            ))}
          </select>
        ))}
        {field(t("telephonie.repairs.warrantyDays"), input(form.warrantyDays, "warrantyDays", { type: "number", min: 0, max: 3650, step: 1 }))}
      </div>
      {editing?.quote != null && <small style={{ color: "var(--color-text-muted)" }}>{t("telephonie.repairs.reductionHint")}</small>}
      {errorLine}
      {panelButtons(t("telephonie.common.save"))}
    </form>
  );

  const actionPanel = (r: Repair) => {
    if (!panel || panel.kind === "create" || panel.repair.id !== r.id) return null;
    if (panel.kind === "edit") return repairForm(r);
    if (panel.kind === "parts") {
      return (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            void run(() => setRepairParts(db, { repairId: r.id, parts: draft.map((d) => ({ variantId: d.variantId, quantity: Number(d.quantity) })), userId: user.id }, permissions));
          }}
        >
          <small style={{ color: "var(--color-text-muted)" }}>{t("telephonie.repairs.partsHint")}</small>
          {draft.map((d, index) => (
            <div key={d.variantId} style={rowStyle}>
              <span style={{ flex: "1 1 180px" }}>{partName(d.variantId)}</span>
              <input
                style={{ ...inputStyle, marginTop: 0, width: 90 }}
                type="number"
                min={0}
                step="any"
                aria-label={t("telephonie.repairs.quantity")}
                value={d.quantity}
                onChange={(e) => setDraft(draft.map((x, i) => (i === index ? { ...x, quantity: e.target.value } : x)))}
                required
              />
              <button type="button" style={secondaryButtonStyle} onClick={() => setDraft(draft.filter((_, i) => i !== index))}>{t("telephonie.repairs.removePart")}</button>
            </div>
          ))}
          <select
            style={{ ...inputStyle, marginTop: 0 }}
            aria-label={t("telephonie.repairs.addPart")}
            value=""
            onChange={(e) => {
              const variantId = Number(e.target.value);
              if (variantId && !draft.some((d) => d.variantId === variantId)) setDraft([...draft, { variantId, quantity: "1" }]);
            }}
          >
            <option value="">{t("telephonie.repairs.addPart")}</option>
            {choices.map((c) => (
              <option key={c.variantId} value={c.variantId}>{`${c.label} — ${t("telephonie.repairs.inStock", { count: c.stock })}`}</option>
            ))}
          </select>
          {errorLine}
          {panelButtons(t("telephonie.common.save"))}
        </form>
      );
    }
    if (panel.kind === "deposit") {
      return (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            void run(() => addRepairDeposit(db, { repairId: r.id, amount: Number(amount), method, userId: user.id }, permissions));
          }}
        >
          <div style={rowStyle}>
            {field(t("telephonie.repairs.deposit"), <input style={{ ...inputStyle, marginTop: 0 }} type="number" min={0} step="any" value={amount} onChange={(e) => setAmount(e.target.value)} required />)}
            {field(t("telephonie.repairs.method"), methodSelect(method, setMethod))}
          </div>
          {errorLine}
          {panelButtons(t("telephonie.common.confirm"))}
        </form>
      );
    }
    if (panel.kind === "deliver") {
      const balance = (r.quote ?? 0) - r.deposit;
      return (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            void run(() => deliverRepair(db, { repairId: r.id, paymentMethod: method, warrantyDays: Number(warrantyDays || 0), userId: user.id }, permissions));
          }}
        >
          <strong>{t("telephonie.repairs.balance", { amount: formatMoney(balance) })}</strong>
          {balance > 0 && field(t("telephonie.repairs.method"), methodSelect(method, setMethod), "none")}
          {field(t("telephonie.repairs.warrantyDays"), <input style={{ ...inputStyle, marginTop: 0 }} type="number" min={0} max={3650} step={1} value={warrantyDays} onChange={(e) => setWarrantyDays(e.target.value)} />, "none")}
          {errorLine}
          {panelButtons(t("telephonie.repairs.deliver"))}
        </form>
      );
    }
    if (panel.kind === "warranty") {
      return (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            void run(() => createWarrantyRepair(db, { repairId: r.id, problem, userId: user.id }, permissions));
          }}
        >
          <strong>{t("telephonie.repairs.warrantyReturnTitle", { number: r.number })}</strong>
          {field(t("telephonie.repairs.problem"), <input style={{ ...inputStyle, marginTop: 0 }} value={problem} onChange={(e) => setProblem(e.target.value)} required />, "none")}
          {errorLine}
          {panelButtons(t("telephonie.common.save"))}
        </form>
      );
    }
    const listed = parts.filter((x) => x.repairId === r.id);
    const unanswered = listed.some((x) => (mounted[x.variantId] ?? "") === "");
    return (
      <form
        style={cardStyle}
        onSubmit={(e) => {
          e.preventDefault();
          if (!user) return;
          const mountedParts = listed.length > 0 ? listed.map((x) => ({ variantId: x.variantId, quantity: Number(mounted[x.variantId]) })) : undefined;
          void run(() =>
            approval.run((a) =>
              cancelRepair(db, { repairId: r.id, reason, mountedParts, deposit: outcome || undefined, refundMethod: method, userId: user.id, approval: a }, permissions),
            ),
          );
        }}
      >
        <strong>{t("telephonie.repairs.cancelTitle", { number: r.number })}</strong>
        {field(t("telephonie.repairs.cancelReason"), <input style={{ ...inputStyle, marginTop: 0 }} value={reason} onChange={(e) => setReason(e.target.value)} required />, "none")}
        {listed.length > 0 && (
          <fieldset style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            <legend style={{ fontSize: 13 }}>{t("telephonie.repairs.mountedParts")}</legend>
            {listed.map((x) => (
              <label key={x.variantId} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <span style={{ flex: "1 1 180px" }}>{t("telephonie.repairs.mountedOf", { part: partName(x.variantId), quantity: x.quantity })}</span>
                <input
                  style={{ ...inputStyle, marginTop: 0, width: 90 }}
                  type="number"
                  min={0}
                  max={x.quantity}
                  step="any"
                  value={mounted[x.variantId] ?? ""}
                  onChange={(e) => setMounted({ ...mounted, [x.variantId]: e.target.value })}
                  required
                />
              </label>
            ))}
          </fieldset>
        )}
        {r.deposit > 0 && (
          <>
            {canRefund && (
              <label style={{ display: "flex", gap: 8 }}>
                <input type="radio" name="outcome" checked={outcome === "refund"} onChange={() => setOutcome("refund")} />
                {t("telephonie.repairs.refundDeposit", { amount: formatMoney(r.deposit) })}
              </label>
            )}
            <label style={{ display: "flex", gap: 8 }}>
              <input type="radio" name="outcome" checked={outcome === "keep"} onChange={() => setOutcome("keep")} />
              {t("telephonie.repairs.keepDeposit", { amount: formatMoney(r.deposit) })}
            </label>
            {outcome === "refund" && field(t("telephonie.repairs.method"), methodSelect(method, setMethod), "none")}
          </>
        )}
        {errorLine}
        {panelButtons(t("telephonie.repairs.cancelSubmit"), (r.deposit > 0 && !outcome) || !reason.trim() || unanswered)}
      </form>
    );
  };

  const ticketData = (r: Repair): RepairTicketData => ({
    businessName: settings?.businessName ?? undefined,
    businessAddress: settings?.address ?? undefined,
    businessPhone: settings?.phone ?? undefined,
    columns: settings?.receiptColumns,
    repairNumber: r.number,
    date: formatDateTime(r.createdAt),
    customerName: r.customerName,
    customerPhone: r.customerPhone ?? undefined,
    device: r.device,
    serial: r.serial ? splitDualSerial(r.serial).join(" / ") : undefined,
    problem: r.problem,
    intakeNotes: r.intakeNotes ?? undefined,
    quote: r.quote ?? undefined,
    deposit: r.deposit,
  });

  const ticketButtons = (r: Repair) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButtonStyle} onClick={() => void printer.print(buildRepairTicket(ticketData(r))).catch((err) => setError(String(err.message ?? err)))}>
          {t("telephonie.repairs.ticketPrint")}
        </button>
      )}
      <button type="button" style={secondaryButtonStyle} onClick={() => void saveGeneratedFile(buildRepairTicketPdf(ticketData(r)), `depot-${r.number}.pdf`)}>
        {t("telephonie.repairs.ticketPdf")}
      </button>
    </>
  );

  const summary = (r: Repair) => (
    <>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
        <strong>{r.number} — {r.customerName}{r.customerPhone ? ` (${r.customerPhone})` : ""}</strong>
        <span style={badgeStyle(r.status === "ready" || r.status === "delivered" ? "ok" : r.status === "cancelled" ? "danger" : "info")}>
          {t(`telephonie.repairs.status.${r.status}`)}
        </span>
      </div>
      <div>{r.device}{r.serial ? ` · ${splitDualSerial(r.serial).join(" / ")}` : ""} — {r.problem}</div>
      {parts.some((x) => x.repairId === r.id) && (
        <div style={{ fontSize: 13 }}>
          {t("telephonie.repairs.parts")} : {parts.filter((x) => x.repairId === r.id).map((x) => `${partName(x.variantId)} × ${x.quantity}`).join(", ")}
        </div>
      )}
      {r.intakeNotes && <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>{r.intakeNotes}</div>}
      {r.warrantyOfId != null && (
        <div style={{ fontSize: 13 }}>{t("telephonie.repairs.warrantyOf", { number: [...list.open, ...list.closed].find((x) => x.id === r.warrantyOfId)?.number ?? "" })}</div>
      )}
      {r.technicianId != null && (
        <div style={{ fontSize: 13 }}>{t("telephonie.repairs.technicianShort", { name: technicians.find((x) => x.id === r.technicianId)?.name ?? "" })}</div>
      )}
      {r.status === "ready" && r.readyAt && (
        <div style={{ fontSize: 13, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {t("telephonie.repairs.readySince", { date: formatDateTime(r.readyAt) })}
          {isUncollected(r) && <span style={badgeStyle("warning")}>{t("telephonie.repairs.uncollected")}</span>}
          {r.remindedAt && <span style={{ color: "var(--color-text-muted)" }}>{t("telephonie.repairs.reminded", { date: formatDateTime(r.remindedAt) })}</span>}
        </div>
      )}
      {r.warrantyEnd && (
        <div style={{ fontSize: 13 }}>
          {t(r.warrantyEnd >= todayISO() ? "telephonie.repairs.warrantyUntil" : "telephonie.repairs.warrantyEnded", { date: formatDay(r.warrantyEnd) })}
        </div>
      )}
      {r.cancelReason && <div style={{ fontSize: 13 }}>{t("telephonie.repairs.cancelledBecause", { reason: r.cancelReason })}</div>}
      <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
        {formatDateTime(r.createdAt)} · {r.quote == null ? t("telephonie.repairs.noQuote") : t("telephonie.repairs.quoteShort", { amount: formatMoney(r.quote) })}
        {r.deposit > 0 ? ` · ${t("telephonie.repairs.depositShort", { amount: formatMoney(r.deposit) })}` : ""}
        {r.depositOutcome ? ` · ${t(`telephonie.repairs.outcome.${r.depositOutcome}`)}` : ""}
      </div>
    </>
  );

  const remind = (r: Repair) => {
    if (!user) return;
    void run(async () => {
      await openWhatsApp(
        r.customerPhone!,
        settings?.whatsappCountryCode,
        t("telephonie.repairs.whatsapp", { name: r.customerName, device: r.device, number: r.number, business: settings?.businessName ?? "" }),
      );
      // Sans indicatif réglé, aucun message n'a été préparé.
      if (settings?.whatsappCountryCode) await markRepairReminded(db, { repairId: r.id, userId: user.id }, permissions);
    });
  };
  const uncollected = list.open.filter((r) => isUncollected(r)).length;

  return (
    <main style={pageStyle}>
      <h1>{t("telephonie.repairs.title")}</h1>
      {uncollected > 0 && (
        <p style={{ color: "var(--color-warning)" }}>{t("telephonie.repairs.uncollectedTitle", { count: uncollected, days: UNCOLLECTED_REPAIR_DAYS })}</p>
      )}
      {relay && <p style={{ color: "var(--color-warning)" }}>{t("telephonie.common.masterOnly")}</p>}
      {!relay && panel?.kind !== "create" && (
        <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "create" })}>{t("telephonie.repairs.new")}</button>
      )}
      {panel?.kind === "create" && repairForm(null)}

      {list.open.length === 0 && <p>{t("telephonie.repairs.empty")}</p>}
      {list.open.map((r) => (
        <div key={r.id} style={cardStyle}>
          {summary(r)}
          <div style={rowStyle}>{ticketButtons(r)}</div>
          {!relay && (
            <div style={rowStyle}>
              {field(t("telephonie.repairs.state"), (
                <select
                  style={{ ...inputStyle, marginTop: 0 }}
                  value={r.status}
                  disabled={busy}
                  onChange={(e) => {
                    if (!user) return;
                    void run(() => setRepairStatus(db, { repairId: r.id, status: e.target.value as OpenRepairStatus, userId: user.id }, permissions));
                  }}
                >
                  {OPEN_REPAIR_STATUSES.map((s) => (
                    <option key={s} value={s} disabled={s !== "received" && r.quote == null}>{t(`telephonie.repairs.status.${s}`)}</option>
                  ))}
                </select>
              ))}
              <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "edit", repair: r })}>{t("telephonie.repairs.edit")}</button>
              <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "deposit", repair: r })}>{t("telephonie.repairs.addDeposit")}</button>
              <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "parts", repair: r })}>{t("telephonie.repairs.parts")}</button>
              {r.status === "ready" && r.customerPhone && (
                <button type="button" style={secondaryButtonStyle} disabled={busy} onClick={() => remind(r)}>{t("telephonie.repairs.remind")}</button>
              )}
              {r.status === "ready" && (
                <button type="button" style={primaryButtonStyle} onClick={() => open({ kind: "deliver", repair: r })}>{t("telephonie.repairs.deliver")}</button>
              )}
              <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "cancel", repair: r })}>{t("telephonie.repairs.cancel")}</button>
            </div>
          )}
          {/* Erreur d'un changement d'état, hors panneau. */}
          {!panel && errorLine}
          {actionPanel(r)}
        </div>
      ))}

      {list.closed.length > 0 && (
        <>
          <h2>{t("telephonie.repairs.closed")}</h2>
          {list.closed.map((r) => (
            <div key={r.id} style={cardStyle}>
              {summary(r)}
              {!relay && r.status === "delivered" && r.warrantyEnd && r.warrantyEnd >= todayISO() && (
                <div style={rowStyle}>
                  <button type="button" style={secondaryButtonStyle} onClick={() => open({ kind: "warranty", repair: r })}>{t("telephonie.repairs.warrantyReturn")}</button>
                </div>
              )}
              {actionPanel(r)}
            </div>
          ))}
        </>
      )}
    </main>
  );
}

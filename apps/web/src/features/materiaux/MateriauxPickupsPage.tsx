import {
  cancelPickup,
  getSettings,
  hasPermission,
  listPendingSales,
  listPickups,
  recordPickup,
  type PendingSale,
  type PickupRecord,
  type RecordPickupInput,
} from "@gestion-boutique/core";
import { buildPickupSlip, buildPickupSlipPdf, type PickupSlipData } from "@gestion-boutique/printer";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";
import { usePrinter } from "../printer/usePrinter";
import { useCashSession } from "../sales/useCashSession";

type DeliveryFee = { fee: number; method: NonNullable<RecordPickupInput["paymentMethod"]> };

const hint = { color: "var(--color-text-muted)", fontSize: 13 } as const;

// Reste à livrer par client : ce qui a été acheté et pas encore enlevé, et les passages.
export function MateriauxPickupsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const printer = usePrinter();
  const { session } = useCashSession(currentStoreId);
  const [sales, setSales] = useState<PendingSale[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [customerId, setCustomerId] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastSlip, setLastSlip] = useState<PickupSlipData | null>(null);
  const [feeSaleId, setFeeSaleId] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [rows, s] = await Promise.all([listPendingSales(db, { storeId: currentStoreId, includeDone: showDone }), getSettings(db)]);
    setSales(rows);
    setSettings(s);
  }, [db, currentStoreId, showDone]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const perms = user?.permissions ?? {};
  const canCancel = hasPermission(perms, "approve_actions");
  const customers = [...new Map(sales.map((s) => [s.customerId, s.customerName]))].sort((a, b) => a[1].localeCompare(b[1]));
  const shown = customerId ? sales.filter((s) => s.customerId === Number(customerId)) : sales;

  const totals = new Map<string, number>();
  for (const sale of shown) for (const l of sale.lines) if (l.remaining > 0) totals.set(l.label, (totals.get(l.label) ?? 0) + l.remaining);

  const run = async (action: () => Promise<void>) => {
    setError(null);
    setNotice(null);
    try {
      await action();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const slipFor = (sale: PendingSale, taken: { holdId: number; quantity: number }[], takerName: string, vehicle: string, deliveryFee = 0): PickupSlipData => {
    const takenBy = new Map(taken.map((l) => [l.holdId, l.quantity]));
    return {
      businessName: settings?.businessName ?? undefined,
      businessAddress: settings?.address ?? undefined,
      businessPhone: settings?.phone ?? undefined,
      columns: settings?.receiptColumns,
      saleNumber: sale.saleNumber,
      date: new Date().toLocaleString("fr-FR"),
      customerName: sale.customerName,
      takerName: takerName.trim() || undefined,
      vehicle: vehicle.trim() || undefined,
      deliveryFee: deliveryFee || undefined,
      taken: sale.lines.filter((l) => takenBy.has(l.holdId)).map((l) => ({ name: l.label, quantity: takenBy.get(l.holdId)! })),
      remaining: sale.lines
        .map((l) => ({ name: l.label, quantity: Math.round((l.remaining - (takenBy.get(l.holdId) ?? 0)) * 1e6) / 1e6 }))
        .filter((l) => l.quantity > 0),
    };
  };

  // Bon perdu ou mal imprimé : mêmes quantités emportées, mais le reste est celui d'aujourd'hui (d'où « duplicata »).
  const duplicateFor = (sale: PendingSale, pickup: PickupRecord): PickupSlipData => ({
    ...slipFor(sale, [], pickup.takerName ?? "", pickup.vehicle ?? "", pickup.deliveryFee),
    date: formatDateTime(pickup.date),
    duplicateOn: new Date().toLocaleString("fr-FR"),
    taken: pickup.lines.map((l) => ({ name: l.label, quantity: l.quantity })),
  });

  const printSlip = (slip: PickupSlipData) => void printer.print(buildPickupSlip(slip)).catch((err) => setError(String(err.message ?? err)));
  const savePdf = (slip: PickupSlipData) => void saveGeneratedFile(buildPickupSlipPdf(slip), `enlevement-${slip.saleNumber}.pdf`);
  const slipButtons = (slip: () => PickupSlipData) => (
    <>
      {printer.connected && (
        <button type="button" style={secondaryButtonStyle} onClick={() => printSlip(slip())}>
          {t("materiaux.printSlip")}
        </button>
      )}
      <button type="button" style={secondaryButtonStyle} onClick={() => savePdf(slip())}>
        {t("materiaux.pdfSlip")}
      </button>
    </>
  );

  return (
    <main style={pageStyle}>
      <h1>{t("materiaux.title")}</h1>
      <p style={hint}>{t("materiaux.intro")}</p>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
        <label>
          {t("materiaux.onlyCustomer")}{" "}
          <select style={inputStyle} value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">{t("materiaux.allCustomers")}</option>
            {customers.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label style={{ display: "flex", gap: 8 }}>
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
          {t("materiaux.showDone")}
        </label>
      </div>
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
      {notice && (
        <div style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", alignItems: "center" }} role="status">
          <span>{notice}</span>
          {lastSlip && slipButtons(() => lastSlip)}
          {feeSaleId !== null && <SaleReceiptButtons saleId={feeSaleId} />}
        </div>
      )}

      {totals.size > 0 && (
        <div style={cardStyle}>
          <strong>{t("materiaux.totalsTitle")}</strong>
          {[...totals].map(([label, quantity]) => (
            <div key={label} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span>{label}</span>
              <strong>{Math.round(quantity * 1e6) / 1e6}</strong>
            </div>
          ))}
        </div>
      )}

      {shown.length === 0 && <p style={hint}>{t("materiaux.empty")}</p>}
      {shown.map((sale) => (
        <SaleCard
          key={sale.saleId}
          sale={sale}
          canCancel={canCancel}
          loadPickups={() => listPickups(db, sale.saleId)}
          reprintButtons={(pickup) => slipButtons(() => duplicateFor(sale, pickup))}
          cashOpen={!!session}
          onRecord={async (lines, taker, vehicle, note, delivery) => {
            let done = false;
            await run(async () => {
              if (!user) return;
              setFeeSaleId(null);
              const pickupId = await recordPickup(
                db,
                { saleId: sale.saleId, lines, takerName: taker, vehicle, note, deliveryFee: delivery.fee, paymentMethod: delivery.method, userId: user.id },
                user.permissions,
              );
              done = true;
              setFeeSaleId((await listPickups(db, sale.saleId)).find((p) => p.id === pickupId)?.deliverySaleId ?? null);
              setLastSlip(slipFor(sale, lines, taker, vehicle, delivery.fee));
              setNotice(t("materiaux.recorded"));
            });
            return done;
          }}
          onCancel={(pickupId, reason) =>
            run(async () => {
              if (!user) return;
              await cancelPickup(db, { pickupId, reason, userId: user.id }, user.permissions);
              setLastSlip(null);
              setFeeSaleId(null);
            })
          }
        />
      ))}
    </main>
  );
}

function SaleCard({
  sale,
  canCancel,
  loadPickups,
  reprintButtons,
  cashOpen,
  onRecord,
  onCancel,
}: {
  sale: PendingSale;
  canCancel: boolean;
  loadPickups: () => Promise<PickupRecord[]>;
  reprintButtons: (pickup: PickupRecord) => ReactNode;
  cashOpen: boolean;
  onRecord: (lines: { holdId: number; quantity: number }[], taker: string, vehicle: string, note: string, delivery: DeliveryFee) => Promise<boolean>;
  onCancel: (pickupId: number, reason: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [quantities, setQuantities] = useState<Record<number, string>>({});
  const [taker, setTaker] = useState("");
  const [vehicle, setVehicle] = useState("");
  const [note, setNote] = useState("");
  const [history, setHistory] = useState<PickupRecord[] | null>(null);
  const [cancelling, setCancelling] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [fee, setFee] = useState("");
  const [method, setMethod] = useState<DeliveryFee["method"]>("cash");
  const feeAmount = Number(fee) || 0;
  // Des frais en espèces sans caisse ouverte ne seraient comptés dans aucun tiroir.
  const needsSession = feeAmount > 0 && method === "cash" && !cashOpen;

  const picked = sale.lines.map((l) => ({ holdId: l.holdId, quantity: Number(quantities[l.holdId] ?? 0) || 0 })).filter((l) => l.quantity !== 0);

  const submit = async () => {
    setBusy(true);
    const done = await onRecord(picked, taker, vehicle, note, { fee: feeAmount, method });
    setBusy(false);
    // Refusé (caisse, quantité…) : la saisie reste à l'écran.
    if (!done) return;
    setQuantities({});
    setNote("");
    setFee("");
    setHistory(null);
  };

  return (
    <section style={cardStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <strong>
          {sale.customerName}
          {sale.customerPhone ? ` · ${sale.customerPhone}` : ""}
        </strong>
        <span style={hint}>{t("materiaux.sale", { number: sale.saleNumber, date: formatDateTime(sale.date) })}</span>
      </div>
      {sale.due > 0 && <strong style={{ color: "var(--color-danger)" }}>{t("materiaux.due", { amount: formatMoney(sale.due) })}</strong>}
      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("materiaux.product")}</th>
              <th style={thStyle}>{t("materiaux.sold")}</th>
              <th style={thStyle}>{t("materiaux.picked")}</th>
              <th style={thStyle}>{t("materiaux.remaining")}</th>
              {sale.remaining > 0 && <th style={thStyle}>{t("materiaux.now")}</th>}
            </tr>
          </thead>
          <tbody>
            {sale.lines.map((l) => (
              <tr key={l.holdId}>
                <td style={tdStyle}>{l.label}</td>
                <td style={tdStyle}>{l.sold}</td>
                <td style={tdStyle}>{l.collected}</td>
                <td style={tdStyle}>
                  <strong>{l.remaining}</strong>
                </td>
                {sale.remaining > 0 && (
                  <td style={tdStyle}>
                    <input
                      style={{ ...inputStyle, width: 100 }}
                      type="number"
                      min={0}
                      max={l.remaining}
                      step="any"
                      disabled={l.remaining <= 0}
                      aria-label={`${t("materiaux.now")} ${l.label}`}
                      value={quantities[l.holdId] ?? ""}
                      onChange={(e) => setQuantities({ ...quantities, [l.holdId]: e.target.value })}
                    />
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {sale.remaining > 0 ? (
        <>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input style={inputStyle} placeholder={t("materiaux.taker")} aria-label={t("materiaux.taker")} value={taker} onChange={(e) => setTaker(e.target.value)} />
            <input style={inputStyle} placeholder={t("materiaux.vehicle")} aria-label={t("materiaux.vehicle")} value={vehicle} onChange={(e) => setVehicle(e.target.value)} />
            <input style={inputStyle} placeholder={t("materiaux.note")} aria-label={t("materiaux.note")} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>
              {t("materiaux.delivery.fee")}
              <input style={{ ...inputStyle, marginTop: 0 }} type="number" min={0} step="any" value={fee} onChange={(e) => setFee(e.target.value)} />
            </label>
            {feeAmount > 0 && (
              <label style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 13 }}>
                {t("materiaux.delivery.method")}
                <select style={{ ...inputStyle, marginTop: 0 }} value={method} onChange={(e) => setMethod(e.target.value as DeliveryFee["method"])}>
                  {(["cash", "card", "mobile_money"] as const).map((m) => (
                    <option key={m} value={m}>
                      {t(`sales.paymentMethods.${m}`)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {feeAmount > 0 && <span style={hint}>{t(needsSession ? "materiaux.delivery.needSession" : "materiaux.delivery.hint")}</span>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" style={primaryButtonStyle} disabled={busy || picked.length === 0 || needsSession} onClick={() => void submit()}>
              {t("materiaux.record")}
            </button>
            <button
              type="button"
              style={secondaryButtonStyle}
              onClick={() => setQuantities(Object.fromEntries(sale.lines.filter((l) => l.remaining > 0).map((l) => [l.holdId, String(l.remaining)])))}
            >
              {t("materiaux.takeAll")}
            </button>
          </div>
        </>
      ) : (
        <span style={hint}>{t("materiaux.done")}</span>
      )}
      <button type="button" style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }} onClick={() => (history ? setHistory(null) : void loadPickups().then(setHistory))}>
        {history ? t("materiaux.hideHistory") : t("materiaux.history")}
      </button>
      {history?.map((p) => (
        <div key={p.id} style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8, display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={p.cancelled ? { textDecoration: "line-through" } : undefined}>
            {[formatDateTime(p.date), p.takerName, p.vehicle, p.note, p.deliveryFee ? t("materiaux.delivery.line", { amount: formatMoney(p.deliveryFee) }) : null].filter(Boolean).join(" · ")} — {p.lines.map((l) => `${l.label} × ${l.quantity}`).join(", ")}
          </span>
          {p.cancelled && <span style={hint}>{t("materiaux.cancelled", { reason: p.cancelReason })}</span>}
          {!p.cancelled && <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>{reprintButtons(p)}</div>}
          {!p.cancelled && canCancel && cancelling !== p.id && (
            <button
              type="button"
              style={{ ...secondaryButtonStyle, alignSelf: "flex-start" }}
              onClick={() => {
                setCancelling(p.id);
                setReason("");
              }}
            >
              {t("materiaux.cancelPickup")}
            </button>
          )}
          {cancelling === p.id && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input style={inputStyle} placeholder={t("materiaux.cancelReason")} aria-label={t("materiaux.cancelReason")} value={reason} onChange={(e) => setReason(e.target.value)} />
              <button
                type="button"
                style={primaryButtonStyle}
                disabled={!reason.trim()}
                onClick={() => {
                  void onCancel(p.id, reason).then(() => {
                    setCancelling(null);
                    setHistory(null);
                  });
                }}
              >
                {t("materiaux.confirmCancel")}
              </button>
              <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling(null)}>
                {t("materiaux.back")}
              </button>
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

import {
  cancelInsurancePayment,
  isRelayDevice,
  listClaims,
  listInsurableProducts,
  listInsurancePayments,
  listInsurers,
  markClaimsInvoiced,
  recordInsurancePayment,
  rejectClaim,
  saveInsurer,
  setProductInsurable,
  todayISO,
  utcToLocalDay,
  type ClaimView,
  type InsurancePaymentMethod,
  type RejectionMode,
} from "@gestion-boutique/core";
import { formatAmount } from "@gestion-boutique/i18n";
import { buildAccountantWorkbook, buildInsuranceStatementPdf } from "@gestion-boutique/reports";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { saveGeneratedFile } from "../../lib/saveFile";
import { formatDateTime } from "../../lib/dateTime";
import { useAuth } from "../auth/useAuth";

type Tab = "claims" | "payments" | "insurers" | "products";
type Insurer = Awaited<ReturnType<typeof listInsurers>>[number];
type Payment = Awaited<ReturnType<typeof listInsurancePayments>>[number];
type InsurableProduct = Awaited<ReturnType<typeof listInsurableProducts>>[number];

const METHODS: InsurancePaymentMethod[] = ["bank_transfer", "cash", "mobile_money", "card"];
const STATUS_BADGE = { toInvoice: "warning", invoiced: "info", partial: "warning", settled: "ok", rejected: "danger", overpaid: "danger" } as const;
const EMPTY_INSURER = { id: undefined as number | undefined, name: "", contact: "", rate: "", isActive: true };

const rowStyle = { display: "flex", flexWrap: "wrap", gap: 12, alignItems: "end" } as const;

export function InsurancePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const relay = isRelayDevice();
  const [tab, setTab] = useState<Tab>("claims");
  const [error, setError] = useState<string | null>(null);
  const [insurers, setInsurers] = useState<Insurer[]>([]);
  const [claims, setClaims] = useState<ClaimView[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [products, setProducts] = useState<InsurableProduct[]>([]);

  const [insurerFilter, setInsurerFilter] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState(() => todayISO());
  const [openOnly, setOpenOnly] = useState(true);
  const [selected, setSelected] = useState<number[]>([]);
  const [payment, setPayment] = useState<{ amount: string; method: InsurancePaymentMethod; date: string; note: string } | null>(null);
  const [rejection, setRejection] = useState<{ claim: ClaimView; amount: string; mode: RejectionMode; reason: string } | null>(null);
  const [cancelling, setCancelling] = useState<{ payment: Payment; reason: string } | null>(null);
  const [insurerForm, setInsurerForm] = useState<typeof EMPTY_INSURER | null>(null);
  const [productSearch, setProductSearch] = useState("");

  const permissions = user?.permissions ?? {};

  const refresh = useCallback(async () => {
    if (!user) return;
    try {
      const insurerId = insurerFilter ? Number(insurerFilter) : undefined;
      const [insurerRows, claimRows, paymentRows, productRows] = await Promise.all([
        listInsurers(db),
        listClaims(db, { insurerId, from: from || undefined, to: to || undefined, openOnly, storeId: currentStoreId ?? undefined }, user.permissions),
        listInsurancePayments(db, { insurerId, storeId: currentStoreId ?? undefined }, user.permissions),
        listInsurableProducts(db),
      ]);
      setInsurers(insurerRows);
      setClaims(claimRows);
      setPayments(paymentRows);
      setProducts(productRows);
      setSelected((ids) => ids.filter((id) => claimRows.some((c) => c.id === id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("pharmacy.insurance.failed"));
    }
  }, [db, user, insurerFilter, from, to, openOnly, currentStoreId, t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (action: () => Promise<unknown>, done?: () => void) => {
    setError(null);
    try {
      await action();
      done?.();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("pharmacy.insurance.failed"));
    }
  };

  // Le bordereau et le règlement portent sur les créances cochées, ou sur toute la liste affichée.
  const picked = selected.length > 0 ? claims.filter((c) => selected.includes(c.id)) : claims;
  const pickedDue = picked.reduce((sum, c) => sum + c.outstanding, 0);
  const insurerName = insurers.find((i) => String(i.id) === insurerFilter)?.name ?? "";

  const statementRows = () =>
    picked.map((c) => ({
      date: utcToLocalDay(c.createdAt),
      sale: c.saleNumber,
      patient: c.patientName,
      member: c.memberNumber,
      rate: c.rate,
      share: c.amount,
      due: c.outstanding,
    }));

  const exportPdf = async () => {
    const blob = buildInsuranceStatementPdf({ insurerName, date: todayISO(), rows: statementRows(), total: pickedDue });
    await saveGeneratedFile(blob, `bordereau-${todayISO()}.pdf`);
  };

  const exportExcel = async () => {
    const column = (key: string) => t(`pharmacy.insurance.columns.${key}`);
    const blob = buildAccountantWorkbook([
      {
        name: t("pharmacy.insurance.statement"),
        rows: statementRows().map((r) => Object.fromEntries(Object.entries(r).map(([key, value]) => [column(key), value]))),
      },
    ]);
    await saveGeneratedFile(blob, `bordereau-${todayISO()}.xlsx`);
  };

  const tabButton = (key: Tab) => (
    <button
      key={key}
      type="button"
      aria-pressed={tab === key}
      onClick={() => {
        setTab(key);
        setError(null);
      }}
      style={{ ...secondaryButtonStyle, fontWeight: tab === key ? 700 : 400, borderColor: tab === key ? "var(--color-text)" : "var(--color-border)" }}
    >
      {t(`pharmacy.insurance.tabs.${key}`)}
    </button>
  );

  const insurerSelect = (
    <label>
      {t("pharmacy.insurance.columns.insurer")}
      <select
        style={inputStyle}
        value={insurerFilter}
        onChange={(e) => {
          setInsurerFilter(e.target.value);
          setSelected([]);
          setPayment(null);
        }}
      >
        <option value="">{t("pharmacy.insurance.allInsurers")}</option>
        {insurers.map((i) => (
          <option key={i.id} value={i.id}>
            {i.name}
          </option>
        ))}
      </select>
    </label>
  );

  const shownProducts = products.filter((p) => p.name.toLowerCase().includes(productSearch.trim().toLowerCase()));

  return (
    <div style={pageStyle}>
      <h2>{t("pharmacy.insurance.title")}</h2>
      {relay && <p style={{ color: "var(--color-warning)" }}>{t("pharmacy.insurance.masterOnly")}</p>}
      <div style={rowStyle}>{(["claims", "payments", "insurers", "products"] as const).map(tabButton)}</div>
      {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}

      {tab === "claims" && (
        <>
          <div style={{ ...cardStyle, ...rowStyle, flexDirection: "row" }}>
            {insurerSelect}
            <label>
              {t("pharmacy.register.from")}
              <input type="date" style={inputStyle} value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label>
              {t("pharmacy.register.to")}
              <input type="date" style={inputStyle} value={to} onChange={(e) => setTo(e.target.value)} />
            </label>
            <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={openOnly} onChange={(e) => setOpenOnly(e.target.checked)} />
              {t("pharmacy.insurance.openOnly")}
            </label>
          </div>

          <div style={{ ...rowStyle, marginTop: 16 }}>
            <strong>{t("pharmacy.insurance.selectedDue", { count: picked.length, amount: formatAmount(pickedDue) })}</strong>
            {/* Un bordereau s'adresse à un seul organisme. */}
            <button type="button" style={secondaryButtonStyle} disabled={!insurerFilter || picked.length === 0} onClick={() => void run(exportPdf)}>
              {t("pharmacy.insurance.exportPdf")}
            </button>
            <button type="button" style={secondaryButtonStyle} disabled={!insurerFilter || picked.length === 0} onClick={() => void run(exportExcel)}>
              {t("pharmacy.insurance.exportExcel")}
            </button>
            <button
              type="button"
              style={secondaryButtonStyle}
              disabled={relay || picked.every((c) => c.invoicedAt)}
              onClick={() => void run(() => markClaimsInvoiced(db, picked.map((c) => c.id), user!.id, permissions))}
            >
              {t("pharmacy.insurance.markInvoiced")}
            </button>
            <button
              type="button"
              style={secondaryButtonStyle}
              disabled={relay || !insurerFilter || picked.length === 0}
              onClick={() => {
                setRejection(null);
                setPayment({ amount: String(Math.max(0, Math.round(pickedDue * 100) / 100)), method: "bank_transfer", date: todayISO(), note: "" });
              }}
            >
              {t("pharmacy.insurance.recordPayment")}
            </button>
          </div>
          {!insurerFilter && <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("pharmacy.insurance.pickInsurer")}</p>}

          {payment && (
            <form
              style={cardStyle}
              onSubmit={(e) => {
                e.preventDefault();
                void run(
                  () =>
                    recordInsurancePayment(
                      db,
                      {
                        insurerId: Number(insurerFilter),
                        amount: Number(payment.amount),
                        method: payment.method,
                        date: payment.date,
                        note: payment.note,
                        claimIds: selected.length > 0 ? selected : undefined,
                        userId: user!.id,
                        storeId: currentStoreId!,
                      },
                      permissions,
                    ),
                  () => {
                    setPayment(null);
                    setSelected([]);
                  },
                );
              }}
            >
              <strong>{t("pharmacy.insurance.paymentFrom", { insurer: insurerName })}</strong>
              <div style={rowStyle}>
                <label>
                  {t("pharmacy.insurance.amountReceived")}
                  <input style={inputStyle} type="number" step="any" value={payment.amount} onChange={(e) => setPayment({ ...payment, amount: e.target.value })} />
                </label>
                <label>
                  {t("pharmacy.insurance.method")}
                  <select
                    style={inputStyle}
                    value={payment.method}
                    onChange={(e) => {
                      const method = e.target.value as InsurancePaymentMethod;
                      // Des espèces sont reçues le jour même.
                      setPayment({ ...payment, method, date: method === "cash" ? todayISO() : payment.date });
                    }}
                  >
                    {METHODS.map((m) => (
                      <option key={m} value={m}>
                        {t(`pharmacy.insurance.methods.${m}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t("pharmacy.insurance.columns.date")}
                  <input
                    style={inputStyle}
                    type="date"
                    max={todayISO()}
                    disabled={payment.method === "cash"}
                    value={payment.date}
                    onChange={(e) => setPayment({ ...payment, date: e.target.value })}
                  />
                </label>
                <label style={{ flex: 1, minWidth: 180 }}>
                  {t("pharmacy.insurance.note")}
                  <input style={inputStyle} value={payment.note} onChange={(e) => setPayment({ ...payment, note: e.target.value })} />
                </label>
              </div>
              <div style={rowStyle}>
                <button type="submit" style={primaryButtonStyle}>
                  {t("pharmacy.insurance.save")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setPayment(null)}>
                  {t("pharmacy.insurance.cancel")}
                </button>
              </div>
            </form>
          )}

          {rejection && (
            <form
              style={cardStyle}
              onSubmit={(e) => {
                e.preventDefault();
                void run(
                  () =>
                    rejectClaim(
                      db,
                      { claimId: rejection.claim.id, amount: Number(rejection.amount), mode: rejection.mode, reason: rejection.reason, userId: user!.id },
                      permissions,
                    ),
                  () => setRejection(null),
                );
              }}
            >
              <strong>{t("pharmacy.insurance.rejectTitle", { sale: rejection.claim.saleNumber, patient: rejection.claim.patientName })}</strong>
              <div style={rowStyle}>
                <label>
                  {t("pharmacy.insurance.rejectedAmount")}
                  <input style={inputStyle} type="number" step="any" value={rejection.amount} onChange={(e) => setRejection({ ...rejection, amount: e.target.value })} />
                </label>
                <label>
                  {t("pharmacy.insurance.bearer")}
                  <select style={inputStyle} value={rejection.mode} onChange={(e) => setRejection({ ...rejection, mode: e.target.value as RejectionMode })}>
                    <option value="patient">{t("pharmacy.insurance.bearerPatient")}</option>
                    <option value="loss">{t("pharmacy.insurance.bearerLoss")}</option>
                  </select>
                </label>
                <label style={{ flex: 1, minWidth: 200 }}>
                  {t("pharmacy.insurance.reason")}
                  <input style={inputStyle} value={rejection.reason} onChange={(e) => setRejection({ ...rejection, reason: e.target.value })} />
                </label>
              </div>
              <div style={rowStyle}>
                <button type="submit" style={primaryButtonStyle}>
                  {t("pharmacy.insurance.confirmRejection")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setRejection(null)}>
                  {t("pharmacy.insurance.cancel")}
                </button>
              </div>
            </form>
          )}

          {claims.length === 0 ? (
            <p style={{ color: "var(--color-text-muted)" }}>{t("pharmacy.insurance.noClaims")}</p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle} />
                    {(["sale", "insurer", "patient", "share", "paid", "rejected", "due"] as const).map((key) => (
                      <th key={key} style={thStyle}>{t(`pharmacy.insurance.columns.${key}`)}</th>
                    ))}
                    <th style={thStyle} />
                  </tr>
                </thead>
                <tbody>
                  {claims.map((c) => (
                    <tr key={c.id}>
                      <td style={tdStyle}>
                        <input
                          type="checkbox"
                          aria-label={t("pharmacy.insurance.select", { sale: c.saleNumber })}
                          checked={selected.includes(c.id)}
                          onChange={(e) => {
                            setPayment(null);
                            setSelected(e.target.checked ? [...selected, c.id] : selected.filter((id) => id !== c.id));
                          }}
                        />
                      </td>
                      <td style={tdStyle}>
                        {c.saleNumber}
                        <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{formatDateTime(c.createdAt)}</div>
                        <span style={badgeStyle(STATUS_BADGE[c.status])}>{t(`pharmacy.insurance.status.${c.status}`)}</span>
                      </td>
                      <td style={tdStyle}>{c.insurerName}</td>
                      <td style={tdStyle}>
                        {c.patientName}
                        <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{c.memberNumber}</div>
                      </td>
                      <td style={tdStyle}>
                        {formatAmount(c.amount)}
                        <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{c.rate} %</div>
                      </td>
                      <td style={tdStyle}>{formatAmount(c.paid)}</td>
                      <td style={tdStyle}>{formatAmount(c.rejected)}</td>
                      <td style={tdStyle}>
                        <strong>{formatAmount(c.outstanding)}</strong>
                      </td>
                      <td style={tdStyle}>
                        {c.outstanding > 0.005 && !relay && (
                          <button
                            type="button"
                            style={secondaryButtonStyle}
                            onClick={() => {
                              setPayment(null);
                              setRejection({ claim: c, amount: String(c.outstanding), mode: "patient", reason: "" });
                            }}
                          >
                            {t("pharmacy.insurance.reject")}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {tab === "payments" && (
        <>
          <div style={{ ...cardStyle, ...rowStyle, flexDirection: "row" }}>{insurerSelect}</div>
          {cancelling && (
            <form
              style={cardStyle}
              onSubmit={(e) => {
                e.preventDefault();
                void run(
                  () => cancelInsurancePayment(db, { paymentId: cancelling.payment.id, reason: cancelling.reason, userId: user!.id }, permissions),
                  () => setCancelling(null),
                );
              }}
            >
              <strong>{t("pharmacy.insurance.cancelPaymentTitle", { insurer: cancelling.payment.insurerName, amount: formatAmount(cancelling.payment.amount) })}</strong>
              <label>
                {t("pharmacy.insurance.reason")}
                <input style={inputStyle} value={cancelling.reason} onChange={(e) => setCancelling({ ...cancelling, reason: e.target.value })} />
              </label>
              <div style={rowStyle}>
                <button type="submit" style={primaryButtonStyle}>
                  {t("pharmacy.insurance.confirmCancelPayment")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling(null)}>
                  {t("pharmacy.insurance.close")}
                </button>
              </div>
            </form>
          )}
          {payments.length === 0 ? (
            <p style={{ color: "var(--color-text-muted)" }}>{t("pharmacy.insurance.noPayments")}</p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>{t("pharmacy.insurance.columns.date")}</th>
                    <th style={thStyle}>{t("pharmacy.insurance.columns.insurer")}</th>
                    <th style={thStyle}>{t("pharmacy.insurance.method")}</th>
                    <th style={thStyle}>{t("pharmacy.insurance.amountReceived")}</th>
                    <th style={thStyle} />
                  </tr>
                </thead>
                <tbody>
                  {payments.map((p) => (
                    <tr key={p.id}>
                      <td style={tdStyle}>{formatDateTime(p.paidAt)}</td>
                      <td style={tdStyle}>
                        {p.insurerName}
                        {p.note && <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{p.note}</div>}
                      </td>
                      <td style={tdStyle}>{t(`pharmacy.insurance.methods.${p.method}`)}</td>
                      <td style={{ ...tdStyle, textDecoration: p.cancelledAt ? "line-through" : undefined }}>{formatAmount(p.amount)}</td>
                      <td style={tdStyle}>
                        {p.cancelledAt ? (
                          <span style={{ color: "var(--color-danger)", fontSize: 13 }}>{t("pharmacy.insurance.cancelled", { reason: p.cancelReason })}</span>
                        ) : (
                          !relay && (
                            <button type="button" style={secondaryButtonStyle} onClick={() => setCancelling({ payment: p, reason: "" })}>
                              {t("pharmacy.insurance.cancelPayment")}
                            </button>
                          )
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {tab === "insurers" && (
        <>
          {!insurerForm && !relay && (
            <button type="button" style={{ ...primaryButtonStyle, marginTop: 16 }} onClick={() => setInsurerForm(EMPTY_INSURER)}>
              {t("pharmacy.insurance.newInsurer")}
            </button>
          )}
          {insurerForm && (
            <form
              style={cardStyle}
              onSubmit={(e) => {
                e.preventDefault();
                void run(
                  () =>
                    saveInsurer(
                      db,
                      { id: insurerForm.id, name: insurerForm.name, contact: insurerForm.contact, coverageRate: Number(insurerForm.rate), isActive: insurerForm.isActive },
                      permissions,
                    ),
                  () => setInsurerForm(null),
                );
              }}
            >
              <div style={rowStyle}>
                <label style={{ flex: 1, minWidth: 200 }}>
                  {t("pharmacy.insurance.insurerName")}
                  <input style={inputStyle} value={insurerForm.name} onChange={(e) => setInsurerForm({ ...insurerForm, name: e.target.value })} />
                </label>
                <label>
                  {t("pharmacy.insurance.sale.rate")}
                  <input style={inputStyle} type="number" step="any" value={insurerForm.rate} onChange={(e) => setInsurerForm({ ...insurerForm, rate: e.target.value })} />
                </label>
                <label style={{ flex: 1, minWidth: 200 }}>
                  {t("pharmacy.insurance.contact")}
                  <input style={inputStyle} value={insurerForm.contact} onChange={(e) => setInsurerForm({ ...insurerForm, contact: e.target.value })} />
                </label>
                <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input type="checkbox" checked={insurerForm.isActive} onChange={(e) => setInsurerForm({ ...insurerForm, isActive: e.target.checked })} />
                  {t("pharmacy.insurance.active")}
                </label>
              </div>
              <div style={rowStyle}>
                <button type="submit" style={primaryButtonStyle}>
                  {t("pharmacy.insurance.save")}
                </button>
                <button type="button" style={secondaryButtonStyle} onClick={() => setInsurerForm(null)}>
                  {t("pharmacy.insurance.cancel")}
                </button>
              </div>
            </form>
          )}
          {insurers.length === 0 ? (
            <p style={{ color: "var(--color-text-muted)" }}>{t("pharmacy.insurance.noInsurers")}</p>
          ) : (
            <table style={tableStyle}>
              <tbody>
                {insurers.map((i) => (
                  <tr key={i.id}>
                    <td style={tdStyle}>
                      {i.name}
                      {i.contact && <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{i.contact}</div>}
                    </td>
                    <td style={tdStyle}>{i.coverageRate} %</td>
                    <td style={tdStyle}>{!i.isActive && <span style={badgeStyle("info")}>{t("pharmacy.insurance.inactive")}</span>}</td>
                    <td style={tdStyle}>
                      {!relay && (
                        <button
                          type="button"
                          style={secondaryButtonStyle}
                          onClick={() => setInsurerForm({ id: i.id, name: i.name, contact: i.contact ?? "", rate: String(i.coverageRate), isActive: i.isActive })}
                        >
                          {t("pharmacy.insurance.edit")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {tab === "products" && (
        <div style={cardStyle}>
          <p style={{ margin: 0, color: "var(--color-text-muted)" }}>{t("pharmacy.insurance.productsHint")}</p>
          <input style={inputStyle} aria-label={t("pharmacy.register.search")} placeholder={t("pharmacy.register.search")} value={productSearch} onChange={(e) => setProductSearch(e.target.value)} />
          {shownProducts.slice(0, 100).map((p) => (
            <label key={p.productId} style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input
                type="checkbox"
                disabled={relay}
                checked={p.insurable}
                onChange={(e) => void run(() => setProductInsurable(db, p.productId, e.target.checked, permissions))}
              />
              {p.name}
            </label>
          ))}
          {shownProducts.length > 100 && <p style={{ margin: 0, color: "var(--color-text-muted)", fontSize: 13 }}>{t("pharmacy.insurance.refineSearch")}</p>}
        </div>
      )}
    </div>
  );
}

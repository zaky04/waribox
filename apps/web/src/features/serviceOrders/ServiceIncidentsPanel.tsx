import {
  COMPENSATION_METHODS,
  findServiceOrderByCode,
  isRelayDevice,
  listServiceIncidents,
  listServiceOrderItems,
  listServiceOrders,
  reportServiceIncident,
  todayISO,
  type ServiceIncidentKind,
  type ServiceIncidentRow,
  type ServiceOrderPaymentMethod,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatAmount } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

type PieceOption = Awaited<ReturnType<typeof listServiceOrderItems>>[number];

// Panneau des pièces perdues ou abîmées : liste des incidents et déclaration d'une nouvelle pièce, avec un
// dédommagement facultatif versé au client (une sortie d'argent, jamais une vente). Fermer ramène à la page.
export function ServiceIncidentsPanel({ onClose }: { onClose: () => void }) {
  const db = useDatabase();
  const { t } = useTranslation();
  const { user, currentStoreId } = useAuth();
  const relay = isRelayDevice();

  const [rows, setRows] = useState<ServiceIncidentRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [code, setCode] = useState("");
  const [lookupMessage, setLookupMessage] = useState<string | null>(null);
  const [orderNumber, setOrderNumber] = useState<string | null>(null);
  const [pieces, setPieces] = useState<PieceOption[]>([]);

  const [itemId, setItemId] = useState<number | "">("");
  const [kind, setKind] = useState<ServiceIncidentKind>("lost");
  const [description, setDescription] = useState("");
  const [incidentDate, setIncidentDate] = useState(todayISO());
  const [compensation, setCompensation] = useState("");
  const [method, setMethod] = useState<ServiceOrderPaymentMethod>("cash");
  const [formError, setFormError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const reload = useCallback(async () => {
    try {
      setRows(await listServiceIncidents(db, { storeId: currentStoreId ?? undefined }));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : t("serviceOrders.incidents.loadError"));
    }
  }, [db, currentStoreId, t]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const lookup = async () => {
    setLookupMessage(null);
    setSaved(false);
    const found = await findServiceOrderByCode(db, code);
    if (!found) {
      setOrderNumber(null);
      setPieces([]);
      setItemId("");
      setLookupMessage(t("serviceOrders.incidents.notFound"));
      return;
    }
    const items = await listServiceOrderItems(db, found.orderId);
    const open = items.filter((i) => i.status !== "picked_up");
    const order = (await listServiceOrders(db)).find((o) => o.id === found.orderId);
    setOrderNumber(order?.number ?? null);
    setPieces(open);
    // Code de pièce : on la présélectionne. Numéro de ticket : à l'utilisateur de choisir.
    setItemId(found.itemId ?? "");
    if (open.length === 0) setLookupMessage(t("serviceOrders.incidents.noItems"));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setSaved(false);
    if (!user || itemId === "") return;
    const amount = compensation.trim() === "" ? 0 : Number(compensation.replace(",", "."));
    try {
      await reportServiceIncident(
        db,
        {
          itemId,
          kind,
          description,
          incidentDate,
          compensation: amount,
          compensationMethod: method,
          userId: user.id,
        },
        user.permissions,
      );
      setDescription("");
      setCompensation("");
      setItemId("");
      setSaved(true);
      await reload();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const canDeclare = !relay && user != null;

  return (
    <div
      style={{ position: "fixed", inset: 0, background: "rgba(0, 0, 0, 0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("serviceOrders.incidents.title")}
        style={{ ...cardStyle, width: "min(760px, 100%)", maxHeight: "90vh", overflowY: "auto", marginTop: 0 }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 style={{ margin: 0 }}>{t("serviceOrders.incidents.title")}</h2>

        {canDeclare && (
          <form onSubmit={submit} style={{ display: "grid", gap: 10, marginTop: 12 }}>
            <strong>{t("serviceOrders.incidents.newIncident")}</strong>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <input
                aria-label={t("serviceOrders.incidents.searchLabel")}
                placeholder={t("serviceOrders.incidents.searchLabel")}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                style={{ ...inputStyle, flex: 1, minWidth: 200 }}
              />
              <button type="button" onClick={() => void lookup()} style={secondaryButtonStyle} disabled={!code.trim()}>
                {t("serviceOrders.incidents.search")}
              </button>
            </div>
            {lookupMessage && <div style={{ color: "var(--color-text-muted)" }}>{lookupMessage}</div>}
            {orderNumber && <div>{orderNumber}</div>}

            {pieces.length > 0 && (
              <>
                <label>
                  {t("serviceOrders.incidents.pickItem")}
                  <select value={itemId} onChange={(e) => setItemId(e.target.value ? Number(e.target.value) : "")} style={{ ...inputStyle, width: "100%" }} required>
                    <option value="">—</option>
                    {pieces.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.description}
                      </option>
                    ))}
                  </select>
                </label>

                <label>
                  {t("serviceOrders.incidents.kind")}
                  <select value={kind} onChange={(e) => setKind(e.target.value as ServiceIncidentKind)} style={{ ...inputStyle, width: "100%" }}>
                    <option value="lost">{t("serviceOrders.incidents.kindLost")}</option>
                    <option value="damaged">{t("serviceOrders.incidents.kindDamaged")}</option>
                  </select>
                </label>
                {kind === "lost" && <div style={{ color: "var(--color-text-muted)" }}>{t("serviceOrders.incidents.lostNote")}</div>}

                <label>
                  {t("serviceOrders.incidents.description")}
                  <textarea
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder={t("serviceOrders.incidents.descriptionPlaceholder")}
                    required
                    rows={2}
                    style={{ ...inputStyle, width: "100%" }}
                  />
                </label>

                <label>
                  {t("serviceOrders.incidents.date")}
                  <input type="date" value={incidentDate} max={todayISO()} onChange={(e) => setIncidentDate(e.target.value)} style={inputStyle} required />
                </label>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <label style={{ flex: 1, minWidth: 160 }}>
                    {t("serviceOrders.incidents.compensation")}
                    <input inputMode="decimal" value={compensation} onChange={(e) => setCompensation(e.target.value)} style={{ ...inputStyle, width: "100%" }} />
                  </label>
                  <label style={{ flex: 1, minWidth: 160 }}>
                    {t("serviceOrders.incidents.method")}
                    <select value={method} onChange={(e) => setMethod(e.target.value as ServiceOrderPaymentMethod)} style={{ ...inputStyle, width: "100%" }}>
                      {COMPENSATION_METHODS.map((m) => (
                        <option key={m} value={m}>
                          {t(`sales.paymentMethods.${m}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                {formError && <div role="alert" style={{ color: "var(--color-danger, #b00020)" }}>{formError}</div>}
                <div>
                  <button type="submit" style={primaryButtonStyle}>
                    {t("serviceOrders.incidents.submit")}
                  </button>
                </div>
              </>
            )}
            {saved && <div style={{ color: "var(--color-success, #1b7f3b)" }}>{t("serviceOrders.incidents.saved")}</div>}
          </form>
        )}

        <h3 style={{ marginBottom: 6 }}>{t("serviceOrders.incidents.list")}</h3>
        {loadError && <div role="alert">{loadError}</div>}
        {rows.length === 0 ? (
          <div style={{ color: "var(--color-text-muted)" }}>{t("serviceOrders.incidents.empty")}</div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("serviceOrders.incidents.colDate")}</th>
                  <th style={thStyle}>{t("serviceOrders.incidents.colTicket")}</th>
                  <th style={thStyle}>{t("serviceOrders.incidents.colPiece")}</th>
                  <th style={thStyle}>{t("serviceOrders.incidents.colKind")}</th>
                  <th style={thStyle}>{t("serviceOrders.incidents.colDescription")}</th>
                  <th style={thStyle}>{t("serviceOrders.incidents.colCompensation")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td style={tdStyle}>{r.incidentDate}</td>
                    <td style={tdStyle}>{r.orderNumber}</td>
                    <td style={tdStyle}>{r.itemDescription}</td>
                    <td style={tdStyle}>{t(r.kind === "lost" ? "serviceOrders.incidents.kindLost" : "serviceOrders.incidents.kindDamaged")}</td>
                    <td style={tdStyle}>{r.description}</td>
                    <td style={tdStyle}>{r.compensation > 0 ? formatAmount(r.compensation) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
          <button type="button" onClick={onClose} style={secondaryButtonStyle}>
            {t("serviceOrders.incidents.close")}
          </button>
        </div>
      </div>
    </div>
  );
}


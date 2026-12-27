import { listPrescriptionRegister, todayISO, type PrescriptionEntry } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { useAuth } from "../auth/useAuth";
import { PrescriptionValidityCard } from "./PrescriptionValidityCard";

/** « AAAA-MM-JJ » affiché dans la langue choisie, sans passer par un fuseau. */
function formatDay(day: string | null, language: string): string {
  if (!day) return "—";
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y!, m! - 1, d!).toLocaleDateString(language);
}

export function PrescriptionRegisterPage() {
  const { t, i18n } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId: storeId } = useAuth();
  const [from, setFrom] = useState(() => `${todayISO().slice(0, 8)}01`);
  const [to, setTo] = useState(() => todayISO());
  const [search, setSearch] = useState("");
  const [entries, setEntries] = useState<PrescriptionEntry[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    if (!user || !from || !to) return;
    listPrescriptionRegister(db, { from, to, search, storeId: storeId ?? undefined }, user.permissions)
      .then((found) => {
        if (stale) return;
        setEntries(found);
        setError(null);
      })
      .catch((err) => {
        if (!stale) setError(err instanceof Error ? err.message : t("pharmacy.register.failed"));
      });
    return () => {
      stale = true;
    };
  }, [db, user, from, to, search, storeId, t]);

  return (
    <div style={pageStyle}>
      <h2>{t("pharmacy.register.title")}</h2>
      <PrescriptionValidityCard />
      <div style={{ ...cardStyle, display: "flex", flexWrap: "wrap", gap: 12 }}>
        <label>
          {t("pharmacy.register.from")}
          <input type="date" style={inputStyle} value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          {t("pharmacy.register.to")}
          <input type="date" style={inputStyle} value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <label style={{ flex: 1, minWidth: 220 }}>
          {t("pharmacy.register.search")}
          <input style={inputStyle} value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
      {entries.length === 0 ? (
        <p style={{ color: "var(--color-text-muted)" }}>{t("pharmacy.register.empty")}</p>
      ) : (
        <div style={{ ...cardStyle, overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {(["sale", "date", "patient", "prescriber", "reference", "delivered", "seller"] as const).map((key) => (
                  <th key={key} style={thStyle}>{t(`pharmacy.register.${key}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.saleId}>
                  <td style={tdStyle}>
                    {e.saleNumber}
                    <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>{formatDateTime(e.soldAt)}</div>
                  </td>
                  <td style={tdStyle}>{formatDay(e.prescriptionDate, i18n.language)}</td>
                  <td style={tdStyle}>{e.patientName ?? "—"}</td>
                  <td style={tdStyle}>{e.prescriber ?? "—"}</td>
                  <td style={tdStyle}>{e.reference ?? "—"}</td>
                  <td style={tdStyle}>
                    {e.lines.map((line, i) => (
                      <div key={i}>
                        {line.quantity} × {line.name}
                        {line.returned > 0 && <span style={{ color: "var(--color-warning)" }}> ({t("pharmacy.register.returned", { count: line.returned })})</span>}
                      </div>
                    ))}
                  </td>
                  <td style={tdStyle}>{e.sellerName}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

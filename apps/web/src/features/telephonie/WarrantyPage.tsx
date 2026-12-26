import { joinSerials, searchSerial, type SerialSearchResult } from "@gestion-boutique/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatDay } from "./serialNotes";

export function WarrantyPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SerialSearchResult[] | null>(null);

  return (
    <main style={pageStyle}>
      <h1>{t("telephonie.warranty.title")}</h1>
      <form
        style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end" }}
        onSubmit={(e) => {
          e.preventDefault();
          void searchSerial(db, query).then(setResults);
        }}
      >
        <label style={{ flex: "1 1 220px" }}>
          {t("telephonie.warranty.search")}
          <input style={inputStyle} value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
        </label>
        <button type="submit" style={primaryButtonStyle}>{t("telephonie.warranty.submit")}</button>
      </form>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("telephonie.warranty.hint")}</p>

      {results?.length === 0 && <p>{t("telephonie.warranty.none")}</p>}
      {results?.map((r) => (
        <div key={r.serial} style={cardStyle}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <strong style={{ fontFamily: "var(--font-mono)" }}>{joinSerials(r.serial, r.serial2)}</strong>
            <span>{r.productName ?? t("telephonie.warranty.notSoldHere")}</span>
            {r.status && <span style={badgeStyle(r.status === "removed" ? "danger" : "info")}>{t(`telephonie.units.status.${r.status}`)}</span>}
          </div>
          {r.sales.map((s) => (
            <div key={s.saleNumber} style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
              <div>
                {t("telephonie.warranty.soldOn", { number: s.saleNumber, date: formatDateTime(s.soldAt) })}
                {s.customerName ? ` — ${s.customerName}` : ""}
                {s.customerPhone ? ` (${s.customerPhone})` : ""}
              </div>
              {s.boughtBack ? (
                <span style={badgeStyle("info")}>{t("telephonie.warranty.boughtBack")}</span>
              ) : s.refunded ? (
                <span style={badgeStyle("danger")}>{t("telephonie.warranty.refunded")}</span>
              ) : s.warrantyEnd ? (
                <span style={badgeStyle(s.underWarranty ? "ok" : "warning")}>
                  {t(s.underWarranty ? "telephonie.warranty.covered" : "telephonie.warranty.expired", { date: formatDay(s.warrantyEnd) })}
                </span>
              ) : (
                <span style={badgeStyle("warning")}>{t("telephonie.warranty.noWarranty")}</span>
              )}
            </div>
          ))}
          {r.repairs.map((repair) => (
            <div key={repair.number} style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
              {repair.number} · {repair.device} · {repair.problem} · {t(`telephonie.repairs.status.${repair.status}`)} ({formatDateTime(repair.createdAt)})
              {repair.warrantyEnd ? ` · ${t("telephonie.warranty.repairWarranty", { date: formatDay(repair.warrantyEnd) })}` : ""}
            </div>
          ))}
        </div>
      ))}
    </main>
  );
}

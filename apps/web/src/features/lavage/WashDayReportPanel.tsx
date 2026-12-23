import { getWashDayReport, todayISO, type WashDayReport, type WashReportVehicle } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

export function WashDayReportPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId: storeId } = useAuth();
  const [day, setDay] = useState(todayISO());
  const [report, setReport] = useState<WashDayReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!user || !storeId || !day) return;
    let current = true;
    setError(null);
    getWashDayReport(db, { storeId, day }, user.permissions).then(
      (r) => current && setReport(r),
      (err) => current && setError(err instanceof Error ? err.message : t("salon.appointments.failed")),
    );
    return () => {
      current = false;
    };
  }, [db, user, storeId, day, t]);

  const label = (v: WashReportVehicle) => `${v.day} · ${t("lavage.queue.number", { number: v.number })} — ${[v.plate, v.vehicle].filter(Boolean).join(" · ")}`;

  return (
    <div style={cardStyle}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <strong style={{ flex: 1 }}>{t("lavage.report.title")}</strong>
        <button type="button" style={secondaryButtonStyle} onClick={onClose}>
          {t("lavage.report.close")}
        </button>
      </div>
      <label>
        {t("lavage.report.day")}
        <input type="date" style={inputStyle} value={day} max={todayISO()} onChange={(e) => setDay(e.target.value)} />
      </label>
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
      {report && (
        <>
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
            <span>{t("lavage.report.entered", { count: report.entered })}</span>
            <span>{t("lavage.report.washed", { count: report.washed })}</span>
            <span>{t("lavage.report.paid", { count: report.paidCount, amount: formatMoney(report.paidAmount) })}</span>
          </div>
          <strong style={report.unpaid.length ? { color: "var(--color-danger)" } : undefined}>{t("lavage.report.unpaid", { count: report.unpaid.length })}</strong>
          {report.unpaid.map((v) => (
            <div key={v.id}>{label(v)}</div>
          ))}
          <strong>{t("lavage.report.cancelled", { count: report.cancelled.length })}</strong>
          {report.cancelled.map((v) => (
            <div key={v.id}>
              {label(v)} — {v.reason}
              {v.by && ` (${v.by})`}
              {v.started && <span style={{ color: "var(--color-danger)" }}> · {t("lavage.report.afterStart")}</span>}
            </div>
          ))}
          {report.byWasher.length > 0 && <strong>{t("lavage.report.byWasher")}</strong>}
          {report.byWasher.map((w) => (
            <div key={w.staffId}>{t("lavage.report.washerLine", { name: w.name, count: w.washed, amount: formatMoney(w.paidAmount) })}</div>
          ))}
        </>
      )}
    </div>
  );
}

import { exportGuestRegister, hasPermission, listStays, todayISO, type RegisterStay } from "@gestion-boutique/core";
import { buildAccountantWorkbook } from "@gestion-boutique/reports";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, inputStyle, pageStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";

const TONE = { open: "info", done: "ok", cancelled: "danger" } as const;

export function AubergeRegisterPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [stays, setStays] = useState<RegisterStay[]>([]);
  const [query, setQuery] = useState("");
  const [from, setFrom] = useState(() => `${todayISO().slice(0, 8)}01`);
  const [to, setTo] = useState(() => todayISO());
  const [exportError, setExportError] = useState<string | null>(null);
  const permissions = user?.permissions ?? {};

  const exportRegister = async () => {
    if (!user || currentStoreId == null) return;
    setExportError(null);
    try {
      const sheet = await exportGuestRegister(db, { storeId: currentStoreId, from, to, userId: user.id }, permissions);
      if (sheet.rows.length === 0) return setExportError(t("auberge.register.exportEmpty"));
      await saveGeneratedFile(buildAccountantWorkbook([sheet]), `registre-clients-${from}-${to}.xlsx`);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (currentStoreId == null) return;
    // Une réponse arrivée après une frappe plus récente est ignorée.
    let stale = false;
    void listStays(db, currentStoreId, { search: query }).then((found) => {
      if (!stale) setStays(found);
    });
    return () => {
      stale = true;
    };
  }, [db, currentStoreId, query]);

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("auberge.register.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("auberge.register.hint")}</p>
      {hasPermission(permissions, "export_reports") && (
        <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: 8, padding: 12, margin: "0 0 12px" }}>
          <legend>{t("auberge.register.exportTitle")}</legend>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-end" }}>
            <label style={{ fontSize: 13 }}>
              {t("auberge.register.from")}
              <input type="date" style={inputStyle} value={from} max={to} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label style={{ fontSize: 13 }}>
              {t("auberge.register.to")}
              <input type="date" style={inputStyle} value={to} min={from} onChange={(e) => setTo(e.target.value)} />
            </label>
            <button type="button" style={secondaryButtonStyle} disabled={!from || !to || from > to} onClick={() => void exportRegister()}>
              {t("auberge.register.export")}
            </button>
          </div>
          <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: "8px 0 0" }}>{t("auberge.register.exportHint")}</p>
          {exportError && (
            <p role="alert" style={{ color: "var(--color-danger)", margin: "4px 0 0" }}>
              {exportError}
            </p>
          )}
        </fieldset>
      )}
      <input style={{ ...inputStyle, maxWidth: 360 }} aria-label={t("auberge.register.search")} placeholder={t("auberge.register.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
      {stays.length === 0 && <p>{t("auberge.register.empty")}</p>}
      {stays.map((s) => (
        <div key={s.id} style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
          <div>
            <strong>
              {t("auberge.register.room")} {s.roomName} · {s.guestName ?? t("auberge.rooms.anonymous")}
            </strong>{" "}
            <span style={badgeStyle(TONE[s.status as keyof typeof TONE])}>{t(`auberge.register.${s.status}`)}</span>
            <div style={{ color: "var(--color-text-muted)", fontSize: 13 }}>
              {s.number} · {t(`auberge.rooms.${s.kind}`)} · {t("auberge.register.arrival")} {formatDateTime(s.checkInAt)}
              {s.closedAt ? ` · ${t("auberge.register.departure")} ${formatDateTime(s.closedAt)}` : ""}
              {s.guestPhone ? ` · ${s.guestPhone}` : ""}
              {s.guestIdNumber ? ` · ${t("auberge.register.identity")} ${s.guestIdNumber}` : ""}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {s.status === "done" && s.saleTotal != null && <span>{formatMoney(s.saleTotal)}</span>}
            {s.saleId != null && <SaleReceiptButtons saleId={s.saleId} />}
          </div>
        </div>
      ))}
    </div>
  );
}

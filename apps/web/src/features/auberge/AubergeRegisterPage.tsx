import { listStays, stayTotal, type StayWithItems } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { badgeStyle, inputStyle, pageStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

const TONE = { open: "info", done: "ok", cancelled: "danger" } as const;

export function AubergeRegisterPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { currentStoreId } = useAuth();
  const [stays, setStays] = useState<StayWithItems[]>([]);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (currentStoreId != null) void listStays(db, currentStoreId).then(setStays);
  }, [db, currentStoreId]);

  const wanted = query.trim().toLocaleLowerCase();
  const shown = stays.filter((s) =>
    [s.number, s.roomName, s.guestName, s.guestPhone, s.guestIdNumber].some((v) => v?.toLocaleLowerCase().includes(wanted)),
  );

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("auberge.register.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("auberge.register.hint")}</p>
      <input style={{ ...inputStyle, maxWidth: 360 }} aria-label={t("auberge.register.search")} placeholder={t("auberge.register.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
      {shown.length === 0 && <p>{t("auberge.register.empty")}</p>}
      {shown.map((s) => (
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
            {s.status === "done" && <span>{formatMoney(stayTotal(s.billedUnits ?? 0, s.unitPrice, s.items))}</span>}
            {s.saleId != null && <SaleReceiptButtons saleId={s.saleId} />}
          </div>
        </div>
      ))}
    </div>
  );
}

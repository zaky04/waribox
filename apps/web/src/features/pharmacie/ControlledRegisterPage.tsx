import { listControlledRegister, todayISO, type ControlledRegisterEntry, type ControlledRegisterRow } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useAuth } from "../auth/useAuth";

const COLUMNS = ["date", "kind", "in", "out", "balance", "document", "party", "prescription", "lot", "location", "by", "note"] as const;

export function ControlledRegisterPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId: storeId } = useAuth();
  const [from, setFrom] = useState(() => `${todayISO().slice(0, 8)}01`);
  const [to, setTo] = useState(() => todayISO());
  const [entries, setEntries] = useState<ControlledRegisterEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stale = false;
    if (!user || !from || !to) return;
    listControlledRegister(db, { from, to, storeId: storeId ?? undefined }, user.permissions)
      .then((found) => {
        if (stale) return;
        setEntries(found);
        setError(null);
      })
      .catch((err) => {
        if (!stale) setError(err instanceof Error ? err.message : t("pharmacy.controlled.failed"));
      });
    return () => {
      stale = true;
    };
  }, [db, user, from, to, storeId, t]);

  const cells = (row: ControlledRegisterRow) => [
    formatDateTime(row.at),
    t(`pharmacy.controlled.kinds.${row.kind}`, { defaultValue: row.kind }),
    row.quantity > 0 ? String(row.quantity) : "",
    row.quantity < 0 ? String(-row.quantity) : "",
    String(row.balance),
    row.document ?? "",
    row.supplierName ?? row.patientName ?? "",
    [row.prescriber, row.prescriptionDate, row.prescriptionRef].filter(Boolean).join(" · "),
    row.lotNumber ?? "",
    row.locationName,
    row.userName ?? "",
    row.note ?? "",
  ];

  const exportCsv = async () => {
    // Une valeur commençant par = + - @ serait lue comme une formule par le tableur.
    const quote = (v: string) => `"${(/^[=+\-@]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
    const header = [t("pharmacy.controlled.product"), ...COLUMNS.map((c) => t(`pharmacy.controlled.${c}`))];
    const rows = (entries ?? []).flatMap((e) => e.rows.map((r) => [e.name, ...cells(r)]));
    const csv = "﻿" + [header, ...rows].map((cols) => cols.map(quote).join(";")).join("\r\n") + "\r\n";
    await saveGeneratedFile(new Blob([csv], { type: "text/csv;charset=utf-8" }), `registre-stupefiants-${from}_${to}.csv`);
  };

  return (
    <div style={pageStyle}>
      <h2>{t("pharmacy.controlled.title")}</h2>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("pharmacy.controlled.hint")}</p>
      <div style={{ ...cardStyle, display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
        <label>
          {t("pharmacy.controlled.from")}
          <input type="date" style={inputStyle} value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          {t("pharmacy.controlled.to")}
          <input type="date" style={inputStyle} value={to} onChange={(e) => setTo(e.target.value)} />
        </label>
        <button type="button" style={primaryButtonStyle} onClick={exportCsv} disabled={!entries?.some((e) => e.rows.length > 0)}>
          {t("pharmacy.controlled.export")}
        </button>
      </div>
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
      {entries?.length === 0 && <p style={{ color: "var(--color-text-muted)" }}>{t("pharmacy.controlled.none")}</p>}
      {entries?.map((entry) => (
        <div key={entry.variantId} style={{ ...cardStyle, overflowX: "auto" }}>
          <strong>
            {entry.name} {!entry.stillControlled && <span style={{ color: "var(--color-warning)" }}>{t("pharmacy.controlled.removed")}</span>}
          </strong>
          <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
            {t("pharmacy.controlled.opening", { quantity: entry.openingBalance })} — {t("pharmacy.controlled.closing", { quantity: entry.closingBalance })}
          </div>
          {entry.rows.length === 0 ? (
            <p style={{ color: "var(--color-text-muted)" }}>{t("pharmacy.controlled.noMovement")}</p>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  {COLUMNS.map((c) => (
                    <th key={c} style={thStyle}>{t(`pharmacy.controlled.${c}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {entry.rows.map((row) => (
                  <tr key={row.id}>
                    {cells(row).map((value, i) => (
                      <td key={COLUMNS[i]} style={tdStyle}>{value}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ))}
    </div>
  );
}

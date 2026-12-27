import { getPrescriptionHistory, todayISO, type PrescriptionHistory } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle } from "../../components/sharedStyles";

export const EMPTY_PRESCRIPTION = { prescriber: "", patientName: "", prescriptionDate: "", reference: "" };
export type PrescriptionDraft = typeof EMPTY_PRESCRIPTION;

export interface PrescribedLine {
  variantId: number;
  productId: number;
  name: string;
}

export function PrescriptionFields({
  value,
  onChange,
  lines,
  quantities,
  onQuantityChange,
}: {
  value: PrescriptionDraft;
  onChange: (next: PrescriptionDraft) => void;
  /** Articles sur ordonnance du panier : quantité totale prescrite (facultative) et ce qui a déjà été délivré. */
  lines: PrescribedLine[];
  quantities: Record<number, string>;
  onQuantityChange: (variantId: number, quantity: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const db = useDatabase();
  const [history, setHistory] = useState<PrescriptionHistory[]>([]);
  const productKey = lines.map((l) => l.productId).join(",");
  useEffect(() => {
    let stale = false;
    void getPrescriptionHistory(db, value, productKey.split(",").map(Number)).then((found) => {
      if (!stale) setHistory(found);
    });
    return () => {
      stale = true;
    };
  }, [db, value, productKey]);
  const set = (patch: Partial<PrescriptionDraft>) => onChange({ ...value, ...patch });
  return (
    <div style={{ border: "1px solid var(--color-warning)", borderRadius: "var(--radius-md)", padding: 10, display: "grid", gap: 8 }}>
      <strong style={{ color: "var(--color-warning)", fontSize: 13 }}>{t("pharmacy.prescriptionTitle")}</strong>
      <label>
        {t("pharmacy.prescriber")}
        <input style={inputStyle} value={value.prescriber} onChange={(e) => set({ prescriber: e.target.value })} />
      </label>
      <label>
        {t("pharmacy.patient")}
        <input style={inputStyle} value={value.patientName} onChange={(e) => set({ patientName: e.target.value })} />
      </label>
      <label>
        {t("pharmacy.prescriptionDate")}
        <input type="date" style={inputStyle} max={todayISO()} value={value.prescriptionDate} onChange={(e) => set({ prescriptionDate: e.target.value })} />
      </label>
      <label>
        {t("pharmacy.prescriptionRef")}
        <input style={inputStyle} value={value.reference} onChange={(e) => set({ reference: e.target.value })} />
      </label>
      {lines.map((line) => {
        const past = history.find((h) => h.productId === line.productId);
        return (
          <div key={line.variantId}>
            <label>
              {t("pharmacy.prescribedQuantity", { name: line.name })}
              <input
                style={inputStyle}
                type="number"
                min={0}
                step="any"
                value={quantities[line.variantId] ?? ""}
                onChange={(e) => onQuantityChange(line.variantId, e.target.value)}
              />
            </label>
            {past && (
              <p role="status" style={{ margin: "4px 0 0", fontSize: 13, color: "var(--color-warning)" }}>
                {t("pharmacy.alreadyServed", {
                  delivered: Math.round(past.delivered * 1000) / 1000,
                  date: new Date(`${past.lastSoldAt.replace(" ", "T")}Z`).toLocaleDateString(i18n.language),
                })}
                {past.prescribed != null && ` ${t("pharmacy.prescribedRecorded", { prescribed: Math.round(past.prescribed * 1000) / 1000 })}`}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

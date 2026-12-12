import { todayISO } from "@gestion-boutique/core";
import { useTranslation } from "react-i18next";
import { inputStyle } from "../../components/sharedStyles";

export const EMPTY_PRESCRIPTION = { prescriber: "", patientName: "", prescriptionDate: "", reference: "" };
export type PrescriptionDraft = typeof EMPTY_PRESCRIPTION;

export function PrescriptionFields({ value, onChange }: { value: PrescriptionDraft; onChange: (next: PrescriptionDraft) => void }) {
  const { t } = useTranslation();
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
    </div>
  );
}

import { computeInsurerShare, getInsurableVariants, listInsurers } from "@gestion-boutique/core";
import { formatAmount, getCurrency } from "@gestion-boutique/i18n";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle } from "../../components/sharedStyles";

export const EMPTY_INSURANCE = { insurerId: "", memberNumber: "", patientName: "", rate: "" };
export type InsuranceDraft = typeof EMPTY_INSURANCE;

type Insurer = Awaited<ReturnType<typeof listInsurers>>[number];

/**
 * Prise en charge à la caisse : organismes actifs et aperçu de la part de l'assureur. Le montant qui fait foi est
 * recalculé par la vente (InsuranceService) avec le même calcul.
 */
export function useInsurance(
  enabled: boolean,
  draft: InsuranceDraft,
  lines: { variantId: number; total: number }[],
  discount: number,
) {
  const db = useDatabase();
  const [insurers, setInsurers] = useState<Insurer[]>([]);
  const [insurable, setInsurable] = useState<ReadonlySet<number>>(new Set());
  const variantKey = [...new Set(lines.map((l) => l.variantId))].sort((a, b) => a - b).join(",");

  useEffect(() => {
    if (!enabled) {
      setInsurers([]);
      return;
    }
    void listInsurers(db).then((rows) => setInsurers(rows.filter((r) => r.isActive)));
  }, [db, enabled]);

  useEffect(() => {
    let stale = false;
    if (!enabled || !variantKey) {
      setInsurable(new Set());
      return;
    }
    void getInsurableVariants(db, variantKey.split(",").map(Number)).then((found) => {
      if (!stale) setInsurable(found);
    });
    return () => {
      stale = true;
    };
  }, [db, enabled, variantKey]);

  const active = enabled && draft.insurerId !== "";
  const rate = Number(draft.rate);
  const share = useMemo(
    () =>
      active && rate > 0 && rate <= 100
        ? computeInsurerShare({ lines, insurable, discount, rate, decimals: getCurrency().decimals }).share
        : 0,
    [active, rate, lines, insurable, discount],
  );
  return { insurers, active, rate, share };
}

export function InsuranceSaleFields({
  insurers,
  value,
  onChange,
  share,
  total,
  defaultPatientName,
}: {
  insurers: Insurer[];
  value: InsuranceDraft;
  onChange: (next: InsuranceDraft) => void;
  share: number;
  total: number;
  defaultPatientName: string;
}) {
  const { t } = useTranslation();
  const set = (patch: Partial<InsuranceDraft>) => onChange({ ...value, ...patch });
  return (
    <div style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 10, display: "grid", gap: 8 }}>
      <label>
        {t("pharmacy.insurance.sale.insurer")}
        <select
          style={inputStyle}
          value={value.insurerId}
          onChange={(e) => {
            const insurer = insurers.find((i) => String(i.id) === e.target.value);
            onChange(insurer ? { ...value, insurerId: e.target.value, rate: String(insurer.coverageRate) } : EMPTY_INSURANCE);
          }}
        >
          <option value="">{t("pharmacy.insurance.sale.none")}</option>
          {insurers.map((i) => (
            <option key={i.id} value={i.id}>
              {i.name}
            </option>
          ))}
        </select>
      </label>
      {value.insurerId !== "" && (
        <>
          <label>
            {t("pharmacy.insurance.sale.memberNumber")}
            <input style={inputStyle} value={value.memberNumber} onChange={(e) => set({ memberNumber: e.target.value })} />
          </label>
          <label>
            {t("pharmacy.patient")}
            <input
              style={inputStyle}
              value={value.patientName}
              placeholder={defaultPatientName}
              onChange={(e) => set({ patientName: e.target.value })}
            />
          </label>
          <label>
            {t("pharmacy.insurance.sale.rate")}
            <input style={inputStyle} type="number" min={0} max={100} step="any" value={value.rate} onChange={(e) => set({ rate: e.target.value })} />
          </label>
          <div style={{ display: "flex", justifyContent: "space-between" }}>
            <span>{t("pharmacy.insurance.sale.insurerShare")}</span>
            <strong>{formatAmount(share)}</strong>
          </div>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: 18 }}>
            <span>{t("pharmacy.insurance.sale.patientShare")}</span>
            <strong>{formatAmount(Math.max(0, total - share))}</strong>
          </div>
          {share <= 0 && <p style={{ color: "var(--color-warning)", fontSize: 13, margin: 0 }}>{t("pharmacy.insurance.sale.nothingCovered")}</p>}
        </>
      )}
      {insurers.length === 0 && <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("pharmacy.insurance.sale.noInsurer")}</p>}
    </div>
  );
}

import { MOBILE_OPERATORS, type GasMobileData } from "@gestion-boutique/core";
import { useTranslation } from "react-i18next";
import { inputStyle } from "../../components/sharedStyles";

export interface MobileFieldsValue {
  operator: string;
  reference: string;
}

export const EMPTY_MOBILE: MobileFieldsValue = { operator: "", reference: "" };

/** Opérateur et référence de la transaction (4 à 6 derniers caractères du SMS), exigés pour tout paiement mobile. */
export function MobilePaymentFields({ value, onChange }: { value: MobileFieldsValue; onChange: (value: MobileFieldsValue) => void }) {
  const { t } = useTranslation();
  return (
    <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 10, display: "flex", gap: 8, flexWrap: "wrap" }}>
      <legend>{t("gas.mobilePay.title")}</legend>
      <select style={{ ...inputStyle, flex: "1 1 150px" }} aria-label={t("gas.mobilePay.operator")} value={value.operator} onChange={(e) => onChange({ ...value, operator: e.target.value })} required>
        <option value="">{t("gas.mobilePay.operator")}</option>
        {MOBILE_OPERATORS.map((op) => (
          <option key={op} value={op}>{t(`gas.treasury.operator.${op}`)}</option>
        ))}
      </select>
      <input
        style={{ ...inputStyle, flex: "1 1 150px" }}
        aria-label={t("gas.mobilePay.reference")}
        placeholder={t("gas.mobilePay.reference")}
        maxLength={6}
        value={value.reference}
        onChange={(e) => onChange({ ...value, reference: e.target.value })}
        required
      />
    </fieldset>
  );
}

/** Valeur à joindre à la vente (`extensions.gaz.mobile`) quand le paiement est mobile, sinon rien. */
export function toMobileData(method: string, value: MobileFieldsValue): GasMobileData | undefined {
  return method === "mobile_money" ? ({ operator: value.operator, reference: value.reference } as GasMobileData) : undefined;
}

/** Saisie rapide d'un paiement mobile pour un bouton sans formulaire (validation d'une livraison payée en mobile money). */
export function askMobilePayment(t: (key: string) => string): GasMobileData | null {
  const operator = window.prompt(`${t("gas.mobilePay.operator")} (${MOBILE_OPERATORS.join(" / ")})`);
  if (!operator) return null;
  const reference = window.prompt(t("gas.mobilePay.reference"));
  if (!reference) return null;
  return { operator: operator.trim().toLowerCase(), reference } as GasMobileData;
}

import { getSettings, type MobileChannel } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../app/DatabaseProvider";
import { getActivityModule } from "../modules/registry";
import { inputStyle } from "./sharedStyles";

export const NO_MOBILE_CHANNEL: MobileChannel = { operator: "" };

/** Valeur à joindre à l'opération : rien hors paiement mobile ou tant qu'aucun compte n'est choisi. */
export function toMobileChannel(method: string, value: MobileChannel): MobileChannel | undefined {
  return method === "mobile_money" && value.operator ? value : undefined;
}

/**
 * Compte mobile d'un paiement « mobile money » (quel compte paie ou reçoit), pour les activités qui en déclarent
 * (registry.ts, `mobileAccounts`) ; rien pour les autres. `optional` : correction d'une écriture qui a déjà le sien.
 */
export function MobileAccountField({ method, value, onChange, optional }: { method: string; value: MobileChannel; onChange: (value: MobileChannel) => void; optional?: boolean }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [sector, setSector] = useState<string | null>(null);
  useEffect(() => {
    void getSettings(db).then((s) => setSector(s.sectorType), () => undefined);
  }, [db]);
  const accounts = getActivityModule(sector)?.mobileAccounts;
  if (method !== "mobile_money" || !accounts) return null;
  return (
    <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap" }}>
      <select style={inputStyle} aria-label={t("mobileAccount.account")} value={value.operator} onChange={(e) => onChange({ ...value, operator: e.target.value })} required={!optional}>
        <option value="">{t(optional ? "mobileAccount.unchanged" : "mobileAccount.account")}</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>{t(a.labelKey)}</option>
        ))}
      </select>
      <input style={{ ...inputStyle, minWidth: 220 }} aria-label={t("mobileAccount.reference")} placeholder={t("mobileAccount.reference")} maxLength={20} value={value.reference ?? ""} onChange={(e) => onChange({ ...value, reference: e.target.value })} />
    </span>
  );
}

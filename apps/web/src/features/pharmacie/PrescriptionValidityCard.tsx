import { getSettings, isRelayDevice, updateSettings } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";

/** Durée de validité d'une ordonnance, fixée par le pharmacien (droit Réglages, appareil principal). */
export function PrescriptionValidityCard() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [days, setDays] = useState("");
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const allowed = !!user?.permissions.manage_settings && !isRelayDevice();

  useEffect(() => {
    void getSettings(db).then((s) => setDays(String(s.pharmacyPrescriptionValidityDays)));
  }, [db]);

  if (!allowed) return null;

  const save = async () => {
    setMessage(null);
    try {
      await updateSettings(db, { pharmacyPrescriptionValidityDays: Number(days || 0) }, user!.permissions);
      setMessage({ text: t("pharmacy.validitySaved"), error: false });
    } catch (err) {
      setMessage({ text: err instanceof Error ? err.message : t("pharmacy.validityFailed"), error: true });
    }
  };

  return (
    <div style={{ ...cardStyle, display: "grid", gap: 8 }}>
      <strong>{t("pharmacy.validityTitle")}</strong>
      <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-muted)" }}>{t("pharmacy.validityHint")}</p>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
        <label>
          {t("pharmacy.validityDays")}
          <input type="number" min={0} step={1} style={{ ...inputStyle, width: 120 }} value={days} onChange={(e) => setDays(e.target.value)} />
        </label>
        <button type="button" style={primaryButtonStyle} onClick={save}>
          {t("pharmacy.validitySave")}
        </button>
      </div>
      {message && <span role="status" style={{ color: message.error ? "var(--color-danger)" : "var(--color-success)" }}>{message.text}</span>}
    </div>
  );
}

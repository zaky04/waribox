import {
  getActivityProfile,
  getInitialModuleFlags,
  getOfferedModules,
  isModuleRequired,
  moduleFlagsToSettings,
  updateSettings,
  type GenericModuleKey,
  type ModuleFlags,
} from "@gestion-boutique/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { GENERIC_MODULE_LABEL_KEY } from "../../modules/genericModules";
import { ACTIVITY_MODULES } from "../../modules/registry";
import { authCardStyle, authPrimaryButtonStyle } from "./styles";
import { useAuth } from "./useAuth";

interface ModuleSetupScreenProps {
  onDone: () => void;
}

// Activité « générale » : aucune activité choisie, tous les modules proposés (comportement historique).
const GENERAL = "";

// Écran affiché une seule fois, juste après la création du compte administrateur (voir AuthGate.tsx), en deux temps :
// 1. l'activité du commerce ; 2. les modules que cette activité propose (profil dans packages/core/src/modules/
// activities.ts). Un pressing n'a par exemple aucun besoin de Stock/Fournisseurs/Achats et ne les voit pas.
// Modifiable ensuite à tout moment dans Configuration avancée.
export function ModuleSetupScreen({ onDone }: ModuleSetupScreenProps) {
  const db = useDatabase();
  const { user } = useAuth();
  const { t } = useTranslation();

  const [step, setStep] = useState<"activity" | "modules">("activity");
  const [activity, setActivity] = useState<string>(GENERAL);
  const [flags, setFlags] = useState<ModuleFlags>(() => getInitialModuleFlags(GENERAL));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chooseActivity = (id: string) => {
    setActivity(id);
    setFlags(getInitialModuleFlags(id));
  };

  const offered = getOfferedModules(activity);

  const handleSubmit = async () => {
    setSaving(true);
    setError(null);
    try {
      await updateSettings(
        db,
        { sectorType: activity, ...moduleFlagsToSettings(flags), modulesConfigured: true },
        user?.permissions ?? {},
      );
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const optionStyle = (selected: boolean) => ({
    display: "flex",
    alignItems: "center",
    gap: 10,
    padding: "10px 12px",
    borderRadius: "var(--radius-md)",
    border: selected ? "2px solid var(--color-accent)" : "1px solid var(--color-border)",
    cursor: "pointer",
  });

  if (step === "activity") {
    return (
      <main style={{ maxWidth: 480, margin: "60px auto", padding: 24 }}>
        <h1>{t("auth.moduleSetup.activityTitle")}</h1>
        <p style={{ color: "var(--color-text-muted)" }}>{t("auth.moduleSetup.activityHint")}</p>

        <div style={authCardStyle}>
          {ACTIVITY_MODULES.map((a) => (
            <label key={a.id} style={optionStyle(activity === a.id)}>
              <input type="radio" name="activity" checked={activity === a.id} onChange={() => chooseActivity(a.id)} />
              {t(a.labelKey)}
            </label>
          ))}
          <label style={optionStyle(activity === GENERAL)}>
            <input type="radio" name="activity" checked={activity === GENERAL} onChange={() => chooseActivity(GENERAL)} />
            <span>
              {t("auth.moduleSetup.activityOther")}
              <span style={{ display: "block", fontSize: 12.5, color: "var(--color-text-muted)" }}>
                {t("auth.moduleSetup.activityOtherHint")}
              </span>
            </span>
          </label>

          <button style={authPrimaryButtonStyle} onClick={() => setStep("modules")}>
            {t("auth.moduleSetup.next")}
          </button>
        </div>
      </main>
    );
  }

  const toggle = (m: GenericModuleKey, checked: boolean) => setFlags((prev) => ({ ...prev, [m]: checked }));

  return (
    <main style={{ maxWidth: 480, margin: "60px auto", padding: 24 }}>
      <h1>{t("auth.moduleSetup.title")}</h1>
      <p style={{ color: "var(--color-text-muted)" }}>
        {getActivityProfile(activity)
          ? t("auth.moduleSetup.hintForActivity", {
              activity: t(ACTIVITY_MODULES.find((a) => a.id === activity)?.labelKey ?? ""),
            })
          : t("auth.moduleSetup.hint")}
      </p>

      <div style={authCardStyle}>
        {offered.map((m) => {
          const locked = isModuleRequired(activity, m);
          return (
            <label key={m} style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <input
                type="checkbox"
                checked={flags[m]}
                disabled={locked}
                onChange={(e) => toggle(m, e.target.checked)}
              />
              <span>
                {t(GENERIC_MODULE_LABEL_KEY[m])}
                {locked && (
                  <span style={{ marginLeft: 8, fontSize: 12.5, color: "var(--color-text-muted)" }}>
                    {t("auth.moduleSetup.required")}
                  </span>
                )}
              </span>
            </label>
          );
        })}

        {error && <p style={{ color: "var(--color-danger)", margin: 0 }}>{error}</p>}

        <button style={authPrimaryButtonStyle} onClick={handleSubmit} disabled={saving}>
          {saving ? t("auth.moduleSetup.saving") : t("auth.moduleSetup.continue")}
        </button>
        <button
          type="button"
          onClick={() => setStep("activity")}
          disabled={saving}
          style={{
            ...authPrimaryButtonStyle,
            background: "transparent",
            border: "1px solid var(--color-border)",
            color: "var(--color-text)",
          }}
        >
          {t("auth.moduleSetup.back")}
        </button>
      </div>
    </main>
  );
}

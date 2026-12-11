import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cardStyle, inputStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { describeAiError, testAiConnection } from "./aiClient";
import { AI_MODELS, loadAiSettings, saveAiSettings, type AiSettings } from "./aiSettings";

// Réglage de l'IA facultative (Configuration). Tout est désactivé tant que le patron ne l'a pas activée ET saisi sa
// propre clé : sans cela, aucune donnée ne quitte l'appareil.
export function AiSettingsCard() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<AiSettings>(loadAiSettings);
  const [showKey, setShowKey] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const update = (patch: Partial<AiSettings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveAiSettings(next);
    setMessage(null);
  };

  const test = async () => {
    setBusy(true);
    setMessage(null);
    try {
      await testAiConnection(settings);
      setMessage({ kind: "ok", text: t("ai.settings.testOk") });
    } catch (err) {
      setMessage({ kind: "error", text: describeAiError(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={cardStyle}>
      <strong>{t("ai.settings.title")}</strong>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("ai.settings.hint")}</p>
      <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <input type="checkbox" checked={settings.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
        {t("ai.settings.enable")}
      </label>
      {settings.enabled && (
        <>
          <label>
            {t("ai.settings.apiKey")}
            <div style={{ display: "flex", gap: 8 }}>
              <input
                style={{ ...inputStyle, flex: 1 }}
                type={showKey ? "text" : "password"}
                autoComplete="off"
                value={settings.apiKey}
                onChange={(e) => update({ apiKey: e.target.value })}
                placeholder="sk-ant-…"
              />
              <button type="button" style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)", marginTop: 6 }} onClick={() => setShowKey((v) => !v)}>
                {showKey ? t("ai.settings.hideKey") : t("ai.settings.showKey")}
              </button>
            </div>
          </label>
          <p style={{ color: "var(--color-text-muted)", fontSize: 12.5, margin: 0 }}>{t("ai.settings.keyHint")}</p>
          <label>
            {t("ai.settings.model")}
            <select style={inputStyle} value={settings.model} onChange={(e) => update({ model: e.target.value })}>
              {AI_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {t(m.labelKey)}
                </option>
              ))}
            </select>
          </label>
          <div style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 10, fontSize: 13, display: "grid", gap: 4 }}>
            <strong>{t("ai.settings.privacyTitle")}</strong>
            <span>{t("ai.settings.privacyAssistant")}</span>
            <span>{t("ai.settings.privacyScan")}</span>
            <span>{t("ai.settings.privacyNever")}</span>
          </div>
          {message && <p style={{ margin: 0, color: message.kind === "ok" ? "var(--color-success)" : "var(--color-danger)" }}>{message.text}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button style={primaryButtonStyle} disabled={busy || !settings.apiKey.trim()} onClick={() => void test()}>
              {busy ? t("ai.settings.testing") : t("ai.settings.test")}
            </button>
            <button
              style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}
              disabled={!settings.apiKey}
              onClick={() => update({ apiKey: "" })}
            >
              {t("ai.settings.forgetKey")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

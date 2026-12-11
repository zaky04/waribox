import { hasPermission } from "@gestion-boutique/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";
import { askAssistant, describeAiError } from "./aiClient";
import { isAiReady, loadAiSettings } from "./aiSettings";

// Question en langage naturel sur le commerce (Accueil). N'apparaît que si le patron a activé l'IA et saisi sa clé, et
// seulement pour qui voit les rapports. Rien ne part sans un clic sur « Demander ».
export function AssistantCard() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [settings] = useState(loadAiSettings);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!isAiReady(settings) || !hasPermission(user?.permissions ?? {}, "view_reports")) return null;

  const ask = async (text: string) => {
    const q = text.trim();
    if (!q) return;
    setBusy(true);
    setError(null);
    setAnswer(null);
    try {
      setAnswer(await askAssistant(db, settings, q, currentStoreId ?? undefined));
    } catch (err) {
      setError(describeAiError(err));
    } finally {
      setBusy(false);
    }
  };

  const suggestions = [t("ai.assistant.s1"), t("ai.assistant.s2"), t("ai.assistant.s3")];

  return (
    <div style={{ ...cardStyle, marginTop: 16 }}>
      <strong>{t("ai.assistant.title")}</strong>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void ask(question);
        }}
        style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
      >
        <input style={{ ...inputStyle, flex: "1 1 260px", marginTop: 0 }} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder={t("ai.assistant.placeholder")} maxLength={300} />
        <button style={primaryButtonStyle} type="submit" disabled={busy || !question.trim()}>
          {busy ? t("ai.assistant.thinking") : t("ai.assistant.ask")}
        </button>
      </form>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {suggestions.map((s) => (
          <button
            key={s}
            type="button"
            disabled={busy}
            onClick={() => {
              setQuestion(s);
              void ask(s);
            }}
            style={{ padding: "4px 10px", fontSize: 12.5, borderRadius: 999, border: "1px solid var(--color-border)", background: "transparent", color: "var(--color-text)", cursor: "pointer" }}
          >
            {s}
          </button>
        ))}
      </div>
      {error && <p style={{ margin: 0, color: "var(--color-danger)" }}>{error}</p>}
      {answer && (
        <div style={{ borderLeft: "3px solid var(--color-accent)", paddingLeft: 12, display: "grid", gap: 8 }}>
          <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{answer}</p>
          <button
            type="button"
            onClick={() => {
              setAnswer(null);
              setQuestion("");
            }}
            style={{ justifySelf: "start", padding: "4px 10px", fontSize: 12.5, borderRadius: "var(--radius-md)", border: "1px solid var(--color-border)", background: "transparent", color: "var(--color-text)", cursor: "pointer" }}
          >
            {t("ai.assistant.clear")}
          </button>
        </div>
      )}
      <p style={{ margin: 0, color: "var(--color-text-muted)", fontSize: 12 }}>{t("ai.assistant.footer")}</p>
    </div>
  );
}

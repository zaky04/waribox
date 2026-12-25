import { useTranslation } from "react-i18next";
import type { AppearanceOptions } from "../../lib/appearance";
import { APP_THEMES, DARK_THEME_ON_ACCENT, type ThemeColors } from "../../lib/themes";

// Couleurs de l'aperçu du thème « Ticket » (le défaut) : copie d'index.css, car
// les variables CSS en cours sont celles du thème choisi, pas du défaut.
const TICKET: Record<"light" | "dark", ThemeColors> = {
  light: { bg: "#f4efe6", elevated: "#fbf8f2", side: "#ebe4d6", ticket: "#fffdf8", border: "#d5ccb9", ruleStrong: "#b9af9c", dot: "#c9bfaa", text: "#1d1b16", muted: "#5e584d", accent: "#b4432b" },
  dark: { bg: "#16140f", elevated: "#1f1c16", side: "#100f0b", ticket: "#26221a", border: "#3a3529", ruleStrong: "#5a523f", dot: "#4a4436", text: "#f1ebdd", muted: "#a69e8c", accent: "#b4432b" },
};

const RADIUS = { round: 14, square: 2, standard: 6 };

const CHOICES = [
  { key: "ticket", preview: TICKET, options: { accent: null, shape: null, background: null, font: null } },
  ...APP_THEMES.map((theme) => ({
    key: theme.key,
    preview: theme,
    options: { accent: theme.light.accent, shape: theme.shape, background: theme.key, font: theme.font },
  })),
];

export function ThemePicker({
  mode,
  selected,
  onSelect,
}: {
  mode: "light" | "dark";
  selected: AppearanceOptions;
  onSelect: (options: AppearanceOptions) => void;
}) {
  const { t } = useTranslation();
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(130px, 1fr))", gap: 10, marginTop: 10 }}>
      {CHOICES.map(({ key, preview, options }) => {
        const colors = preview[mode];
        const radius = RADIUS[options.shape ?? "standard"];
        const active =
          selected.background === options.background &&
          selected.accent === options.accent &&
          selected.shape === options.shape &&
          selected.font === options.font;
        return (
          <button
            key={key}
            type="button"
            aria-pressed={active}
            onClick={() => onSelect(options)}
            style={{
              padding: 8,
              borderRadius: radius,
              border: `1px solid ${colors.border}`,
              outline: active ? "3px solid var(--color-accent)" : "none",
              outlineOffset: 1,
              background: colors.bg,
              color: colors.text,
              cursor: "pointer",
              textAlign: "left",
              display: "grid",
              gap: 6,
            }}
          >
            <span style={{ background: colors.ticket, border: `1px solid ${colors.border}`, borderRadius: radius, padding: 6, display: "grid", gap: 6 }}>
              <span style={{ fontSize: 12, color: colors.muted }}>Total 5 700</span>
              <span
                style={{
                  background: colors.accent,
                  color: mode === "dark" && key !== "ticket" ? DARK_THEME_ON_ACCENT : "#ffffff",
                  borderRadius: radius,
                  height: 14,
                }}
              />
            </span>
            <span style={{ fontSize: 13 }}>
              {active ? "✓ " : ""}
              {t(`settings.appearance.themes.${key}`)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

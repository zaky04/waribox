import { describe, expect, it } from "vitest";
import en from "../../../i18n/src/locales/en.json";
import fr from "../../../i18n/src/locales/fr.json";
import { AUDIT_ACTIONS } from "./auditActions";

// Que chaque action écrite figure dans AUDIT_ACTIONS est garanti par le type de `logAction` (vérifié au build).
describe("libellés du journal d'audit", () => {
  for (const [language, locale] of [["fr", fr], ["en", en]] as const) {
    it(`chaque action a un libellé (${language}), et aucun libellé n'est orphelin`, () => {
      const labels: Record<string, string> = locale.journals.actionLabels;
      expect(AUDIT_ACTIONS.filter((action) => !labels[action]?.trim())).toEqual([]);
      expect(Object.keys(labels).filter((key) => !(AUDIT_ACTIONS as readonly string[]).includes(key))).toEqual([]);
    });
  }
});

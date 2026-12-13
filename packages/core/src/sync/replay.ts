import { t } from "@gestion-boutique/i18n";

// Heure portée par une opération d'un appareil relié : elle date la ligne chez le Maître (tiroir-caisse, rapports).
// Format SQLite en UTC, et jamais dans le futur au-delà d'un jour (horloge déréglée ou trame forgée).
export function assertReplayTime(value: string): string {
  const at = typeof value === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? Date.parse(value.replace(" ", "T") + "Z") : NaN;
  if (!(at <= Date.now() + 86_400_000)) throw new Error(t("syncChecks.rejected", { message: t("coreErrors.network.invalidOperationTime") }));
  return value;
}

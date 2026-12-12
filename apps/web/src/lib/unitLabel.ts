import { t } from "@gestion-boutique/i18n";

/** L'unité par défaut est enregistrée « unite » (sans accent) : seul l'affichage la traduit. */
export function unitLabel(unit: string): string {
  return unit === "unite" ? t("units.unite") : unit;
}

/** Saisie dans un champ : le libellé affiché redevient la valeur enregistrée. */
export function unitFromInput(value: string): string {
  return value === t("units.unite") ? "unite" : value;
}

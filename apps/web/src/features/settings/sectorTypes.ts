import { ACTIVITY_MODULES } from "../../modules/registry";

// Activités proposées (installation et Paramètres) — pilote `business_settings.sectorType`. La liste n'est plus
// écrite ici : elle vient du registre des modules d'activité (apps/web/src/modules/registry.ts), pour qu'ajouter un
// métier se fasse à un seul endroit. La colonne reste un `text` libre en base (pas d'enum SQL) ; une valeur vide ou
// inconnue équivaut à « pas d'activité choisie » (icône/libellé par défaut, tous les modules proposés).
export type SectorType = string;

export const SECTOR_OPTIONS: { value: string; labelKey: string }[] = ACTIVITY_MODULES.map((m) => ({
  value: m.id,
  labelKey: m.labelKey,
}));

export function isSectorType(value: string | null | undefined): value is SectorType {
  return SECTOR_OPTIONS.some((option) => option.value === value);
}

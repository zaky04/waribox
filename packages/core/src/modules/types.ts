// Un « module d'activité » regroupe ce qui est propre à un métier (gaz, pharmacie, pressing, supermarché…) :
// ses écrans, ses tables, ses services. Le cœur de WariBox reste neutre : il ne connaît que ce contrat.
//
// Côté core : un dossier `modules/<id>/` (services + tests) et ses tables dans packages/database/src/schema.
// Côté web : une entrée dans apps/web/src/modules/registry.ts (onglets, icônes, pages, droits).
// L'activité active est `business_settings.sectorType` ; le module du même `id` s'allume.
export interface ActivityModuleManifest {
  /** Identifiant stable du module ; c'est aussi la valeur de `business_settings.sectorType`. */
  id: string;
}

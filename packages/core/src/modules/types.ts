// Un « module d'activité » regroupe ce qui est propre à un métier (gaz, pharmacie, pressing, supermarché…) :
// ses écrans, ses tables, ses services. Le cœur de WariBox reste neutre : il ne connaît que ce contrat.
//
// Côté core : un dossier `modules/<id>/` (services + tests) et ses tables dans packages/database/src/schema.
//             Son profil (quels modules génériques il propose) est déclaré dans `activities.ts`.
// Côté web : une entrée dans apps/web/src/modules/registry.ts (nom, onglets, libellé de Produits, pack de départ).
// L'activité active est `business_settings.sectorType` ; le module du même `id` s'allume.
export interface ActivityModuleManifest {
  /** Identifiant stable du module ; c'est aussi la valeur de `business_settings.sectorType`. */
  id: string;
}

/**
 * Modules génériques du cœur, activables d'une activité à l'autre. Chacun correspond à un réglage de
 * `business_settings` (voir MODULE_SETTING_KEY dans activities.ts).
 */
export type GenericModuleKey =
  | "sales"
  | "products"
  | "stock"
  | "suppliers"
  | "purchases"
  | "service_orders"
  | "promotions"
  | "multi_store"
  | "customers"
  | "quotes"
  | "expenses"
  | "controls"
  | "mobile_money";

/**
 * Ce qu'une activité propose parmi les modules génériques :
 * - `required`  : toujours actif, coché et verrouillé à l'installation ;
 * - `suggested` : proposé et coché d'avance, décochable ;
 * - `optional`  : proposé, décoché d'avance.
 * Tout module absent des trois listes n'est PAS proposé pour cette activité (il reste caché dans Paramètres, sauf
 * si la boutique l'a déjà activé ou si on choisit d'afficher les modules hors activité).
 */
export interface ActivityProfile {
  id: string;
  required: readonly GenericModuleKey[];
  suggested: readonly GenericModuleKey[];
  optional: readonly GenericModuleKey[];
}

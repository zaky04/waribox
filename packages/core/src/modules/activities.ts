import type { ActivityProfile, GenericModuleKey } from "./types";

// Profils des activités : quels modules génériques chacune propose. Pur (aucune base, aucune interface) pour
// rester testable ; l'écran d'installation et Paramètres lisent ces profils. Pour ajouter un métier : une entrée ici.

export const ALL_GENERIC_MODULES: readonly GenericModuleKey[] = [
  "sales",
  "products",
  "stock",
  "suppliers",
  "purchases",
  "service_orders",
  "promotions",
  "multi_store",
  "customers",
  "quotes",
  "expenses",
  "controls",
  "mobile_money",
];

/** Réglage `business_settings` qui porte chaque module générique. */
export const MODULE_SETTING_KEY = {
  sales: "enableSales",
  products: "enableProducts",
  stock: "enableStock",
  suppliers: "enableSuppliers",
  purchases: "enablePurchases",
  service_orders: "enableServiceOrders",
  promotions: "enablePromotions",
  multi_store: "multiStoreEnabled",
  customers: "enableCustomers",
  quotes: "enableQuotes",
  expenses: "enableExpenses",
  controls: "enableControls",
  mobile_money: "enableMobileMoney",
} as const satisfies Record<GenericModuleKey, string>;

export type ModuleSettingKey = (typeof MODULE_SETTING_KEY)[GenericModuleKey];
export type ModuleFlags = Record<GenericModuleKey, boolean>;

// Commerce de vente de biens : Ventes et Produits restent toujours actifs.
const RETAIL_CORE = ["sales", "products"] as const;
// Modules du quotidien d'un commerce, proposés partout et cochés d'avance (le devis, plus rare, est seulement proposé).
// Ils ne masquent que l'onglet du menu : les données restent, et les ventes à crédit gardent leur client.
const EVERYDAY = ["customers", "expenses", "controls"] as const;

export const ACTIVITY_PROFILES: readonly ActivityProfile[] = [
  {
    id: "boutique",
    required: RETAIL_CORE,
    suggested: ["stock", "suppliers", "purchases", "promotions", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    id: "pharmacie",
    required: RETAIL_CORE,
    suggested: ["stock", "suppliers", "purchases", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    id: "restaurant",
    // Les ingrédients des plats sortent du stock à l'encaissement : le stock n'est pas facultatif ici.
    required: [...RETAIL_CORE, "stock"],
    suggested: ["suppliers", "purchases", "promotions", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    // Un pressing vit des tickets de service (dépôt/retrait différé), pas du catalogue : Ventes et Produits restent
    // proposés (vente de produits d'entretien, par exemple) mais ne sont pas cochés d'avance.
    id: "pressing",
    required: ["service_orders"],
    suggested: [...EVERYDAY],
    optional: ["sales", "products", "multi_store", "quotes", "mobile_money"],
  },
  {
    id: "boulangerie",
    // La production sort les ingrédients et entre le pain en stock : le stock n'est pas facultatif ici.
    required: [...RETAIL_CORE, "stock"],
    suggested: ["suppliers", "purchases", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    // Boucherie / poissonnerie : découpes et dates limites reposent sur le stock, il n'est pas facultatif.
    id: "boucherie",
    required: [...RETAIL_CORE, "stock"],
    suggested: ["suppliers", "purchases", ...EVERYDAY],
    optional: ["promotions", "multi_store", "quotes", "mobile_money"],
  },
  {
    // Élevage de volailles : poussins, aliment et soins sortent du stock vers la bande, œufs et volailles y entrent.
    id: "volaille",
    required: [...RETAIL_CORE, "stock"],
    suggested: ["suppliers", "purchases", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    id: "quincaillerie",
    required: RETAIL_CORE,
    suggested: ["stock", "suppliers", "purchases", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    // Matériaux de construction : payé à la caisse, enlevé en plusieurs fois. Le reste à livrer est suivi par client.
    id: "materiaux",
    required: [...RETAIL_CORE, "stock", "customers"],
    suggested: ["suppliers", "purchases", "expenses", "controls", "quotes"],
    optional: ["promotions", "multi_store", "mobile_money"],
  },
  {
    // Location de matériel (chaises, bâches, sono, vaisselle) : le stock est le parc loué, chaque réservation a un client.
    id: "location",
    required: [...RETAIL_CORE, "stock", "customers"],
    suggested: ["expenses", "controls"],
    optional: ["suppliers", "purchases", "quotes", "multi_store", "mobile_money"],
  },
  {
    // Habillement / chaussures : le stock se suit par taille et couleur, il n'est pas facultatif.
    id: "habillement",
    required: [...RETAIL_CORE, "stock"],
    suggested: ["suppliers", "purchases", "promotions", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    // Grande surface : le stock (réserve → rayon, péremptions) et les achats sont le cœur du métier ; promotions et
    // multi-boutique sont cochés d'avance (démarque, plusieurs magasins).
    id: "supermarche",
    required: [...RETAIL_CORE, "stock", "suppliers", "purchases"],
    suggested: ["promotions", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    // Salon de coiffure / beauté : prestations sans stock et rendez-vous. Le stock ne sert qu'aux produits vendus ;
    // le versement d'une commission est une dépense.
    id: "salon",
    required: RETAIL_CORE,
    suggested: ["stock", "suppliers", "purchases", "promotions", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    // Lavage auto : file des véhicules ; prestations sans stock et commissions des laveurs (celles du salon). Le stock ne
    // sert qu'aux produits vendus ou consommés.
    id: "lavage",
    required: RETAIL_CORE,
    suggested: ["stock", "suppliers", "purchases", ...EVERYDAY],
    optional: ["promotions", "multi_store", "quotes", "mobile_money"],
  },
  {
    // Dépôt de boissons / buvette : boissons en bouteilles et casiers consignés. Les consignes appartiennent à un client.
    id: "boissons",
    required: [...RETAIL_CORE, "stock", "suppliers", "purchases", "customers"],
    suggested: ["expenses", "controls"],
    optional: ["promotions", "multi_store", "quotes", "mobile_money"],
  },
  {
    // Téléphonie / électronique : chaque appareil sort du stock avec son IMEI ; atelier de réparation.
    id: "telephonie",
    required: [...RETAIL_CORE, "stock"],
    suggested: ["suppliers", "purchases", "promotions", ...EVERYDAY],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
  {
    // Garage / mécanique : les pièces sortent du stock à la facturation ; chaque véhicule appartient à un client.
    id: "garage",
    required: [...RETAIL_CORE, "stock", "customers"],
    suggested: ["suppliers", "purchases", "expenses", "controls"],
    optional: ["quotes", "multi_store", "promotions", "mobile_money"],
  },
  {
    // Couture / tailleur : commandes sur mesure ; le tissu de l'atelier sort du stock à la livraison.
    id: "couture",
    required: [...RETAIL_CORE, "stock", "customers"],
    suggested: ["suppliers", "purchases", "expenses", "controls"],
    optional: ["quotes", "multi_store", "promotions", "mobile_money"],
  },
  {
    // Auberge / petit hôtel : chambres à la nuit ou au passage, boissons et produits portés sur la note puis sortis du
    // stock à l'encaissement.
    id: "auberge",
    required: [...RETAIL_CORE, "stock"],
    suggested: ["suppliers", "purchases", ...EVERYDAY],
    optional: ["promotions", "multi_store", "quotes", "mobile_money"],
  },
  {
    // Grossiste / demi-gros : vente à crédit, commandes et tournées de livraison : clients, stock et achats sont le métier.
    id: "grossiste",
    required: [...RETAIL_CORE, "stock", "suppliers", "purchases", "customers"],
    suggested: ["expenses", "controls", "quotes"],
    optional: ["promotions", "multi_store", "mobile_money"],
  },
  {
    // Point Mobile Money seul (sans commerce à côté) ; sinon le module s'ajoute à n'importe quelle activité.
    id: "mobile_money",
    required: ["mobile_money"],
    suggested: ["expenses", "controls"],
    optional: ["sales", "products", "stock", "customers", "multi_store"],
  },
  {
    // Le gaz suit des bouteilles (pleines = stock, vides = grand livre) et se réapprovisionne chez un fournisseur.
    id: "gaz",
    // Les consignes appartiennent à un client : le module Clients est obligatoire.
    required: [...RETAIL_CORE, "stock", "suppliers", "purchases", "customers"],
    suggested: ["expenses", "controls"],
    optional: ["multi_store", "quotes", "mobile_money"],
  },
];

export function getActivityProfile(sectorType: string | null | undefined): ActivityProfile | undefined {
  return ACTIVITY_PROFILES.find((p) => p.id === sectorType);
}

/** Modules proposés par une activité, dans l'ordre canonique. Activité inconnue ou absente : tout est proposé. */
export function getOfferedModules(sectorType: string | null | undefined): GenericModuleKey[] {
  const profile = getActivityProfile(sectorType);
  if (!profile) return [...ALL_GENERIC_MODULES];
  const offered = new Set<GenericModuleKey>([...profile.required, ...profile.suggested, ...profile.optional]);
  return ALL_GENERIC_MODULES.filter((m) => offered.has(m));
}

/** Modules à cocher d'avance à l'installation. Activité inconnue ou absente : l'ensemble historique (tout sauf bons de service, promotions et multi-boutique). */
export function getInitialModuleFlags(sectorType: string | null | undefined): ModuleFlags {
  const profile = getActivityProfile(sectorType);
  const on = new Set<GenericModuleKey>(
    profile
      ? [...profile.required, ...profile.suggested]
      : ["sales", "products", "stock", "suppliers", "purchases", "customers", "quotes", "expenses", "controls"],
  );
  return Object.fromEntries(ALL_GENERIC_MODULES.map((m) => [m, on.has(m)])) as ModuleFlags;
}

export function isModuleRequired(sectorType: string | null | undefined, module: GenericModuleKey): boolean {
  return getActivityProfile(sectorType)?.required.includes(module) ?? false;
}

/**
 * Modules à AFFICHER dans Paramètres : ceux que l'activité propose, plus ceux que la boutique a déjà activés
 * (un client existant ne perd jamais un interrupteur), ou tous si `showAll` (déblocage hors activité).
 */
export function getVisibleModules(
  sectorType: string | null | undefined,
  current: Partial<ModuleFlags>,
  showAll = false,
): GenericModuleKey[] {
  if (showAll) return [...ALL_GENERIC_MODULES];
  const offered = new Set(getOfferedModules(sectorType));
  return ALL_GENERIC_MODULES.filter((m) => offered.has(m) || current[m] === true);
}

/** Valeurs `business_settings` correspondant à des drapeaux de modules. */
export function moduleFlagsToSettings(flags: ModuleFlags): Record<ModuleSettingKey, boolean> {
  return Object.fromEntries(ALL_GENERIC_MODULES.map((m) => [MODULE_SETTING_KEY[m], flags[m]])) as Record<
    ModuleSettingKey,
    boolean
  >;
}

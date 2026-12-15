import type { GenericModuleKey } from "@gestion-boutique/core";

// Libellé (clé i18n) de chaque module générique, partagé par l'écran d'installation et Paramètres.
export const GENERIC_MODULE_LABEL_KEY: Record<GenericModuleKey, string> = {
  sales: "settings.modules.sales",
  products: "settings.modules.products",
  stock: "settings.modules.stock",
  suppliers: "settings.modules.suppliers",
  purchases: "settings.modules.purchases",
  service_orders: "settings.modules.serviceOrders",
  promotions: "settings.modules.promotions",
  multi_store: "settings.multiStore.enable",
  customers: "settings.modules.customers",
  quotes: "settings.modules.quotes",
  expenses: "settings.modules.expenses",
  controls: "settings.modules.controls",
  mobile_money: "settings.modules.mobileMoney",
};

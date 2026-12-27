import type { NavTab } from "../app/Nav";
import { MOBILE_OPERATORS, type Permission } from "@gestion-boutique/core";
import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import type { SalePanelProps } from "./salePanel";
import { IconBag, IconBox, IconCoins, IconCart, IconHanger, IconLayers, IconPercent, IconPill, IconTruck, IconUsers, IconUtensils, type IconProps, IconWallet } from "../components/icons";

// Registre des modules d'activité côté interface. Pour ajouter un métier (pressing, supermarché…) :
// 1. écrire ses services dans packages/core/src/modules/<id>/ et ses tables en migration (si le métier en a besoin) ;
// 2. déclarer ici son entrée (nom, onglets, libellé de Produits, pack de départ) ;
// 3. déclarer son profil de modules génériques dans packages/core/src/modules/activities.ts.
// Aucun autre fichier du cœur n'a besoin de connaître le module : la navigation, le routage, la liste des activités
// (features/settings/sectorTypes.ts) et l'écran d'installation lisent ce registre et ces profils.
// Une activité sans écran propre (pressing…) a simplement `tabs: []` : elle ne fait que préréglage.

export interface ModuleTabDef {
  /** Clé d'onglet complète, toujours de la forme `module:<id>:<page>`. */
  key: `module:${string}`;
  /** Clé i18n du libellé de l'onglet. */
  labelKey: string;
  icon: ComponentType<IconProps>;
  /** null = visible de tous ceux qui voient le module. */
  permission: Permission | null;
  Page: LazyExoticComponent<ComponentType>;
  /** Place dans le menu : "daily" = en tête, sous le tableau de bord ; "finance" = avec les finances. Sinon avec la vente. */
  group?: "daily" | "finance";
}

/** Grande tuile de l'accueil : un geste du quotidien. La cible reste soumise aux droits et modules du menu. */
export interface HomeShortcut {
  labelKey: string;
  icon: ComponentType<IconProps>;
  target: NavTab;
  permission: Permission;
}

export interface ActivityModule {
  /** Valeur de `business_settings.sectorType`. */
  id: string;
  /** Clé i18n du nom de l'activité (liste de choix à l'installation et dans Paramètres). */
  labelKey: string;
  tabs: ModuleTabDef[];
  /** Icône et libellé de l'onglet Produits propres à ce métier (sinon ceux par défaut). */
  productsTab?: { icon: ComponentType<IconProps>; labelKey: string };
  /** Pack de départ : "generic" = catégories + modèle de catalogue (sectorPacks.<id>), "pharmacy" = pack pharmacie dédié. */
  starterPack?: "generic" | "pharmacy";
  /** La fiche client propose la marque « professionnel » (prix réservés par le module). */
  professionalCustomers?: boolean;
  /** Comptes d'argent mobile tenus par l'activité : chaque paiement mobile dit lequel (voir MobileAccountField). */
  mobileAccounts?: { id: string; labelKey: string }[];
  /** Tuiles en tête du tableau de bord. */
  shortcuts?: HomeShortcut[];
  /** Bloc ajouté au tableau de bord. */
  DashboardCard?: LazyExoticComponent<ComponentType<{ storeId?: number }>>;
  /** Saisie ajoutée à l'écran Ventes normal et à la caisse simplifiée (voir salePanel.ts). */
  SalePanel?: LazyExoticComponent<ComponentType<SalePanelProps>>;
}

// Conditionnements et prix de gros : le même écran pour les activités de `sellsPacks` (core).
const packagingTab = (sector: "boutique" | "supermarche" | "quincaillerie" | "grossiste"): ModuleTabDef => ({
  key: `module:${sector}:pricing`,
  labelKey: "quincaillerie.nav.pricing",
  icon: IconLayers,
  permission: "manage_products",
  Page: lazy(() => import("../features/quincaillerie/QuincailleriePricingPage").then((m) => ({ default: m.QuincailleriePricingPage }))),
});

export const ACTIVITY_MODULES: ActivityModule[] = [
  {
    id: "boutique",
    labelKey: "settings.business.sectorBoutique",
    tabs: [
      packagingTab("boutique"),
      {
        key: "module:boutique:consignment",
        labelKey: "consignment.nav",
        icon: IconBag,
        permission: "manage_purchases",
        Page: lazy(() => import("../features/consignment/ConsignmentPage").then((m) => ({ default: m.ConsignmentPage }))),
      },
    ],
    starterPack: "generic",
  },
  {
    id: "pharmacie",
    labelKey: "settings.business.sectorPharmacie",
    tabs: [
      {
        key: "module:pharmacie:register",
        labelKey: "pharmacy.register.tab",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/pharmacie/PrescriptionRegisterPage").then((m) => ({ default: m.PrescriptionRegisterPage }))),
      },
      {
        key: "module:pharmacie:controlled",
        labelKey: "pharmacy.controlled.tab",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/pharmacie/ControlledRegisterPage").then((m) => ({ default: m.ControlledRegisterPage }))),
      },
      {
        key: "module:pharmacie:insurance",
        labelKey: "pharmacy.insurance.tab",
        icon: IconLayers,
        permission: "manage_insurance",
        Page: lazy(() => import("../features/pharmacie/InsurancePage").then((m) => ({ default: m.InsurancePage }))),
      },
    ],
    productsTab: { icon: IconPill, labelKey: "nav.productsPharmacie" },
    starterPack: "pharmacy",
  },
  {
    id: "restaurant",
    labelKey: "settings.business.sectorRestaurant",
    tabs: [
      {
        key: "module:restaurant:orders",
        labelKey: "restaurant.nav.orders",
        icon: IconUtensils,
        permission: "manage_sales",
        Page: lazy(() => import("../features/restaurant/RestaurantOrdersPage").then((m) => ({ default: m.RestaurantOrdersPage }))),
      },
      {
        key: "module:restaurant:dishes",
        labelKey: "restaurant.nav.dishes",
        icon: IconLayers,
        permission: "manage_products",
        Page: lazy(() => import("../features/restaurant/RestaurantDishesPage").then((m) => ({ default: m.RestaurantDishesPage }))),
      },
    ],
    productsTab: { icon: IconUtensils, labelKey: "nav.productsRestaurant" },
    starterPack: "generic",
  },
  {
    id: "pressing",
    labelKey: "settings.business.sectorPressing",
    tabs: [],
    productsTab: { icon: IconHanger, labelKey: "nav.productsPressing" },
  },
  {
    id: "boulangerie",
    labelKey: "settings.business.sectorBoulangerie",
    starterPack: "generic",
    tabs: [
      {
        key: "module:boulangerie:orders",
        labelKey: "bakery.nav.orders",
        icon: IconCart,
        permission: "manage_sales",
        Page: lazy(() => import("../features/bakery/BakeryOrdersPage").then((m) => ({ default: m.BakeryOrdersPage }))),
      },
      {
        key: "module:boulangerie:resellers",
        labelKey: "bakery.nav.resellers",
        icon: IconBag,
        permission: "manage_sales",
        Page: lazy(() => import("../features/bakery/BakeryResellersPage").then((m) => ({ default: m.BakeryResellersPage }))),
      },
      {
        key: "module:boulangerie:recipes",
        labelKey: "bakery.nav.recipes",
        icon: IconLayers,
        permission: "manage_products",
        Page: lazy(() => import("../features/bakery/BakeryRecipesPage").then((m) => ({ default: m.BakeryRecipesPage }))),
      },
      {
        key: "module:boulangerie:production",
        labelKey: "bakery.nav.production",
        icon: IconBox,
        permission: "manage_stock",
        Page: lazy(() => import("../features/bakery/BakeryProductionPage").then((m) => ({ default: m.BakeryProductionPage }))),
      },
      {
        key: "module:boulangerie:endofday",
        labelKey: "bakery.nav.endOfDay",
        icon: IconBag,
        permission: "manage_stock",
        Page: lazy(() => import("../features/bakery/BakeryEndOfDayPage").then((m) => ({ default: m.BakeryEndOfDayPage }))),
      },
    ],
  },
  {
    id: "supermarche",
    labelKey: "settings.business.sectorSupermarche",
    starterPack: "generic",
    productsTab: { icon: IconCart, labelKey: "nav.productsSupermarche" },
    tabs: [
      packagingTab("supermarche"),
      {
        key: "module:supermarche:offers",
        labelKey: "supermarche.nav.offers",
        icon: IconPercent,
        permission: "manage_promotions",
        Page: lazy(() => import("../features/supermarche/SupermarcheOffersPage").then((m) => ({ default: m.SupermarcheOffersPage }))),
      },
      {
        key: "module:supermarche:scale",
        labelKey: "supermarche.nav.scale",
        icon: IconBox,
        permission: "manage_products",
        Page: lazy(() => import("../features/supermarche/SupermarcheScalePage").then((m) => ({ default: m.SupermarcheScalePage }))),
      },
      {
        key: "module:supermarche:shelf",
        labelKey: "supermarche.nav.shelf",
        icon: IconLayers,
        permission: "transfer_stock",
        Page: lazy(() => import("../features/supermarche/SupermarcheShelfPage").then((m) => ({ default: m.SupermarcheShelfPage }))),
      },
      {
        key: "module:supermarche:markdown",
        labelKey: "supermarche.nav.markdown",
        icon: IconPercent,
        permission: "manage_promotions",
        Page: lazy(() => import("../features/supermarche/SupermarcheMarkdownPage").then((m) => ({ default: m.SupermarcheMarkdownPage }))),
      },
      {
        key: "module:supermarche:labels",
        labelKey: "supermarche.nav.labels",
        icon: IconBox,
        permission: "manage_products",
        Page: lazy(() => import("../features/supermarche/SupermarcheShelfLabelsPage").then((m) => ({ default: m.SupermarcheShelfLabelsPage }))),
      },
    ],
  },
  {
    id: "habillement",
    labelKey: "settings.business.sectorHabillement",
    starterPack: "generic",
    productsTab: { icon: IconHanger, labelKey: "nav.productsHabillement" },
    SalePanel: lazy(() => import("../features/habillement/VoucherSalePanel").then((m) => ({ default: m.VoucherSalePanel }))),
    tabs: [
      {
        key: "module:habillement:articles",
        labelKey: "habillement.nav.articles",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/habillement/ClothingArticlesPage").then((m) => ({ default: m.ClothingArticlesPage }))),
      },
      {
        key: "module:habillement:exchange",
        labelKey: "habillement.nav.exchange",
        icon: IconBag,
        permission: "manage_refunds",
        Page: lazy(() => import("../features/habillement/ClothingExchangePage").then((m) => ({ default: m.ClothingExchangePage }))),
      },
    ],
  },
  {
    id: "telephonie",
    labelKey: "settings.business.sectorTelephonie",
    starterPack: "generic",
    tabs: [
      {
        key: "module:telephonie:repairs",
        labelKey: "telephonie.nav.repairs",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/telephonie/RepairsPage").then((m) => ({ default: m.RepairsPage }))),
      },
      {
        key: "module:telephonie:warranty",
        labelKey: "telephonie.nav.warranty",
        icon: IconBag,
        permission: "manage_sales",
        Page: lazy(() => import("../features/telephonie/WarrantyPage").then((m) => ({ default: m.WarrantyPage }))),
      },
      {
        key: "module:telephonie:serials",
        labelKey: "telephonie.nav.serials",
        icon: IconBox,
        permission: "manage_stock",
        Page: lazy(() => import("../features/telephonie/SerialsPage").then((m) => ({ default: m.SerialsPage }))),
      },
      {
        key: "module:telephonie:buybacks",
        labelKey: "telephonie.nav.buybacks",
        icon: IconBox,
        permission: "manage_purchases",
        Page: lazy(() => import("../features/telephonie/BuybacksPage").then((m) => ({ default: m.BuybacksPage }))),
      },
      {
        key: "module:telephonie:technicians",
        labelKey: "telephonie.nav.technicians",
        icon: IconLayers,
        permission: "manage_expenses",
        Page: lazy(() => import("../features/telephonie/TechniciansPage").then((m) => ({ default: m.TechniciansPage }))),
      },
    ],
  },
  {
    id: "boucherie",
    labelKey: "settings.business.sectorBoucherie",
    starterPack: "generic",
    tabs: [
      {
        key: "module:boucherie:cutting",
        labelKey: "boucherie.nav.cutting",
        icon: IconLayers,
        permission: "manage_stock",
        Page: lazy(() => import("../features/boucherie/ButcherCuttingPage").then((m) => ({ default: m.ButcherCuttingPage }))),
      },
      {
        key: "module:boucherie:freshness",
        labelKey: "boucherie.nav.freshness",
        icon: IconBag,
        permission: "manage_stock",
        Page: lazy(() => import("../features/boucherie/ButcherFreshnessPage").then((m) => ({ default: m.ButcherFreshnessPage }))),
      },
      {
        // La balance (codes PLU, étiquettes) est celle du supermarché : même écran, mêmes tables.
        key: "module:boucherie:scale",
        labelKey: "supermarche.nav.scale",
        icon: IconBox,
        permission: "manage_products",
        Page: lazy(() => import("../features/supermarche/SupermarcheScalePage").then((m) => ({ default: m.SupermarcheScalePage }))),
      },
    ],
  },
  {
    id: "volaille",
    labelKey: "settings.business.sectorVolaille",
    starterPack: "generic",
    tabs: [
      {
        key: "module:volaille:flocks",
        labelKey: "volaille.nav.flocks",
        icon: IconLayers,
        permission: "manage_stock",
        Page: lazy(() => import("../features/volaille/FlocksPage").then((m) => ({ default: m.FlocksPage }))),
      },
      {
        key: "module:volaille:packs",
        labelKey: "volaille.nav.packs",
        icon: IconLayers,
        permission: "manage_products",
        Page: lazy(() => import("../features/quincaillerie/QuincailleriePricingPage").then((m) => ({ default: m.QuincailleriePricingPage }))),
      },
    ],
  },
  {
    id: "quincaillerie",
    labelKey: "settings.business.sectorQuincaillerie",
    starterPack: "generic",
    professionalCustomers: true,
    tabs: [packagingTab("quincaillerie")],
  },
  {
    id: "materiaux",
    labelKey: "settings.business.sectorMateriaux",
    starterPack: "generic",
    SalePanel: lazy(() => import("../features/materiaux/MateriauxSalePanel").then((m) => ({ default: m.MateriauxSalePanel }))),
    tabs: [
      {
        key: "module:materiaux:pickups",
        labelKey: "materiaux.nav.pickups",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/materiaux/MateriauxPickupsPage").then((m) => ({ default: m.MateriauxPickupsPage }))),
      },
      {
        key: "module:materiaux:orders",
        labelKey: "materiaux.nav.orders",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/materiaux/MateriauxOrdersPage").then((m) => ({ default: m.MateriauxOrdersPage }))),
      },
    ],
  },
  {
    id: "location",
    labelKey: "settings.business.sectorLocation",
    starterPack: "generic",
    tabs: [
      {
        key: "module:location:bookings",
        labelKey: "location.nav.bookings",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/location/LocationBookingsPage").then((m) => ({ default: m.LocationBookingsPage }))),
      },
      {
        key: "module:location:items",
        labelKey: "location.nav.items",
        icon: IconLayers,
        permission: "manage_products",
        Page: lazy(() => import("../features/location/LocationItemsPage").then((m) => ({ default: m.LocationItemsPage }))),
      },
    ],
  },
  {
    id: "salon",
    labelKey: "settings.business.sectorSalon",
    starterPack: "generic",
    tabs: [
      {
        key: "module:salon:appointments",
        labelKey: "salon.nav.appointments",
        icon: IconBag,
        permission: "manage_sales",
        Page: lazy(() => import("../features/salon/SalonAppointmentsPage").then((m) => ({ default: m.SalonAppointmentsPage }))),
      },
      {
        key: "module:salon:services",
        labelKey: "salon.nav.services",
        icon: IconLayers,
        permission: "manage_products",
        Page: lazy(() => import("../features/salon/SalonServicesPage").then((m) => ({ default: m.SalonServicesPage }))),
      },
      {
        key: "module:salon:commissions",
        labelKey: "salon.nav.commissions",
        icon: IconPercent,
        permission: "manage_expenses",
        Page: lazy(() => import("../features/salon/SalonCommissionsPage").then((m) => ({ default: m.SalonCommissionsPage }))),
      },
    ],
  },
  {
    id: "lavage",
    labelKey: "settings.business.sectorLavage",
    starterPack: "generic",
    tabs: [
      {
        key: "module:lavage:queue",
        labelKey: "lavage.nav.queue",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/lavage/WashQueuePage").then((m) => ({ default: m.WashQueuePage }))),
      },
      // Prestations et commissions des laveurs : les écrans et les tables du salon.
      {
        key: "module:lavage:services",
        labelKey: "salon.nav.services",
        icon: IconLayers,
        permission: "manage_products",
        Page: lazy(() => import("../features/salon/SalonServicesPage").then((m) => ({ default: m.SalonServicesPage }))),
      },
      {
        key: "module:lavage:commissions",
        labelKey: "salon.nav.commissions",
        icon: IconPercent,
        permission: "manage_expenses",
        Page: lazy(() => import("../features/salon/SalonCommissionsPage").then((m) => ({ default: m.SalonCommissionsPage }))),
      },
    ],
  },
  {
    id: "boissons",
    SalePanel: lazy(() => import("../features/boissons/BoissonsSalePanel").then((m) => ({ default: m.BoissonsSalePanel }))),
    labelKey: "settings.business.sectorBoissons",
    starterPack: "generic",
    tabs: [
      {
        key: "module:boissons:sale",
        labelKey: "boissons.nav.sale",
        icon: IconCart,
        permission: "manage_sales",
        Page: lazy(() => import("../features/boissons/BoissonsSalePage").then((m) => ({ default: m.BoissonsSalePage }))),
      },
      {
        key: "module:boissons:tabs",
        labelKey: "boissons.nav.tabs",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/boissons/BoissonsTabsPage").then((m) => ({ default: m.BoissonsTabsPage }))),
      },
      {
        key: "module:boissons:receive",
        labelKey: "boissons.nav.receive",
        icon: IconBag,
        permission: "manage_purchases",
        Page: lazy(() => import("../features/boissons/BoissonsReceivePage").then((m) => ({ default: m.BoissonsReceivePage }))),
      },
      {
        key: "module:boissons:containers",
        labelKey: "boissons.nav.containers",
        icon: IconLayers,
        permission: "manage_stock",
        Page: lazy(() => import("../features/boissons/BoissonsContainersPage").then((m) => ({ default: m.BoissonsContainersPage }))),
      },
      {
        key: "module:boissons:deposits",
        labelKey: "boissons.nav.deposits",
        icon: IconBox,
        permission: "manage_stock",
        Page: lazy(() => import("../features/boissons/BoissonsDepositsPage").then((m) => ({ default: m.BoissonsDepositsPage }))),
      },
    ],
  },
  {
    id: "garage",
    labelKey: "settings.business.sectorGarage",
    starterPack: "generic",
    tabs: [
      {
        key: "module:garage:orders",
        labelKey: "garage.nav.orders",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/garage/GarageOrdersPage").then((m) => ({ default: m.GarageOrdersPage }))),
      },
      {
        key: "module:garage:vehicles",
        labelKey: "garage.nav.vehicles",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/garage/GarageVehiclesPage").then((m) => ({ default: m.GarageVehiclesPage }))),
      },
      // Commissions des mécaniciens : les employés, taux et versements du salon.
      {
        key: "module:garage:commissions",
        labelKey: "salon.nav.commissions",
        icon: IconPercent,
        permission: "manage_expenses",
        Page: lazy(() => import("../features/salon/SalonCommissionsPage").then((m) => ({ default: m.SalonCommissionsPage }))),
      },
    ],
  },
  {
    id: "couture",
    labelKey: "settings.business.sectorCouture",
    starterPack: "generic",
    tabs: [
      {
        key: "module:couture:orders",
        labelKey: "couture.nav.orders",
        icon: IconHanger,
        permission: "manage_sales",
        Page: lazy(() => import("../features/couture/CoutureOrdersPage").then((m) => ({ default: m.CoutureOrdersPage }))),
      },
      {
        key: "module:couture:measures",
        labelKey: "couture.nav.measures",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/couture/CoutureMeasuresPage").then((m) => ({ default: m.CoutureMeasuresPage }))),
      },
      {
        key: "module:couture:tailors",
        labelKey: "couture.nav.tailors",
        icon: IconCoins,
        permission: "manage_expenses",
        Page: lazy(() => import("../features/couture/CoutureTailorsPage").then((m) => ({ default: m.CoutureTailorsPage }))),
      },
    ],
  },
  {
    id: "auberge",
    labelKey: "settings.business.sectorAuberge",
    starterPack: "generic",
    tabs: [
      {
        key: "module:auberge:rooms",
        labelKey: "auberge.nav.rooms",
        icon: IconLayers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/auberge/AubergeRoomsPage").then((m) => ({ default: m.AubergeRoomsPage }))),
      },
      {
        key: "module:auberge:bookings",
        labelKey: "auberge.nav.bookings",
        icon: IconUsers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/auberge/AubergeBookingsPage").then((m) => ({ default: m.AubergeBookingsPage }))),
      },
      {
        key: "module:auberge:register",
        labelKey: "auberge.nav.register",
        icon: IconBag,
        permission: "manage_sales",
        Page: lazy(() => import("../features/auberge/AubergeRegisterPage").then((m) => ({ default: m.AubergeRegisterPage }))),
      },
    ],
  },
  {
    id: "grossiste",
    labelKey: "settings.business.sectorGrossiste",
    starterPack: "generic",
    tabs: [
      {
        key: "module:grossiste:credit",
        labelKey: "grossiste.nav.credit",
        icon: IconUsers,
        permission: "manage_sales",
        Page: lazy(() => import("../features/grossiste/CreditPage").then((m) => ({ default: m.CreditPage }))),
      },
      {
        key: "module:grossiste:orders",
        labelKey: "grossiste.nav.orders",
        icon: IconCart,
        permission: "manage_sales",
        Page: lazy(() => import("../features/grossiste/OrdersPage").then((m) => ({ default: m.OrdersPage }))),
      },
      {
        key: "module:grossiste:tours",
        labelKey: "grossiste.nav.tours",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/grossiste/ToursPage").then((m) => ({ default: m.ToursPage }))),
      },
      {
        key: "module:grossiste:commissions",
        labelKey: "grossiste.nav.commissions",
        icon: IconPercent,
        permission: "manage_expenses",
        Page: lazy(() => import("../features/grossiste/CommissionsPage").then((m) => ({ default: m.CommissionsPage }))),
      },
      packagingTab("grossiste"),
    ],
  },
  // Point Mobile Money seul : l'onglet est celui du module générique « mobile_money », ajoutable à toute activité.
  { id: "mobile_money", labelKey: "settings.business.sectorMobileMoney", tabs: [] },
  {
    id: "gaz",
    labelKey: "settings.business.sectorGaz",
    SalePanel: lazy(() => import("../features/gas/GasSalePanel").then((m) => ({ default: m.GasSalePanel }))),
    professionalCustomers: true,
    mobileAccounts: MOBILE_OPERATORS.map((op) => ({ id: op, labelKey: `gas.treasury.operator.${op}` })),
    shortcuts: [
      { labelKey: "gas.home.sell", icon: IconCart, target: "module:gaz:sale", permission: "manage_sales" },
      { labelKey: "gas.home.receive", icon: IconTruck, target: "module:gaz:receive", permission: "manage_purchases" },
      { labelKey: "gas.home.collect", icon: IconCoins, target: "credits", permission: "manage_credits" },
      // La fermeture de caisse est sur l'écran Ventes.
      { labelKey: "gas.home.close", icon: IconWallet, target: "sales", permission: "manage_sales" },
    ],
    DashboardCard: lazy(() => import("../features/gas/GasAccountsCard").then((m) => ({ default: m.GasAccountsCard }))),
    tabs: [
      {
        key: "module:gaz:stock",
        labelKey: "gas.nav.stock",
        icon: IconLayers,
        permission: "manage_stock",
        Page: lazy(() => import("../features/gas/GasStockPage").then((m) => ({ default: m.GasStockPage }))),
      },
      {
        key: "module:gaz:count",
        labelKey: "gas.nav.count",
        icon: IconLayers,
        permission: "manage_stock",
        Page: lazy(() => import("../features/gas/GasCountPage").then((m) => ({ default: m.GasCountPage }))),
      },
      {
        key: "module:gaz:sale",
        group: "daily",
        labelKey: "gas.nav.sale",
        icon: IconCart,
        permission: "manage_sales",
        Page: lazy(() => import("../features/gas/GasSalePage").then((m) => ({ default: m.GasSalePage }))),
      },
      {
        key: "module:gaz:deliveries",
        group: "daily",
        labelKey: "gas.nav.deliveries",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/gas/GasDeliveriesPage").then((m) => ({ default: m.GasDeliveriesPage }))),
      },
      {
        key: "module:gaz:tours",
        group: "daily",
        labelKey: "gas.nav.tours",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/gas/GasToursPage").then((m) => ({ default: m.GasToursPage }))),
      },
      {
        key: "module:gaz:treasury",
        group: "finance",
        labelKey: "gas.nav.treasury",
        icon: IconCoins,
        permission: "approve_actions",
        Page: lazy(() => import("../features/gas/GasTreasuryPage").then((m) => ({ default: m.GasTreasuryPage }))),
      },
      {
        key: "module:gaz:audit",
        group: "finance",
        labelKey: "gas.nav.audit",
        icon: IconLayers,
        permission: "approve_actions",
        Page: lazy(() => import("../features/gas/GasAuditPage").then((m) => ({ default: m.GasAuditPage }))),
      },
      {
        key: "module:gaz:payroll",
        group: "finance",
        labelKey: "gas.nav.payroll",
        icon: IconCoins,
        permission: "manage_payroll",
        Page: lazy(() => import("../features/gas/GasPayrollPage").then((m) => ({ default: m.GasPayrollPage }))),
      },
      {
        key: "module:gaz:receive",
        group: "daily",
        labelKey: "gas.nav.receive",
        icon: IconBag,
        permission: "manage_purchases",
        Page: lazy(() => import("../features/gas/GasReceivePage").then((m) => ({ default: m.GasReceivePage }))),
      },
      {
        key: "module:gaz:search",
        labelKey: "gas.nav.search",
        icon: IconUsers,
        permission: "manage_sales",
        group: "daily",
        Page: lazy(() => import("../features/gas/GasSearchPage").then((m) => ({ default: m.GasSearchPage }))),
      },
      {
        key: "module:gaz:sellers",
        labelKey: "gas.nav.sellers",
        icon: IconUsers,
        permission: "manage_payroll",
        group: "finance",
        Page: lazy(() => import("../features/gas/GasSellersPage").then((m) => ({ default: m.GasSellersPage }))),
      },
      {
        key: "module:gaz:results",
        labelKey: "gas.nav.results",
        icon: IconWallet,
        permission: "view_reports",
        group: "finance",
        Page: lazy(() => import("../features/gas/GasResultsPage").then((m) => ({ default: m.GasResultsPage }))),
      },
      {
        key: "module:gaz:debts",
        labelKey: "gas.nav.debts",
        icon: IconWallet,
        permission: "manage_expenses",
        group: "finance",
        Page: lazy(() => import("../features/gas/GasDebtsPage").then((m) => ({ default: m.GasDebtsPage }))),
      },
      {
        key: "module:gaz:clients",
        labelKey: "gas.nav.clients",
        icon: IconUsers,
        permission: "manage_credits",
        Page: lazy(() => import("../features/gas/GasClientsPage").then((m) => ({ default: m.GasClientsPage }))),
      },
      {
        key: "module:gaz:deposits",
        labelKey: "gas.nav.deposits",
        icon: IconBox,
        permission: "manage_stock",
        Page: lazy(() => import("../features/gas/GasDepositsPage").then((m) => ({ default: m.GasDepositsPage }))),
      },
    ],
  },
];

export function getActivityModule(sectorType: string | null | undefined): ActivityModule | undefined {
  return ACTIVITY_MODULES.find((m) => m.id === sectorType);
}

export function getModuleTabs(sectorType: string | null | undefined): ModuleTabDef[] {
  return getActivityModule(sectorType)?.tabs ?? [];
}

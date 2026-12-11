import type { Permission } from "@gestion-boutique/core";
import { lazy, type ComponentType, type LazyExoticComponent } from "react";
import { IconBag, IconBox, IconCart, IconLayers, IconTruck, type IconProps } from "../components/icons";

// Registre des modules d'activité côté interface. Pour ajouter un métier (pressing, supermarché…) :
// 1. écrire ses services dans packages/core/src/modules/<id>/ et ses tables en migration ;
// 2. déclarer ici ses onglets ; 3. ajouter son secteur dans features/settings/sectorTypes.ts.
// Aucun autre fichier du cœur n'a besoin de connaître le module : la navigation et le routage lisent ce registre.

export interface ModuleTabDef {
  /** Clé d'onglet complète, toujours de la forme `module:<id>:<page>`. */
  key: `module:${string}`;
  /** Clé i18n du libellé de l'onglet. */
  labelKey: string;
  icon: ComponentType<IconProps>;
  /** null = visible de tous ceux qui voient le module. */
  permission: Permission | null;
  Page: LazyExoticComponent<ComponentType>;
}

export interface ActivityModule {
  id: string;
  tabs: ModuleTabDef[];
}

export const ACTIVITY_MODULES: ActivityModule[] = [
  {
    id: "gaz",
    tabs: [
      {
        key: "module:gaz:stock",
        labelKey: "gas.nav.stock",
        icon: IconLayers,
        permission: "manage_stock",
        Page: lazy(() => import("../features/gas/GasStockPage").then((m) => ({ default: m.GasStockPage }))),
      },
      {
        key: "module:gaz:sale",
        labelKey: "gas.nav.sale",
        icon: IconCart,
        permission: "manage_sales",
        Page: lazy(() => import("../features/gas/GasSalePage").then((m) => ({ default: m.GasSalePage }))),
      },
      {
        key: "module:gaz:deliveries",
        labelKey: "gas.nav.deliveries",
        icon: IconTruck,
        permission: "manage_sales",
        Page: lazy(() => import("../features/gas/GasDeliveriesPage").then((m) => ({ default: m.GasDeliveriesPage }))),
      },
      {
        key: "module:gaz:receive",
        labelKey: "gas.nav.receive",
        icon: IconBag,
        permission: "manage_purchases",
        Page: lazy(() => import("../features/gas/GasReceivePage").then((m) => ({ default: m.GasReceivePage }))),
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

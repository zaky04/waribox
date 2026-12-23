import { describe, expect, it } from "vitest";
import {
  ACTIVITY_PROFILES,
  ALL_GENERIC_MODULES,
  getInitialModuleFlags,
  getOfferedModules,
  getVisibleModules,
  isModuleRequired,
  moduleFlagsToSettings,
} from "./activities";

describe("profils d'activité", () => {
  it("chaque module obligatoire ou coché d'avance est aussi proposé, sans doublon entre les trois listes", () => {
    for (const p of ACTIVITY_PROFILES) {
      const all = [...p.required, ...p.suggested, ...p.optional];
      expect(new Set(all).size, p.id).toBe(all.length);
      for (const m of all) expect(ALL_GENERIC_MODULES, `${p.id}/${m}`).toContain(m);
    }
  });

  it("pressing : bons de service obligatoires, ni stock ni achats proposés, ventes/produits proposés mais décochés", () => {
    expect(getOfferedModules("pressing")).toEqual(["sales", "products", "service_orders", "multi_store", "customers", "quotes", "expenses", "controls", "mobile_money"]);
    const flags = getInitialModuleFlags("pressing");
    expect(flags.service_orders).toBe(true);
    expect(flags.sales).toBe(false);
    expect(flags.stock).toBe(false);
    expect(isModuleRequired("pressing", "service_orders")).toBe(true);
    expect(isModuleRequired("pressing", "sales")).toBe(false);
  });

  it("boutique : stock, achats et promotions cochés, bons de service non proposés", () => {
    const flags = getInitialModuleFlags("boutique");
    expect(flags).toMatchObject({ sales: true, products: true, stock: true, purchases: true, promotions: true, service_orders: false });
    expect(getOfferedModules("boutique")).not.toContain("service_orders");
  });

  it("supermarché : stock, fournisseurs et achats obligatoires, promotions cochées, bons de service non proposés", () => {
    const flags = getInitialModuleFlags("supermarche");
    expect(flags).toMatchObject({ sales: true, products: true, stock: true, suppliers: true, purchases: true, promotions: true, service_orders: false, multi_store: false });
    expect(isModuleRequired("supermarche", "stock")).toBe(true);
    expect(isModuleRequired("supermarche", "promotions")).toBe(false);
    expect(getOfferedModules("supermarche")).not.toContain("service_orders");
  });

  it("l'option multi-boutique est proposée à toutes les activités mais jamais cochée d'avance", () => {
    for (const p of ACTIVITY_PROFILES) {
      expect(getOfferedModules(p.id), p.id).toContain("multi_store");
      expect(getInitialModuleFlags(p.id).multi_store, p.id).toBe(false);
    }
  });

  it("gaz : stock, fournisseurs et achats obligatoires", () => {
    for (const m of ["sales", "products", "stock", "suppliers", "purchases"] as const) expect(isModuleRequired("gaz", m)).toBe(true);
  });

  it("activité inconnue ou absente : tout est proposé, préréglage historique", () => {
    for (const s of [null, undefined, "", "cordonnerie"]) {
      expect(getOfferedModules(s)).toEqual([...ALL_GENERIC_MODULES]);
      expect(getInitialModuleFlags(s)).toMatchObject({ sales: true, stock: true, service_orders: false, promotions: false, multi_store: false });
    }
  });

  it("Paramètres : un module déjà actif reste visible même hors activité ; « tout afficher » montre tout", () => {
    const current = { service_orders: true };
    expect(getVisibleModules("boutique", current)).toContain("service_orders");
    expect(getVisibleModules("boutique", {})).not.toContain("service_orders");
    expect(getVisibleModules("boutique", {}, true)).toEqual([...ALL_GENERIC_MODULES]);
  });

  it("drapeaux → réglages business_settings", () => {
    const s = moduleFlagsToSettings(getInitialModuleFlags("pressing"));
    expect(s).toEqual({
      enableSales: false,
      enableProducts: false,
      enableStock: false,
      enableSuppliers: false,
      enablePurchases: false,
      enableServiceOrders: true,
      enablePromotions: false,
      multiStoreEnabled: false,
      enableCustomers: true,
      enableQuotes: false,
      enableExpenses: true,
      enableControls: true,
      enableMobileMoney: false,
    });
  });

  it("modules du quotidien : cochés d'avance partout sauf le devis ; un client de gaz est obligatoire ; jamais perdus sur une base existante", () => {
    for (const a of ["boutique", "pharmacie", "restaurant", "pressing", "boulangerie", "quincaillerie", "gaz"]) {
      const f = getInitialModuleFlags(a);
      expect(f.customers, a).toBe(true);
      expect(f.expenses, a).toBe(true);
      expect(f.controls, a).toBe(true);
      expect(f.quotes, a).toBe(false);
      expect(getOfferedModules(a), a).toContain("quotes");
    }
    expect(isModuleRequired("gaz", "customers")).toBe(true);
    // activité inconnue : l'historique (tout visible, devis compris)
    expect(getInitialModuleFlags("cordonnerie")).toMatchObject({ customers: true, quotes: true, expenses: true, controls: true });
  });
});

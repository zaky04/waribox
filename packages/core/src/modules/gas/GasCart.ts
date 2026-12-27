import { t } from "@gestion-boutique/i18n";
import { roundMoney } from "../../domain/money";
import { gasUnitPrice, type GasCustomerPricing } from "./gasPricing";
import type { GasSaleData } from "./GasSaleExtension";

// Panier de l'écran Vente gaz : des lignes (modèle, façon de vendre, quantité) deviennent les articles de la vente et la
// saisie `extensions.gaz`, qui n'admet qu'une entrée par variante. Pur : le crochet de vente revérifie tout.

export type GasCartMode = "exchange" | "deposit" | "loan" | "troc";

export interface GasCartLine {
  productId: number;
  mode: GasCartMode;
  /** Modèle de la vide rapportée (troc seulement). */
  trocProductId?: number;
  quantity: number;
}

export interface GasCartModel {
  productId: number;
  variantId: number | null;
  salePrice: number;
  depositAmount: number;
  trocSurcharge: number;
  wholesalePrice?: number;
  wholesaleMinQty?: number;
}

export interface GasCartSale {
  items: { variantId: number; quantity: number; unitPrice: number }[];
  lines: GasSaleData["lines"];
  /** Chiffre d'affaires, suppléments de troc compris. */
  gasTotal: number;
  /** Encaissé à part, jamais dans le total de la vente. */
  depositTotal: number;
  needsCustomer: boolean;
}

export function buildGasCart(cart: GasCartLine[], models: GasCartModel[], pricing: GasCustomerPricing = {}): GasCartSale {
  const sale: GasCartSale = { items: [], lines: [], gasTotal: 0, depositTotal: 0, needsCustomer: false };
  for (const productId of new Set(cart.map((l) => l.productId))) {
    const model = models.find((m) => m.productId === productId);
    if (!model || model.variantId == null) throw new Error(t("gas.errors.productNotFound"));
    const mine = cart.filter((l) => l.productId === productId);
    if (!mine.every((l) => Number.isInteger(l.quantity) && l.quantity > 0)) throw new Error(t("gas.errors.quantityPositive"));
    const count = (mode: GasCartMode) => mine.filter((l) => l.mode === mode).reduce((n, l) => n + l.quantity, 0);
    const quantity = mine.reduce((n, l) => n + l.quantity, 0);
    const deposits = count("deposit");
    const loans = count("loan");
    const troc = count("troc");

    let unitPrice = gasUnitPrice(model, quantity, pricing).price;
    if (troc > 0) {
      const given = new Set(mine.map((l) => (l.mode === "troc" ? l.trocProductId : undefined)));
      // Le prix unitaire porte le supplément du modèle rendu : un seul modèle rendu, et rien d'autre sur ce modèle.
      if (troc !== quantity || given.size !== 1) throw new Error(t("gas.errors.trocAlone"));
      const other = models.find((m) => m.productId === mine[0]!.trocProductId);
      if (!other) throw new Error(t("gas.errors.trocModel"));
      unitPrice += other.trocSurcharge;
      sale.lines.push({ variantId: model.variantId, mode: "troc", trocProductId: other.productId });
    } else {
      sale.lines.push({ variantId: model.variantId, mode: "exchange", deposits, loans });
    }
    sale.items.push({ variantId: model.variantId, quantity, unitPrice });
    sale.gasTotal = roundMoney(sale.gasTotal + unitPrice * quantity);
    sale.depositTotal = roundMoney(sale.depositTotal + model.depositAmount * deposits);
    if (deposits > 0 || loans > 0) sale.needsCustomer = true;
  }
  return sale;
}

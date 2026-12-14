import type { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { roundMoney } from "../domain/money";
import type { FneInvoiceItem, FneInvoicePayload, FnePaymentMethod, FneTaxCode } from "./fneTypes";

// Le montant de remise de WariBox est un MONTANT ABSOLU (item et vente),
// alors que la FNE attend un POURCENTAGE 0-100 — voir CLAUDE.md. Convertit
// et plafonne à 100 (une remise mal saisie ne doit jamais faire échouer la
// certification pour une raison aussi évitable qu'un dépassement d'arrondi).
function toDiscountPercent(discountAmount: number, baseAmount: number): number | undefined {
  if (discountAmount <= 0 || baseAmount <= 0) return undefined;
  return Math.min(100, (discountAmount / baseAmount) * 100);
}

// La FNE attend un CODE de taxe (TVA/TVAB/TVAC/TVAD), WariBox un taux
// numérique par ligne — mapping best-effort, jamais vérifié contre la vraie
// API (voir CLAUDE.md). 0% est mappé sur TVAC (exonération conventionnelle)
// par défaut faute de moyen de distinguer TVAC/TVAD depuis un simple taux —
// à ajuster ici (fonction isolée) si la vraie API se comporte autrement.
export function mapTaxRateToFneCode(taxRate: number): FneTaxCode {
  if (taxRate >= 18) return "TVA";
  if (taxRate >= 9) return "TVAB";
  return "TVAC";
}

const FNE_TAX_RATES: Record<FneTaxCode, number> = { TVA: 18, TVAB: 9, TVAC: 0, TVAD: 0 };

// La FNE attend le prix unitaire HORS TAXE (`amount` : « Prix unitaire HT » dans la procédure API de la DGI) et ajoute
// elle-même la TVA du code ; WariBox saisit des prix TTC. Un taux sans code FNE est refusé : la facture certifiée
// aurait une TVA différente de celle de la vente.
function unitPriceExcludingTax(unitPrice: number, taxRate: number): number {
  if (FNE_TAX_RATES[mapTaxRateToFneCode(taxRate)] !== taxRate) {
    throw new Error(t("coreErrors.fne.unknownTaxRate", { rate: taxRate }));
  }
  return Math.round(((unitPrice * 100) / (100 + taxRate)) * 1e6) / 1e6;
}

// Valeurs de la procédure API de la DGI (annexe 1). La FNE n'en prend qu'une par facture : une part réglée plus tard
// donne « à terme », sinon le mode du plus gros paiement. Sans paiement à la vente (acompte antérieur) : espèces.
const FNE_PAYMENT_METHODS: Record<string, FnePaymentMethod> = {
  cash: "cash",
  card: "card",
  mobile_money: "mobile-money",
  credit: "deferred",
};

export function fnePaymentMethod(payments: Array<{ method: string; amount: number }>, hasDeferredPart: boolean): FnePaymentMethod {
  if (hasDeferredPart) return "deferred";
  const byMethod = new Map<string, number>();
  for (const p of payments) byMethod.set(p.method, (byMethod.get(p.method) ?? 0) + p.amount);
  const [main] = [...byMethod.entries()].sort((a, b) => b[1] - a[1]);
  return FNE_PAYMENT_METHODS[main?.[0] ?? "cash"] ?? "cash";
}

export interface FneCustomerLike {
  fullName: string;
  phone: string | null;
  email: string | null;
  ncc?: string | null;
}

export interface FneBusinessSettingsLike {
  phone: string | null;
  email: string | null;
  fneEstablishment: string | null;
  fnePointOfSale: string | null;
}

/**
 * Construit le payload de certification FNE à partir d'une vente déjà
 * enregistrée. Pas d'appel réseau ici (voir apps/web/src/features/fne pour
 * l'appel HTTP réel) — même séparation que packages/core/src/sync/syncEvents.ts
 * vs apps/web/src/features/network.
 *
 * Repli client de passage : la FNE exige clientPhone/clientEmail non vides
 * même en B2C, alors qu'une vente WariBox peut être entièrement anonyme
 * (voir CustomersService.findOrCreateCustomerByName, qui ne collecte jamais
 * ni téléphone ni email) — on utilise alors le téléphone/email de
 * l'ENTREPRISE elle-même (business_settings, quasi toujours renseignés) au
 * lieu d'inventer une donnée. Voir CLAUDE.md pour cette décision.
 */
export function buildFneInvoicePayload(
  sale: typeof schema.sales.$inferSelect,
  items: Array<typeof schema.saleItems.$inferSelect & { name: string }>,
  customer: FneCustomerLike | null,
  businessSettings: FneBusinessSettingsLike,
  paymentMethod: FnePaymentMethod,
): FneInvoicePayload {
  const itemsTotal = items.reduce((sum, item) => sum + item.total, 0);
  // La remise sur la facture s'exprime en % du total APRÈS les remises de ligne : sur le brut, la FNE appliquerait un
  // pourcentage trop petit et taxerait un montant supérieur à celui de la vente.
  const invoiceDiscount = toDiscountPercent(sale.discount, itemsTotal);
  // Frais de livraison : dans le total de la vente mais sur aucune ligne. La procédure de la DGI n'a pas de champ
  // dédié : une ligne à part, sans TVA comme dans WariBox. La remise ne les concerne pas ; elle est alors reportée
  // ligne par ligne (la remise globale de la FNE les toucherait aussi).
  const deliveryFee = roundMoney(sale.total - Math.max(0, roundMoney(itemsTotal - sale.discount)));
  const hasDelivery = deliveryFee > 0.005;

  const fneItems: FneInvoiceItem[] = items.map((item) => {
    const lineDiscount = toDiscountPercent(item.discount, item.quantity * item.unitPrice);
    const combined =
      hasDelivery && invoiceDiscount ? 100 - ((100 - (lineDiscount ?? 0)) * (100 - invoiceDiscount)) / 100 : lineDiscount;
    return {
      description: item.name,
      quantity: item.quantity,
      amount: unitPriceExcludingTax(item.unitPrice, item.taxRate),
      taxes: [mapTaxRateToFneCode(item.taxRate)],
      discount: combined,
    };
  });
  if (hasDelivery) {
    fneItems.push({ description: t("documents.fne.deliveryFee"), quantity: 1, amount: deliveryFee, taxes: ["TVAC"] });
  }

  // « B2B : le client est une entreprise ou un professionnel possédant un NCC » ; sans NCC, particulier.
  const clientNcc = customer?.ncc?.trim();

  return {
    invoiceType: "sale",
    paymentMethod,
    template: clientNcc ? "B2B" : "B2C",
    ...(clientNcc ? { clientNcc } : {}),
    pointOfSale: businessSettings.fnePointOfSale ?? "",
    establishment: businessSettings.fneEstablishment ?? "",
    clientCompanyName: customer?.fullName ?? t("syscohadaLabels.walkInCustomer"),
    clientPhone: customer?.phone ?? businessSettings.phone ?? "",
    clientEmail: customer?.email ?? businessSettings.email ?? "",
    isRne: false,
    items: fneItems,
    discount: hasDelivery ? undefined : invoiceDiscount,
    foreignCurrency: "",
    foreignCurrencyRate: 0,
  };
}

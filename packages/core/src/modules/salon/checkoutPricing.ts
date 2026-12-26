import { roundMoney } from "../../domain/money";

// Ce que coûte un encaissement de rendez-vous : mêmes règles que la caisse (la meilleure promotion « produit » par
// ligne, puis la meilleure promotion « facture » sur ce qui reste, puis la remise saisie et les points). Fonction pure,
// partagée par l'écran et par `checkoutAppointment` : le total affiché est celui qui sera encaissé.

export interface CheckoutLine {
  productId: number;
  quantity: number;
  unitPrice: number;
}

export interface CheckoutPromotion {
  id: number;
  scope: string;
  discountPercent: number;
  productIds: number[];
}

export interface CheckoutPrice {
  /** Remise de promotion « produit » de chaque ligne, dans l'ordre. */
  lineDiscounts: number[];
  subtotal: number;
  invoicePromoDiscount: number;
  /** Points réellement utilisables parmi ceux demandés, et leur valeur. */
  redeemPoints: number;
  pointsDiscount: number;
  total: number;
  /** Valeur de la prestation offerte, comprise dans la remise de sa ligne. */
  freeAmount: number;
}

export function priceCheckout(input: {
  lines: CheckoutLine[];
  promotions: CheckoutPromotion[];
  /** Promotions cochées par le caissier. */
  promotionIds: number[];
  discount?: number;
  redeemPoints?: number;
  /** Points détenus par le client choisi (0 = aucun client). */
  availablePoints?: number;
  loyaltyRatio?: number;
  /** Ligne dont une unité est offerte (fidélité lavage). */
  freeLine?: number;
}): CheckoutPrice {
  const checked = input.promotions.filter((p) => input.promotionIds.includes(p.id));
  const best = (rows: CheckoutPromotion[]) => rows.reduce((max, p) => Math.max(max, p.discountPercent), 0);
  const percent = (line: CheckoutLine) => best(checked.filter((p) => p.scope === "product" && p.productIds.includes(line.productId))) / 100;
  const lineDiscounts = input.lines.map((line) => roundMoney(line.quantity * line.unitPrice * percent(line)));
  // Une unité offerte, au prix après sa promotion.
  const free = input.freeLine == null ? undefined : input.lines[input.freeLine];
  const freeAmount = free ? roundMoney(free.unitPrice * (1 - percent(free))) : 0;
  if (free) lineDiscounts[input.freeLine!] = roundMoney(lineDiscounts[input.freeLine!]! + freeAmount);
  const subtotal = roundMoney(input.lines.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0));
  const itemsTotal = roundMoney(subtotal - lineDiscounts.reduce((sum, d) => sum + d, 0));
  const invoicePromoDiscount = roundMoney(itemsTotal * (best(checked.filter((p) => p.scope === "invoice")) / 100));
  const beforePoints = roundMoney(Math.max(0, itemsTotal - invoicePromoDiscount - (input.discount ?? 0)));
  const ratio = input.loyaltyRatio ?? 0;
  const redeemPoints =
    ratio > 0 ? Math.max(0, Math.min(input.redeemPoints ?? 0, input.availablePoints ?? 0, Math.floor(beforePoints * ratio))) : 0;
  const pointsDiscount = ratio > 0 ? redeemPoints / ratio : 0;
  return { freeAmount, lineDiscounts, subtotal, invoicePromoDiscount, redeemPoints, pointsDiscount, total: roundMoney(Math.max(0, beforePoints - pointsDiscount)) };
}

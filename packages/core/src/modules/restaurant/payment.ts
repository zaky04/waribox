import { roundMoney } from "../../domain/money";

// Ce qu'un encaissement prend d'une commande (logique pure, partagée par l'écran, `payOrder` et le contrôle dans la
// transaction de la vente).

/** `lines` : des plats choisis ; `equal` : une part parmi les `parts` qui restent à payer (celle-ci comprise). */
export type OrderSplit =
  | { kind: "lines"; lines: { lineId: number; quantity: number }[] }
  | { kind: "equal"; parts: number };

export interface PayableLine {
  id: number;
  variantId: number;
  quantity: number;
  unitPrice: number;
  sent: boolean;
}

export interface Portion {
  lineId: number;
  variantId: number;
  quantity: number;
}

export interface PaymentPlan {
  portions: Portion[];
  amount: number;
  /** Tout ce qui reste est pris : la commande se clôt. */
  everything: boolean;
}

export const MAX_SHARES = 50;
const EPSILON = 1e-9;
/** Neuf décimales : de quoi retrouver un montant au centime après multiplication par le prix. */
export const roundQuantity = (n: number) => Math.round(n * 1e9) / 1e9;

export type PaymentPlanError = "orderEmpty" | "selectionInvalid" | "unsentSplit" | "sharesInvalid";

/** `decimals` : décimales de la devise (une part en francs CFA est un nombre entier). */
export function planPayment(lines: PayableLine[], split: OrderSplit | undefined, decimals: number): PaymentPlan | PaymentPlanError {
  if (lines.length === 0) return "orderEmpty";
  const value = (quantity: number, unitPrice: number) => roundMoney(quantity * unitPrice);
  const total = roundMoney(lines.reduce((s, l) => s + value(l.quantity, l.unitPrice), 0));
  const all = (): PaymentPlan => ({ portions: lines.map((l) => ({ lineId: l.id, variantId: l.variantId, quantity: l.quantity })), amount: total, everything: true });
  if (!split) return all();

  let portions: Portion[];
  if (split.kind === "lines") {
    portions = [];
    const seen = new Set<number>();
    for (const wanted of split.lines) {
      const line = lines.find((l) => l.id === wanted.lineId);
      if (!line || seen.has(wanted.lineId) || !(wanted.quantity > 0) || wanted.quantity > line.quantity + EPSILON) return "selectionInvalid";
      seen.add(wanted.lineId);
      const quantity = wanted.quantity >= line.quantity - EPSILON ? line.quantity : roundQuantity(wanted.quantity);
      portions.push({ lineId: line.id, variantId: line.variantId, quantity });
    }
    if (portions.length === 0) return "selectionInvalid";
  } else {
    if (!Number.isInteger(split.parts) || split.parts < 1 || split.parts > MAX_SHARES) return "sharesInvalid";
    const factor = 10 ** decimals;
    const target = Math.round((total / split.parts) * factor) / factor;
    if (split.parts === 1 || target >= total) return all();
    if (target <= 0) return "sharesInvalid";
    // La part est remplie ligne après ligne ; seule la dernière touchée est coupée, au montant exact : les parts
    // s'additionnent au centime, et chaque plat n'est vendu (et ses ingrédients sortis) qu'une fois en tout.
    portions = [];
    let left = target;
    for (const line of lines) {
      if (left <= EPSILON) break;
      const worth = value(line.quantity, line.unitPrice);
      if (worth <= left + EPSILON) {
        portions.push({ lineId: line.id, variantId: line.variantId, quantity: line.quantity });
        left = roundMoney(left - worth);
      } else {
        portions.push({ lineId: line.id, variantId: line.variantId, quantity: roundQuantity(left / line.unitPrice) });
        left = 0;
      }
    }
  }

  const everything = portions.length === lines.length && portions.every((p) => p.quantity === lines.find((l) => l.id === p.lineId)!.quantity);
  if (everything) return all();
  // Encaisser une partie exige que ce qui est concerné soit parti en cuisine (parts égales : toute la commande), sans
  // quoi un plat payé ne serait jamais préparé, ou le ticket cuisine porterait des fractions.
  const concerned = split.kind === "equal" ? lines : lines.filter((l) => portions.some((p) => p.lineId === l.id));
  if (concerned.some((l) => !l.sent)) return "unsentSplit";
  const amount = roundMoney(portions.reduce((s, p) => s + value(p.quantity, lines.find((l) => l.id === p.lineId)!.unitPrice), 0));
  return { portions, amount, everything };
}

/** Quantités vendues par variante : une ligne par variante dans la vente. */
export function quantitiesByVariant(portions: Portion[]): Map<number, number> {
  const quantities = new Map<number, number>();
  for (const p of portions) quantities.set(p.variantId, roundQuantity((quantities.get(p.variantId) ?? 0) + p.quantity));
  return quantities;
}

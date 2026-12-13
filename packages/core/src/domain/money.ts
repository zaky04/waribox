// Arrondi au centime : les montants saisis/affichés ont au plus 2 décimales
// (devises à centimes : EUR, NGN, GHS...), mais les additions à virgule
// flottante laissent des résidus (0,1 + 0,2 = 0,30000000000000004) qui
// faisaient passer un paiement exact pour un paiement partiel. Sans effet sur
// les montants entiers (XOF/XAF).
export function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// Part d’un montant de ligne réellement payée quand une remise porte sur toute la facture (remise de caisse, points) :
// cette remise est répartie sur les lignes au prorata. `itemsTotal` = somme des totaux de ligne de la vente.
export function invoiceDiscountFactor(discount: number, itemsTotal: number): number {
  if (discount <= 0 || itemsTotal <= 0) return 1;
  return Math.max(0, itemsTotal - discount) / itemsTotal;
}

// Montants rendus au client, arrondis aux décimales de la devise (au franc en francs CFA). L'arrondi porte sur le CUMUL
// remboursé de la vente, pas sur chaque remboursement : sinon plusieurs retours partiels pourraient rendre plus que ce qui
// a été payé. Quand tout est rendu, on rend exactement le reste (les anciens remboursements au centime compris).
export function planRefundAmounts(input: {
  // Part exacte de chaque ligne rendue maintenant, et part exacte déjà rendue auparavant.
  lines: number[];
  priorExact: number;
  decimals: number;
  saleTotal: number;
  refundedTotal: number;
  everythingReturned: boolean;
}): { lines: number[]; total: number } {
  const factor = 10 ** input.decimals;
  const round = (n: number) => Math.round((n + Number.EPSILON) * factor) / factor;
  let exact = input.priorExact;
  let done = round(exact);
  const start = done;
  const lines = input.lines.map((value) => {
    exact += value;
    const next = round(exact);
    const line = roundMoney(next - done);
    done = next;
    return line;
  });
  let total = roundMoney(done - start);
  if (input.everythingReturned && lines.length > 0) {
    const rest = roundMoney(input.saleTotal - input.refundedTotal);
    const last = roundMoney(rest - (total - lines[lines.length - 1]!));
    // Seul un écart d'arrondi se rattrape : des frais de livraison, eux, ne sont pas rendus avec les articles.
    if (last >= 0 && Math.abs(rest - total) < 1 / factor + 0.05) {
      lines[lines.length - 1] = last;
      total = rest;
    }
  }
  return { lines, total };
}

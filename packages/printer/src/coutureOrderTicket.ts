import { t, formatAmountPlain, formatMoneyPlain } from "@gestion-boutique/i18n";
import type { TicketLine } from "./bakeryOrderTicket";
import { EscPosBuilder } from "./escpos";

// Reçu remis au client d'un atelier de couture à la commande et à chaque acompte : ce qui est commandé, pour quand, ce
// qui est payé et ce qui reste. Les mesures n'y figurent pas.
export interface CoutureOrderTicketData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  columns?: number;
  orderNumber: string;
  date: string;
  customerName: string;
  customerPhone?: string;
  promisedDate: string;
  fittingDate?: string;
  lines: { label: string; quantity: number; total: number; person?: string; customerFabric?: string; delivered?: number }[];
  total: number;
  deposits: { date: string; amount: number }[];
  /** Reste dû ; absent = total moins les acomptes. Fourni dès qu'une partie a été livrée et réglée. */
  balance?: number;
}

export function coutureOrderTicketLines(data: CoutureOrderTicketData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessAddress) lines.push(center(data.businessAddress));
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("documents.coutureTicket.title"), true));
  lines.push(center(t("documents.common.ticketLabel", { number: data.orderNumber })));
  lines.push(center(data.date));
  lines.push({ text: separator });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.customerPhone) lines.push({ text: t("documents.serviceTicket.customerPhone", { phone: data.customerPhone }) });
  if (data.fittingDate) lines.push({ text: t("documents.coutureTicket.fitting", { date: data.fittingDate }), bold: true });
  lines.push({ text: t("documents.coutureTicket.promised", { date: data.promisedDate }), bold: true });
  lines.push({ text: separator });
  for (const line of data.lines) {
    const name = line.person ? `${line.label} (${line.person})` : line.label;
    lines.push({ text: `${line.quantity} x ${name} : ${formatAmountPlain(line.total)}` });
    if (line.delivered) lines.push({ text: t("documents.coutureTicket.delivered", { count: line.delivered }) });
    if (line.customerFabric) lines.push({ text: t("documents.coutureTicket.customerFabric", { fabric: line.customerFabric }) });
  }
  lines.push({ text: separator });
  lines.push({ text: t("documents.coutureTicket.total", { amount: formatMoneyPlain(data.total) }), bold: true });
  for (const deposit of data.deposits) {
    lines.push({ text: t("documents.coutureTicket.deposit", { date: deposit.date, amount: formatAmountPlain(deposit.amount) }) });
  }
  const paid = data.deposits.reduce((sum, d) => sum + d.amount, 0);
  const balance = data.balance ?? data.total - paid;
  if (data.total - paid - balance > 0.005) {
    lines.push({ text: t("documents.coutureTicket.paidAtDelivery", { amount: formatAmountPlain(data.total - paid - balance) }) });
  }
  lines.push({ text: t("documents.coutureTicket.balance", { amount: formatMoneyPlain(balance) }), bold: true });
  lines.push({ text: "" });
  lines.push(center(t("documents.coutureTicket.keep")));
  return lines;
}

export function buildCoutureOrderTicket(data: CoutureOrderTicketData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of coutureOrderTicketLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

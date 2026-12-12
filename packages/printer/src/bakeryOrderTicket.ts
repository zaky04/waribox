import { t, formatAmountPlain, formatMoneyPlain } from "@gestion-boutique/i18n";
import { EscPosBuilder } from "./escpos";

// Ticket de commande spéciale (gâteau…) remis au client : date et heure de retrait, prix convenu, acompte, solde.
export interface BakeryOrderTicketData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  columns?: number;
  orderNumber: string;
  date: string;
  customerName: string;
  customerPhone?: string;
  description: string;
  pickupDate: string;
  pickupTime: string;
  price: number;
  deposit: number;
}

export interface TicketLine {
  text: string;
  align?: "left" | "center";
  bold?: boolean;
}

/** Lignes du ticket, partagées entre l'impression (ESC/POS) et la copie PDF. */
export function bakeryOrderTicketLines(data: BakeryOrderTicketData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessAddress) lines.push(center(data.businessAddress));
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("bakery.orders.ticket.title"), true));
  lines.push(center(t("documents.common.ticketLabel", { number: data.orderNumber })));
  lines.push(center(data.date));
  lines.push({ text: separator });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.customerPhone) lines.push({ text: t("documents.serviceTicket.customerPhone", { phone: data.customerPhone }) });
  lines.push({ text: t("bakery.orders.ticket.pickup", { date: data.pickupDate, time: data.pickupTime }), bold: true });
  lines.push({ text: separator });
  for (const text of data.description.split("\n")) lines.push({ text });
  lines.push({ text: separator });
  lines.push({ text: t("bakery.orders.ticket.price", { amount: formatMoneyPlain(data.price) }), bold: true });
  lines.push({ text: t("bakery.orders.ticket.deposit", { amount: formatAmountPlain(data.deposit) }) });
  lines.push({ text: t("bakery.orders.ticket.balance", { amount: formatMoneyPlain(data.price - data.deposit) }), bold: true });
  lines.push({ text: "" });
  lines.push(center(t("bakery.orders.ticket.keep")));
  return lines;
}

export function buildBakeryOrderTicket(data: BakeryOrderTicketData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of bakeryOrderTicketLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

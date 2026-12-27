import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import type { TicketLine } from "./bakeryOrderTicket";
import { EscPosBuilder } from "./escpos";

// Reçu remis au client qui commande avant arrivage : sa preuve de l'avance versée.
export interface MateriauxOrderSlipData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  columns?: number;
  orderNumber: string;
  date: string;
  customerName: string;
  customerPhone?: string;
  expectedDate?: string;
  lines: { name: string; quantity: number; unitPrice: number }[];
  total: number;
  deposit: number;
}

export function materiauxOrderSlipLines(data: MateriauxOrderSlipData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessAddress) lines.push(center(data.businessAddress));
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("materiaux.orders.slip.title"), true));
  lines.push(center(t("materiaux.orders.slip.number", { number: data.orderNumber })));
  lines.push(center(data.date));
  lines.push({ text: separator });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.customerPhone) lines.push({ text: t("documents.common.phone", { phone: data.customerPhone }) });
  if (data.expectedDate) lines.push({ text: t("materiaux.orders.slip.expected", { date: data.expectedDate }) });
  lines.push({ text: separator });
  for (const line of data.lines) {
    lines.push({ text: t("materiaux.orders.slip.line", { name: line.name, quantity: line.quantity, price: formatMoneyPlain(line.unitPrice) }) });
  }
  lines.push({ text: separator });
  lines.push({ text: t("materiaux.orders.slip.total", { amount: formatMoneyPlain(data.total) }), bold: true });
  lines.push({ text: t("materiaux.orders.slip.deposit", { amount: formatMoneyPlain(data.deposit) }) });
  lines.push({ text: t("materiaux.orders.slip.balance", { amount: formatMoneyPlain(data.total - data.deposit) }), bold: true });
  lines.push({ text: "" });
  lines.push({ text: t("materiaux.slip.signature") });
  lines.push({ text: "" });
  return lines;
}

export function buildMateriauxOrderSlip(data: MateriauxOrderSlipData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of materiauxOrderSlipLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

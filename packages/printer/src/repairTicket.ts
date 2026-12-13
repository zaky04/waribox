import { t, formatAmountPlain, formatMoneyPlain } from "@gestion-boutique/i18n";
import type { TicketLine } from "./bakeryOrderTicket";
import { EscPosBuilder } from "./escpos";

// Ticket de dépôt remis au client qui confie un appareil à l'atelier : ce qu'il a laissé, dans quel état, à quel prix.
export interface RepairTicketData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  columns?: number;
  repairNumber: string;
  date: string;
  customerName: string;
  customerPhone?: string;
  device: string;
  serial?: string;
  problem: string;
  intakeNotes?: string;
  /** Devis TTC ; absent = pas encore chiffré. */
  quote?: number;
  deposit: number;
}

export function repairTicketLines(data: RepairTicketData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessAddress) lines.push(center(data.businessAddress));
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("documents.repairTicket.title"), true));
  lines.push(center(t("documents.common.ticketLabel", { number: data.repairNumber })));
  lines.push(center(data.date));
  lines.push({ text: separator });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.customerPhone) lines.push({ text: t("documents.serviceTicket.customerPhone", { phone: data.customerPhone }) });
  lines.push({ text: t("documents.repairTicket.device", { device: data.device }), bold: true });
  if (data.serial) lines.push({ text: t("documents.repairTicket.serial", { serial: data.serial }) });
  lines.push({ text: t("documents.repairTicket.problem", { problem: data.problem }) });
  if (data.intakeNotes) lines.push({ text: t("documents.repairTicket.intake", { notes: data.intakeNotes }) });
  lines.push({ text: separator });
  if (data.quote == null) {
    lines.push({ text: t("documents.repairTicket.noQuote") });
    if (data.deposit > 0) lines.push({ text: t("documents.repairTicket.deposit", { amount: formatMoneyPlain(data.deposit) }) });
  } else {
    lines.push({ text: t("documents.repairTicket.quote", { amount: formatMoneyPlain(data.quote) }), bold: true });
    lines.push({ text: t("documents.repairTicket.deposit", { amount: formatAmountPlain(data.deposit) }) });
    lines.push({ text: t("documents.repairTicket.balance", { amount: formatMoneyPlain(data.quote - data.deposit) }), bold: true });
  }
  lines.push({ text: "" });
  lines.push(center(t("documents.repairTicket.keep")));
  return lines;
}

export function buildRepairTicket(data: RepairTicketData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of repairTicketLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

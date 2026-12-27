import { t, formatAmountPlain, formatMoneyPlain } from "@gestion-boutique/i18n";
import type { TicketLine } from "./bakeryOrderTicket";
import { EscPosBuilder } from "./escpos";

// Bon de livraison d'un grossiste, imprimé avant de partir : le client vérifie la marchandise et signe.
export interface DeliveryNoteData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  columns?: number;
  number: string;
  date: string;
  customerName: string;
  customerAddress?: string;
  customerPhone?: string;
  driverName?: string;
  note?: string;
  /** `quantity` en cartons quand `pack` est donné (nom et contenance du conditionnement). */
  lines: { name: string; quantity: number; total: number; pack?: { name: string; factor: number } }[];
  total: number;
}

export function deliveryNoteLines(data: DeliveryNoteData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessAddress) lines.push(center(data.businessAddress));
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("documents.deliveryNote.title"), true));
  lines.push(center(data.number));
  lines.push(center(data.date));
  lines.push({ text: separator });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.customerAddress) lines.push({ text: data.customerAddress });
  if (data.customerPhone) lines.push({ text: t("documents.common.phone", { phone: data.customerPhone }) });
  if (data.driverName) lines.push({ text: t("documents.deliveryNote.driver", { name: data.driverName }) });
  lines.push({ text: separator });
  for (const line of data.lines) {
    const name = line.pack ? `${line.pack.name} (${line.pack.factor}) ${line.name}` : line.name;
    lines.push({ text: `${line.quantity} x ${name} : ${formatAmountPlain(line.total)}` });
  }
  lines.push({ text: separator });
  lines.push({ text: t("documents.deliveryNote.total", { amount: formatMoneyPlain(data.total) }), bold: true });
  if (data.note) lines.push({ text: data.note });
  lines.push({ text: "" });
  lines.push({ text: t("documents.deliveryNote.signature") });
  lines.push({ text: "" });
  return lines;
}

export function buildDeliveryNote(data: DeliveryNoteData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of deliveryNoteLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import type { TicketLine } from "./bakeryOrderTicket";
import { EscPosBuilder } from "./escpos";

// Bon d'enlèvement remis au client (ou à son chauffeur) : ce qu'il emporte et ce qui reste à enlever.
export interface PickupSlipData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  columns?: number;
  saleNumber: string;
  date: string;
  /** Réimpression : date du duplicata ; « reste à enlever » est alors celui de ce jour-là. */
  duplicateOn?: string;
  customerName: string;
  takerName?: string;
  vehicle?: string;
  /** Frais de camion payés pour ce passage. */
  deliveryFee?: number;
  taken: { name: string; quantity: number }[];
  remaining: { name: string; quantity: number }[];
}

export function pickupSlipLines(data: PickupSlipData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessAddress) lines.push(center(data.businessAddress));
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("materiaux.slip.title"), true));
  lines.push(center(t("materiaux.slip.sale", { number: data.saleNumber })));
  lines.push(center(data.date));
  if (data.duplicateOn) lines.push(center(t("materiaux.slip.duplicate", { date: data.duplicateOn }), true));
  lines.push({ text: separator });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.takerName) lines.push({ text: t("materiaux.slip.taker", { name: data.takerName }) });
  if (data.vehicle) lines.push({ text: t("materiaux.slip.vehicle", { vehicle: data.vehicle }) });
  lines.push({ text: separator });
  lines.push({ text: data.duplicateOn ? t("materiaux.slip.takenThen") : t("materiaux.slip.taken"), bold: true });
  for (const line of data.taken) lines.push({ text: t("materiaux.receipt.line", line) });
  lines.push({ text: separator });
  if (data.remaining.length === 0) lines.push({ text: t("materiaux.slip.nothing"), bold: true });
  else {
    lines.push({ text: data.duplicateOn ? t("materiaux.slip.remainingOn", { date: data.duplicateOn }) : t("materiaux.slip.remaining"), bold: true });
    for (const line of data.remaining) lines.push({ text: t("materiaux.receipt.line", line) });
  }
  if (data.deliveryFee) lines.push({ text: t("materiaux.slip.fee", { amount: formatMoneyPlain(data.deliveryFee) }), bold: true });
  lines.push({ text: "" });
  lines.push({ text: t("materiaux.slip.signature") });
  lines.push({ text: "" });
  return lines;
}

export function buildPickupSlip(data: PickupSlipData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of pickupSlipLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

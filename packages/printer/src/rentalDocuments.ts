import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import { jsPDF } from "jspdf";
import type { TicketLine } from "./bakeryOrderTicket";
import { EscPosBuilder } from "./escpos";

// Location de matériel : le contrat (A4, à signer, seul document qui porte la pièce d'identité) et le bon de sortie
// (liste du matériel, sans prix, à pointer au chargement et au retour). Les jours arrivent déjà mis en forme.

interface RentalDocumentBase {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  number: string;
  date: string;
  customerName: string;
  customerPhone?: string;
  start: string;
  end: string;
  note?: string;
}

export interface RentalSlipData extends RentalDocumentBase {
  columns?: number;
  lines: { label: string; quantity: number }[];
}

export interface RentalContractData extends RentalDocumentBase {
  /** Facultative ; jamais sur le ticket de caisse ni sur le bon de sortie. */
  idDocument?: string;
  days: number;
  lines: { label: string; quantity: number; dailyRate: number; replacementPrice: number }[];
  deliveryFee: number;
  setupFee: number;
  total: number;
  advance: number;
  caution: number;
  latePercent: number;
}

export function rentalSlipLines(data: RentalSlipData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("documents.rentalSlip.title"), true));
  lines.push(center(t("documents.common.ticketLabel", { number: data.number })));
  lines.push(center(data.date));
  lines.push({ text: separator });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.customerPhone) lines.push({ text: t("documents.serviceTicket.customerPhone", { phone: data.customerPhone }) });
  lines.push({ text: t("documents.rentalSlip.period", { start: data.start, end: data.end }), bold: true });
  if (data.note) lines.push({ text: data.note });
  lines.push({ text: separator });
  // La case à cocher sert au chargement puis au retour.
  for (const line of data.lines) lines.push({ text: `[ ] ${line.quantity} x ${line.label}` });
  lines.push({ text: separator });
  lines.push({ text: "" });
  lines.push({ text: t("documents.rentalSlip.signStore") });
  lines.push({ text: "" });
  lines.push({ text: t("documents.rentalSlip.signCustomer") });
  return lines;
}

export function buildRentalSlip(data: RentalSlipData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of rentalSlipLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

export function rentalContractLines(data: RentalContractData): { text: string; heading?: boolean }[] {
  const money = formatMoneyPlain;
  const key = (name: string, values?: Record<string, unknown>) => t(`documents.rentalContract.${name}`, values ?? {});
  const lines: { text: string; heading?: boolean }[] = [{ text: data.businessName ?? "WariBox", heading: true }];
  if (data.businessAddress) lines.push({ text: data.businessAddress });
  if (data.businessPhone) lines.push({ text: t("documents.common.phone", { phone: data.businessPhone }) });
  lines.push({ text: key("title", { number: data.number }), heading: true });
  lines.push({ text: data.date });
  lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  if (data.customerPhone) lines.push({ text: t("documents.serviceTicket.customerPhone", { phone: data.customerPhone }) });
  if (data.idDocument) lines.push({ text: key("idDocument", { value: data.idDocument }) });
  lines.push({ text: key("period", { start: data.start, end: data.end, days: data.days }) });
  lines.push({ text: key("equipment"), heading: true });
  for (const line of data.lines) {
    lines.push({
      text: key("line", { quantity: line.quantity, name: line.label, rate: money(line.dailyRate), replacement: money(line.replacementPrice) }),
    });
  }
  lines.push({ text: key("amounts"), heading: true });
  if (data.deliveryFee > 0) lines.push({ text: key("delivery", { amount: money(data.deliveryFee) }) });
  if (data.setupFee > 0) lines.push({ text: key("setup", { amount: money(data.setupFee) }) });
  lines.push({ text: key("total", { amount: money(data.total) }) });
  lines.push({ text: key("advance", { amount: money(data.advance), balance: money(data.total - data.advance) }) });
  lines.push({ text: key("caution", { amount: money(data.caution) }) });
  lines.push({ text: key("terms"), heading: true });
  lines.push({ text: key("termReturn", { end: data.end }) });
  if (data.latePercent > 0) lines.push({ text: key("termLate", { percent: data.latePercent }) });
  lines.push({ text: key("termDamage") });
  lines.push({ text: key("termCaution") });
  if (data.note) lines.push({ text: key("note", { note: data.note }) });
  lines.push({ text: key("signatures"), heading: true });
  return lines;
}

/** Contrat au format A4, avec les deux cadres de signature. */
export function buildRentalContractPdf(data: RentalContractData): Blob {
  const doc = new jsPDF();
  const marginX = 16;
  let y = 18;
  for (const line of rentalContractLines(data)) {
    doc.setFont("helvetica", line.heading ? "bold" : "normal");
    doc.setFontSize(line.heading ? 12 : 10);
    if (line.heading) y += 3;
    for (const part of doc.splitTextToSize(line.text, 210 - marginX * 2) as string[]) {
      if (y > 280) {
        doc.addPage();
        y = 18;
      }
      doc.text(part, marginX, y);
      y += line.heading ? 6 : 5;
    }
  }
  if (y > 250) {
    doc.addPage();
    y = 18;
  }
  doc.setFont("helvetica", "normal");
  doc.setFontSize(10);
  doc.text(t("documents.rentalContract.signStore"), marginX, y + 4);
  doc.text(t("documents.rentalContract.signCustomer"), 115, y + 4);
  doc.rect(marginX, y + 7, 80, 25);
  doc.rect(115, y + 7, 80, 25);
  return doc.output("blob");
}

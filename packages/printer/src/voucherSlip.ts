import { t, formatMoneyPlain } from "@gestion-boutique/i18n";
import type { TicketLine } from "./bakeryOrderTicket";
import { EscPosBuilder } from "./escpos";

// Bon d'avoir remis au client : son numéro est ce qui permet de l'utiliser.
export interface VoucherSlipData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  columns?: number;
  number: string;
  date: string;
  customerName?: string;
  amount: number;
  balance: number;
}

export function voucherSlipLines(data: VoucherSlipData): TicketLine[] {
  const separator = "-".repeat(data.columns ?? 32);
  const center = (text: string, bold = false): TicketLine => ({ text, align: "center", bold });
  const lines: TicketLine[] = [center(data.businessName ?? "WariBox", true)];
  if (data.businessAddress) lines.push(center(data.businessAddress));
  if (data.businessPhone) lines.push(center(t("documents.common.phone", { phone: data.businessPhone })));
  lines.push(center(t("documents.voucherSlip.title"), true));
  lines.push(center(data.number, true));
  lines.push(center(data.date));
  lines.push({ text: separator });
  if (data.customerName) lines.push({ text: t("documents.common.customer", { name: data.customerName }) });
  lines.push({ text: t("documents.voucherSlip.amount", { amount: formatMoneyPlain(data.amount) }) });
  lines.push({ text: t("documents.voucherSlip.balance", { amount: formatMoneyPlain(data.balance) }), bold: true });
  lines.push({ text: "" });
  lines.push(center(t("documents.voucherSlip.keep")));
  return lines;
}

export function buildVoucherSlip(data: VoucherSlipData): Uint8Array {
  const b = new EscPosBuilder().init();
  for (const line of voucherSlipLines(data)) {
    b.align(line.align ?? "left").bold(line.bold ?? false).text(line.text).newline();
  }
  b.bold(false).newline(3);
  b.cut();
  return b.build();
}

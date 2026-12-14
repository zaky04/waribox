import { t, formatMoneyPlain, formatAmountPlain } from "@gestion-boutique/i18n";
import { EscPosBuilder } from "./escpos";
import { rasterizeLogo } from "./logo";

export interface ReceiptLine {
  label: string;
  quantity: number;
  unitPrice: number;
  total: number;
}

export interface ReceiptData {
  businessName?: string;
  businessAddress?: string;
  businessPhone?: string;
  businessEmail?: string;
  logoDataUrl?: string;
  // Largeur du ticket en caractères (Font A) — 32 = 58mm, 48 = 80mm. Défaut
  // 32 si absent, pour rester compatible avec les tickets déjà construits
  // avant l'introduction de ce réglage.
  columns?: number;
  saleNumber: string;
  date: string;
  cashierName: string;
  customerName?: string;
  // FNE (Facture Normalisée Électronique, Côte d'Ivoire) — voir CLAUDE.md.
  // `fneStatus` absent = la FNE n'a jamais été activée pour cette vente,
  // aucune ligne affichée. Voir packages/core/src/fne/.
  fneStatus?: "pending" | "sending" | "certified" | "failed" | "uncertain";
  fneReference?: string;
  // Ordonnance (pack Pharmacie) : référence imprimée sur le ticket si présente.
  prescriptionRef?: string;
  lines: ReceiptLine[];
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  paymentMethod: string;
  amountPaid: number;
  // Lignes d'information imprimées sous le paiement (module gaz : vides reprises, consigne hors total).
  notes?: string[];
}

// Points ESC/POS par caractère en Font A — ratio standard qui correspond aux
// deux presets du secteur : 32 col -> 384 pts (58mm), 48 col -> 576 pts (80mm).
export const DOTS_PER_COLUMN = 12;
export const MAX_LOGO_HEIGHT_DOTS = 200;

// Assemble une ligne "libellé ... montant" tenant sur `width` caractères, ou
// `null` si le libellé est trop long pour tenir sur une seule ligne — dans ce
// cas l'appelant se replie sur un affichage libellé/montant sur deux lignes.
export function padLine(left: string, right: string, width: number): string | null {
  if (left.length + right.length + 1 > width) return null;
  return left + " ".repeat(width - left.length - right.length) + right;
}

export async function buildReceipt(data: ReceiptData): Promise<Uint8Array> {
  const columns = data.columns ?? 32;
  const separator = "-".repeat(columns);
  const builder = new EscPosBuilder().init();

  builder.align("center");

  if (data.logoDataUrl) {
    try {
      const bitmap = await rasterizeLogo(data.logoDataUrl, columns * DOTS_PER_COLUMN, MAX_LOGO_HEIGHT_DOTS);
      builder.image(bitmap).newline();
    } catch {
      // Logo illisible ou rendu impossible (ex. hors navigateur) — le ticket
      // reste utilisable sans image plutôt que d'échouer toute l'impression.
    }
  }

  builder.bold(true).doubleHeight(true);
  builder.text(data.businessName ?? "WariBox").newline();
  builder.doubleHeight(false).bold(false);
  if (data.businessAddress) builder.text(data.businessAddress).newline();
  if (data.businessPhone) builder.text(t("documents.common.phone", { phone: data.businessPhone })).newline();
  if (data.businessEmail) builder.text(data.businessEmail).newline();

  builder.text(t("documents.common.ticketLabel", { number: data.saleNumber })).newline();
  builder.text(data.date).newline();
  builder.text(t("documents.receipt.cashier", { name: data.cashierName })).newline();
  if (data.customerName) {
    builder.text(t("documents.common.customer", { name: data.customerName })).newline();
  }
  if (data.prescriptionRef) {
    builder.text(t("documents.receipt.prescription", { reference: data.prescriptionRef })).newline();
  }
  if (data.fneStatus === "certified" && data.fneReference) {
    builder.text(t("documents.receipt.fneCertified", { reference: data.fneReference })).newline();
  } else if (data.fneStatus === "pending" || data.fneStatus === "sending") {
    builder.text(t("documents.receipt.fnePending")).newline();
  } else if (data.fneStatus === "failed") {
    builder.text(t("documents.receipt.fneFailed")).newline();
  } else if (data.fneStatus === "uncertain") {
    builder.text(t("documents.receipt.fneUncertain")).newline();
  }

  builder.align("left");
  builder.text(separator).newline();

  for (const line of data.lines) {
    // Trois décimales : une addition partagée vend des fractions de plat.
    const left = `${Math.round(line.quantity * 1000) / 1000} x ${line.label}`;
    const right = formatAmountPlain(line.total);
    const combined = padLine(left, right, columns);
    if (combined) {
      builder.text(combined).newline();
    } else {
      builder.text(left).newline();
      builder.align("right").text(right).newline();
      builder.align("left");
    }
  }

  builder.text(separator).newline();
  builder.text(t("documents.common.subtotal", { amount: formatAmountPlain(data.subtotal) })).newline();
  if (data.discount > 0) {
    builder.text(t("documents.common.discount", { amount: formatAmountPlain(data.discount) })).newline();
  }
  if (data.tax > 0) {
    builder.text(t("documents.common.tax", { amount: formatAmountPlain(data.tax) })).newline();
  }
  builder.bold(true).text(t("documents.common.total", { amount: formatMoneyPlain(data.total) })).newline().bold(false);
  builder
    .text(
      t("documents.receipt.payment", {
        method: t(`sales.paymentMethods.${data.paymentMethod}`, { defaultValue: data.paymentMethod }),
        amount: formatAmountPlain(data.amountPaid),
      }),
    )
    .newline();

  for (const note of data.notes ?? []) {
    builder.text(note).newline();
  }

  builder.align("center").newline(2).text(t("documents.receipt.thanks")).newline(3);
  builder.cut();

  return builder.build();
}

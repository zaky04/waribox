import { t } from "@gestion-boutique/i18n";
import JsBarcode from "jsbarcode";
import { jsPDF } from "jspdf";
import { EscPosBuilder } from "./escpos";

// Étiquette de vêtement (pressing) : le code de la pièce en code-barres CODE128 (lisible à la douchette au retrait)
// et en clair, avec le client, la description et la date promise. Le code est celui de `service_order_items.tag_code`.
export interface GarmentLabel {
  tag: string;
  description: string;
  orderNumber: string;
  customerName?: string;
  promisedDate?: string;
  conditionNotes?: string;
  businessName?: string;
}

// ---------------------------------------------------------------------------
// Imprimante de tickets (ESC/POS) : une étiquette = un petit bout de papier, coupé entre deux.
// ---------------------------------------------------------------------------

export function buildGarmentLabelsEscPos(labels: GarmentLabel[]): Uint8Array {
  const builder = new EscPosBuilder().init();
  for (const label of labels) {
    builder.align("center");
    if (label.businessName) builder.text(label.businessName).newline();
    builder.bold(true).doubleHeight(true).text(label.tag).newline().doubleHeight(false).bold(false);
    builder.barcode128(label.tag).newline();
    builder.text(label.description).newline();
    if (label.customerName) builder.text(label.customerName).newline();
    if (label.promisedDate) builder.text(t("documents.garmentLabel.promised", { date: label.promisedDate })).newline();
    if (label.conditionNotes) builder.text(t("documents.garmentLabel.condition", { notes: label.conditionNotes })).newline();
    builder.newline(2).cut();
  }
  return builder.build();
}

// ---------------------------------------------------------------------------
// Planche A4 (3 colonnes × 8 lignes, comme les étiquettes produit) : à imprimer sur papier autocollant.
// ---------------------------------------------------------------------------

const COLUMNS = 3;
const ROWS = 8;
const PAGE_WIDTH_MM = 210;
const PAGE_HEIGHT_MM = 297;
const MARGIN_MM = 8;
const CELL_WIDTH_MM = (PAGE_WIDTH_MM - MARGIN_MM * 2) / COLUMNS;
const CELL_HEIGHT_MM = (PAGE_HEIGHT_MM - MARGIN_MM * 2) / ROWS;

function renderCode128DataUrl(code: string): string {
  const canvas = document.createElement("canvas");
  JsBarcode(canvas, code, { format: "CODE128", displayValue: false, margin: 0 });
  return canvas.toDataURL("image/png");
}

export function buildGarmentLabelsPdf(labels: GarmentLabel[]): Blob {
  const doc = new jsPDF();
  let col = 0;
  let row = 0;
  const inner = CELL_WIDTH_MM - 6;

  for (const label of labels) {
    if (row >= ROWS) {
      doc.addPage();
      row = 0;
      col = 0;
    }
    const x = MARGIN_MM + col * CELL_WIDTH_MM;
    const y = MARGIN_MM + row * CELL_HEIGHT_MM;
    const cx = x + CELL_WIDTH_MM / 2;

    doc.setDrawColor(200);
    doc.rect(x + 1, y + 1, CELL_WIDTH_MM - 2, CELL_HEIGHT_MM - 2);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(9);
    doc.text(label.description, cx, y + 6, { align: "center", maxWidth: inner });

    try {
      doc.addImage(renderCode128DataUrl(label.tag), x + 3, y + 9, inner, 12);
    } catch {
      // Code illisible par JsBarcode : l'étiquette reste imprimée avec le code en clair.
    }

    doc.setFontSize(8);
    doc.text(label.tag, cx, y + 25, { align: "center", maxWidth: inner });

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    const line = [label.customerName, label.promisedDate ? t("documents.garmentLabel.promised", { date: label.promisedDate }) : undefined]
      .filter(Boolean)
      .join(" - ");
    if (line) doc.text(line, cx, y + 29, { align: "center", maxWidth: inner });
    if (label.conditionNotes) {
      doc.text(t("documents.garmentLabel.condition", { notes: label.conditionNotes }), cx, y + 32.5, { align: "center", maxWidth: inner });
    }

    col++;
    if (col >= COLUMNS) {
      col = 0;
      row++;
    }
  }

  return doc.output("blob");
}

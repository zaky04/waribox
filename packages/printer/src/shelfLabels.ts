import { formatAmountPlain, t } from "@gestion-boutique/i18n";
import JsBarcode from "jsbarcode";
import { jsPDF } from "jspdf";

// Étiquette de rayon (supermarché) : nom, prix TTC, unité, code-barres s'il existe, et, si une démarque est active,
// le prix d'origine barré et le prix démarqué. Planche A4 3 × 8, même grille que les étiquettes produit.
export interface ShelfLabel {
  name: string;
  /** Unité déjà traduite pour l'affichage (ex. « kg »), vide pour une pièce. */
  unit?: string;
  /** Prix TTC normal. */
  price: number;
  barcode?: string | null;
  /** Renseignés seulement si une démarque est active. */
  markdownPercent?: number;
  markdownPrice?: number;
}

const COLUMNS = 3;
const ROWS = 8;
const PAGE_WIDTH_MM = 210;
const PAGE_HEIGHT_MM = 297;
const MARGIN_MM = 8;
const CELL_WIDTH_MM = (PAGE_WIDTH_MM - MARGIN_MM * 2) / COLUMNS;
const CELL_HEIGHT_MM = (PAGE_HEIGHT_MM - MARGIN_MM * 2) / ROWS;

function renderBarcodeDataUrl(code: string): string | null {
  // EAN-13 si le code en a la forme (et une clé valide), sinon CODE128 ; un code illisible n'empêche pas l'impression.
  const formats = /^\d{13}$/.test(code) ? ["EAN13", "CODE128"] : ["CODE128"];
  for (const format of formats) {
    try {
      const canvas = document.createElement("canvas");
      JsBarcode(canvas, code, { format, displayValue: false, margin: 0 });
      return canvas.toDataURL("image/png");
    } catch {
      // Essai du format suivant.
    }
  }
  return null;
}

export function buildShelfLabelsPdf(labels: ShelfLabel[]): Blob {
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

    // Nom : deux lignes au plus.
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    const nameLines = doc.splitTextToSize(label.name, inner).slice(0, 2) as string[];
    nameLines.forEach((line, i) => doc.text(line, cx, y + 5 + i * 3.2, { align: "center" }));

    if (label.barcode) {
      const dataUrl = renderBarcodeDataUrl(label.barcode);
      if (dataUrl) {
        try {
          doc.addImage(dataUrl, x + 4, y + 10, inner - 2, 9);
        } catch {
          // Image refusée : l'étiquette reste imprimée sans code-barres.
        }
      }
    }

    const priceText = formatAmountPlain(label.markdownPrice ?? label.price);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(14);
    doc.text(priceText, cx, y + 27, { align: "center" });

    doc.setFont("helvetica", "normal");
    doc.setFontSize(7);
    if (label.markdownPercent !== undefined && label.markdownPrice !== undefined) {
      const was = formatAmountPlain(label.price);
      const wasWidth = doc.getTextWidth(was);
      const wasX = cx - 6 - wasWidth / 2;
      doc.text(was, wasX, y + 31.5, { align: "center" });
      // Barre le prix d'origine.
      doc.setDrawColor(0);
      doc.line(wasX - wasWidth / 2, y + 30.5, wasX + wasWidth / 2, y + 30.5);
      doc.setFont("helvetica", "bold");
      doc.text(t("documents.shelfLabel.markdown", { percent: label.markdownPercent }), cx + 10, y + 31.5, { align: "center" });
    } else if (label.unit) {
      doc.text(t("documents.shelfLabel.perUnit", { unit: label.unit }), cx, y + 31.5, { align: "center" });
    }

    col++;
    if (col >= COLUMNS) {
      col = 0;
      row++;
    }
  }

  return doc.output("blob");
}

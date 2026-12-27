import { t } from "@gestion-boutique/i18n";
import { jsPDF } from "jspdf";

export interface EmptiesSheetData {
  businessName?: string;
  date: string;
  supplier?: string;
  lines: { model: string; quantity: number }[];
}

// Bon A4 des bouteilles vides rendues au fournisseur, avec les deux signatures.
export function buildEmptiesSheetPdf(data: EmptiesSheetData): Blob {
  const doc = new jsPDF();
  const x = 14;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.text(data.businessName ?? "WariBox", x, 18);
  doc.setFontSize(12);
  doc.text(t("documents.empties.title", { date: data.date }), x, 27);
  doc.setFont("helvetica", "normal");
  if (data.supplier) doc.text(t("documents.empties.supplier", { name: data.supplier }), x, 34);
  let y = 46;
  const row = (left: string, right: string, bold = false) => {
    if (y > 280) {
      doc.addPage();
      y = 18;
    }
    doc.setFont("helvetica", bold ? "bold" : "normal");
    doc.text(left, x, y);
    doc.text(right, 196, y, { align: "right" });
    doc.line(x, y + 2, 196, y + 2);
    y += 9;
  };
  row(t("documents.empties.model"), t("documents.empties.quantity"), true);
  for (const line of data.lines) row(line.model, String(line.quantity));
  row(t("documents.empties.total"), String(data.lines.reduce((n, l) => n + l.quantity, 0)), true);
  if (y > 250) {
    doc.addPage();
    y = 18;
  }
  doc.text(t("documents.empties.given"), x, y + 14);
  doc.text(t("documents.empties.received"), 120, y + 14);
  return doc.output("blob");
}

import { t, formatMoneyPlain } from "@gestion-boutique/i18n";
import { jsPDF } from "jspdf";

export interface DeliveryRouteStop {
  area: string | null;
  customerName: string;
  phone?: string | null;
  address?: string | null;
  /** « 2 × Oryx 12,5 kg », une entrée par modèle. */
  items: string[];
  slot?: string | null;
  note?: string | null;
  toCollect: number;
  advance: number;
}

export interface DeliveryRouteData {
  businessName?: string;
  date: string;
  driverName?: string | null;
  stops: DeliveryRouteStop[];
}

// Feuille de route A4 : les commandes regroupées par quartier (sans quartier en dernier), une case à cocher par arrêt.
export function buildDeliveryRoutePdf(data: DeliveryRouteData): Blob {
  const doc = new jsPDF();
  const marginX = 14;
  const width = 210 - marginX * 2;
  let y = 16;
  const write = (text: string, size: number, bold = false, indent = 0) => {
    doc.setFontSize(size);
    doc.setFont("helvetica", bold ? "bold" : "normal");
    for (const line of doc.splitTextToSize(text, width - indent) as string[]) {
      if (y > 285) {
        doc.addPage();
        y = 16;
      }
      doc.text(line, marginX + indent, y);
      y += size * 0.5;
    }
  };

  write(data.businessName ?? "WariBox", 16, true);
  write(t("documents.route.title", { date: data.date }), 12, true);
  if (data.driverName) write(t("documents.route.driver", { name: data.driverName }), 11);
  write(t("documents.route.total", { count: data.stops.length, amount: formatMoneyPlain(data.stops.reduce((n, s) => n + s.toCollect, 0)) }), 11);

  const areas = [...new Set(data.stops.map((s) => s.area ?? ""))].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
  let n = 0;
  for (const area of areas) {
    y += 4;
    write(area || t("documents.route.noArea"), 13, true);
    doc.line(marginX, y - 3, marginX + width, y - 3);
    y += 2;
    for (const stop of data.stops.filter((s) => (s.area ?? "") === area)) {
      // Un arrêt ne se coupe pas entre deux pages.
      if (y > 250) {
        doc.addPage();
        y = 16;
      }
      n += 1;
      doc.rect(marginX, y - 3.5, 4, 4);
      write(`${n}. ${stop.customerName}${stop.phone ? ` — ${stop.phone}` : ""}`, 11, true, 7);
      if (stop.address) write(stop.address, 10, false, 7);
      write(stop.items.join(", "), 10, false, 7);
      if (stop.slot) write(stop.slot, 10, false, 7);
      if (stop.note) write(stop.note, 10, false, 7);
      write(
        t("documents.route.collect", { amount: formatMoneyPlain(stop.toCollect) }) +
          (stop.advance > 0 ? ` (${t("documents.route.advance", { amount: formatMoneyPlain(stop.advance) })})` : ""),
        11,
        true,
        7,
      );
      y += 3;
    }
  }
  return doc.output("blob");
}

import { t } from "@gestion-boutique/i18n";
import { EscPosBuilder } from "./escpos";

export interface KitchenTicketData {
  tableLabel: string;
  date: string;
  serverName?: string | null;
  columns?: number;
  lines: { name: string; quantity: number; note?: string | null }[];
}

/** Ticket cuisine ESC/POS : la table en gros, puis les plats à préparer (sans prix). */
export function buildKitchenTicket(data: KitchenTicketData): Uint8Array {
  const separator = "-".repeat(data.columns ?? 32);
  const b = new EscPosBuilder().init();
  b.align("center").bold(true).doubleHeight(true).text(t("documents.kitchenTicket.table", { table: data.tableLabel })).newline();
  b.doubleHeight(false).bold(false).text(data.date).newline();
  if (data.serverName) b.text(t("documents.kitchenTicket.server", { name: data.serverName })).newline();
  b.align("left").text(separator).newline();
  for (const line of data.lines) {
    b.bold(true).text(`${line.quantity} x ${line.name}`).bold(false).newline();
    if (line.note) b.text(`  > ${line.note}`).newline();
  }
  b.text(separator).newline().newline(3);
  b.cut();
  return b.build();
}

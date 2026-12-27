import { getSettings, type OrderRow, type SellableArticle } from "@gestion-boutique/core";
import { buildDeliveryNote, buildDeliveryNotePdf, type DeliveryNoteData } from "@gestion-boutique/printer";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { saveGeneratedFile } from "../../lib/saveFile";
import { usePrinter } from "../printer/usePrinter";
import { linesTotal } from "./ItemsEditor";

/** Bon de livraison d'une commande en attente, à imprimer avant de partir. */
export function DeliveryNoteButtons({ order, articles, driverName }: { order: OrderRow; articles: SellableArticle[]; driverName?: string }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const printer = usePrinter();
  const [error, setError] = useState<string | null>(null);

  const note = async (): Promise<DeliveryNoteData> => {
    const settings = await getSettings(db);
    return {
      businessName: settings.businessName ?? undefined,
      businessAddress: settings.address ?? undefined,
      businessPhone: settings.phone ?? undefined,
      columns: settings.receiptColumns,
      number: `BL-${order.id}`,
      date: formatDateTime(new Date().toISOString()),
      customerName: order.customerName,
      customerAddress: order.customerAddress ?? undefined,
      customerPhone: order.customerPhone ?? undefined,
      driverName,
      note: order.note ?? undefined,
      lines: order.items.map((i) => ({
        name: articles.find((a) => a.variantId === i.variantId)?.name ?? "",
        quantity: i.pack ? Math.round((i.quantity / i.pack.factor) * 1000) / 1000 : i.quantity,
        total: linesTotal([i]),
        pack: i.pack,
      })),
      total: order.total,
    };
  };
  const run = (action: (data: DeliveryNoteData) => unknown) => {
    setError(null);
    void note()
      .then(action)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  };

  return (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      <button type="button" style={secondaryButtonStyle} onClick={() => run((data) => printer.print(buildDeliveryNote(data)))}>
        {t("grossiste.orders.printNote")}
      </button>
      <button type="button" style={secondaryButtonStyle} onClick={() => run((data) => saveGeneratedFile(buildDeliveryNotePdf(data), `bon-livraison-${order.id}.pdf`))}>
        {t("grossiste.orders.pdfNote")}
      </button>
      {error && <small style={{ color: "var(--color-danger)" }}>{error}</small>}
    </div>
  );
}

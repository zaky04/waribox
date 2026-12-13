import { buildReceipt, buildReceiptPdf } from "@gestion-boutique/printer";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../app/DatabaseProvider";
import { usePrinter } from "../features/printer/usePrinter";
import { buildSaleReceiptData } from "../features/sales/saleReceipt";
import { saveGeneratedFile } from "../lib/saveFile";
import { secondaryButtonStyle } from "./sharedStyles";

/** Ticket d'une vente enregistrée : PDF, et impression si une imprimante est connectée. */
export function SaleReceiptButtons({ saleId, notes }: { saleId: number; notes?: string[] }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const printer = usePrinter();
  const [error, setError] = useState<string | null>(null);

  const run = async (print: boolean) => {
    setError(null);
    try {
      const data = await buildSaleReceiptData(db, saleId, notes);
      if (!data) return;
      if (print) await printer.print(await buildReceipt(data));
      else await saveGeneratedFile(buildReceiptPdf(data), `ticket-${data.saleNumber}.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("sales.printError"));
    }
  };

  return (
    <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
      <button type="button" style={secondaryButtonStyle} onClick={() => void run(false)}>
        {t("sales.receiptPdf")}
      </button>
      <button
        type="button"
        style={secondaryButtonStyle}
        disabled={!printer.connected}
        title={!printer.connected ? t("sales.printerRequiredTooltip") : undefined}
        onClick={() => void run(true)}
      >
        {t("sales.printTicket")}
      </button>
      {error && <span style={{ color: "var(--color-danger)" }}>{error}</span>}
    </span>
  );
}

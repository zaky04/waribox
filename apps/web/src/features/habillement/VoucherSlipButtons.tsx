import { getSettings, type VoucherSummary } from "@gestion-boutique/core";
import { buildVoucherSlip, buildVoucherSlipPdf, type VoucherSlipData } from "@gestion-boutique/printer";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { formatDateTime } from "../../lib/dateTime";
import { saveGeneratedFile } from "../../lib/saveFile";
import { usePrinter } from "../printer/usePrinter";
import { errorStyle, secondaryButton } from "./common";

/** Bon d'avoir : PDF, et impression si une imprimante est connectée. */
export function VoucherSlipButtons({ voucher }: { voucher: VoucherSummary }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const printer = usePrinter();
  const [error, setError] = useState<string | null>(null);

  const run = async (print: boolean) => {
    setError(null);
    try {
      const settings = await getSettings(db);
      const data: VoucherSlipData = {
        businessName: settings.businessName ?? undefined,
        businessAddress: settings.address ?? undefined,
        businessPhone: settings.phone ?? undefined,
        columns: settings.receiptColumns,
        number: voucher.number,
        date: formatDateTime(voucher.createdAt),
        customerName: voucher.customerName ?? undefined,
        amount: voucher.amount,
        balance: voucher.balance,
      };
      if (print) await printer.print(buildVoucherSlip(data));
      else await saveGeneratedFile(buildVoucherSlipPdf(data), `avoir-${voucher.number}.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("sales.printError"));
    }
  };

  return (
    <span style={{ display: "inline-flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
      <button type="button" style={secondaryButton} onClick={() => void run(false)}>
        {t("habillement.vouchers.slipPdf")}
      </button>
      {printer.connected && (
        <button type="button" style={secondaryButton} onClick={() => void run(true)}>
          {t("habillement.vouchers.slipPrint")}
        </button>
      )}
      {error && <span style={errorStyle}>{error}</span>}
    </span>
  );
}

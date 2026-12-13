import { joinSerials, type SaleSerial } from "@gestion-boutique/core";
import type { TFunction } from "i18next";

/** « 2027-03-05 » → « 05/03/2027 » (sans passer par un fuseau). */
export function formatDay(day: string): string {
  return day.split("-").reverse().join("/");
}

/** Lignes du ticket : un numéro par appareil vendu, avec la fin de sa garantie. */
export function serialReceiptNotes(t: TFunction, serials: SaleSerial[]): string[] {
  return serials
    .filter((s) => !s.refunded)
    .map((sold) => ({ ...sold, serial: joinSerials(sold.serial, sold.serial2) }))
    .map((s) =>
      s.warrantyEnd
        ? t("telephonie.receipt.serialWarranty", { serial: s.serial, date: formatDay(s.warrantyEnd) })
        : t("telephonie.receipt.serial", { serial: s.serial }),
    );
}

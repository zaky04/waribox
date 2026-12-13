import { formatAmount } from "@gestion-boutique/i18n";
import type { TFunction } from "i18next";

/** Lignes ajoutées au ticket d'une vente avec prise en charge : ni nom de patient ni matricule. */
export function insuranceReceiptNotes(t: TFunction, insurance: { insurerName: string; rate: number; amount: number }, total: number): string[] {
  return [
    t("pharmacy.insurance.receipt.share", { insurer: insurance.insurerName, rate: insurance.rate, amount: formatAmount(insurance.amount) }),
    t("pharmacy.insurance.receipt.patient", { amount: formatAmount(Math.max(0, total - insurance.amount)) }),
  ];
}

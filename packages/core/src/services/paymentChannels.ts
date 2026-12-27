import type { Database } from "@gestion-boutique/database";

// Point d'extension neutre : un module qui tient des comptes d'argent mobile (dépôt de gaz : Wave, Orange Money, MTN)
// note, pour chaque paiement « mobile money », de quel compte il part ou où il arrive. Appelé DANS la transaction qui
// écrit le paiement : un refus annule tout. Les rejeux d'un appareil relié ne l'appellent pas.

export interface MobileChannel {
  operator: string;
  /** Référence de la transaction (facultative hors vente). */
  reference?: string;
}

/** La table du paiement concerné : `payments`, `credit_repayments` ou `supplier_debt_payments`. */
export type PaymentChannelSource = "payment" | "credit_repayment" | "debt_payment";

export interface PaymentChannelContext {
  source: PaymentChannelSource;
  sourceId: number;
  channel?: MobileChannel;
  userId?: number;
}

export type PaymentChannelRecorder = (db: Database, context: PaymentChannelContext) => Promise<void>;

const recorders = new Map<string, PaymentChannelRecorder>();

export function registerPaymentChannelRecorder(moduleId: string, recorder: PaymentChannelRecorder): void {
  recorders.set(moduleId, recorder);
}

export async function recordPaymentChannel(db: Database, method: string | null | undefined, context: PaymentChannelContext): Promise<void> {
  if (method !== "mobile_money") return;
  for (const recorder of recorders.values()) await recorder(db, context);
}

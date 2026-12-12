import { registerPaymentKind } from "./paymentKinds";

// Versement de TVA à l'État et sa contrepassation : de l'argent réel en trésorerie, jamais du chiffre d'affaires ni
// une charge. Le tiroir-caisse ne les compte pas par ces lignes de paiement (leur date est celle du versement) mais
// par la table `vat_payments`, à l'heure de saisie, comme les dépenses (voir CashSessionService).
export const VAT_PAYMENT_KIND = "vat_payment";
export const VAT_PAYMENT_CANCEL_KIND = "vat_payment_cancel";

registerPaymentKind({ referenceType: VAT_PAYMENT_KIND, drawer: 0, cashFlow: "out" });
registerPaymentKind({ referenceType: VAT_PAYMENT_CANCEL_KIND, drawer: 0, cashFlow: "in" });

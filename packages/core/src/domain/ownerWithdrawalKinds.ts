import { registerPaymentKind } from "./paymentKinds";

// Retrait du propriétaire et son annulation : de l'argent réel en trésorerie, jamais une charge. Le tiroir-caisse les
// compte par la table `owner_withdrawals` (voir CashSessionService), pas par ces lignes de paiement.
export const OWNER_WITHDRAWAL_KIND = "owner_withdrawal";
export const OWNER_WITHDRAWAL_CANCEL_KIND = "owner_withdrawal_cancel";

registerPaymentKind({ referenceType: OWNER_WITHDRAWAL_KIND, drawer: 0, cashFlow: "out" });
registerPaymentKind({ referenceType: OWNER_WITHDRAWAL_CANCEL_KIND, drawer: 0, cashFlow: "in" });

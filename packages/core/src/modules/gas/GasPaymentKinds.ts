import { registerPaymentKind } from "../../domain/paymentKinds";

// Paiements du module gaz hors chiffre d'affaires : la consigne est un dépôt rendu au client à la restitution de la
// bouteille ; la remise d'espèces d'un livreur est déjà comptée dans la vente (ne compte donc pas deux fois en trésorerie).
registerPaymentKind({ referenceType: "gas_deposit", drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: "gas_deposit_refund", drawer: -1, cashFlow: "out" });
registerPaymentKind({ referenceType: "gas_driver_settlement", drawer: 1, cashFlow: "none" });

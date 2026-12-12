import { registerPaymentKind } from "../../domain/paymentKinds";

// Consignes d'emballages : de l'argent encaissé puis rendu, pas du chiffre d'affaires.
registerPaymentKind({ referenceType: "boisson_deposit", drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: "boisson_deposit_refund", drawer: -1, cashFlow: "out" });

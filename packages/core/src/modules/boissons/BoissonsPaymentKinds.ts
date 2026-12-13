import { registerPaymentKind } from "../../domain/paymentKinds";

// Consignes d'emballages : de l'argent encaissé puis rendu, pas du chiffre d'affaires.
registerPaymentKind({ referenceType: "boisson_deposit", drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: "boisson_deposit_refund", drawer: -1, cashFlow: "out" });
// Et dans l'autre sens : la consigne versée au fournisseur sort, puis revient quand les vides repartent.
registerPaymentKind({ referenceType: "boisson_supplier_deposit", drawer: -1, cashFlow: "out" });
registerPaymentKind({ referenceType: "boisson_supplier_deposit_refund", drawer: 1, cashFlow: "in" });

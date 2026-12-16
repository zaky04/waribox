import { schema } from "@gestion-boutique/database";
import { inArray } from "drizzle-orm";
import { registerDrawerExclusion, registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";

// Paiements du module gaz hors chiffre d'affaires : la consigne est un dépôt rendu au client à la restitution de la
// bouteille ; la remise d'espèces d'un livreur est déjà comptée dans la vente (ne compte donc pas deux fois en trésorerie).
registerPaymentKind({ referenceType: "gas_deposit", drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: "gas_deposit_refund", drawer: -1, cashFlow: "out" });
registerPaymentKind({ referenceType: "gas_driver_settlement", drawer: 1, cashFlow: "none" });
// Et dans l'autre sens : la consigne versée au fournisseur sort, puis revient quand les bouteilles repartent.
registerPaymentKind({ referenceType: "gas_supplier_deposit", drawer: -1, cashFlow: "out" });
registerPaymentKind({ referenceType: "gas_supplier_deposit_refund", drawer: 1, cashFlow: "in" });

// La vente d'une livraison (et sa consigne) est au nom du livreur, mais ses espèces sont dehors : elles n'entrent dans un
// tiroir qu'à la remise (`gas_driver_settlement`), même quand le livreur est la personne qui tient la caisse.
registerDrawerExclusion("gaz", async (db, payments) => {
  const deposits = payments.filter((p) => p.referenceType === "gas_deposit");
  const movements = await inChunks(deposits.map((p) => p.referenceId), (ids) =>
    db.select().from(schema.gasDepositMovements).where(inArray(schema.gasDepositMovements.id, ids)),
  );
  const saleOfDeposit = new Map(movements.filter((m) => m.referenceType === "sale").map((m) => [m.id, m.referenceId]));
  const saleOf = (p: (typeof payments)[number]) =>
    p.referenceType === "sale" ? p.referenceId : p.referenceType === "gas_deposit" ? saleOfDeposit.get(p.referenceId) : null;
  const saleIds = [...new Set(payments.map(saleOf).filter((id): id is number => id != null))];
  const delivered = await inChunks(saleIds, (ids) =>
    db.select({ saleId: schema.gasDeliveries.saleId }).from(schema.gasDeliveries).where(inArray(schema.gasDeliveries.saleId, ids)),
  );
  const deliverySales = new Set(delivered.map((d) => d.saleId));
  return payments.filter((p) => deliverySales.has(saleOf(p) ?? null)).map((p) => p.id);
});

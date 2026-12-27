import { schema, type Database } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { inChunks } from "../../domain/periodReads";
import { localDateTime } from "../../services/AccountantExportService";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerBalanceLiability } from "../../services/balanceExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { registerSalePrepayment } from "../../services/saleExtensions";

// Acompte d'une livraison de gaz : encaissé à la commande, déduit de la vente à la validation, rendu si la commande est
// annulée ou échoue. Ce n'est pas du chiffre d'affaires : tant que la commande attend, c'est une dette envers le client.

export const GAS_ADVANCE_KIND = "gas_delivery_advance";
export const GAS_ADVANCE_REFUND_KIND = "gas_delivery_advance_refund";
export type GasAdvanceMethod = "cash" | "card" | "mobile_money";

registerPaymentKind({ referenceType: GAS_ADVANCE_KIND, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: GAS_ADVANCE_REFUND_KIND, drawer: -1, cashFlow: "out" });

registerSalePrepayment("gaz", {
  // Appelé dans la transaction de la vente : le montant est relu, jamais reçu de l'écran.
  collect: async (db, data) => {
    const id = (data as { delivery?: { id: number } } | undefined)?.delivery?.id;
    if (id == null) return 0;
    const row = await db.select({ advance: schema.gasDeliveries.advance }).from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, id)).get();
    return row?.advance ?? 0;
  },
  paidFor: async (db, saleId) => {
    const row = await db.select({ advance: schema.gasDeliveries.advance }).from(schema.gasDeliveries).where(eq(schema.gasDeliveries.saleId, saleId)).get();
    return row?.advance ?? 0;
  },
});

async function advancePayments(db: Database, utcFrom: string | null, utcTo: string, storeId?: number) {
  const payments = await db
    .select()
    .from(schema.payments)
    .where(
      and(
        inArray(schema.payments.referenceType, [GAS_ADVANCE_KIND, GAS_ADVANCE_REFUND_KIND]),
        utcFrom ? gte(schema.payments.createdAt, utcFrom) : undefined,
        lte(schema.payments.createdAt, utcTo),
        storeId ? eq(schema.payments.storeId, storeId) : undefined,
      ),
    )
    .orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  const deliveries = await inChunks([...new Set(payments.map((p) => p.referenceId))], (ids) =>
    db.select().from(schema.gasDeliveries).where(inArray(schema.gasDeliveries.id, ids)),
  );
  const customers = await inChunks([...new Set(deliveries.map((d) => d.customerId))], (ids) =>
    db.select({ id: schema.customers.id, name: schema.customers.fullName }).from(schema.customers).where(inArray(schema.customers.id, ids)),
  );
  const names = new Map(customers.map((c) => [c.id, c.name]));
  const byId = new Map(deliveries.map((d) => [d.id, d] as const));
  return payments.map((p) => {
    const delivery = byId.get(p.referenceId);
    return { payment: p, delivery, customer: names.get(delivery?.customerId ?? 0) ?? "", refund: p.referenceType === GAS_ADVANCE_REFUND_KIND };
  });
}

// Au bilan : les acomptes reçus à la date sur des commandes pas encore vendues (ni remboursées) sont dus aux clients.
registerBalanceLiability("gaz-advance", async ({ db, utcTo }) => {
  const payments = await advancePayments(db, null, utcTo);
  const saleIds = [...new Set(payments.map((p) => p.delivery?.saleId).filter((id): id is number => id != null))];
  const sales = await inChunks(saleIds, (ids) => db.select({ id: schema.sales.id, at: schema.sales.createdAt }).from(schema.sales).where(inArray(schema.sales.id, ids)));
  const soldBefore = new Set(sales.filter((s) => s.at <= utcTo).map((s) => s.id));
  const amount = roundMoney(
    payments.filter((p) => !soldBefore.has(p.delivery?.saleId ?? -1)).reduce((n, p) => n + (p.refund ? -p.payment.amount : p.payment.amount), 0),
  );
  return amount === 0 ? null : { label: t("gas.advance.balanceLiability"), amount };
});

registerTreasuryEntries("gaz-advance", async ({ db, utcFrom, utcTo, storeId }) =>
  (await advancePayments(db, utcFrom, utcTo, storeId)).map(({ payment, customer, refund }) => ({
    at: payment.createdAt,
    piece: `L-${payment.referenceId}`,
    label: t(refund ? "gas.advance.journalRefund" : "gas.advance.journalReceived", { customer }),
    method: payment.method,
    amount: refund ? -payment.amount : payment.amount,
  })),
);

registerAccountantSection("gaz-advance", async ({ db, utcFrom, utcTo, storeId }) => {
  const payments = await advancePayments(db, utcFrom, utcTo, storeId);
  if (payments.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const total = (refunded: boolean) => roundMoney(payments.filter((p) => p.refund === refunded).reduce((n, p) => n + p.payment.amount, 0));
  return {
    summary: [
      { label: t("gas.advance.totalReceived"), amount: total(false) },
      { label: t("gas.advance.totalRefunded"), amount: total(true) },
    ],
    sheets: [
      {
        name: t("gas.advance.sheet"),
        rows: payments.map(({ payment, customer, refund }) => ({
          [col("date")]: localDateTime(payment.createdAt),
          [col("number")]: `L-${payment.referenceId}`,
          [col("customer")]: customer,
          [col("status")]: t(refund ? "gas.advance.refunded" : "gas.advance.received"),
          [col("amount")]: payment.amount,
        })),
      },
    ],
  };
});

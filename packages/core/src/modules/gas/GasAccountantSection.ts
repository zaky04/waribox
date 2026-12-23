import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { localDateTime } from "../../services/AccountantExportService";

// Consignes dans le dossier comptable : une ligne par consigne encaissée ou rendue. Ce n'est PAS du chiffre d'affaires
// (dette envers le client) : elles ont leur feuille et leurs deux totaux, hors ventes. La boutique et la date sont
// celles de l'encaissement (table des paiements, comme le tiroir-caisse).
registerAccountantSection("gaz", async ({ db, utcFrom, utcTo, storeId }) => {
  const conditions = [
    inArray(schema.payments.referenceType, ["gas_deposit", "gas_deposit_refund"]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db
    .select()
    .from(schema.payments)
    .where(and(...conditions))
    .orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  if (payments.length === 0) return null;

  const movements = await inChunks(payments.map((p) => p.referenceId), (ids) =>
    db.select().from(schema.gasDepositMovements).where(inArray(schema.gasDepositMovements.id, ids)),
  );
  const movementById = new Map(movements.map((m) => [m.id, m]));
  const [customers, products] = await Promise.all([
    db.select({ id: schema.customers.id, name: schema.customers.fullName }).from(schema.customers),
    db.select({ id: schema.products.id, name: schema.products.name }).from(schema.products),
  ]);
  const customerName = new Map(customers.map((c) => [c.id, c.name]));
  const productName = new Map(products.map((p) => [p.id, p.name]));

  const col = (key: string) => t(`accountantExport.columns.${key}`);
  let received = 0;
  let returned = 0;
  const rows = payments.map((p) => {
    const movement = movementById.get(p.referenceId);
    const isIn = p.referenceType === "gas_deposit";
    if (isIn) received += p.amount;
    else returned += p.amount;
    return {
      [col("date")]: localDateTime(p.createdAt),
      [col("customer")]: movement ? (customerName.get(movement.customerId) ?? "") : "",
      [t("gas.accountant.model")]: movement ? (productName.get(movement.productId) ?? "") : "",
      [t("gas.accountant.bottles")]: movement ? Math.abs(movement.bottlesDelta) : "",
      [col("method")]: t(`sales.paymentMethods.${p.method}`, { defaultValue: p.method }),
      [t("gas.accountant.received")]: isIn ? p.amount : "",
      [t("gas.accountant.returned")]: isIn ? "" : p.amount,
    };
  });

  return {
    summary: [
      { label: t("gas.accountant.totalReceived"), amount: roundMoney(received) },
      { label: t("gas.accountant.totalReturned"), amount: roundMoney(returned) },
    ],
    sheets: [{ name: t("gas.accountant.sheet"), rows }],
  };
});

// Journal de trésorerie : les consignes versées aux fournisseurs et récupérées, en face du compte Fournisseurs.
registerTreasuryEntries("gaz", async ({ db, utcFrom, utcTo, storeId }) => {
  const conditions = [
    inArray(schema.payments.referenceType, ["gas_supplier_deposit", "gas_supplier_deposit_refund"]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  if (payments.length === 0) return [];
  const table = schema.gasSupplierDeposits;
  const movements = await inChunks(payments.map((p) => p.referenceId), (ids) => db.select().from(table).where(inArray(table.id, ids)));
  const movementById = new Map(movements.map((m) => [m.id, m]));
  const suppliers = await db.select({ id: schema.suppliers.id, name: schema.suppliers.name }).from(schema.suppliers);
  const supplierName = new Map(suppliers.map((s) => [s.id, s.name]));
  return payments.map((p) => {
    const refund = p.referenceType === "gas_supplier_deposit_refund";
    const supplier = supplierName.get(movementById.get(p.referenceId)?.supplierId ?? -1) ?? "";
    return {
      at: p.createdAt,
      piece: `CG-${p.referenceId}`,
      label: t(refund ? "gas.journal.recovered" : "gas.journal.paid", { supplier }),
      method: p.method,
      amount: refund ? p.amount : -p.amount,
      counterpart: "fournisseurs" as const,
    };
  });
});

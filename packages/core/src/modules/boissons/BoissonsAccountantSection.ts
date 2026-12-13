import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { inChunks } from "../../domain/periodReads";
import { registerTreasuryEntries } from "../../services/journalExtensions";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { localDateTime } from "../../services/AccountantExportService";

// Consignes d'emballages dans le dossier comptable : une ligne par consigne encaissée ou rendue, hors chiffre
// d'affaires. Boutique et date sont celles de l'encaissement (table des paiements, comme le tiroir-caisse).
registerAccountantSection("boissons", async ({ db, utcFrom, utcTo, storeId }) => {
  const conditions = [
    inArray(schema.payments.referenceType, ["boisson_deposit", "boisson_deposit_refund"]),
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
    db.select().from(schema.boissonDepositMovements).where(inArray(schema.boissonDepositMovements.id, ids)),
  );
  const movementById = new Map(movements.map((m) => [m.id, m]));
  const [customers, containers] = await Promise.all([
    db.select({ id: schema.customers.id, name: schema.customers.fullName }).from(schema.customers),
    db.select({ id: schema.boissonContainers.id, name: schema.boissonContainers.name }).from(schema.boissonContainers),
  ]);
  const customerName = new Map(customers.map((c) => [c.id, c.name]));
  const containerName = new Map(containers.map((c) => [c.id, c.name]));

  const col = (key: string) => t(`accountantExport.columns.${key}`);
  let received = 0;
  let returned = 0;
  const rows = payments.map((p) => {
    const movement = movementById.get(p.referenceId);
    const isIn = p.referenceType === "boisson_deposit";
    if (isIn) received += p.amount;
    else returned += p.amount;
    return {
      [col("date")]: localDateTime(p.createdAt),
      [col("customer")]: movement ? (customerName.get(movement.customerId) ?? "") : "",
      [t("boissons.accountant.container")]: movement ? (containerName.get(movement.containerId) ?? "") : "",
      [t("boissons.accountant.quantity")]: movement ? Math.abs(movement.quantityDelta) : "",
      [col("method")]: t(`sales.paymentMethods.${p.method}`, { defaultValue: p.method }),
      [t("boissons.accountant.received")]: isIn ? p.amount : "",
      [t("boissons.accountant.returned")]: isIn ? "" : p.amount,
    };
  });

  return {
    summary: [
      { label: t("boissons.accountant.totalReceived"), amount: roundMoney(received) },
      { label: t("boissons.accountant.totalReturned"), amount: roundMoney(returned) },
    ],
    sheets: [{ name: t("boissons.accountant.sheet"), rows }],
  };
});

// Journal de trésorerie : les consignes versées aux fournisseurs et récupérées, en face du compte Fournisseurs.
registerTreasuryEntries("boissons", async ({ db, utcFrom, utcTo, storeId }) => {
  const conditions = [
    inArray(schema.payments.referenceType, ["boisson_supplier_deposit", "boisson_supplier_deposit_refund"]),
    gte(schema.payments.createdAt, utcFrom),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const payments = await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.createdAt), asc(schema.payments.id));
  if (payments.length === 0) return [];
  const table = schema.boissonSupplierDeposits;
  const movements = await inChunks(payments.map((p) => p.referenceId), (ids) => db.select().from(table).where(inArray(table.id, ids)));
  const movementById = new Map(movements.map((m) => [m.id, m]));
  const suppliers = await db.select({ id: schema.suppliers.id, name: schema.suppliers.name }).from(schema.suppliers);
  const supplierName = new Map(suppliers.map((s) => [s.id, s.name]));
  return payments.map((p) => {
    const refund = p.referenceType === "boisson_supplier_deposit_refund";
    const supplier = supplierName.get(movementById.get(p.referenceId)?.supplierId ?? -1) ?? "";
    return {
      at: p.createdAt,
      piece: `CF-${p.referenceId}`,
      label: t(refund ? "boissons.journal.recovered" : "boissons.journal.paid", { supplier }),
      method: p.method,
      amount: refund ? p.amount : -p.amount,
      counterpart: "fournisseurs" as const,
    };
  });
});

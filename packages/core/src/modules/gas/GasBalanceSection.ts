import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { lte, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerBalanceAsset, registerBalanceLiability } from "../../services/balanceExtensions";

// Au bilan, les consignes encaissées et non rendues sont une dette envers les clients (l'argent est déjà dans la
// trésorerie). Cumul du grand livre des consignes à la date du bilan.
registerBalanceLiability("gaz", async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.gasDepositMovements.amountDelta}), 0)` })
    .from(schema.gasDepositMovements)
    .where(lte(schema.gasDepositMovements.createdAt, utcTo))
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("gas.balance.deposits"), amount };
});

// Les consignes versées aux fournisseurs et pas encore récupérées sont une créance.
registerBalanceAsset("gaz", async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.gasSupplierDeposits.amountDelta}), 0)` })
    .from(schema.gasSupplierDeposits)
    .where(lte(schema.gasSupplierDeposits.createdAt, utcTo))
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("gas.balance.supplierDeposits"), amount };
});

// Le gaz des bouteilles pleines défectueuses, en attente d'échange chez le fournisseur : sorti du stock vendable, toujours
// à nous.
registerBalanceAsset("gaz-defective", async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.gasDefectiveMovements.costDelta}), 0)` })
    .from(schema.gasDefectiveMovements)
    .where(lte(schema.gasDefectiveMovements.createdAt, utcTo))
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("gas.balance.defective"), amount };
});

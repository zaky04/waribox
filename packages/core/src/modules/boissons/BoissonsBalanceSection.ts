import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { lte, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerBalanceAsset, registerBalanceLiability } from "../../services/balanceExtensions";

// Au bilan, les consignes d'emballages encaissées et non rendues sont une dette envers les clients (l'argent est déjà
// dans la trésorerie). Cumul du grand livre à la date du bilan.
registerBalanceLiability("boissons", async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.boissonDepositMovements.amountDelta}), 0)` })
    .from(schema.boissonDepositMovements)
    .where(lte(schema.boissonDepositMovements.createdAt, utcTo))
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("boissons.balance.deposits"), amount };
});

// Les consignes versées aux fournisseurs et pas encore récupérées sont une créance.
registerBalanceAsset("boissons", async ({ db, utcTo }) => {
  const row = await db
    .select({ amount: sql<number>`COALESCE(SUM(${schema.boissonSupplierDeposits.amountDelta}), 0)` })
    .from(schema.boissonSupplierDeposits)
    .where(lte(schema.boissonSupplierDeposits.createdAt, utcTo))
    .get();
  const amount = roundMoney(Number(row?.amount ?? 0));
  return amount === 0 ? null : { label: t("boissons.balance.supplierDeposits"), amount };
});

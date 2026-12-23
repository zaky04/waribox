import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, gt, gte, isNull, lte, or } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { localDateTime } from "../../services/AccountantExportService";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { registerBalanceAsset, registerOtherIncome } from "../../services/balanceExtensions";
import { registerMiscEntries, registerTreasuryEntries, type JournalAccount } from "../../services/journalExtensions";
import { CASH_SIGN, type MobileMoneyOperationType } from "./operations";

// Tout ce que le Mobile Money déclare au cœur (voir MobileMoneyService).

export const MOBILE_MONEY_MODULE_ID = "mobile_money";
export const MOBILE_MONEY_IN = "mobile_money_in";
export const MOBILE_MONEY_OUT = "mobile_money_out";

// Les espèces des clients passent par le tiroir et la trésorerie sans être du chiffre d'affaires.
registerPaymentKind({ referenceType: MOBILE_MONEY_IN, drawer: 1, cashFlow: "in" });
registerPaymentKind({ referenceType: MOBILE_MONEY_OUT, drawer: -1, cashFlow: "out" });

interface Event {
  operation: typeof schema.mobileMoneyOperations.$inferSelect;
  operator: string;
  at: string;
  /** -1 pour l'annulation, qui refait le mouvement à l'envers à sa propre date. */
  sign: 1 | -1;
}

// Une opération annulée produit deux évènements : elle-même à sa date, son inverse à la date d'annulation.
async function events(db: Database, utcFrom: string, utcTo: string, storeId?: number): Promise<Event[]> {
  const table = schema.mobileMoneyOperations;
  const rows = await db
    .select()
    .from(table)
    .where(
      and(
        or(and(gte(table.createdAt, utcFrom), lte(table.createdAt, utcTo)), and(gte(table.cancelledAt, utcFrom), lte(table.cancelledAt, utcTo))),
        ...(storeId ? [eq(table.storeId, storeId)] : []),
      ),
    )
    .orderBy(asc(table.id));
  const names = new Map((await db.select().from(schema.mobileMoneyOperators)).map((o) => [o.id, o.name] as const));
  const inPeriod = (at: string | null): at is string => at != null && at >= utcFrom && at <= utcTo;
  const result: Event[] = [];
  for (const operation of rows) {
    const operator = names.get(operation.operatorId) ?? "";
    if (inPeriod(operation.createdAt)) result.push({ operation, operator, at: operation.createdAt, sign: 1 });
    if (inPeriod(operation.cancelledAt)) result.push({ operation, operator, at: operation.cancelledAt, sign: -1 });
  }
  return result;
}

const piece = (e: Event) => `MM-${e.operation.id}`;
const label = (e: Event) => {
  const text = `${t(`mobileMoney.types.${e.operation.type}`)} ${e.operator}`;
  return e.sign === 1 ? text : t("mobileMoney.journal.cancelled", { label: text });
};

const commissionAccount = (): JournalAccount => ({ code: "7072", label: t("mobileMoney.accounts.commissions") });
const lossAccount = (): JournalAccount => ({ code: "658", label: t("mobileMoney.accounts.shortfall") });
const gainAccount = (): JournalAccount => ({ code: "758", label: t("mobileMoney.accounts.surplus") });
const openingAccount = (): JournalAccount => ({ code: "471", label: t("mobileMoney.accounts.opening") });

// Journal de trésorerie : espèces (ou banque) contre le solde électronique ; les frais sont un produit.
registerTreasuryEntries(MOBILE_MONEY_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await events(db, utcFrom, utcTo, storeId)).flatMap((e) => {
    const cash = CASH_SIGN[e.operation.type as MobileMoneyOperationType] * e.operation.amount * e.sign;
    const base = { at: e.at, piece: piece(e), label: label(e) };
    return [
      ...(cash !== 0 ? [{ ...base, method: e.operation.method, amount: cash, counterpart: "mobileMoney" as const }] : []),
      ...(e.operation.fee ? [{ ...base, method: "cash", amount: e.operation.fee * e.sign, counterpart: commissionAccount() }] : []),
    ];
  }),
);

// Opérations diverses : ce qui change le solde électronique sans argent en caisse.
registerMiscEntries(MOBILE_MONEY_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await events(db, utcFrom, utcTo, storeId)).flatMap((e) => {
    const { type, floatDelta } = e.operation;
    const delta = floatDelta * e.sign;
    if (CASH_SIGN[type as MobileMoneyOperationType] !== 0 || delta === 0) return [];
    const other = type === "commission" ? commissionAccount() : type === "opening" ? openingAccount() : floatDelta > 0 ? gainAccount() : lossAccount();
    const electronic = "mobileMoney" as const;
    return [{ at: e.at, piece: piece(e), label: label(e), debit: delta > 0 ? electronic : other, credit: delta > 0 ? other : electronic, amount: Math.abs(delta) }];
  }),
);

// Compte de résultat : frais et commissions en produits, écarts de solde en plus ou en moins.
registerOtherIncome(MOBILE_MONEY_MODULE_ID, async ({ db, utcFrom, utcTo }) => {
  const list = await events(db, utcFrom, utcTo);
  const total = (value: (e: Event) => number) => roundMoney(list.reduce((sum, e) => sum + value(e) * e.sign, 0));
  return [
    { label: t("mobileMoney.income.fees"), amount: total((e) => e.operation.fee) },
    { label: t("mobileMoney.income.commissions"), amount: total((e) => (e.operation.type === "commission" ? e.operation.amount : 0)) },
    { label: t("mobileMoney.income.differences"), amount: total((e) => (e.operation.type === "count" ? e.operation.floatDelta : 0)) },
  ].filter((line) => line.amount !== 0);
});

// Au bilan, le solde électronique est un avoir de l'agent, à la date demandée.
registerBalanceAsset(MOBILE_MONEY_MODULE_ID, async ({ db, utcTo }) => {
  const table = schema.mobileMoneyOperations;
  const rows = await db
    .select({ delta: table.floatDelta })
    .from(table)
    .where(and(lte(table.createdAt, utcTo), or(isNull(table.cancelledAt), gt(table.cancelledAt, utcTo))));
  const amount = roundMoney(rows.reduce((sum, r) => sum + r.delta, 0));
  return amount === 0 ? null : { label: t("mobileMoney.balanceAsset"), amount };
});

registerAccountantSection(MOBILE_MONEY_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const list = await events(db, utcFrom, utcTo, storeId);
  if (list.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  const total = (type: MobileMoneyOperationType) =>
    roundMoney(list.filter((e) => e.operation.type === type).reduce((sum, e) => sum + e.operation.amount * e.sign, 0));
  return {
    summary: [
      { label: t("mobileMoney.export.deposits"), amount: total("deposit") },
      { label: t("mobileMoney.export.withdrawals"), amount: total("withdrawal") },
      { label: t("mobileMoney.income.commissions"), amount: total("commission") },
    ],
    sheets: [
      {
        name: t("mobileMoney.export.sheet"),
        rows: list
          .sort((a, b) => a.at.localeCompare(b.at))
          .map((e) => ({
            [col("date")]: localDateTime(e.at),
            [col("number")]: piece(e),
            [col("status")]: label(e),
            [col("amount")]: (e.operation.type === "count" ? e.operation.floatDelta : e.operation.amount) * e.sign,
            [t("mobileMoney.export.fee")]: e.operation.fee * e.sign,
          })),
      },
    ],
  };
});

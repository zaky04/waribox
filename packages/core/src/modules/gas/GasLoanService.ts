import type { Database } from "@gestion-boutique/database";
import type { MobileChannel } from "../../services/paymentChannels";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, sql } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { recordDepositIssuedInTx, recordEmptyMovementInTx, type GasDepositMethod } from "./GasService";

// Bouteilles PRÊTÉES : le client part avec une pleine sans rendre de vide ni verser de consigne. Grand livre
// gas_loan_movements (solde par SUM). Un prêt naît d'une vente (crochet gaz) et se termine par :
//  - le retour d'une vide : elle entre en stock ;
//  - le paiement de la consigne (bouteille perdue ou gardée) : la bouteille devient consignée ;
//  - le remboursement de la vente (voir GasSaleExtension).
// Ni plafond ni échéance. Réservé au Maître (grand livre non répliqué).

export interface GasLoanMovementInput {
  customerId: number;
  productId: number;
  delta: number;
  movementType: "loan_sale" | "returned" | "paid" | "refund";
  referenceType?: string;
  referenceId?: number;
  userId?: number;
}

/** SANS transaction ni contrôle (à appeler depuis une opération déjà gardée). */
export async function recordLoanMovementInTx(db: Database, input: GasLoanMovementInput): Promise<number> {
  const row = await db
    .insert(schema.gasLoanMovements)
    .values({
      customerId: input.customerId,
      productId: input.productId,
      bottlesDelta: input.delta,
      movementType: input.movementType,
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      createdBy: input.userId ?? null,
    })
    .returning()
    .get();
  return row.id;
}

/** Bouteilles de ce modèle que ce client doit encore. */
export async function getCustomerLoan(db: Database, customerId: number, productId: number): Promise<number> {
  const table = schema.gasLoanMovements;
  const row = await db
    .select({ bottles: sql<number>`COALESCE(SUM(${table.bottlesDelta}), 0)` })
    .from(table)
    .where(and(eq(table.customerId, customerId), eq(table.productId, productId)))
    .get();
  return Number(row?.bottles ?? 0);
}

export async function getLentByProduct(db: Database): Promise<Map<number, number>> {
  const table = schema.gasLoanMovements;
  const rows = await db
    .select({ productId: table.productId, bottles: sql<number>`SUM(${table.bottlesDelta})` })
    .from(table)
    .groupBy(table.productId);
  return new Map(rows.map((r) => [r.productId, Number(r.bottles)]));
}

export interface CustomerLoanRow {
  customerId: number;
  customerName: string;
  productId: number;
  productName: string;
  bottles: number;
  /** Date (UTC) de la plus ancienne bouteille pas encore rapportée. */
  since: string;
}

/** Qui doit quoi, les prêts les plus anciens d'abord. */
export async function listCustomerLoans(db: Database, customerId?: number): Promise<CustomerLoanRow[]> {
  const table = schema.gasLoanMovements;
  const rows = await db
    .select()
    .from(table)
    .where(customerId === undefined ? undefined : eq(table.customerId, customerId))
    .orderBy(asc(table.id));
  // Les retours soldent les prêts les plus anciens : la file ne garde que ce qui est encore dû.
  const open = new Map<string, { customerId: number; productId: number; queue: { bottles: number; since: string }[] }>();
  for (const row of rows) {
    const key = `${row.customerId}:${row.productId}`;
    const entry = open.get(key) ?? { customerId: row.customerId, productId: row.productId, queue: [] };
    open.set(key, entry);
    if (row.bottlesDelta > 0) entry.queue.push({ bottles: row.bottlesDelta, since: row.createdAt });
    let back = -row.bottlesDelta;
    while (back > 0 && entry.queue.length > 0) {
      const head = entry.queue[0]!;
      const taken = Math.min(back, head.bottles);
      head.bottles -= taken;
      back -= taken;
      if (head.bottles === 0) entry.queue.shift();
    }
  }
  const due = [...open.values()].filter((e) => e.queue.length > 0);
  if (due.length === 0) return [];
  const [customers, products] = await Promise.all([
    db.select({ id: schema.customers.id, fullName: schema.customers.fullName }).from(schema.customers),
    db.select({ id: schema.products.id, name: schema.products.name }).from(schema.products),
  ]);
  const customerName = new Map(customers.map((c) => [c.id, c.fullName]));
  const productName = new Map(products.map((p) => [p.id, p.name]));
  return due
    .map((e) => ({
      customerId: e.customerId,
      customerName: customerName.get(e.customerId) ?? "",
      productId: e.productId,
      productName: productName.get(e.productId) ?? "",
      bottles: e.queue.reduce((n, l) => n + l.bottles, 0),
      since: e.queue[0]!.since,
    }))
    .sort((a, b) => a.since.localeCompare(b.since) || a.customerName.localeCompare(b.customerName));
}

export interface CloseLoanInput {
  customerId: number;
  productId: number;
  storeId: number;
  quantity: number;
  userId: number;
}

/** Relu dans la transaction : deux retours concurrents ne peuvent pas solder deux fois le même prêt. */
async function assertLent(db: Database, input: CloseLoanInput) {
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) throw new Error(t("gas.errors.quantityPositive"));
  const lent = await getCustomerLoan(db, input.customerId, input.productId);
  if (input.quantity > lent) throw new Error(t("gas.errors.returnExceedsLent", { lent }));
}

/** Le client rapporte une vide : le prêt diminue, la vide entre en magasin. Aucun argent. */
export async function returnLoanedBottles(db: Database, input: CloseLoanInput, actingPermissions: PermissionSet): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  await withTransaction(async () => {
    await assertLent(db, input);
    const id = await recordLoanMovementInTx(db, { ...input, delta: -input.quantity, movementType: "returned" });
    await recordEmptyMovementInTx(db, { productId: input.productId, storeId: input.storeId, delta: input.quantity, movementType: "loan_return", referenceType: "loan", referenceId: id, userId: input.userId });
  });
  await logAction(db, { userId: input.userId, action: "gas_loan_return", entity: "customer", entityId: input.customerId, metadata: { ...input } });
}

/** Bouteille perdue ou gardée : le client paie la consigne et elle devient consignée. Renvoie le montant encaissé. */
export async function payLoanedBottles(
  db: Database,
  input: CloseLoanInput & { method: GasDepositMethod; mobile?: MobileChannel },
  actingPermissions: PermissionSet,
): Promise<{ depositAmount: number }> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  if (!["cash", "card", "mobile_money"].includes(input.method)) throw new Error(t("gas.errors.depositMethod"));
  const result = await withTransaction(async () => {
    await assertLent(db, input);
    const id = await recordLoanMovementInTx(db, { ...input, delta: -input.quantity, movementType: "paid" });
    return recordDepositIssuedInTx(db, {
      customerId: input.customerId,
      productId: input.productId,
      quantity: input.quantity,
      referenceType: "loan",
      referenceId: id,
      userId: input.userId,
      collect: { method: input.method, userId: input.userId, storeId: input.storeId, mobile: input.mobile },
    });
  });
  const { mobile: _channel, ...logged } = input;
  await logAction(db, { userId: input.userId, action: "gas_loan_paid", entity: "customer", entityId: input.customerId, metadata: { ...logged, ...result } });
  return result;
}

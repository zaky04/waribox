import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatAmount, t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, lte } from "drizzle-orm";
import { isExpired, selectBatchesForConsumption, todayISO } from "../../domain/expiry";
import { roundMoney } from "../../domain/money";
import { registerPaymentKind } from "../../domain/paymentKinds";
import { utcToLocalDay } from "../../domain/localDay";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { assertValidAmount } from "../../domain/validation";
import { variantDisplayName } from "../../domain/variantGrid";
import { registerAccountantSection } from "../../services/accountantExtensions";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerBalanceAsset, registerBalanceLiability } from "../../services/balanceExtensions";
import { DEBT_PAYMENT_METHODS, type DebtPaymentMethod } from "../../services/DebtsService";
import { registerMiscEntries, registerTreasuryEntries } from "../../services/journalExtensions";
import { getStockExemptVariants } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";
import { registerNotOwnedBatches } from "../../services/stockOwnershipExtensions";
import { createBatch, getEffectiveBatchRemaining, recordMovement } from "../../services/StockService";
import { getSyscohadaAccountSettings } from "../../services/SyscohadaService";

// Dépôt-vente fournisseur (activité boutique) : le déposant confie de la marchandise, on le paie une fois vendue, on lui
// rend les invendus.
//
// La marchandise entre en stock comme un lot ordinaire au prix convenu (`DV-<ligne>`, recopié par les transferts) : la
// vente, le remboursement, les pertes, les marges et l'inventaire du cœur n'ont rien à savoir. Rien n'est dû à la
// réception. Ce qui est dû = (reçu − rendu − encore en stock) × prix convenu : vendu, perdu ou manquant, dès que la
// marchandise n'est plus là ; un retour client remis en stock le diminue. Jamais stocké, toujours recalculé.

export const CONSIGNMENT_MODULE_ID = "consignment";
export const CONSIGNMENT_PAYMENT_KIND = "consignment_payment";
export const CONSIGNMENT_PAYMENT_CANCEL_KIND = "consignment_payment_cancel";
const RETURN_REFERENCE = "consignment_return";
const EPSILON = 1e-9;
const round = (n: number) => Math.round(n * 1e6) / 1e6;

export const consignmentLot = (lineId: number) => `DV-${lineId}`;

registerPaymentKind({ referenceType: CONSIGNMENT_PAYMENT_KIND, drawer: -1, cashFlow: "out" });
registerPaymentKind({ referenceType: CONSIGNMENT_PAYMENT_CANCEL_KIND, drawer: 1, cashFlow: "in" });

type Line = typeof schema.consignmentLines.$inferSelect;
type Batch = typeof schema.stockBatches.$inferSelect;

export interface ConsignmentLineState extends Line {
  supplierId: number;
  storeId: number;
  createdAt: string;
  productName: string;
  returned: number;
  remaining: number;
  /** Sorti du stock et donc dû (vendu, perdu, manquant). */
  consumed: number;
  due: number;
}

/** Lots de chaque ligne, où qu'ils soient (réception et copies faites par les transferts). */
async function batchesByLine(db: Database, lines: Line[]): Promise<Map<number, Batch[]>> {
  const byLot = new Map(lines.map((l) => [consignmentLot(l.id), l] as const));
  const found = await inChunks([...byLot.keys()], (lots) => db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.lotNumber, lots)));
  const result = new Map<number, Batch[]>();
  for (const batch of found) {
    const line = byLot.get(batch.lotNumber!)!;
    if (batch.variantId !== line.variantId) continue;
    result.set(line.id, [...(result.get(line.id) ?? []), batch]);
  }
  return result;
}

registerNotOwnedBatches(CONSIGNMENT_MODULE_ID, async (db) => {
  const lines = await db.select().from(schema.consignmentLines);
  return [...(await batchesByLine(db, lines)).values()].flat().map((b) => b.id);
});

async function lineStates(db: Database, storeId?: number): Promise<ConsignmentLineState[]> {
  const rows = await db
    .select({ line: schema.consignmentLines, deposit: schema.consignmentDeposits })
    .from(schema.consignmentLines)
    .innerJoin(schema.consignmentDeposits, eq(schema.consignmentDeposits.id, schema.consignmentLines.depositId))
    .where(storeId ? eq(schema.consignmentDeposits.storeId, storeId) : undefined)
    .orderBy(asc(schema.consignmentLines.id));
  if (rows.length === 0) return [];
  const lines = rows.map((r) => r.line);
  const variantIds = [...new Set(lines.map((l) => l.variantId))];
  const [batches, effective, returns, variants] = await Promise.all([
    batchesByLine(db, lines),
    getEffectiveBatchRemaining(db, variantIds),
    inChunks(lines.map((l) => l.id), (ids) => db.select().from(schema.consignmentReturns).where(inArray(schema.consignmentReturns.lineId, ids))),
    inChunks(variantIds, (ids) =>
      db
        .select({ id: schema.productVariants.id, attributes: schema.productVariants.attributes, name: schema.products.name })
        .from(schema.productVariants)
        .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
        .where(inArray(schema.productVariants.id, ids)),
    ),
  ]);
  const names = new Map(variants.map((v) => [v.id, variantDisplayName(v, v.name)] as const));
  return rows.map(({ line, deposit }) => {
    const returned = round(returns.filter((r) => r.lineId === line.id).reduce((n, r) => n + r.quantity, 0));
    const remaining = round((batches.get(line.id) ?? []).reduce((n, b) => n + Math.max(0, effective.get(b.id) ?? 0), 0));
    const consumed = Math.max(0, round(line.quantity - returned - remaining));
    return {
      ...line,
      supplierId: deposit.supplierId,
      storeId: deposit.storeId,
      createdAt: deposit.createdAt,
      productName: names.get(line.variantId) ?? "",
      returned,
      remaining,
      consumed,
      due: roundMoney(consumed * line.unitCost),
    };
  });
}

export interface ConsignmentAccount {
  supplierId: number;
  storeId: number;
  supplierName: string;
  due: number;
  paid: number;
  /** Négatif = trop payé (retour client après règlement), déduit du règlement suivant. */
  balance: number;
  /** Ce qui est encore en magasin, au prix convenu. */
  stockValue: number;
  lines: ConsignmentLineState[];
}

/** Compte de chaque déposant, par boutique. `utcTo` borne les règlements (bilan à une date). */
export async function listConsignmentAccounts(db: Database, storeId?: number, utcTo?: string): Promise<ConsignmentAccount[]> {
  const lines = await lineStates(db, storeId);
  const conditions = [];
  if (storeId) conditions.push(eq(schema.consignmentPayments.storeId, storeId));
  if (utcTo) conditions.push(lte(schema.consignmentPayments.createdAt, utcTo));
  const payments = await db.select().from(schema.consignmentPayments).where(and(...conditions));
  const suppliers = new Map((await db.select().from(schema.suppliers)).map((s) => [s.id, s.name] as const));
  const accounts = new Map<string, ConsignmentAccount>();
  for (const line of lines) {
    const key = `${line.supplierId}:${line.storeId}`;
    let account = accounts.get(key);
    if (!account) {
      account = { supplierId: line.supplierId, storeId: line.storeId, supplierName: suppliers.get(line.supplierId) ?? "", due: 0, paid: 0, balance: 0, stockValue: 0, lines: [] };
      accounts.set(key, account);
    }
    account.lines.push(line);
    account.due = roundMoney(account.due + line.due);
    account.stockValue = roundMoney(account.stockValue + line.remaining * line.unitCost);
  }
  for (const account of accounts.values()) {
    const paid = payments.filter((p) => p.supplierId === account.supplierId && p.storeId === account.storeId && !p.cancelledAt);
    account.paid = roundMoney(paid.reduce((n, p) => n + p.amount, 0));
    account.balance = roundMoney(account.due - account.paid);
  }
  return [...accounts.values()].sort((a, b) => a.supplierName.localeCompare(b.supplierName));
}

/** Total à payer aux déposants (les trop-payés ne le diminuent pas). */
export async function getConsignmentTotals(db: Database, storeId?: number, utcTo?: string): Promise<{ payable: number; overpaid: number }> {
  const balances = (await listConsignmentAccounts(db, storeId, utcTo)).map((a) => a.balance);
  return {
    payable: roundMoney(balances.filter((b) => b > 0).reduce((n, b) => n + b, 0)),
    overpaid: roundMoney(-balances.filter((b) => b < 0).reduce((n, b) => n + b, 0)),
  };
}

export interface ReceiveConsignmentInput {
  supplierId: number;
  storeId: number;
  locationId: number;
  lines: { variantId: number; quantity: number; unitCost: number; expiryDate?: string }[];
  note?: string;
  userId: number;
  approval?: ApprovalInput;
}

export async function receiveConsignment(db: Database, input: ReceiveConsignmentInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_purchases");
  assertMasterOnly("operation");
  if ((await getSettings(db)).sectorType !== "boutique") throw new Error(t("consignment.errors.sector"));
  if (input.lines.length === 0) throw new Error(t("consignment.errors.lineRequired"));
  for (const line of input.lines) {
    if (!(line.quantity > 0)) throw new Error(t("coreErrors.stock.quantityPositive"));
    assertValidAmount(line.unitCost);
  }
  // Des articles entrent en stock et créeront une dette à la vente : même plafond qu'un mouvement de stock.
  const value = roundMoney(input.lines.reduce((n, l) => n + l.quantity * l.unitCost, 0));
  const approvedBy = await requireApproval(db, { kind: "stock", amount: value, userId: input.userId, actingPermissions, approval: input.approval });

  return withTransaction(async () => {
    const location = await db.select().from(schema.stockLocations).where(eq(schema.stockLocations.id, input.locationId)).get();
    if (!location || location.storeId !== input.storeId) throw new Error(t("consignment.errors.location"));
    const supplier = await db.select().from(schema.suppliers).where(eq(schema.suppliers.id, input.supplierId)).get();
    if (!supplier) throw new Error(t("consignment.errors.supplierRequired"));
    const exempt = await getStockExemptVariants(db, input.lines.map((l) => l.variantId));
    const deposit = await db
      .insert(schema.consignmentDeposits)
      .values({ supplierId: input.supplierId, storeId: input.storeId, note: input.note?.trim() || undefined, createdBy: input.userId })
      .returning()
      .get();
    for (const line of input.lines) {
      const product = await db
        .select({ name: schema.products.name, trackExpiry: schema.products.trackExpiry })
        .from(schema.productVariants)
        .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
        .where(eq(schema.productVariants.id, line.variantId))
        .get();
      if (!product || exempt.has(line.variantId)) throw new Error(t("consignment.errors.article"));
      if (product.trackExpiry && !line.expiryDate) throw new Error(t("coreErrors.pharmacy.expiryRequired", { product: product.name }));
      if (line.expiryDate && isExpired(line.expiryDate, todayISO())) throw new Error(t("coreErrors.pharmacy.receivedExpired", { product: product.name }));
      const row = await db
        .insert(schema.consignmentLines)
        .values({ depositId: deposit.id, variantId: line.variantId, quantity: line.quantity, unitCost: line.unitCost })
        .returning()
        .get();
      const batch = await createBatch(db, {
        variantId: line.variantId,
        locationId: input.locationId,
        quantity: line.quantity,
        unitCost: line.unitCost,
        lotNumber: consignmentLot(row.id),
        expiryDate: line.expiryDate || undefined,
      });
      await recordMovement(db, {
        variantId: line.variantId,
        locationId: input.locationId,
        quantityDelta: line.quantity,
        movementType: "purchase",
        referenceType: "consignment",
        referenceId: deposit.id,
        batchId: batch.id,
        userId: input.userId,
        approvedBy: approvedBy ?? undefined,
      });
    }
    await logAction(db, { userId: input.userId, action: "consignment_receive", entity: "consignment", entityId: deposit.id, metadata: { supplierId: input.supplierId, value, approvedBy } });
    return deposit;
  });
}

export interface ReturnConsignmentInput {
  lineId: number;
  quantity: number;
  note?: string;
  userId: number;
  approval?: ApprovalInput;
}

/** Rend des invendus au déposant : ils sortent du stock, sans perte ni argent. */
export async function returnConsignment(db: Database, input: ReturnConsignmentInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_purchases");
  assertMasterOnly("operation");
  if (!(input.quantity > 0)) throw new Error(t("coreErrors.stock.quantityPositive"));
  const line = await db.select().from(schema.consignmentLines).where(eq(schema.consignmentLines.id, input.lineId)).get();
  if (!line) throw new Error(t("consignment.errors.notFound"));
  const value = roundMoney(input.quantity * line.unitCost);
  const approvedBy = await requireApproval(db, { kind: "stock", amount: value, userId: input.userId, actingPermissions, approval: input.approval });

  await withTransaction(async () => {
    const batches = (await batchesByLine(db, [line])).get(line.id) ?? [];
    const effective = await getEffectiveBatchRemaining(db, [line.variantId]);
    const available = round(batches.reduce((n, b) => n + Math.max(0, effective.get(b.id) ?? 0), 0));
    if (input.quantity > available + EPSILON) throw new Error(t("coreErrors.stock.insufficient", { available }));
    await db.insert(schema.consignmentReturns).values({ lineId: line.id, quantity: input.quantity, note: input.note?.trim() || undefined, createdBy: input.userId }).run();
    let left = input.quantity;
    const ordered = selectBatchesForConsumption(
      batches.map((batch) => ({ batch, remaining: effective.get(batch.id) ?? 0 })),
      todayISO(),
      { includeExpired: true },
    );
    for (const { batch, remaining } of ordered) {
      const take = Math.min(left, remaining);
      if (take <= 0) continue;
      await recordMovement(db, {
        variantId: line.variantId,
        locationId: batch.locationId,
        quantityDelta: -take,
        movementType: "adjustment",
        referenceType: RETURN_REFERENCE,
        referenceId: line.id,
        batchId: batch.id,
        userId: input.userId,
        approvedBy: approvedBy ?? undefined,
      });
      left = round(left - take);
    }
    await logAction(db, { userId: input.userId, action: "consignment_return", entity: "consignment", entityId: line.depositId, metadata: { variantId: line.variantId, quantity: input.quantity, value, approvedBy } });
  });
}

export interface PayConsignmentInput {
  supplierId: number;
  storeId: number;
  amount: number;
  method: DebtPaymentMethod;
  userId: number;
  approval?: ApprovalInput;
}

export async function payConsignment(db: Database, input: PayConsignmentInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_debts");
  assertMasterOnly("operation");
  assertValidAmount(input.amount);
  if (!DEBT_PAYMENT_METHODS.includes(input.method)) throw new Error(t("coreErrors.debts.invalidMethod"));
  const approvedBy = await requireApproval(db, { kind: "payment", amount: input.amount, userId: input.userId, actingPermissions, approval: input.approval });
  return withTransaction(async () => {
    const account = (await listConsignmentAccounts(db, input.storeId)).find((a) => a.supplierId === input.supplierId);
    const balance = account?.balance ?? 0;
    if (input.amount > balance + 0.005) throw new Error(t("coreErrors.common.amountExceedsBalance", { balance: formatAmount(Math.max(0, balance)) }));
    const payment = await db
      .insert(schema.consignmentPayments)
      .values({ supplierId: input.supplierId, storeId: input.storeId, amount: input.amount, method: input.method, createdBy: input.userId })
      .returning()
      .get();
    await db.insert(schema.payments).values({ referenceType: CONSIGNMENT_PAYMENT_KIND, referenceId: payment.id, method: input.method, amount: input.amount, receivedBy: input.userId, storeId: input.storeId }).run();
    await logAction(db, { userId: input.userId, action: "consignment_payment", entity: "consignment", entityId: payment.id, metadata: { supplierId: input.supplierId, amount: input.amount, method: input.method, approvedBy } });
    return payment;
  });
}

/** Saisie erronée : la ligne reste avec son motif, l'argent revient dans la caisse de qui annule. */
export async function cancelConsignmentPayment(db: Database, input: { paymentId: number; reason: string; userId: number }, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_debts");
  requirePermission(actingPermissions, "approve_actions");
  assertMasterOnly("operation");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("consignment.errors.reasonRequired"));
  await withTransaction(async () => {
    const payment = await db.select().from(schema.consignmentPayments).where(eq(schema.consignmentPayments.id, input.paymentId)).get();
    if (!payment) throw new Error(t("consignment.errors.notFound"));
    if (payment.cancelledAt) throw new Error(t("consignment.errors.alreadyCancelled"));
    await db
      .update(schema.consignmentPayments)
      .set({ cancelledAt: new Date().toISOString().replace("T", " ").slice(0, 19), cancelledBy: input.userId, cancelReason: reason })
      .where(eq(schema.consignmentPayments.id, payment.id))
      .run();
    await db.insert(schema.payments).values({ referenceType: CONSIGNMENT_PAYMENT_CANCEL_KIND, referenceId: payment.id, method: payment.method, amount: payment.amount, receivedBy: input.userId, storeId: payment.storeId }).run();
    await logAction(db, { userId: input.userId, action: "consignment_payment_cancel", entity: "consignment", entityId: payment.id, metadata: { amount: payment.amount, reason } });
  });
}

export async function listConsignmentPayments(db: Database, storeId?: number) {
  return db
    .select()
    .from(schema.consignmentPayments)
    .where(storeId ? eq(schema.consignmentPayments.storeId, storeId) : undefined)
    .orderBy(desc(schema.consignmentPayments.id));
}

// ——— Bilan, trésorerie, journaux, dossier comptable ———

registerBalanceLiability(CONSIGNMENT_MODULE_ID, async ({ db, utcTo }) => {
  const { payable } = await getConsignmentTotals(db, undefined, utcTo);
  return payable > 0 ? { label: t("consignment.balance.payable"), amount: payable } : null;
});

registerBalanceAsset(CONSIGNMENT_MODULE_ID, async ({ db, utcTo }) => {
  const { overpaid } = await getConsignmentTotals(db, undefined, utcTo);
  return overpaid > 0 ? { label: t("consignment.balance.overpaid"), amount: overpaid } : null;
});

/** Règlements et annulations de la période ; montant négatif = argent sorti. */
async function moneyMovements(db: Database, utcFrom: string, utcTo: string, storeId?: number) {
  const conditions = [
    inArray(schema.payments.referenceType, [CONSIGNMENT_PAYMENT_KIND, CONSIGNMENT_PAYMENT_CANCEL_KIND]),
    lte(schema.payments.createdAt, utcTo),
  ];
  if (storeId) conditions.push(eq(schema.payments.storeId, storeId));
  const rows = (await db.select().from(schema.payments).where(and(...conditions)).orderBy(asc(schema.payments.id))).filter((p) => p.createdAt >= utcFrom);
  if (rows.length === 0) return [];
  const headers = await inChunks([...new Set(rows.map((r) => r.referenceId))], (ids) =>
    db
      .select({ id: schema.consignmentPayments.id, supplier: schema.suppliers.name })
      .from(schema.consignmentPayments)
      .innerJoin(schema.suppliers, eq(schema.suppliers.id, schema.consignmentPayments.supplierId))
      .where(inArray(schema.consignmentPayments.id, ids)),
  );
  const suppliers = new Map(headers.map((h) => [h.id, h.supplier] as const));
  return rows.map((p) => {
    const cancel = p.referenceType === CONSIGNMENT_PAYMENT_CANCEL_KIND;
    const supplier = suppliers.get(p.referenceId) ?? "";
    return {
      at: p.createdAt,
      piece: `DV-R${p.referenceId}`,
      supplier,
      label: t(cancel ? "consignment.journal.paymentCancel" : "consignment.journal.payment", { supplier }),
      method: p.method,
      amount: cancel ? p.amount : -p.amount,
    };
  });
}

registerTreasuryEntries(CONSIGNMENT_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) =>
  (await moneyMovements(db, utcFrom, utcTo, storeId)).map((m) => ({ at: m.at, piece: m.piece, label: m.label, method: m.method, amount: m.amount, counterpart: "fournisseurs" as const })),
);

// L'achat n'existe qu'une fois la marchandise partie : débit Achats / crédit Fournisseurs à chaque sortie d'un lot confié
// (vente, perte, écart d'inventaire), à l'envers au retour d'un client.
registerMiscEntries(CONSIGNMENT_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const lines = await db.select().from(schema.consignmentLines);
  if (lines.length === 0) return [];
  const batches = [...(await batchesByLine(db, lines)).values()].flat();
  const batchById = new Map(batches.map((b) => [b.id, b] as const));
  const movements = (
    await inChunks([...batchById.keys()], (ids) => db.select().from(schema.stockMovements).where(inArray(schema.stockMovements.batchId, ids)))
  ).filter(
    (m) => m.createdAt >= utcFrom && m.createdAt <= utcTo && m.movementType !== "purchase" && m.movementType !== "transfer" && m.referenceType !== RETURN_REFERENCE,
  );
  if (movements.length === 0) return [];
  const locations = new Map((await db.select().from(schema.stockLocations)).map((l) => [l.id, l.storeId] as const));
  const accounts = await getSyscohadaAccountSettings(db);
  return movements
    .filter((m) => !storeId || locations.get(m.locationId) === storeId)
    .map((m) => {
      const batch = batchById.get(m.batchId!)!;
      const amount = roundMoney(-m.quantityDelta * (batch.unitCost ?? 0));
      const [debit, credit] = amount > 0 ? [accounts.achats, accounts.fournisseurs] : [accounts.fournisseurs, accounts.achats];
      return { at: m.createdAt, piece: `${batch.lotNumber}-${m.id}`, label: t("consignment.journal.consumed", { lot: batch.lotNumber }), debit, credit, amount: Math.abs(amount) };
    });
});

registerAccountantSection(CONSIGNMENT_MODULE_ID, async ({ db, utcFrom, utcTo, storeId }) => {
  const movements = await moneyMovements(db, utcFrom, utcTo, storeId);
  if (movements.length === 0) return null;
  const col = (key: string) => t(`accountantExport.columns.${key}`);
  return {
    summary: [{ label: t("consignment.export.paid"), amount: roundMoney(-movements.reduce((n, m) => n + m.amount, 0)) }],
    sheets: [
      {
        name: t("consignment.export.sheet"),
        rows: movements.map((m) => ({ [col("date")]: utcToLocalDay(m.at), [col("number")]: m.piece, [t("consignment.supplier")]: m.supplier, [col("amount")]: -m.amount })),
      },
    ],
  };
});

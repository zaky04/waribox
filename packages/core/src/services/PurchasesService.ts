import { runPurchaseExtensions } from "./saleExtensions";
import { recordPaymentChannel, type MobileChannel } from "./paymentChannels";
import { assertValidAmount } from "../domain/validation";
import { nextDocumentNumber, uniqueDocumentNumber } from "./documentNumber";
import { roundMoney } from "../domain/money";
import { packColumns, type PackInput } from "../domain/pack";
import { byId, inChunks } from "../domain/periodReads";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { logAction } from "./AuditService";
import { requireAnyPermission, requirePermission, type PermissionSet } from "../domain/permissions";
import { checkApprovalDeferrable, createApprovalRequest, verifyApprovalInput, type ApprovalInput } from "./ApprovalService";
import { getSettings } from "./SettingsService";
import { isExpired, todayISO } from "../domain/expiry";
import { createBatch, listLocations, recordMovement } from "./StockService";
import { isRelayDevice } from "../domain/relayGuard";
import { loadActorPermissions } from "../sync/workerApproval";
import { assertReplayTime } from "../sync/replay";
import { buildSyncEvent, emitSyncEvent, type PurchaseCreatedEventPayload, type PurchaseReceivedEventPayload } from "../sync/syncEvents";

const nextPurchaseNumber = (db: Database) => nextDocumentNumber(db, schema.purchases, "ACH");

export interface PurchaseItemInput {
  variantId: number;
  quantity: number;
  unitCost: number;
  // Lot et péremption de la marchandise reçue — la date est OBLIGATOIRE pour un
  // produit suivi en péremption (voir assertExpiryProvided).
  lotNumber?: string;
  expiryDate?: string;
  /** Ligne facturée en conditionnement (`quantity`/`unitCost` déjà en unité de base) : gardé pour l'historique. */
  pack?: PackInput;
}

// Variantes dont le produit est suivi en péremption → nom du produit.
async function getTrackedVariants(db: Database, variantIds: number[]): Promise<Map<number, string>> {
  const tracked = new Map<number, string>();
  for (const variantId of new Set(variantIds)) {
    const row = await db
      .select({ name: schema.products.name, trackExpiry: schema.products.trackExpiry })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.productVariants.id, variantId))
      .get();
    if (row?.trackExpiry) tracked.set(variantId, row.name);
  }
  return tracked;
}

// Un produit suivi en péremption ne rentre jamais en stock sans date : sinon il
// échapperait aux alertes et au blocage des périmés. Une marchandise déjà
// périmée à la réception est refusée (à retourner au fournisseur).
function assertExpiryProvided(
  tracked: Map<number, string>,
  lines: { variantId: number; expiryDate?: string }[],
): void {
  const today = todayISO();
  for (const line of lines) {
    const name = tracked.get(line.variantId);
    if (!name) continue;
    if (!line.expiryDate) throw new Error(t("coreErrors.pharmacy.expiryRequired", { product: name }));
    if (isExpired(line.expiryDate, today)) throw new Error(t("coreErrors.pharmacy.receivedExpired", { product: name }));
  }
}

export type PurchasePaymentMethod = "cash" | "card" | "mobile_money" | "credit";

// Dernier coût unitaire connu de chaque variante (dernier achat, à défaut le prix
// d'achat du catalogue) — référence de la détection de hausse de prix.
export async function getPriceReferences(db: Database, variantIds: number[]): Promise<Map<number, number>> {
  const refs = new Map<number, number>();
  for (const variantId of variantIds) {
    const last = await db
      .select({ unitCost: schema.purchaseItems.unitCost })
      .from(schema.purchaseItems)
      .where(eq(schema.purchaseItems.variantId, variantId))
      .orderBy(desc(schema.purchaseItems.id))
      .limit(1)
      .get();
    if (last && last.unitCost > 0) {
      refs.set(variantId, last.unitCost);
      continue;
    }
    const catalog = await db
      .select({ cost: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.productVariants.id, variantId))
      .get();
    if (catalog && catalog.cost > 0) refs.set(variantId, catalog.cost);
  }
  return refs;
}

// Hausse en % par rapport à la référence (0 si pas de référence ou baisse).
export function priceIncreasePercent(previousCost: number | undefined, unitCost: number): number {
  if (!previousCost || previousCost <= 0 || unitCost <= previousCost) return 0;
  return ((unitCost - previousCost) / previousCost) * 100;
}

export interface CreatePurchaseInput {
  // Numéro de la facture/du bon du fournisseur : sert au rapprochement et à
  // refuser une facture saisie deux fois.
  invoiceReference?: string;
  userId: number;
  supplierId: number;
  items: PurchaseItemInput[];
  paymentMethod: PurchasePaymentMethod;
  amountPaid?: number;
  dueDate?: string;
  storeId: number;
  // Approbation d'un responsable : de la marchandise qui entre en stock doit
  // être validée (au-delà du plafond « mouvement de stock »).
  approval?: ApprovalInput;
  // Données propres à un module d'activité (voir saleExtensions.ts).
  extensions?: Record<string, unknown>;
  /** Compte mobile qui paie (voir paymentChannels.ts). */
  mobile?: MobileChannel;
}

export async function createPurchase(
  db: Database,
  input: CreatePurchaseInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "manage_purchases");
  assertPurchaseLines(input);
  // Responsable vérifié hors transaction (le compteur d'essais doit survivre à un rollback).
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);

  // Même raisonnement que SalesService.createSale/RefundsService.createRefund :
  // toute la séquence lecture-validation-écriture doit être atomique, pas
  // seulement les écritures — un achat enregistré sans que le stock ne bouge
  // (ou l'inverse) laisserait la comptabilité et le stock désynchronisés.
  const { purchase, event } = await withTransaction(async () => {
    const done = await purchaseInTransaction(db, input, actingPermissions, verifiedApproverId);
    return { purchase: done, event: await buildPurchaseEvent(db, input, done, verifiedApproverId) };
  });
  emitSyncEvent(event);
  return purchase;
}

function assertPurchaseLines(input: CreatePurchaseInput): void {
  if (input.items.length === 0) {
    throw new Error(t("coreErrors.purchases.itemRequired"));
  }
  for (const item of input.items) {
    if (item.quantity <= 0) {
      throw new Error(t("coreErrors.purchases.quantityPositive"));
    }
    assertValidAmount(item.unitCost, { allowZero: true });
  }
}

// Identités et heure d'un achat rejoué sur le Maître.
interface PurchaseReplay {
  syncId: string;
  number: string;
  createdAt: string;
  lineSyncIds: string[];
  debtSyncId: string | null;
  paymentSyncId: string | null;
}

// Pas de transaction propre : l'appelant (ici, ou le Maître qui rejoue) l'a ouverte.
async function purchaseInTransaction(
  db: Database,
  input: CreatePurchaseInput,
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
  replay?: PurchaseReplay,
) {
    const invoiceReference = input.invoiceReference?.trim() || undefined;
    if (invoiceReference) {
      const duplicate = await db
        .select({ id: schema.purchases.id })
        .from(schema.purchases)
        .where(and(eq(schema.purchases.supplierId, input.supplierId), eq(schema.purchases.invoiceReference, invoiceReference)))
        .get();
      if (duplicate) throw new Error(t("coreErrors.purchases.duplicateInvoice", { reference: invoiceReference }));
    }
    const settings = await getSettings(db);
    // Achats en deux temps : la facture est saisie ici, le stock n'entre qu'à la
    // réception contrôlée (receivePurchase).
    const twoStep = settings.requirePurchaseReceipt;
    // En deux temps, lot et péremption se saisissent à la réception, pas ici.
    if (!twoStep) {
      assertExpiryProvided(await getTrackedVariants(db, input.items.map((i) => i.variantId)), input.items);
    }
    const priceRefs = await getPriceReferences(db, input.items.map((i) => i.variantId));
    const at = replay ? { createdAt: replay.createdAt } : {};
    const locations = await listLocations(db, input.storeId);
    const reserve = locations.find((l) => l.type === "reserve" || l.type.startsWith("reserve#"));
    if (!reserve) {
      throw new Error(t("coreErrors.purchases.reserveLocationNotFound"));
    }

    const total = roundMoney(input.items.reduce((sum, item) => sum + item.quantity * item.unitCost, 0));
    const amountPaid = roundMoney(input.amountPaid ?? total);
    if (amountPaid > total + 0.005) throw new Error(t("coreErrors.purchases.amountPaidTooHigh"));

    // Le stock n'entre tout de suite qu'en achat simple : c'est alors l'entrée
    // en stock qui est approuvée (en deux temps, ce sera à la réception).
    const approval = twoStep
      ? { approvedBy: null as number | null, deferred: false }
      : await checkApprovalDeferrable(db, { kind: "stock", amount: total, userId: input.userId, actingPermissions, verifiedApproverId });
    const approvedBy = approval.approvedBy;
    const movementIds: number[] = [];

    const number = replay ? await uniqueDocumentNumber(db, schema.purchases, replay.number, replay.syncId) : await nextPurchaseNumber(db);

    const purchase = await db
      .insert(schema.purchases)
      .values({
        number,
        ...(replay ? { syncId: replay.syncId, createdAt: replay.createdAt } : {}),
        supplierId: input.supplierId,
        userId: input.userId,
        storeId: input.storeId,
        total,
        status: twoStep ? "ordered" : "received",
        invoiceReference,
        receivedAt: twoStep ? undefined : (replay?.createdAt ?? new Date().toISOString().replace("T", " ").slice(0, 19)),
        receivedBy: twoStep ? undefined : input.userId,
      })
      .returning()
      .get();

    const priceAlerts: { variantId: number; previousUnitCost: number; unitCost: number; increasePercent: number }[] = [];
    for (const [index, item] of input.items.entries()) {
      const previousUnitCost = priceRefs.get(item.variantId);
      const increasePercent = priceIncreasePercent(previousUnitCost, item.unitCost);
      const priceAlert = settings.priceAlertPercent > 0 && increasePercent > settings.priceAlertPercent;
      if (priceAlert) {
        priceAlerts.push({ variantId: item.variantId, previousUnitCost: previousUnitCost!, unitCost: item.unitCost, increasePercent: Math.round(increasePercent * 10) / 10 });
      }
      await db.insert(schema.purchaseItems).values({
        ...(replay ? { syncId: replay.lineSyncIds[index] } : {}),
        purchaseId: purchase.id,
        variantId: item.variantId,
        quantity: item.quantity,
        unitCost: item.unitCost,
        receivedQuantity: twoStep ? undefined : item.quantity,
        previousUnitCost,
        priceAlert,
        ...packColumns(item.pack?.name, item.pack?.factor),
      });

      if (twoStep) continue;

      // Chaque ligne d'achat devient son propre lot, coût inclus — sans ça,
      // le stock acheté partait sans traçabilité de coût (voir le commentaire
      // sur ReportsService.getMarginsSummary) et sans participer au FEFO. Un
      // lot sans date de péremption se range naturellement après les lots
      // périssables dans consumeStockFefo (voir son tri), donc ça ne change
      // rien à la priorité des produits suivis en péremption.
      const batch = await createBatch(db, {
        variantId: item.variantId,
        locationId: reserve.id,
        quantity: item.quantity,
        lotNumber: item.lotNumber?.trim() || undefined,
        expiryDate: item.expiryDate || undefined,
        unitCost: item.unitCost,
      });

      const purchaseMovement = await recordMovement(db, {
        variantId: item.variantId,
        locationId: reserve.id,
        quantityDelta: item.quantity,
        movementType: "purchase",
        referenceType: "purchase",
        referenceId: purchase.id,
        batchId: batch.id,
        userId: input.userId,
        approvedBy: approvedBy ?? undefined,
      });
      movementIds.push(purchaseMovement.id);
    }

    // Mode « à valider ensuite » : le stock est déjà entré, la demande attend le propriétaire.
    // Sur un appareil relié, la demande est créée par le Maître quand il enregistre l'achat.
    if (approval.deferred && movementIds.length > 0 && !isRelayDevice()) {
      await createApprovalRequest(db, {
        kind: "stock",
        amount: total,
        requestedBy: input.userId,
        storeId: input.storeId,
        summary: t("approvalRequests.summary.purchase", { number: purchase.number, total: formatMoneyPlain(total) }),
        payload: { movementIds, purchaseId: purchase.id },
      });
    }

    if (amountPaid > 0) {
      const paid = await db.insert(schema.payments).values({
        ...at,
        ...(replay?.paymentSyncId ? { syncId: replay.paymentSyncId } : {}),
        referenceType: "purchase",
        referenceId: purchase.id,
        method: input.paymentMethod,
        amount: amountPaid,
        receivedBy: input.userId,
        storeId: input.storeId,
      }).returning({ id: schema.payments.id }).get();
      if (!replay) await recordPaymentChannel(db, input.paymentMethod, { source: "payment", sourceId: paid.id, channel: input.mobile, userId: input.userId });
    }

    if (amountPaid < total) {
      await db.insert(schema.supplierDebts).values({
        ...at,
        ...(replay?.debtSyncId ? { syncId: replay.debtSyncId } : {}),
        supplierId: input.supplierId,
        purchaseId: purchase.id,
        storeId: input.storeId,
        originalAmount: roundMoney(total - amountPaid),
        remainingBalance: roundMoney(total - amountPaid),
        dueDate: input.dueDate,
        status: "open",
      });
    }

    await runPurchaseExtensions(input.extensions, {
      db,
      purchaseId: purchase.id,
      storeId: input.storeId,
      userId: input.userId,
      items: input.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
    });

    await logAction(db, {
      userId: input.userId,
      action: "create_purchase",
      entity: "purchase",
      entityId: purchase.id,
      metadata: { number: purchase.number, total, invoiceReference, awaitingReceipt: twoStep, priceAlerts, approvedBy },
    });

    return purchase;
}

async function buildPurchaseEvent(db: Database, input: CreatePurchaseInput, purchase: typeof schema.purchases.$inferSelect, verifiedApproverId: number | null) {
  const items = byId(await listPurchaseItems(db, purchase.id));
  const debt = await db.select({ syncId: schema.supplierDebts.syncId }).from(schema.supplierDebts).where(eq(schema.supplierDebts.purchaseId, purchase.id)).get();
  const payment = await db
    .select({ syncId: schema.payments.syncId })
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "purchase"), eq(schema.payments.referenceId, purchase.id)))
    .get();
  const payload: PurchaseCreatedEventPayload = {
    purchase: {
      syncId: purchase.syncId!,
      number: purchase.number,
      userId: input.userId,
      supplierId: input.supplierId,
      storeId: input.storeId,
      invoiceReference: purchase.invoiceReference,
      createdAt: purchase.createdAt,
      received: purchase.status === "received",
    },
    lines: input.items.map((item, index) => ({ ...item, syncId: items[index]!.syncId! })),
    paymentMethod: input.paymentMethod,
    amountPaid: input.amountPaid,
    dueDate: input.dueDate,
    debtSyncId: debt?.syncId ?? null,
    paymentSyncId: payment?.syncId ?? null,
    extensions: input.extensions,
  };
  return buildSyncEvent("purchase.created", payload, { actorId: input.userId, approverId: verifiedApproverId });
}

/** Maître : rejoue un achat saisi sur un appareil relié, dans la transaction ouverte par l'appelant. */
export async function replayPurchaseCreated(db: Database, payload: PurchaseCreatedEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { purchase, lines } = payload;
  if (await db.select({ id: schema.purchases.id }).from(schema.purchases).where(eq(schema.purchases.syncId, purchase.syncId)).get()) return;
  const actingPermissions = await loadActorPermissions(db, purchase.userId);
  requirePermission(actingPermissions, "manage_purchases");
  // Le réglage « réception contrôlée » a changé entre-temps : on ne transforme pas en silence ce qui a été fait.
  if (!!(await getSettings(db)).requirePurchaseReceipt === purchase.received) throw new Error(t("coreErrors.network.purchaseModeDiffers"));
  const input: CreatePurchaseInput = {
    userId: purchase.userId,
    supplierId: purchase.supplierId,
    storeId: purchase.storeId,
    invoiceReference: purchase.invoiceReference ?? undefined,
    items: lines.map(({ syncId: _syncId, ...line }) => line),
    paymentMethod: payload.paymentMethod as PurchasePaymentMethod,
    amountPaid: payload.amountPaid,
    dueDate: payload.dueDate,
    extensions: payload.extensions,
  };
  assertPurchaseLines(input);
  if (input.amountPaid != null) assertValidAmount(input.amountPaid, { allowZero: true });
  await purchaseInTransaction(db, input, actingPermissions, verifiedApproverId, {
    syncId: purchase.syncId,
    number: purchase.number,
    createdAt: assertReplayTime(purchase.createdAt),
    lineSyncIds: lines.map((l) => l.syncId),
    debtSyncId: payload.debtSyncId,
    paymentSyncId: payload.paymentSyncId,
  });
}

export interface ReceivePurchaseInput {
  purchaseId: number;
  userId: number;
  // Quantité réellement comptée pour chaque ligne de la facture.
  // Lot et péremption sont à saisir ici pour les produits suivis en péremption.
  lines: { purchaseItemId: number; receivedQuantity: number; lotNumber?: string; expiryDate?: string }[];
  note?: string;
  approval?: ApprovalInput;
  // Données propres à un module d'activité, exécutées dans la transaction de la réception avec les quantités comptées.
  extensions?: Record<string, unknown>;
}

// Réception contrôlée d'un achat saisi en deux temps : le stock n'entre que pour
// les quantités RÉELLEMENT comptées. L'écart avec la facture (manquant à
// réclamer au fournisseur) est valorisé et tracé, pas absorbé.
export async function receivePurchase(db: Database, input: ReceivePurchaseInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "receive_purchases");
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);
  const { result, event } = await withTransaction(async () => {
    const done = await receiveInTransaction(db, input, actingPermissions, verifiedApproverId);
    return { result: done, event: await buildReceiptEvent(db, input, done.purchase, verifiedApproverId) };
  });
  emitSyncEvent(event);
  return result;
}

// Pas de transaction propre : l'appelant l'a ouverte (les contrôles de statut se relisent donc ici).
async function receiveInTransaction(
  db: Database,
  input: ReceivePurchaseInput,
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
  receivedAt = new Date().toISOString().replace("T", " ").slice(0, 19),
) {
  const purchase = await db.select().from(schema.purchases).where(eq(schema.purchases.id, input.purchaseId)).get();
  if (!purchase) throw new Error(t("coreErrors.purchases.notFound"));
  if (purchase.status !== "ordered") throw new Error(t("coreErrors.purchases.notAwaitingReceipt"));

  const items = await listPurchaseItems(db, purchase.id);
  const receivedById = new Map(input.lines.map((l) => [l.purchaseItemId, l.receivedQuantity] as const));
  const lineById = new Map(input.lines.map((l) => [l.purchaseItemId, l] as const));
  for (const item of items) {
    const rq = receivedById.get(item.id);
    if (rq == null || rq < 0) throw new Error(t("coreErrors.purchases.receiptQuantityRequired"));
  }
  // Seules les lignes réellement reçues ont besoin d'une date de péremption.
  assertExpiryProvided(
    await getTrackedVariants(db, items.map((i) => i.variantId)),
    items.filter((i) => (receivedById.get(i.id) ?? 0) > 0).map((i) => ({ variantId: i.variantId, expiryDate: lineById.get(i.id)?.expiryDate })),
  );

    // Valeur de ce qui entre réellement en stock (quantités comptées).
    const receivedValue = roundMoney(items.reduce((sum, item) => sum + (receivedById.get(item.id) ?? 0) * item.unitCost, 0));
    const approval = await checkApprovalDeferrable(db, { kind: "stock", amount: receivedValue, userId: input.userId, actingPermissions, verifiedApproverId });
    const approvedBy = approval.approvedBy;
    const receiptMovementIds: number[] = [];
    const locations = await listLocations(db, purchase.storeId ?? undefined);
    const reserve = locations.find((l) => l.type === "reserve" || l.type.startsWith("reserve#"));
    if (!reserve) throw new Error(t("coreErrors.purchases.reserveLocationNotFound"));

    let shortfallValue = 0;
    let surplusValue = 0;
    const discrepancies: { variantId: number; invoiced: number; received: number }[] = [];
    for (const item of items) {
      const received = receivedById.get(item.id)!;
      if (received !== item.quantity) {
        discrepancies.push({ variantId: item.variantId, invoiced: item.quantity, received });
        if (received < item.quantity) shortfallValue += (item.quantity - received) * item.unitCost;
        else surplusValue += (received - item.quantity) * item.unitCost;
      }
      await db.update(schema.purchaseItems).set({ receivedQuantity: received }).where(eq(schema.purchaseItems.id, item.id)).run();
      if (received <= 0) continue;

      const batch = await createBatch(db, {
        variantId: item.variantId,
        locationId: reserve.id,
        quantity: received,
        lotNumber: lineById.get(item.id)?.lotNumber?.trim() || undefined,
        expiryDate: lineById.get(item.id)?.expiryDate || undefined,
        unitCost: item.unitCost,
      });
      const receiptMovement = await recordMovement(db, {
        variantId: item.variantId,
        locationId: reserve.id,
        quantityDelta: received,
        movementType: "purchase",
        referenceType: "purchase",
        referenceId: purchase.id,
        batchId: batch.id,
        userId: input.userId,
        note: input.note?.trim() || undefined,
        approvedBy: approvedBy ?? undefined,
      });
      receiptMovementIds.push(receiptMovement.id);
    }

    if (approval.deferred && receiptMovementIds.length > 0 && !isRelayDevice()) {
      await createApprovalRequest(db, {
        kind: "stock",
        amount: receivedValue,
        requestedBy: input.userId,
        storeId: purchase.storeId,
        summary: t("approvalRequests.summary.receipt", { number: purchase.number, total: formatMoneyPlain(receivedValue) }),
        payload: { movementIds: receiptMovementIds, purchaseId: purchase.id },
      });
    }

    const updated = await db
      .update(schema.purchases)
      .set({
        status: "received",
        receivedAt,
        receivedBy: input.userId,
      })
      .where(eq(schema.purchases.id, purchase.id))
      .returning()
      .get();
    await runPurchaseExtensions(input.extensions, {
      db,
      purchaseId: purchase.id,
      storeId: purchase.storeId ?? 1,
      userId: input.userId,
      items: items.map((i) => ({ variantId: i.variantId, quantity: receivedById.get(i.id)! })),
    });
    const result = { purchase: updated, shortfallValue: roundMoney(shortfallValue), surplusValue: roundMoney(surplusValue), discrepancies, approvedBy };
  await logAction(db, {
    userId: input.userId,
    action: "receive_purchase",
    entity: "purchase",
    entityId: purchase.id,
    metadata: {
      number: purchase.number,
      shortfallValue: result.shortfallValue,
      surplusValue: result.surplusValue,
      discrepancies: result.discrepancies,
      // Même personne à la saisie de la facture et à la réception : à surveiller.
      sameUser: purchase.userId === input.userId,
      approvedBy: result.approvedBy,
      note: input.note?.trim() || null,
    },
  });
  return result;
}

async function buildReceiptEvent(db: Database, input: ReceivePurchaseInput, purchase: typeof schema.purchases.$inferSelect, verifiedApproverId: number | null) {
  const items = await listPurchaseItems(db, purchase.id);
  const syncById = new Map(items.map((i) => [i.id, i.syncId!] as const));
  const payload: PurchaseReceivedEventPayload = {
    receipt: { purchaseSyncId: purchase.syncId!, userId: input.userId, receivedAt: purchase.receivedAt!, note: input.note },
    lines: input.lines
      .filter((l) => syncById.has(l.purchaseItemId))
      .map(({ purchaseItemId, ...line }) => ({ ...line, itemSyncId: syncById.get(purchaseItemId)! })),
    extensions: input.extensions,
  };
  return buildSyncEvent("purchase.received", payload, { actorId: input.userId, approverId: verifiedApproverId });
}

/** Maître : rejoue une réception faite sur un appareil relié. La première arrivée l'emporte. */
export async function replayPurchaseReceived(db: Database, payload: PurchaseReceivedEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { receipt } = payload;
  const purchase = await db.select().from(schema.purchases).where(eq(schema.purchases.syncId, receipt.purchaseSyncId)).get();
  if (!purchase) throw new Error(t("coreErrors.purchases.notFound"));
  // Renvoi après un accusé perdu : déjà enregistrée à l'identique.
  if (purchase.status === "received" && purchase.receivedBy === receipt.userId && purchase.receivedAt === receipt.receivedAt) return;
  const actingPermissions = await loadActorPermissions(db, receipt.userId);
  requirePermission(actingPermissions, "receive_purchases");
  const items = await listPurchaseItems(db, purchase.id);
  const lines = payload.lines.map(({ itemSyncId, ...line }) => {
    const item = items.find((i) => i.syncId === itemSyncId);
    if (!item) throw new Error(t("coreErrors.purchases.notFound"));
    return { ...line, purchaseItemId: item.id };
  });
  const input: ReceivePurchaseInput = { purchaseId: purchase.id, userId: receipt.userId, lines, note: receipt.note, extensions: payload.extensions };
  await receiveInTransaction(db, input, actingPermissions, verifiedApproverId, assertReplayTime(receipt.receivedAt));
}

export async function listPurchases(db: Database, storeId?: number) {
  const query = db.select().from(schema.purchases).orderBy(desc(schema.purchases.id));
  return storeId ? query.where(eq(schema.purchases.storeId, storeId)) : query;
}

export async function listPurchaseItems(db: Database, purchaseId: number) {
  return db.select().from(schema.purchaseItems).where(eq(schema.purchaseItems.purchaseId, purchaseId));
}

/** Lignes facturées en conditionnement, pour la trace affichée dans l'historique des achats. */
export async function listPurchasePackLines(db: Database, purchaseIds: number[]) {
  return byId(
    await inChunks(purchaseIds, (ids) =>
      db
        .select()
        .from(schema.purchaseItems)
        .where(and(inArray(schema.purchaseItems.purchaseId, ids), isNotNull(schema.purchaseItems.packName))),
    ),
  );
}

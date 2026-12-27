// Événements de synchronisation — voir CLAUDE.md, mode réseau Phase 2. Ce
// module ne sait rien du réseau ni de l'UI (même principe de séparation des
// responsabilités que le reste de packages/core) : il ne fait que définir la
// forme des événements et un pub/sub minimal. C'est apps/web qui s'abonne
// (onSyncEvent) pour router chaque événement vers le Master/les Workers.
//
// Chaque type d'événement correspond exactement à l'effet complet d'une
// opération transactionnelle de packages/core (createSale,
// addManualStockEntry, recordStockLoss, transferStock, createExpense) — pas
// table par table, voir la justification dans le plan (une vente touche 7
// tables en une transaction, les répliquer indépendamment casserait la
// cohérence).
//
// Convention de références croisées à l'intérieur d'un payload : tout ce qui
// est **catalogue** (variantId, locationId, storeId, userId) reste un id
// local brut — ces tables n'ont qu'un seul écrivain (le Master, via
// l'instantané initial, voir snapshot.ts) donc les ids correspondent déjà
// des deux côtés. Tout ce qui peut être créé par PLUSIEURS appareils
// indépendamment (vente, lot de stock, client, ligne de fidélité...) est
// référencé par `syncId`, jamais par id local brut — voir applyRemoteEvents.ts
// pour la résolution.

export type SyncEventType =
  | "sale.created"
  | "stockEntry.created"
  | "stockLoss.created"
  | "stockTransfer.created"
  | "stockBreakdown.created"
  | "expense.created"
  | "approvalRequest.created"
  | "approvalRequest.decided"
  | "refund.created"
  | "creditRepayment.created"
  | "debtPayment.created"
  | "cashSession.opened"
  | "purchase.created"
  | "purchase.received"
  | "serviceOrder.created"
  | "serviceOrder.payment"
  | "serviceOrder.itemStatus"
  | "serviceOrder.updated"
  | "serviceOrder.itemUpdated"
  | "serviceOrder.cancelled"
  | "stockCount.closed"
  | "cashSession.closed";

// Opérations qu'un appareil relié demande au Maître de REJOUER avec le même code que la sienne (voir docs/REPLICATION.md).
// Reçues sur un appareil relié, elles ne sont pas rejouées : l'état des documents du Maître suffit (voir documents.ts).
export const COMMAND_EVENT_TYPES: ReadonlySet<SyncEventType> = new Set<SyncEventType>(["refund.created", "creditRepayment.created", "debtPayment.created", "cashSession.opened", "cashSession.closed", "purchase.created", "purchase.received", "serviceOrder.created", "serviceOrder.payment", "serviceOrder.itemStatus", "serviceOrder.updated", "serviceOrder.itemUpdated", "serviceOrder.cancelled", "stockCount.closed"]);

export interface SyncEvent<T = unknown> {
  eventId: string;
  type: SyncEventType;
  createdAt: string;
  payload: T;
  // Qui a fait l'action, et quel responsable l'a approuvée (code PIN vérifié) — absents
  // si personne n'a eu à approuver. Un appareil relié y joint `grantId`, l'autorisation
  // à usage unique que le Maître a délivrée quand il a vérifié ce PIN : sans elle, le
  // Maître refuse toute action qui exigeait une approbation (voir workerApproval.ts).
  actorId?: number | null;
  approverId?: number | null;
  grantId?: string;
}

export interface SyncSaleItemPayload {
  syncId: string;
  variantId: number;
  quantity: number;
  unitPrice: number;
  discount: number;
  taxRate: number;
  total: number;
  // Conditionnement vendu — absents des événements émis avant son introduction.
  packName?: string | null;
  packFactor?: number | null;
  prescribedQuantity?: number;
  // Offre par quantité appliquée à la ligne (le remboursement s'en sert).
  offerQuantity?: number | null;
  offerPrice?: number | null;
}

export interface SyncStockMovementPayload {
  syncId: string;
  variantId: number;
  locationId: number;
  // Référence un lot par son identité universelle — un lot peut avoir été
  // créé par n'importe quel appareil (achat, transfert, entrée manuelle),
  // jamais un id local brut. `null` pour un mouvement sans lot (produit non
  // suivi en péremption, ou reliquat — voir consumeStockFefo).
  batchSyncId: string | null;
  quantityDelta: number;
  movementType: string;
  referenceType: string | null;
}

export interface SyncNewCustomerPayload {
  syncId: string;
  fullName: string;
}

export interface SaleCreatedEventPayload {
  sale: {
    syncId: string;
    number: string;
    // Client déjà connu (résolu par syncId côté récepteur), ou `null` si vente
    // sans client (client de passage anonyme). Mutuellement exclusif avec
    // `newCustomer` ci-dessous.
    customerSyncId: string | null;
    userId: number;
    storeId: number | null;
    saleMode: string;
    subtotal: number;
    discount: number;
    taxTotal: number;
    total: number;
    paymentStatus: string;
    createdAt: string;
    // Ordonnance (pack Pharmacie) — absents des événements émis avant son introduction.
    prescriptionRef?: string | null;
    prescriber?: string | null;
    patientName?: string | null;
    prescriptionDate?: string | null;
  };
  // Présent seulement si la vente a créé un nouveau client de passage (nom
  // saisi sans client existant) — voir CustomersService.findOrCreateCustomerByName.
  newCustomer?: SyncNewCustomerPayload;
  items: SyncSaleItemPayload[];
  stockMovements: SyncStockMovementPayload[];
  payment?: { syncId: string; method: string; amount: number; storeId: number | null };
  credit?: { syncId: string; originalAmount: number; remainingBalance: number; storeId: number | null };
  loyaltyRedeem?: { syncId: string; pointsDelta: number };
  loyaltyEarn?: { syncId: string; pointsDelta: number };
}

export interface StockEntryCreatedEventPayload {
  batch?: { syncId: string; variantId: number; locationId: number; lotNumber: string | null; expiryDate: string | null; quantity: number };
  movement: SyncStockMovementPayload;
}

export interface StockLossCreatedEventPayload {
  movement: SyncStockMovementPayload;
}

export interface StockTransferCreatedEventPayload {
  // Une ligne par lot effectivement transféré (voir transferStock — FEFO,
  // peut répartir sur plusieurs lots), plus un éventuel reliquat sans lot.
  legs: Array<{
    sourceMovement: SyncStockMovementPayload;
    destMovement: SyncStockMovementPayload;
    destBatch?: { syncId: string; variantId: number; locationId: number; lotNumber: string | null; expiryDate: string | null; quantity: number; unitCost: number | null };
  }>;
}

// Boîte ouverte en plaquettes (pack Pharmacie, StockService.breakDownPack) : une
// ligne par lot de boîtes consommé ; la source est la variante « boîte », la
// destination la variante détaillée au même emplacement.
export interface StockBreakdownCreatedEventPayload {
  unitsPerParent: number;
  legs: Array<{
    sourceMovement: SyncStockMovementPayload;
    destMovement: SyncStockMovementPayload;
    destBatch: { syncId: string; variantId: number; locationId: number; lotNumber: string | null; expiryDate: string | null; quantity: number; unitCost: number | null };
  }>;
}

export interface ExpenseCreatedEventPayload {
  expense: {
    syncId: string;
    category: string;
    amount: number;
    expenseDate: string;
    note: string | null;
    paymentMethod: string | null;
    userId: number | null;
    storeId: number | null;
    // Heure de saisie — absente des événements émis avant son introduction.
    createdAt?: string;
  };
  payment: { syncId: string; method: string; amount: number; storeId: number | null; createdAt: string };
}

export interface RefundCreatedEventPayload {
  refund: { syncId: string; saleSyncId: string; userId: number; reason: string; method: string; createdAt: string };
  lines: { syncId: string; saleItemSyncId: string; quantity: number; restock: boolean }[];
  // Ce que l'appareil d'origine a réellement rendu : le Maître refuse s'il arrive à autre chose.
  total: number;
  cashRefund: number;
  extensions?: Record<string, unknown>;
}

export interface CreditRepaymentCreatedEventPayload {
  repayment: { syncId: string; creditSyncId: string; amount: number; method: string; userId: number; paidAt: string };
}

export interface DebtPaymentCreatedEventPayload {
  payment: { syncId: string; debtSyncId: string; amount: number; method: string; userId: number; paidAt: string };
}

export interface CashSessionOpenedEventPayload {
  session: { syncId: string; userId: number; storeId: number; openingAmount: number; openedAt: string };
}

export interface CashSessionClosedEventPayload {
  close: { sessionSyncId: string; userId: number; storeId: number; closingAmount: number; closedAt: string };
}

// Demande d'approbation (dépense, stock manuel) : copie de la ligne, l'identité est le syncId.
export interface ApprovalRequestSnapshot {
  syncId: string;
  kind: string;
  amount: number;
  requestedBy: number | null;
  storeId: number | null;
  summary: string;
  payload: string | null;
  createdAt: string;
}

export interface ApprovalRequestCreatedEventPayload {
  request: ApprovalRequestSnapshot;
}

export interface ApprovalRequestDecidedEventPayload {
  request: ApprovalRequestSnapshot;
  approve: boolean;
  decidedBy: number;
  note: string | null;
  decidedAt: string;
}

type SyncEventListener = (event: SyncEvent) => void;

const listeners = new Set<SyncEventListener>();

/**
 * Émet un événement déjà construit — à appeler uniquement APRÈS que la
 * transaction qui l'a produit a été validée (commit réussi de
 * `withTransaction`), jamais depuis l'intérieur de son callback : un
 * rollback après émission laisserait un événement fantôme référençant des
 * données jamais réellement écrites.
 */
export function emitSyncEvent(event: SyncEvent): void {
  for (const listener of listeners) listener(event);
}

export interface ServiceOrderCustomerRef {
  syncId: string;
  fullName: string;
  phone: string | null;
}

export interface ServiceOrderCreatedEventPayload {
  order: { syncId: string; number: string; userId: number; storeId: number | null; promisedDate?: string; notes?: string; express: boolean; createdAt: string; total: number };
  customer: ServiceOrderCustomerRef;
  items: Array<{ syncId: string; tagCode: string | null; description: string; quantity: number; unitPrice: number; discount?: number; taxRate?: number; tariffId?: number; conditionNotes?: string }>;
  paymentMethod: string;
  amountPaid?: number;
  paymentSyncId: string | null;
}

export interface ServiceOrderPaymentEventPayload {
  payment: { syncId: string; orderSyncId: string; amount: number; method: string; userId: number; createdAt: string };
}

export interface ServiceOrderItemStatusEventPayload {
  change: { itemSyncId: string; status: string; userId: number; changedAt: string; creditSyncId: string | null };
}

export interface ServiceOrderUpdatedEventPayload {
  update: { orderSyncId: string; userId: number; customer?: ServiceOrderCustomerRef | null; promisedDate?: string | null; notes?: string | null };
}

export interface ServiceOrderItemUpdatedEventPayload {
  update: { itemSyncId: string; userId: number; changes: { description?: string; quantity?: number; unitPrice?: number; discount?: number; taxRate?: number } };
}

export interface ServiceOrderCancelledEventPayload {
  cancel: { orderSyncId: string; userId: number; reason: string; cancelledAt: string; refundSyncId: string | null };
}

export interface StockCountClosedEventPayload {
  count: { syncId: string; locationId: number; storeId: number | null; startedBy: number; startedAt: string; closedBy: number; closedAt: string; note?: string };
  lines: Array<{ variantId: number; systemQuantity: number; countedQuantity: number | null }>;
}

export interface PurchaseCreatedEventPayload {
  purchase: {
    syncId: string;
    number: string;
    userId: number;
    supplierId: number;
    storeId: number;
    invoiceReference: string | null;
    createdAt: string;
    /** Marchandise entrée tout de suite (sinon : réception contrôlée à venir). */
    received: boolean;
  };
  lines: Array<{ syncId: string; variantId: number; quantity: number; unitCost: number; lotNumber?: string; expiryDate?: string; pack?: { name: string; factor: number } }>;
  paymentMethod: string;
  amountPaid?: number;
  dueDate?: string;
  debtSyncId: string | null;
  paymentSyncId: string | null;
  extensions?: Record<string, unknown>;
}

export interface PurchaseReceivedEventPayload {
  receipt: { purchaseSyncId: string; userId: number; receivedAt: string; note?: string };
  lines: Array<{ itemSyncId: string; receivedQuantity: number; lotNumber?: string; expiryDate?: string }>;
  extensions?: Record<string, unknown>;
}

/** S'abonne aux événements de synchronisation. Renvoie une fonction de désabonnement. */
export function onSyncEvent(listener: SyncEventListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function buildSyncEvent<T>(
  type: SyncEventType,
  payload: T,
  meta?: { actorId?: number | null; approverId?: number | null },
): SyncEvent<T> {
  return {
    eventId: crypto.randomUUID(),
    type,
    createdAt: new Date().toISOString(),
    payload,
    ...(meta?.actorId != null ? { actorId: meta.actorId } : {}),
    ...(meta?.approverId != null ? { approverId: meta.approverId } : {}),
  };
}

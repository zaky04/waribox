import { returnedLineValue } from "../domain/quantityOffer";
import { invoiceDiscountFactor, planRefundAmounts, roundMoney } from "../domain/money";
import { recordPaymentChannel, type MobileChannel } from "./paymentChannels";
import { apportionTax } from "../domain/tax";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { getCurrency, t } from "@gestion-boutique/i18n";
import { and, asc, eq } from "drizzle-orm";
import { logAction } from "./AuditService";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { checkApproval, verifyApprovalInput, type ApprovalInput } from "./ApprovalService";
import { recordMovement } from "./StockService";
import { isRelayDevice, MasterOnlyError } from "../domain/relayGuard";
import { loadActorPermissions } from "../sync/workerApproval";
import { assertReplayTime } from "../sync/replay";
import { buildSyncEvent, emitSyncEvent, type RefundCreatedEventPayload } from "../sync/syncEvents";
import { getLateRefund, getRefundThirdPartyShare, getStockExemptVariants, isRefundMasterOnly, runRefundExtensions } from "./saleExtensions";
import { getSettings } from "./SettingsService";
import { ensureLocationsForStore } from "./StockService";
import { emitFneQueued } from "../fne/fneEvents";

// Répartit `amount` unités sur une liste de lots ordonnée (même ordre FEFO
// que consumeStockFefo, dérivé de l'ordre des mouvements de vente) en
// remplissant chaque lot à hauteur de sa quantité vendue avant de passer au
// suivant — reproduit exactement l'allocation que consumeStockFefo aurait
// faite, pour pouvoir la "rejouer" jusqu'à un certain montant cumulé.
export function allocateAcrossMagnitudes(
  magnitudes: { batchId: number | null; qty: number }[],
  amount: number,
): Map<string, number> {
  let remaining = amount;
  const result = new Map<string, number>();
  for (const m of magnitudes) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, m.qty);
    if (take > 0) result.set(String(m.batchId), take);
    remaining -= take;
  }
  return result;
}

// Quantité déjà remise en stock pour cette variante de la vente, toutes lignes et tous remboursements confondus — sert
// de point de départ à la ré-allocation par lot (voir allocateAcrossMagnitudes). Par variante et non par ligne : une
// vente peut porter plusieurs lignes du même article (casier + bouteilles), qui partagent les mêmes sorties de stock.
async function getTotalRestockedForVariant(db: Database, saleId: number, variantId: number): Promise<number> {
  const rows = await db
    .select({ quantity: schema.refundItems.quantity })
    .from(schema.refundItems)
    .innerJoin(schema.saleItems, eq(schema.saleItems.id, schema.refundItems.saleItemId))
    .where(and(eq(schema.saleItems.saleId, saleId), eq(schema.saleItems.variantId, variantId), eq(schema.refundItems.restocked, true)));
  return rows.reduce((sum, r) => sum + r.quantity, 0);
}

export type RefundMethod = "cash" | "card" | "mobile_money";

export interface RefundItemInput {
  saleItemId: number;
  quantity: number;
  // Remet la quantité en stock vendable (recordMovement "return") — à
  // décocher pour un article rendu défectueux/détruit, qui ne doit pas
  // repartir en rayon.
  restock: boolean;
}

export interface CreateRefundInput {
  saleId: number;
  items: RefundItemInput[];
  reason?: string;
  method: RefundMethod;
  userId: number;
  /** Compte mobile qui rend l'argent (voir paymentChannels.ts). */
  mobile?: MobileChannel;
  // Approbation d'un responsable quand le montant dépasse le plafond.
  approval?: ApprovalInput;
  // Données propres aux modules d'activité (ex. gaz), exécutées DANS la transaction : un refus annule tout.
  extensions?: Record<string, unknown>;
}

// Total déjà remboursé par ligne de vente, toutes remboursements confondus
// (un article peut être rendu en plusieurs fois) — utilisé pour plafonner la
// quantité remboursable et éviter un double remboursement.
export async function getRefundedQuantities(db: Database, saleId: number): Promise<Record<number, number>> {
  const items = await db
    .select({ saleItemId: schema.saleItems.id })
    .from(schema.saleItems)
    .where(eq(schema.saleItems.saleId, saleId));
  const saleItemIds = new Set(items.map((i) => i.saleItemId));
  if (saleItemIds.size === 0) return {};

  const refundRows = await db
    .select({ saleItemId: schema.refundItems.saleItemId, quantity: schema.refundItems.quantity })
    .from(schema.refundItems)
    .innerJoin(schema.refunds, eq(schema.refundItems.refundId, schema.refunds.id))
    .where(eq(schema.refunds.saleId, saleId));

  const result: Record<number, number> = {};
  for (const row of refundRows) {
    if (!saleItemIds.has(row.saleItemId)) continue;
    result[row.saleItemId] = (result[row.saleItemId] ?? 0) + row.quantity;
  }
  return result;
}

export async function createRefund(db: Database, input: CreateRefundInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_refunds");

  if (input.items.length === 0) {
    throw new Error(t("coreErrors.refunds.selectAtLeastOne"));
  }
  // Motif obligatoire : un remboursement sans explication est le moyen le plus
  // courant de faire sortir de l'argent de la caisse.
  if (!input.reason?.trim()) {
    throw new Error(t("coreErrors.refunds.reasonRequired"));
  }
  // Une vente dont les registres propres au métier restent chez le Maître (consigne, numéros de série) se rembourse chez lui.
  if (isRelayDevice() && isRefundMasterOnly((await getSettings(db)).sectorType)) throw new MasterOnlyError("operation");
  // Le responsable éventuel est vérifié ICI, hors transaction (son compteur
  // d'essais doit survivre à un rollback) ; le contrôle du plafond se fait dans
  // la transaction, une fois le total réellement calculé.
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);

  // Toute la séquence lecture-validation-écriture est atomique (voir
  // withTransaction dans SalesService.createSale pour le même raisonnement) —
  // sinon deux remboursements concurrents sur la même ligne de vente
  // pourraient tous deux valider la même quantité restante avant qu'aucun
  // n'écrive, causant un double remboursement.
  const { refund, event } = await withTransaction(async () => {
    const done = await createRefundInTransaction(db, input, actingPermissions, verifiedApproverId);
    return { refund: done.refund, event: await buildRefundEvent(db, input, done, verifiedApproverId) };
  });
  emitSyncEvent(event);
  // Avoir FNE en attente : certification tentée en arrière-plan, jamais bloquante (voir fne/fneProcessor.ts).
  if (refund.fneStatus === "pending") emitFneQueued();
  return refund;
}

async function buildRefundEvent(db: Database, input: CreateRefundInput, done: RefundOutcome, verifiedApproverId: number | null) {
  const { refund } = done;
  const sale = (await db.select({ syncId: schema.sales.syncId }).from(schema.sales).where(eq(schema.sales.id, refund.saleId)).get())!;
  const rows = await db
    .select({ syncId: schema.refundItems.syncId, saleItemSyncId: schema.saleItems.syncId, quantity: schema.refundItems.quantity, restock: schema.refundItems.restocked })
    .from(schema.refundItems)
    .innerJoin(schema.saleItems, eq(schema.saleItems.id, schema.refundItems.saleItemId))
    .where(eq(schema.refundItems.refundId, refund.id))
    .orderBy(asc(schema.refundItems.id));
  const payload: RefundCreatedEventPayload = {
    refund: { syncId: refund.syncId!, saleSyncId: sale.syncId!, userId: refund.userId, reason: refund.reason!, method: refund.method, createdAt: refund.createdAt },
    lines: rows.map((r) => ({ syncId: r.syncId!, saleItemSyncId: r.saleItemSyncId!, quantity: r.quantity, restock: r.restock })),
    total: refund.total,
    cashRefund: done.cashRefund,
    ...(input.extensions ? { extensions: input.extensions } : {}),
  };
  return buildSyncEvent("refund.created", payload, { actorId: input.userId, approverId: verifiedApproverId });
}

/**
 * Maître : rejoue un remboursement fait sur un appareil relié, dans la transaction ouverte par l'appelant. Mêmes
 * contrôles qu'ici (droit, quantités restantes, plafond) ; refus si l'argent rendu ne serait pas le même.
 */
export async function replayRefund(db: Database, payload: RefundCreatedEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { refund } = payload;
  if (await db.select({ id: schema.refunds.id }).from(schema.refunds).where(eq(schema.refunds.syncId, refund.syncId)).get()) return;
  if (isRefundMasterOnly((await getSettings(db)).sectorType)) throw new MasterOnlyError("operation");

  const sale = await db.select().from(schema.sales).where(eq(schema.sales.syncId, refund.saleSyncId)).get();
  if (!sale) throw new Error(t("coreErrors.refunds.saleNotFound"));
  const saleItems = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
  const itemSyncIds = new Map<number, string>();
  const items = payload.lines.map((line) => {
    const saleItem = saleItems.find((i) => i.syncId === line.saleItemSyncId);
    if (!saleItem) throw new Error(t("coreErrors.refunds.saleItemNotFound"));
    itemSyncIds.set(saleItem.id, line.syncId);
    return { saleItemId: saleItem.id, quantity: line.quantity, restock: line.restock };
  });
  // Une seule ligne par article vendu, comme à l'écran : deux lignes sur le même passeraient le contrôle de quantité.
  if (itemSyncIds.size !== items.length || items.some((i) => !(i.quantity > 0))) throw new Error(t("coreErrors.refunds.noValidQuantity"));
  if (!refund.reason?.trim()) throw new Error(t("coreErrors.refunds.reasonRequired"));

  assertReplayTime(refund.createdAt);
  const actingPermissions = await loadActorPermissions(db, refund.userId);
  requirePermission(actingPermissions, "manage_refunds");
  const input: CreateRefundInput = {
    saleId: sale.id,
    items,
    reason: refund.reason,
    method: refund.method as RefundMethod,
    userId: refund.userId,
    extensions: payload.extensions,
  };
  const done = await createRefundInTransaction(db, input, actingPermissions, verifiedApproverId, {
    syncId: refund.syncId,
    createdAt: refund.createdAt,
    itemSyncIds,
  });
  if (Math.abs(done.cashRefund - payload.cashRefund) > 0.005 || Math.abs(done.refund.total - payload.total) > 0.005) {
    throw new Error(t("coreErrors.network.refundAmountDiffers", { master: done.cashRefund, device: payload.cashRefund }));
  }
}

interface RefundReplay {
  syncId: string;
  createdAt: string;
  itemSyncIds: Map<number, string>;
}

interface RefundOutcome {
  refund: typeof schema.refunds.$inferSelect;
  cashRefund: number;
}

async function createRefundInTransaction(
  db: Database,
  input: CreateRefundInput,
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
  replay?: RefundReplay,
): Promise<RefundOutcome> {
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, input.saleId)).get();
  if (!sale) {
    throw new Error(t("coreErrors.refunds.saleNotFound"));
  }

  const saleItems = await db
    .select()
    .from(schema.saleItems)
    .where(eq(schema.saleItems.saleId, input.saleId));
  const saleItemById = new Map(saleItems.map((i) => [i.id, i]));

  const alreadyRefunded = await getRefundedQuantities(db, input.saleId);

  let subtotal = 0;
  let taxTotal = 0;
  // Une remise sur la facture (caisse, points) se répartit sur les lignes : on ne rend jamais plus que ce qui a été payé.
  const paidFactor = invoiceDiscountFactor(sale.discount, saleItems.reduce((sum, i) => sum + i.total, 0));
  const lines: { saleItemId: number; quantity: number; unitPrice: number; taxRate: number; total: number; restock: boolean; variantId: number }[] = [];
  // TVA rendue : la part de la TVA ENREGISTRÉE à la vente (calculée après la remise sur la facture, ou avant pour les
  // ventes anciennes), jamais un recalcul — la vente et ses remboursements restent ainsi cohérents.
  const saleTaxShares = apportionTax(sale.taxTotal, saleItems);
  const taxShareById = new Map(saleItems.map((item, index) => [item.id, saleTaxShares[index]!] as const));

  for (const requested of input.items) {
    if (requested.quantity <= 0) continue;
    const saleItem = saleItemById.get(requested.saleItemId);
    if (!saleItem) {
      throw new Error(t("coreErrors.refunds.saleItemNotFound"));
    }
    const refundedSoFar = alreadyRefunded[saleItem.id] ?? 0;
    const remaining = saleItem.quantity - refundedSoFar;
    if (requested.quantity > remaining) {
      throw new Error(
        t("coreErrors.refunds.quantityExceeded", { remaining, requested: requested.quantity }),
      );
    }

    // Prorata sur le total déjà stocké de la ligne (TTC, remise incluse) ; une ligne avec offre par quantité rend ce
    // qui a été payé moins le prix, à l'offre, de ce que le client garde (voir domain/quantityOffer.ts).
    const value = returnedLineValue(saleItem, refundedSoFar + requested.quantity) - returnedLineValue(saleItem, refundedSoFar);
    const fraction = saleItem.total > 0 ? value / saleItem.total : requested.quantity / saleItem.quantity;
    const lineTotal = value * paidFactor;

    subtotal += saleItem.unitPrice * requested.quantity;
    taxTotal += (taxShareById.get(saleItem.id) ?? 0) * fraction;

    lines.push({
      saleItemId: saleItem.id,
      quantity: requested.quantity,
      unitPrice: saleItem.unitPrice,
      taxRate: saleItem.taxRate,
      total: lineTotal,
      restock: requested.restock,
      variantId: saleItem.variantId,
    });
  }

  if (lines.length === 0) {
    throw new Error(t("coreErrors.refunds.noValidQuantity"));
  }

  const everythingReturned = saleItems.every(
    (i) => (alreadyRefunded[i.id] ?? 0) + lines.filter((l) => l.saleItemId === i.id).reduce((s, l) => s + l.quantity, 0) >= i.quantity,
  );
  const prior = await db
    .select({ total: schema.refunds.total, taxTotal: schema.refunds.taxTotal })
    .from(schema.refunds)
    .where(eq(schema.refunds.saleId, sale.id));
  taxTotal = roundMoney(taxTotal);
  if (everythingReturned) {
    const exactTax = roundMoney(sale.taxTotal - prior.reduce((s, r) => s + r.taxTotal, 0));
    if (exactTax >= 0 && Math.abs(exactTax - taxTotal) < 0.05) taxTotal = exactTax;
  }
  // L'argent rendu s'arrondit aux décimales de la devise (au franc en francs CFA).
  const amounts = planRefundAmounts({
    lines: lines.map((l) => l.total),
    priorExact: saleItems.reduce((s, i) => s + returnedLineValue(i, alreadyRefunded[i.id] ?? 0) * paidFactor, 0),
    decimals: getCurrency().decimals,
    saleTotal: sale.total,
    refundedTotal: prior.reduce((s, r) => s + r.total, 0),
    everythingReturned,
  });
  lines.forEach((l, index) => (l.total = amounts.lines[index]!));
  const total = amounts.total;

  // Plafond : lève ApprovalRequiredError (rien n'est encore écrit) si le total
  // dépasse le seuil et qu'aucun responsable n'a approuvé.
  const approvedBy = await checkApproval(db, {
    kind: "refund",
    amount: total,
    userId: input.userId,
    actingPermissions,
    verifiedApproverId,
    // Délai de retour dépassé : un responsable, même pour un petit montant.
    thresholdOverride: (await getLateRefund(db, sale)) ? 0 : undefined,
  });

  const refund = await db
    .insert(schema.refunds)
    .values({
      saleId: input.saleId,
      userId: input.userId,
      reason: input.reason,
      method: input.method,
      subtotal,
      taxTotal,
      total,
      approvedBy: approvedBy ?? undefined,
      // Une vente soumise à la FNE (certifiée ou encore en file) doit recevoir un avoir.
      fneStatus: sale.fneStatus ? "pending" : null,
      ...(replay ? { syncId: replay.syncId, createdAt: replay.createdAt } : {}),
    })
    .returning()
    .get();

  for (const line of lines) {
    // Calculé avant l'insertion de la ligne de remboursement ci-dessous,
    // qui porte déjà `restocked: line.restock` — sinon cette ligne se
    // compterait elle-même dans son propre "déjà restitué".
    const priorRestocked = line.restock ? await getTotalRestockedForVariant(db, input.saleId, line.variantId) : 0;

    await db.insert(schema.refundItems).values({
      ...(replay ? { syncId: replay.itemSyncIds.get(line.saleItemId) } : {}),
      refundId: refund.id,
      saleItemId: line.saleItemId,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      taxRate: line.taxRate,
      total: line.total,
      restocked: line.restock,
    });

    if (line.restock) {
      // Retrouve les mouvements de sortie de la vente initiale pour cet
      // article — un article peut avoir été prélevé sur plusieurs lots
      // (FEFO, voir consumeStockFefo). On rejoue la même allocation
      // ordonnée pour déterminer, lot par lot, la quantité déjà restituée
      // par un remboursement précédent (priorAllocation) et celle qui doit
      // l'être après ce remboursement (newAllocation) — la différence est
      // ce qu'on remet en stock ici, taguée avec le bon batchId.
      const saleMovements = await db
        .select()
        .from(schema.stockMovements)
        .where(
          and(
            eq(schema.stockMovements.referenceType, "sale"),
            eq(schema.stockMovements.referenceId, input.saleId),
            eq(schema.stockMovements.variantId, line.variantId),
            eq(schema.stockMovements.movementType, "sale"),
          ),
        )
        .orderBy(asc(schema.stockMovements.id));
      const firstMovement = saleMovements[0];
      if (!firstMovement) {
        // Article sans stock propre (ex. plat préparé à la commande) : rien à remettre sur lui — il ne doit jamais gagner
        // de stock ; son module restitue ce qui doit l'être (extension de remboursement, plus bas).
        if ((await getStockExemptVariants(db, [line.variantId], input.saleId)).has(line.variantId)) continue;
        // Appareil relié : une vente reçue du Maître n'a pas ses sorties de stock ici. On remet en surface de vente ;
        // le Maître choisit les lots, et l'alignement du stock reprend les siens.
        if (isRelayDevice()) {
          const locations = await ensureLocationsForStore(db, sale.storeId ?? 1);
          await recordMovement(db, {
            variantId: line.variantId,
            locationId: locations.surface_vente,
            quantityDelta: line.quantity,
            movementType: "return",
            referenceType: "refund",
            referenceId: refund.id,
            userId: input.userId,
          });
          continue;
        }
        throw new Error(t("coreErrors.refunds.cannotFindOriginalLocation"));
      }
      // Chaque lot revient là d'où il est sorti (une même vente peut sortir de la surface et de la réserve).
      const locationByBatch = new Map(saleMovements.map((m) => [m.batchId, m.locationId] as const));
      // Une entrée par lot : deux sorties du même lot (ou sans lot) se cumulent, sinon chacune serait rendue en entier.
      const byBatch = new Map<number | null, number>();
      for (const m of saleMovements) byBatch.set(m.batchId, (byBatch.get(m.batchId) ?? 0) - m.quantityDelta);
      const magnitudes = [...byBatch].map(([batchId, qty]) => ({ batchId, qty }));
      const priorAllocation = allocateAcrossMagnitudes(magnitudes, priorRestocked);
      const newAllocation = allocateAcrossMagnitudes(magnitudes, priorRestocked + line.quantity);
      for (const m of magnitudes) {
        const before = priorAllocation.get(String(m.batchId)) ?? 0;
        const after = newAllocation.get(String(m.batchId)) ?? 0;
        const delta = after - before;
        if (delta <= 0) continue;
        await recordMovement(db, {
          variantId: line.variantId,
          locationId: locationByBatch.get(m.batchId) ?? firstMovement.locationId,
          quantityDelta: delta,
          movementType: "return",
          referenceType: "refund",
          referenceId: refund.id,
          batchId: m.batchId ?? undefined,
          userId: input.userId,
        });
      }
    }
  }

  // Vente (en partie) à crédit : la marchandise rendue annule d'abord ce que le
  // client DEVAIT encore, on ne rembourse en argent que le surplus. Avant, le
  // remboursement sortait la totalité en espèces alors que le client n'en avait
  // payé qu'une partie, et la créance restait due pour des articles rendus.
  // Part portée par un tiers (assurance) : elle lui revient, on ne la rend pas au client.
  const thirdParty = roundMoney(
    Math.min(total, await getRefundThirdPartyShare({ db, saleId: sale.id, refundId: refund.id, total, saleTotal: sale.total, everythingReturned }, input.extensions)),
  );
  const owedToClient = roundMoney(total - thirdParty);
  let creditReduced = 0;
  if (owedToClient > 0) {
    const openCredits = await db
      .select()
      .from(schema.customerCredits)
      .where(eq(schema.customerCredits.saleId, input.saleId))
      .orderBy(asc(schema.customerCredits.id));
    let toCancel = owedToClient;
    for (const credit of openCredits) {
      if (toCancel <= 0.005) break;
      if (credit.remainingBalance <= 0) continue;
      const reduction = roundMoney(Math.min(toCancel, credit.remainingBalance));
      const remainingBalance = roundMoney(credit.remainingBalance - reduction);
      await db
        .update(schema.customerCredits)
        .set({ remainingBalance, status: remainingBalance <= 0 ? "settled" : "partial" })
        .where(eq(schema.customerCredits.id, credit.id))
        .run();
      creditReduced = roundMoney(creditReduced + reduction);
      toCancel = roundMoney(toCancel - reduction);
    }
  }
  // Points de fidélité gagnés sur cette vente : repris au prorata de ce qui est remboursé. Sans cela on
  // pouvait acheter, gagner des points, se faire rembourser et échanger les points contre une remise
  // (l'échange de points n'est pas une « remise manuelle » soumise à approbation).
  // Les points déjà DÉPENSÉS ne peuvent pas être repris au-delà du solde (il ne devient jamais négatif),
  // mais le cumul à vie, qui fixe le palier, diminue de la totalité : le palier reflète les vrais achats.
  if (sale.customerId != null && sale.total > 0) {
    const previous = await db
      .select()
      .from(schema.loyaltyTransactions)
      .where(and(eq(schema.loyaltyTransactions.customerId, sale.customerId), eq(schema.loyaltyTransactions.referenceId, sale.id)));
    const earned = previous.filter((p) => p.reason === "purchase").reduce((sum, p) => sum + p.pointsDelta, 0);
    const alreadyReversed = previous.filter((p) => p.reason === "refund_reversal").reduce((sum, p) => sum - p.pointsDelta, 0);
    const refundedSoFar = (await db.select({ total: schema.refunds.total }).from(schema.refunds).where(eq(schema.refunds.saleId, sale.id))).reduce(
      (sum, r) => sum + r.total,
      0,
    );
    const share = Math.min(1, refundedSoFar / sale.total);
    const toReverse = roundMoney(earned * share - alreadyReversed);
    if (earned > 0 && toReverse > 0.005) {
      const customer = await db.select().from(schema.customers).where(eq(schema.customers.id, sale.customerId)).get();
      if (customer) {
        await db.insert(schema.loyaltyTransactions).values({
          syncId: crypto.randomUUID(),
          customerId: customer.id,
          pointsDelta: -toReverse,
          reason: "refund_reversal",
          referenceId: sale.id,
        });
        await db
          .update(schema.customers)
          .set({
            loyaltyPoints: Math.max(0, customer.loyaltyPoints - toReverse),
            lifetimeLoyaltyPoints: Math.max(0, customer.lifetimeLoyaltyPoints - toReverse),
          })
          .where(eq(schema.customers.id, customer.id))
          .run();
      }
    }
  }

  const cashRefund = roundMoney(owedToClient - creditReduced);
  if (cashRefund > 0) {
    const paidBack = await db.insert(schema.payments).values({
      referenceType: "refund",
      referenceId: refund.id,
      method: input.method,
      amount: cashRefund,
      receivedBy: input.userId,
      storeId: sale.storeId,
      ...(replay ? { createdAt: replay.createdAt } : {}),
    }).returning({ id: schema.payments.id }).get();
    if (!replay) await recordPaymentChannel(db, input.method, { source: "payment", sourceId: paidBack.id, channel: input.mobile, userId: input.userId });
  }

  // Modules d'activité (consigne gaz…) : dans la même transaction, un refus annule tout le remboursement.
  await runRefundExtensions(input.extensions, {
    db,
    refundId: refund.id,
    saleId: input.saleId,
    customerId: sale.customerId ?? null,
    storeId: sale.storeId ?? 1, // boutique par défaut (id 1) pour une vente sans boutique
    userId: input.userId,
    lines: lines.map((l) => ({ saleItemId: l.saleItemId, variantId: l.variantId, quantity: l.quantity, restock: l.restock })),
  });

  // Marque la vente comme intégralement remboursée seulement si la somme de
  // tous ses remboursements (celui-ci inclus) couvre son total — un
  // remboursement partiel laisse le statut 'completed' (pas de valeur dédiée
  // dans le schéma pour "partiellement remboursé").
  const refundedTotals = await db
    .select({ total: schema.refunds.total })
    .from(schema.refunds)
    .where(eq(schema.refunds.saleId, input.saleId));
  const totalRefunded = refundedTotals.reduce((sum, r) => sum + r.total, 0);
  if (totalRefunded >= sale.total - 0.005) {
    await db.update(schema.sales).set({ status: "refunded" }).where(eq(schema.sales.id, input.saleId)).run();
  }

  await logAction(db, {
    userId: input.userId,
    action: "create_refund",
    entity: "refund",
    entityId: refund.id,
    metadata: { saleNumber: sale.number, total, cashRefund, creditReduced, reason: input.reason, method: input.method, approvedBy },
  });

  return { refund, cashRefund };
}

/**
 * Ce qu'un remboursement de `total` rendra réellement au client, sans rien écrire : la part d'un tiers (assurance) lui
 * revient et la marchandise d'une vente à crédit efface d'abord ce que le client doit. Même règle que createRefund.
 */
export async function previewRefundSplit(
  db: Database,
  input: { saleId: number; total: number; everythingReturned: boolean; extensions?: Record<string, unknown> },
) {
  const none = { thirdParty: 0, creditReduced: 0, cash: input.total };
  if (input.total <= 0) return none;
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, input.saleId)).get();
  if (!sale) return none;
  const thirdParty = roundMoney(
    Math.min(input.total, await getRefundThirdPartyShare(
      { db, saleId: sale.id, refundId: null, total: input.total, saleTotal: sale.total, everythingReturned: input.everythingReturned },
      input.extensions,
    )),
  );
  const owedToClient = roundMoney(input.total - thirdParty);
  const credits = await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, input.saleId));
  const due = credits.reduce((sum, c) => sum + Math.max(0, c.remainingBalance), 0);
  const creditReduced = roundMoney(Math.min(owedToClient, due));
  return { thirdParty, creditReduced, cash: roundMoney(owedToClient - creditReduced) };
}

export async function listRefundsForSale(db: Database, saleId: number) {
  return db.select().from(schema.refunds).where(eq(schema.refunds.saleId, saleId));
}

// Total remboursé par vente, toutes ventes confondues — utilisé par la liste
// des ventes (Journaux) pour distinguer une vente non remboursée, partielle
// ou totale sans lancer une requête par ligne.
export async function getRefundTotalsBySale(db: Database): Promise<Record<number, number>> {
  const rows = await db
    .select({ saleId: schema.refunds.saleId, total: schema.refunds.total })
    .from(schema.refunds);

  const result: Record<number, number> = {};
  for (const row of rows) {
    result[row.saleId] = (result[row.saleId] ?? 0) + row.total;
  }
  return result;
}

export async function listRefundItems(db: Database, refundId: number) {
  return db.select().from(schema.refundItems).where(eq(schema.refundItems.refundId, refundId));
}

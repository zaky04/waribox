import { offerSaving, offerValue, type QuantityOfferTerms } from "../domain/quantityOffer";
import { getAuthorizedUnitPrices, getGrantedDiscounts, getQuantityOfferRules, getSalePrepayment, getStockExemptVariants, isExpiredSaleForbidden, runSaleExtensions, runSaleHooks } from "./saleExtensions";
import { creditDueDate } from "./creditRules";
import { roundMoney } from "../domain/money";
import { computeTaxAmount, saleTaxTotal } from "../domain/tax";
import { packColumns, type PackInput } from "../domain/pack";
import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, gte, inArray, like, lte, sql } from "drizzle-orm";
import { withTransaction } from "@gestion-boutique/database";
import { logAction } from "./AuditService";
import { findOrCreateCustomerByName } from "./CustomersService";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { checkApproval, checkCreditApproval, computeUnauthorizedDiscount, verifyApprovalInput, type ApprovalInput } from "./ApprovalService";
import { getActivePromotionsWithProducts } from "./PromotionsService";
import { earnPoints, pointsToDiscount, redeemPoints } from "./LoyaltyService";
import { getSettings } from "./SettingsService";
import { assertValidAmount, assertValidLines } from "../domain/validation";
import { nextDocumentNumber } from "./documentNumber";
import { ExpiredStockError, todayISO } from "../domain/expiry";
import { consumeStockFefo, getSellableQuantity } from "./StockService";
import { buildSyncEvent, emitSyncEvent, type SaleCreatedEventPayload, type SyncStockMovementPayload } from "../sync/syncEvents";
import { enqueueFneCertification } from "../fne/fneQueue";
import { emitFneQueued } from "../fne/fneEvents";
import { isRelayDevice } from "../domain/relayGuard";
import { localDayEndUtc, localDayStartUtc } from "../domain/localDay";

const nextSaleNumber = (db: Database) => nextDocumentNumber(db, schema.sales, "VTE");

export interface SaleItemInput {
  variantId: number;
  quantity: number;
  unitPrice: number;
  discount?: number;
  taxRate?: number;
  /** Ligne vendue en conditionnement : gardé pour réimprimer le ticket, sans effet sur les calculs. */
  pack?: PackInput;
  /** Emplacement de sortie du stock quand ce n'est pas la surface de vente (même boutique, ex. la réserve). */
  locationId?: number;
  /** Pharmacie : quantité totale prescrite par l'ordonnance pour cette ligne, saisie par le vendeur (facultative). */
  prescribedQuantity?: number;
}

export type PaymentMethod = "cash" | "card" | "mobile_money" | "credit";

export interface CreateSaleInput {
  userId: number;
  customerId?: number | null;
  newCustomerName?: string;
  saleMode: "pos" | "form";
  items: SaleItemInput[];
  discount?: number;
  /**
   * Frais de livraison (TTC, facultatifs) ajoutés au total : c'est de la recette encaissée avec la vente, sans ligne de
   * stock ni TVA (sans taux). Ils ne rapportent pas de points de fidélité. Hors de ce champ, rien ne change.
   */
  deliveryFee?: number;
  redeemPoints?: number;
  paymentMethod: PaymentMethod;
  amountPaid?: number;
  surfaceLocationId: number;
  storeId: number;
  // Approbation d'un responsable : vente à crédit hors plafond, ou remise /
  // prix inférieur au catalogue non couvert par une promotion programmée.
  approval?: ApprovalInput;
  // Autorise la vente de lots périmés : exige toujours un responsable (approval).
  expiredOverride?: boolean;
  // Ordonnance : exigée par le module pharmacie (crochet de vente) si un produit est « sur ordonnance ».
  prescriptionRef?: string;
  prescriber?: string;
  patientName?: string;
  /** Date de l'ordonnance, « AAAA-MM-JJ ». */
  prescriptionDate?: string;
  // Données propres à un module d'activité (clé = identifiant du module, voir saleExtensions.ts).
  extensions?: Record<string, unknown>;
}

// Les prix saisis sont TTC (taxe déjà incluse, comme affiché en surface de
// vente) — le total d'une ligne est donc simplement quantité×prix-remise,
// sans rien ajouter. Le taux ne sert qu'à extraire la part de TVA contenue
// dans ce montant pour l'affichage (voir computeTaxAmount).
function computeItemTotal(item: SaleItemInput): number {
  return roundMoney(item.quantity * item.unitPrice - (item.discount ?? 0));
}

// Exporté sous un nom distinct de ServiceOrdersService.computeItemTotal
// (dupliquée volontairement là-bas) pour éviter le conflit de ré-export au
// niveau du package (index.ts fait `export *` sur tous les services).
export { computeItemTotal as computeSaleItemTotal };

// Définie dans domain/tax.ts (partagée avec le remboursement et la synchro).
export { computeTaxAmount };

/** Offres par quantité en cours pour ces variantes, avec leur prix de lot et le prix catalogue de référence. */
export async function getQuantityOfferTerms(db: Database, variantIds: number[]): Promise<Map<number, QuantityOfferTerms & { unitPrice: number }>> {
  const terms = new Map<number, QuantityOfferTerms & { unitPrice: number }>();
  const rules = await getQuantityOfferRules(db, [...new Set(variantIds)]);
  if (rules.length === 0) return terms;
  const rows = await db
    .select({ variantId: schema.productVariants.id, override: schema.productVariants.priceOverride, salePrice: schema.products.salePrice })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, rules.map((r) => r.variantId)));
  for (const rule of rules) {
    const row = rows.find((r) => r.variantId === rule.variantId);
    if (!row) continue;
    const unitPrice = row.override ?? row.salePrice;
    const price = rule.groupPrice ?? roundMoney((rule.payQuantity ?? rule.groupQuantity) * unitPrice);
    terms.set(rule.variantId, { quantity: rule.groupQuantity, price, unitPrice });
  }
  return terms;
}

// Part de remise NON couverte par une promotion programmée, calculée côté « serveur »
// à partir du catalogue et des promotions en cours (jamais sur la foi de l'écran).
// Partagée avec la revalidation d'une vente reçue d'un appareil relié (workerApproval).
export async function computeUnauthorizedDiscountForItems(
  db: Database,
  settings: { enablePromotions: boolean },
  items: { variantId: number; quantity: number; unitPrice: number; discount?: number; pack?: { name: string; factor: number } }[],
  invoiceDiscount: number,
  customerId: number | null,
): Promise<number> {
  const variantIds = [...new Set(items.map((i) => i.variantId))];
  const catalogRows = await db
    .select({
      variantId: schema.productVariants.id,
      productId: schema.productVariants.productId,
      priceOverride: schema.productVariants.priceOverride,
      salePrice: schema.products.salePrice,
    })
    .from(schema.productVariants)
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(inArray(schema.productVariants.id, variantIds));
  const catalogByVariant = new Map(catalogRows.map((r) => [r.variantId, r] as const));
  const activePromos = settings.enablePromotions ? await getActivePromotionsWithProducts(db) : [];
  const productPromoPercent = (productId: number) =>
    activePromos
      .filter((p) => p.scope === "product" && p.productIds.includes(productId))
      .reduce((best, p) => Math.max(best, p.discountPercent), 0);
  const invoicePromoPercent = activePromos.filter((p) => p.scope === "invoice").reduce((best, p) => Math.max(best, p.discountPercent), 0);
  // Prix autorisés par un module (prix de gros, conditionnement) : ils remplacent le catalogue s'ils sont plus bas.
  const authorized = await getAuthorizedUnitPrices(db, items, { customerId });
  const offers = await getQuantityOfferTerms(db, variantIds);
  return computeUnauthorizedDiscount({
    lines: items.map((item, index) => {
      const row = catalogByVariant.get(item.variantId);
      const listPrice = row ? (row.priceOverride ?? row.salePrice) : item.unitPrice;
      const floor = authorized[index];
      // Référence de la ligne. Avec un prix autorisé par un module, un prix demandé plus haut (carton alors que le gros
      // est moins cher) reste la base de calcul de la promotion, sinon elle serait jugée trop forte.
      const reference = floor == null ? listPrice : Math.min(listPrice, Math.max(floor, item.unitPrice));
      return {
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discount: item.discount,
        catalogPrice: row ? reference : item.unitPrice,
        promoPercent: row ? productPromoPercent(row.productId) : 0,
        // Offre par quantité : la ligne peut descendre à son prix en lots, sans s'ajouter à un prix déjà réduit.
        allowedDiscount: offerAllowance(offers.get(item.variantId), item.quantity, reference),
      };
    }),
    invoiceDiscount,
    invoicePromoPercent,
  });
}

function offerAllowance(offer: (QuantityOfferTerms & { unitPrice: number }) | undefined, quantity: number, reference: number): number {
  return offer ? Math.max(0, roundMoney(quantity * reference - offerValue(quantity, offer.unitPrice, offer))) : 0;
}

/**
 * Termes d'offre à garder sur la ligne vendue (le remboursement s'en sert) : seulement si la remise de la ligne est bien
 * celle de l'offre au prix catalogue. L'écran ne les fournit jamais.
 */
function offerColumns(offers: Map<number, QuantityOfferTerms & { unitPrice: number }>, item: SaleItemInput) {
  const offer = offers.get(item.variantId);
  if (!offer || item.pack || Math.abs(item.unitPrice - offer.unitPrice) > 0.005) return {};
  const saving = offerSaving(item.quantity, offer.unitPrice, offer);
  return saving > 0 && Math.abs((item.discount ?? 0) - saving) <= 0.01 ? { offerQuantity: offer.quantity, offerPrice: offer.price } : {};
}

async function withoutGrantedDiscounts(db: Database, input: CreateSaleInput) {
  const granted = await getGrantedDiscounts(db, input.extensions, input.items);
  return input.items.map((item, i) => (granted[i] ? { ...item, discount: Math.max(0, (item.discount ?? 0) - granted[i]!) } : item));
}

export async function createSale(db: Database, input: CreateSaleInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_sales");
  if (input.items.length === 0) {
    throw new Error(t("coreErrors.sales.itemRequired"));
  }
  assertValidLines(input.items);
  if (input.discount !== undefined) assertValidAmount(input.discount, { allowZero: true });
  if (input.amountPaid !== undefined) assertValidAmount(input.amountPaid, { allowZero: true });
  if (input.deliveryFee !== undefined) assertValidAmount(input.deliveryFee, { allowZero: true });
  const deliveryFee = roundMoney(input.deliveryFee ?? 0);
  // Responsable vérifié hors transaction (voir RefundsService.createRefund).
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);

  // Toute la séquence lecture-validation-écriture est atomique (voir
  // withTransaction) : sans ça, deux ventes concurrentes pourraient toutes
  // deux valider la même dernière unité de stock disponible avant qu'aucune
  // n'écrive, ou une erreur en cours de route laisserait une vente à moitié
  // enregistrée (ex : stock décrémenté sans paiement inséré).
  const { sale, event, fneQueued } = await withTransaction(async () => {
    // Un lot périmé ne se vend pas : on ne compte que le stock vendable. Si la
    // vente a besoin de lots périmés, seule une dérogation approuvée par un
    // responsable (toujours exigée, même sans seuil configuré) la laisse passer.
    const today = todayISO();
    const expiredLines: Array<{ variantId: number; quantity: number; value: number }> = [];
    const stockExempt = await getStockExemptVariants(db, input.items.map((i) => i.variantId));
    // Stock contrôlé sur le TOTAL par variante : deux lignes d'un même produit (carton + pièces) ne doivent pas passer
    // chacune alors qu'ensemble elles dépassent le stock.
    const wanted = new Map<string, { variantId: number; locationId: number; quantity: number }>();
    for (const item of input.items) {
      const locationId = item.locationId ?? input.surfaceLocationId;
      const key = `${item.variantId}:${locationId}`;
      wanted.set(key, { variantId: item.variantId, locationId, quantity: (wanted.get(key)?.quantity ?? 0) + item.quantity });
    }
    // Un emplacement nommé par une ligne doit appartenir à la boutique de la vente.
    for (const locationId of new Set(input.items.flatMap((i) => (i.locationId == null ? [] : [i.locationId])))) {
      const location = await db
        .select({ storeId: schema.stockLocations.storeId })
        .from(schema.stockLocations)
        .where(eq(schema.stockLocations.id, locationId))
        .get();
      if (location?.storeId !== input.storeId) throw new Error(t("coreErrors.sales.locationNotInStore"));
    }
    for (const item of wanted.values()) {
      if (stockExempt.has(item.variantId)) continue;
      const info = await getSellableQuantity(db, item.variantId, item.locationId, today);
      // Tolérance : une quantité fractionnaire (addition partagée) laisse un solde à 1e-16 près.
      if (item.quantity > info.total + 1e-9) {
        throw new Error(t("coreErrors.sales.insufficientStock", { available: info.total }));
      }
      if (item.quantity > info.sellable + 1e-9) {
        // Activité qui interdit la vente de périmés : aucune dérogation, même approuvée.
        if (await isExpiredSaleForbidden(db)) {
          throw new Error(t("coreErrors.pharmacy.expiredSaleForbidden", { available: info.sellable, expired: info.expiredRemaining }));
        }
        if (!input.expiredOverride) {
          throw new ExpiredStockError(
            t("coreErrors.pharmacy.expiredStock", { available: info.sellable, expired: info.expiredRemaining }),
            info.sellable,
            info.expiredRemaining,
          );
        }
        const cost = await db
          .select({ cost: schema.products.purchasePrice })
          .from(schema.productVariants)
          .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
          .where(eq(schema.productVariants.id, item.variantId))
          .get();
        const expiredUsed = item.quantity - info.sellable;
        expiredLines.push({ variantId: item.variantId, quantity: expiredUsed, value: expiredUsed * (cost?.cost ?? 0) });
      }
    }
    let expiredApprovedBy: number | null = null;
    if (expiredLines.length > 0) {
      expiredApprovedBy = await checkApproval(db, {
        kind: "stock",
        amount: Math.max(0.01, expiredLines.reduce((sum, l) => sum + l.value, 0)),
        userId: input.userId,
        actingPermissions,
        verifiedApproverId,
        thresholdOverride: 0,
      });
    }
    const expiredOverrideVariants = new Set(expiredLines.map((l) => l.variantId));

    const prescriptionRef = input.prescriptionRef?.trim() || null;
    const prescriber = input.prescriber?.trim() || null;
    const patientName = input.patientName?.trim() || null;
    const prescriptionDate = input.prescriptionDate?.trim() || null;

    // Résolu ici (après la validation du stock, avant tout insert) pour rester
    // idempotent : une nouvelle tentative avec le même nom réutilise le client
    // déjà créé au lieu d'en créer un doublon. Fait tôt car le rachat de points
    // a besoin du client résolu avant de calculer la réduction.
    const trimmedName = input.newCustomerName?.trim();
    let customerId = input.customerId ?? null;
    // Voir CLAUDE.md, mode réseau Phase 2 : si cette vente crée un nouveau
    // client de passage, l'événement de synchronisation doit porter sa
    // propre identité (syncId) pour que les autres appareils sachent qu'il
    // s'agit d'un client tout neuf, pas d'une référence à un client déjà
    // connu — `findOrCreateCustomerByName` peut renvoyer un client déjà
    // existant (même nom), auquel cas ce syncId candidat n'a jamais été
    // utilisé et ne doit pas apparaître dans l'événement.
    let newCustomer: { syncId: string; fullName: string } | undefined;
    if (!customerId && trimmedName) {
      const candidateSyncId = crypto.randomUUID();
      const customer = await findOrCreateCustomerByName(db, trimmedName, candidateSyncId);
      customerId = customer.id;
      if (customer.syncId === candidateSyncId) {
        newCustomer = { syncId: candidateSyncId, fullName: customer.fullName };
      }
    }
    // Le client référencé (préexistant, donc déjà connu de tout appareil via
    // l'instantané initial ou une synchronisation antérieure) — capturé
    // maintenant pour l'événement, `newCustomer` couvre le cas contraire.
    const existingCustomerSyncId =
      !newCustomer && customerId
        ? (await db.select({ syncId: schema.customers.syncId }).from(schema.customers).where(eq(schema.customers.id, customerId)).get())?.syncId ?? null
        : null;

    const settings = await getSettings(db);
    const ratio = customerId ? settings.loyaltyPointsRatio : 0;

    if (input.redeemPoints) {
      if (!customerId) {
        throw new Error(t("coreErrors.sales.loyaltyRequiresCustomer"));
      }
      const customer = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId)).get();
      if (!customer || input.redeemPoints > customer.loyaltyPoints) {
        throw new Error(t("coreErrors.common.insufficientLoyaltyPoints", { points: customer?.loyaltyPoints ?? 0 }));
      }
    }

    const subtotal = roundMoney(input.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0));
    const itemsTotal = roundMoney(input.items.reduce((sum, item) => sum + computeItemTotal(item), 0));
    const redemptionDiscount = input.redeemPoints ? pointsToDiscount(input.redeemPoints, ratio) : 0;
    const discount = roundMoney((input.discount ?? 0) + redemptionDiscount);
    if (discount > itemsTotal) {
      throw new Error(t("coreErrors.sales.discountExceedsTotal"));
    }
    const merchandiseTotal = roundMoney(Math.max(0, itemsTotal - discount));
    const total = roundMoney(merchandiseTotal + deliveryFee);
    // TVA extraite APRÈS la remise sur la facture (voir domain/tax.ts) : hors taxe + TVA = total payé.
    const taxTotal = saleTaxTotal(
      input.items.map((item) => ({ total: computeItemTotal(item), taxRate: item.taxRate ?? 0 })),
      discount,
    );

    // Aucune réduction ne doit venir d'ailleurs que d'une promotion programmée
    // (ou de l'échange de points de fidélité) sans l'approbation d'un
    // responsable : on compare le prix vendu au catalogue et la remise aux
    // promotions réellement en cours, côté serveur (jamais sur la foi de l'écran).
    const unauthorizedDiscount = await computeUnauthorizedDiscountForItems(
      db,
      settings,
      await withoutGrantedDiscounts(db, input),
      input.discount ?? 0,
      customerId,
    );
    let discountApprovedBy: number | null = null;
    if (unauthorizedDiscount > 0) {
      discountApprovedBy = await checkApproval(db, {
        kind: "discount",
        amount: unauthorizedDiscount,
        userId: input.userId,
        actingPermissions,
        verifiedApproverId,
      });
    }

    // Acompte déjà encaissé (voir registerSalePrepayment) : couvre la vente sans créer un second paiement.
    const prepaid = roundMoney(
      await getSalePrepayment(db, input.extensions, {
        lines: input.items.map((item) => ({ variantId: item.variantId, total: computeItemTotal(item) })),
        discount,
      }),
    );
    // Jamais plus que le reste à payer : la monnaie rendue n'est pas encaissée (elle gonflait la caisse attendue).
    // Avec une part déjà couverte (acompte, assureur), le module concerné juge lui-même un trop-perçu et le refuse.
    const toPay = Math.max(0, total - prepaid);
    const amountPaid = roundMoney(prepaid > 0 ? (input.amountPaid ?? toPay) : Math.min(input.amountPaid ?? toPay, toPay));
    const covered = roundMoney(amountPaid + prepaid);
    if (covered < total && !customerId) {
      throw new Error(t("coreErrors.sales.customerIdRequiredCredit"));
    }

    // Plafond de crédit du client et seuil d'approbation : lève
    // ApprovalRequiredError si la part à crédit les dépasse sans approbation.
    if (covered < total) requirePermission(actingPermissions, "sell_on_credit");
    let creditApprovedBy: number | null = null;
    if (covered < total) {
      creditApprovedBy = await checkCreditApproval(db, {
        customerId: customerId!,
        creditAmount: roundMoney(total - covered),
        userId: input.userId,
        actingPermissions,
        verifiedApproverId,
      });
    }

    const paymentStatus = covered >= total ? "paid" : covered > 0 ? "partial" : "credit";
    const number = await nextSaleNumber(db);
    const saleSyncId = crypto.randomUUID();

    const sale = await db
      .insert(schema.sales)
      .values({
        syncId: saleSyncId,
        number,
        customerId,
        userId: input.userId,
        storeId: input.storeId,
        saleMode: input.saleMode,
        subtotal,
        discount,
        taxTotal,
        total,
        paymentStatus,
        prescriptionRef,
        prescriber,
        patientName,
        prescriptionDate,
      })
      .returning()
      .get();

    const offers = await getQuantityOfferTerms(db, input.items.map((i) => i.variantId));
    const itemEvents: SaleCreatedEventPayload["items"] = [];
    // Une entrée par mouvement créé, avec son `batchId` LOCAL le temps de
    // résoudre les syncId correspondants en une seule requête groupée à la
    // fin (plutôt qu'une par mouvement) — jamais exposé tel quel dans
    // l'événement final (voir la construction de `movementEvents` ci-dessous).
    const rawMovements: Array<{ batchId: number | null; payload: Omit<SyncStockMovementPayload, "batchSyncId"> }> = [];

    for (const item of input.items) {
      const itemSyncId = crypto.randomUUID();
      const pack = packColumns(item.pack?.name, item.pack?.factor);
      await db.insert(schema.saleItems).values({
        syncId: itemSyncId,
        saleId: sale.id,
        variantId: item.variantId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discount: item.discount ?? 0,
        taxRate: item.taxRate ?? 0,
        total: computeItemTotal(item),
        ...pack,
        prescribedQuantity: item.prescribedQuantity || null,
        ...offerColumns(offers, item),
      });
      itemEvents.push({
        syncId: itemSyncId,
        variantId: item.variantId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discount: item.discount ?? 0,
        taxRate: item.taxRate ?? 0,
        total: computeItemTotal(item),
        ...pack,
        ...(item.prescribedQuantity ? { prescribedQuantity: item.prescribedQuantity } : {}),
        ...offerColumns(offers, item),
      });

      if (stockExempt.has(item.variantId)) continue;
      const movements = await consumeStockFefo(db, {
        variantId: item.variantId,
        locationId: item.locationId ?? input.surfaceLocationId,
        quantity: item.quantity,
        movementType: "sale",
        referenceType: "sale",
        referenceId: sale.id,
        userId: input.userId,
        includeExpired: expiredOverrideVariants.has(item.variantId),
      });
      for (const movement of movements) {
        rawMovements.push({
          batchId: movement.batchId,
          payload: {
            syncId: movement.syncId!,
            variantId: movement.variantId,
            locationId: movement.locationId,
            quantityDelta: movement.quantityDelta,
            movementType: movement.movementType,
            referenceType: movement.referenceType,
          },
        });
      }
    }

    const referencedBatchIds = [...new Set(rawMovements.map((m) => m.batchId).filter((id): id is number => id != null))];
    const batchSyncIdById = new Map<number, string | null>();
    if (referencedBatchIds.length > 0) {
      const batchRows = await db
        .select({ id: schema.stockBatches.id, syncId: schema.stockBatches.syncId })
        .from(schema.stockBatches)
        .where(inArray(schema.stockBatches.id, referencedBatchIds));
      for (const row of batchRows) batchSyncIdById.set(row.id, row.syncId);
    }
    const movementEvents: SyncStockMovementPayload[] = rawMovements.map((m) => ({
      ...m.payload,
      batchSyncId: m.batchId != null ? (batchSyncIdById.get(m.batchId) ?? null) : null,
    }));

    let paymentEvent: SaleCreatedEventPayload["payment"];
    if (amountPaid > 0) {
      const paymentSyncId = crypto.randomUUID();
      await db.insert(schema.payments).values({
        syncId: paymentSyncId,
        referenceType: "sale",
        referenceId: sale.id,
        method: input.paymentMethod,
        amount: amountPaid,
        receivedBy: input.userId,
        storeId: input.storeId,
      });
      paymentEvent = { syncId: paymentSyncId, method: input.paymentMethod, amount: amountPaid, storeId: input.storeId };
    }

    let creditEvent: SaleCreatedEventPayload["credit"];
    if (covered < total) {
      const creditSyncId = crypto.randomUUID();
      await db.insert(schema.customerCredits).values({
        syncId: creditSyncId,
        customerId: customerId!,
        saleId: sale.id,
        storeId: input.storeId,
        originalAmount: roundMoney(total - covered),
        remainingBalance: roundMoney(total - covered),
        status: "open",
        dueDate: await creditDueDate(db, customerId!),
        approvedBy: creditApprovedBy ?? undefined,
      });
      creditEvent = { syncId: creditSyncId, originalAmount: roundMoney(total - covered), remainingBalance: roundMoney(total - covered), storeId: input.storeId };
    }

    const saleContext = {
      db,
      saleId: sale.id,
      customerId,
      storeId: input.storeId,
      userId: input.userId,
      items: input.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity, locationId: i.locationId })),
      paymentMethod: input.paymentMethod,
      amountPaid,
    };
    await runSaleHooks(input.extensions, saleContext);
    await runSaleExtensions(input.extensions, saleContext);

    let loyaltyRedeemEvent: SaleCreatedEventPayload["loyaltyRedeem"];
    if (input.redeemPoints && customerId) {
      const redeemSyncId = crypto.randomUUID();
      await redeemPoints(db, { customerId, points: input.redeemPoints, saleId: sale.id, ratio, syncId: redeemSyncId });
      loyaltyRedeemEvent = { syncId: redeemSyncId, pointsDelta: -input.redeemPoints };
    }
    let loyaltyEarnEvent: SaleCreatedEventPayload["loyaltyEarn"];
    if (customerId) {
      const earnSyncId = crypto.randomUUID();
      // Les points se gagnent sur les articles, pas sur les frais de livraison.
      const earned = await earnPoints(db, { customerId, amount: merchandiseTotal, saleId: sale.id, ratio, syncId: earnSyncId });
      if (earned) loyaltyEarnEvent = { syncId: earnSyncId, pointsDelta: earned.pointsDelta };
    }

    await logAction(db, {
      userId: input.userId,
      action: "create_sale",
      entity: "sale",
      entityId: sale.id,
      metadata: {
        number: sale.number,
        total,
        paymentStatus,
        ...(deliveryFee > 0 ? { deliveryFee } : {}),
        // Remise hors promotion : montant et responsable qui l'a approuvée (pour le tableau de bord Contrôles).
        ...(unauthorizedDiscount > 0 ? { unauthorizedDiscount, discountApprovedBy } : {}),
        // Vente sur ordonnance : référence et prescripteur (traçabilité, Contrôles). Le nom du patient reste hors journal.
        ...(prescriptionRef || prescriber ? { prescription: { ref: prescriptionRef, prescriber } } : {}),
        // Vente de lots périmés autorisée par un responsable (dérogation).
        ...(expiredLines.length > 0 ? { expiredOverride: { approvedBy: expiredApprovedBy, lines: expiredLines } } : {}),
      },
    });

    const payload: SaleCreatedEventPayload = {
      sale: {
        syncId: saleSyncId,
        number: sale.number,
        customerSyncId: newCustomer?.syncId ?? existingCustomerSyncId,
        userId: sale.userId,
        storeId: sale.storeId,
        saleMode: sale.saleMode,
        subtotal: sale.subtotal,
        discount: sale.discount,
        taxTotal: sale.taxTotal,
        total: sale.total,
        paymentStatus: sale.paymentStatus,
        createdAt: sale.createdAt,
        prescriptionRef: sale.prescriptionRef,
        prescriber: sale.prescriber,
        patientName: sale.patientName,
        prescriptionDate: sale.prescriptionDate,
      },
      newCustomer,
      items: itemEvents,
      stockMovements: movementEvents,
      payment: paymentEvent,
      credit: creditEvent,
      loyaltyRedeem: loyaltyRedeemEvent,
      loyaltyEarn: loyaltyEarnEvent,
    };

    // FNE : mise en file dans la transaction de la vente (jamais de vente oubliée), envoi en arrière-plan. En mode
    // réseau, seul le Maître certifie : il met en file la vente d'un appareil relié quand il la reçoit.
    const fneQueued = settings.fneEnabled && !isRelayDevice();
    if (fneQueued) await enqueueFneCertification(db, sale.id);

    return { sale, event: buildSyncEvent("sale.created", payload, { actorId: input.userId, approverId: verifiedApproverId }), fneQueued };
  });

  emitSyncEvent(event);
  // Après la transaction : la file ne doit relire que des ventes réellement enregistrées.
  if (fneQueued) emitFneQueued();
  return sale;
}

export interface SaleFilters {
  from?: string; // "YYYY-MM-DD"
  to?: string;
  userId?: number;
  paymentStatus?: string;
  search?: string; // LIKE sur number
  storeId?: number;
  customerId?: number;
  paymentMethod?: string;
  // Pagination (les plus récentes d'abord) : sans `limit`, tout est renvoyé.
  limit?: number;
  offset?: number;
}

export async function listSales(db: Database, filters: SaleFilters = {}) {
  const conditions = [];
  if (filters.from) conditions.push(gte(schema.sales.createdAt, localDayStartUtc(filters.from)));
  if (filters.to) conditions.push(lte(schema.sales.createdAt, localDayEndUtc(filters.to)));
  if (filters.userId) conditions.push(eq(schema.sales.userId, filters.userId));
  if (filters.paymentStatus) conditions.push(eq(schema.sales.paymentStatus, filters.paymentStatus));
  if (filters.search) conditions.push(like(schema.sales.number, `%${filters.search}%`));
  if (filters.storeId) conditions.push(eq(schema.sales.storeId, filters.storeId));
  if (filters.customerId) conditions.push(eq(schema.sales.customerId, filters.customerId));

  // Le mode de paiement vit sur `payments` (referenceType='sale'), pas sur
  // `sales` : sous-requête plutôt que d'envoyer des milliers d'identifiants
  // (SQLite limite le nombre de paramètres d'une requête).
  if (filters.paymentMethod) {
    conditions.push(
      inArray(
        schema.sales.id,
        db
          .select({ referenceId: schema.payments.referenceId })
          .from(schema.payments)
          .where(and(eq(schema.payments.referenceType, "sale"), eq(schema.payments.method, filters.paymentMethod))),
      ),
    );
  }

  let query = db.select().from(schema.sales).orderBy(desc(schema.sales.id)).$dynamic();
  if (conditions.length > 0) query = query.where(and(...conditions));
  if (filters.limit != null) query = query.limit(filters.limit).offset(filters.offset ?? 0);
  return query;
}

export async function listSaleItems(db: Database, saleId: number) {
  return db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
}

// Une seule ligne de paiement par vente à la création (voir createSale) — un
// rachat de créance ultérieur crée sa propre ligne avec referenceType
// 'credit_repayment', jamais 'sale', donc `.get()` reste correct même après.
export async function getSalePayment(db: Database, saleId: number) {
  return db
    .select()
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "sale"), eq(schema.payments.referenceId, saleId)))
    .get();
}

// Charge tous les paiements de vente en une fois (utilisé par les vues qui
// affichent une liste de ventes et ont besoin du mode de paiement de chacune
// sans faire une requête par ligne).
// `saleIds` restreint aux ventes affichées (une page) au lieu de tout l'historique.
export async function listSalePayments(db: Database, saleIds?: number[]) {
  if (!saleIds) return db.select().from(schema.payments).where(eq(schema.payments.referenceType, "sale"));
  const rows: (typeof schema.payments.$inferSelect)[] = [];
  for (let i = 0; i < saleIds.length; i += 500) {
    rows.push(
      ...(await db
        .select()
        .from(schema.payments)
        .where(and(eq(schema.payments.referenceType, "sale"), inArray(schema.payments.referenceId, saleIds.slice(i, i + 500))))),
    );
  }
  return rows;
}

import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, inArray } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { assertMasterOnly, isRelayDevice } from "../../domain/relayGuard";
import { registerPurchaseExtension, registerRefundExtension, registerSaleHook } from "../../services/saleExtensions";
import {
  getCustomerHolding,
  getEmptyBalance,
  payGasSupplierDepositInTx,
  recordDepositIssuedInTx,
  recordEmptyMovementInTx,
  recordExchangeInTx,
  type GasDepositMethod,
} from "./GasService";

export const GAS_MODULE_ID = "gaz";

// Bouteilles d'une vente de gaz (clé `extensions.gaz`), une entrée par variante :
//  - « exchange » : le client rapporte une vide ; elle entre en stock, pas de consigne.
//  - « deposit »  : le client garde la bouteille ; sa consigne est encaissée À PART du prix du gaz
//    (jamais dans le total de la vente, qui reste du chiffre d'affaires) et rattachée au client.
//  - `deposits` : nombre de bouteilles consignées quand la vente mêle les deux (le reste est échangé).
//
// C'est un CROCHET : il s'applique à toute vente d'un dépôt de gaz, d'où qu'elle vienne. Une bouteille sans entrée
// (devis converti, autre écran) est un échange, la recharge simple.
export interface GasSaleData {
  lines: { variantId: number; mode: "exchange" | "deposit"; deposits?: number }[];
  /**
   * Vente issue d'une livraison (voir GasDeliveryService) : la commande passe à « livrée » DANS la transaction de la
   * vente, de sorte qu'un arrêt brutal laisse soit les deux, soit aucun des deux, et qu'elle ne soit vendue qu'une fois.
   */
  delivery?: { id: number; driverId: number; collectedCash: number };
}

registerSaleHook(GAS_MODULE_ID, async (ctx) => {
  const data = ctx.data as GasSaleData | undefined;
  const given = data && Array.isArray(data.lines) && data.lines.length > 0 ? data.lines : null;
  if (given) {
    // Ces écritures ne sont pas répliquées vers un appareil relié.
    assertMasterOnly("operation");
    // Deux entrées pour une même variante compteraient deux fois les mêmes bouteilles.
    if (new Set(given.map((l) => l.variantId)).size !== given.length) throw new Error(t("gas.errors.lineNotInSale"));
    if (given.some((l) => !ctx.items.some((i) => i.variantId === l.variantId))) throw new Error(t("gas.errors.lineNotInSale"));
  } else {
    // Sans saisie : l'appareil relié ne tient pas les grands livres, et une autre activité ne suit pas les bouteilles.
    if (isRelayDevice()) return;
    const settings = await ctx.db.select({ sectorType: schema.businessSettings.sectorType }).from(schema.businessSettings).get();
    if (settings?.sectorType !== GAS_MODULE_ID) return;
  }
  if (data?.delivery) {
    const { id, driverId, collectedCash } = data.delivery;
    const row = await ctx.db.select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, id)).get();
    if (!row || row.status !== "delivering") throw new Error(t("gas.errors.deliveryNotPending"));
    await ctx.db
      .update(schema.gasDeliveries)
      .set({ status: "delivered", saleId: ctx.saleId, collectedCash, driverId, deliveredAt: new Date().toISOString() })
      .where(eq(schema.gasDeliveries.id, id))
      .run();
  }
  // Le crédit ne s'applique pas à la consigne : elle est payée tout de suite, en espèces par défaut.
  const method = ctx.paymentMethod === "credit" ? "cash" : ctx.paymentMethod;

  for (const variantId of new Set(ctx.items.map((i) => i.variantId))) {
    const entry = given?.find((l) => l.variantId === variantId);
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, variantId)).get();
    const profile = variant
      ? await ctx.db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, variant.productId)).get()
      : undefined;
    if (!profile) {
      if (entry) throw new Error(t("gas.errors.notGasProduct"));
      continue;
    }
    const bottles = ctx.items.filter((i) => i.variantId === variantId).reduce((n, i) => n + i.quantity, 0);
    const deposits = entry?.deposits ?? (entry?.mode === "deposit" ? bottles : 0);
    if (!Number.isInteger(bottles) || !Number.isInteger(deposits) || deposits < 0 || deposits > bottles) {
      throw new Error(t("gas.errors.quantityPositive"));
    }
    const productId = profile.productId;

    if (bottles > deposits) {
      await recordExchangeInTx(ctx.db, { productId, storeId: ctx.storeId, quantity: bottles - deposits, referenceType: "sale", referenceId: ctx.saleId, userId: ctx.userId });
    }
    if (deposits > 0) {
      if (ctx.customerId == null) throw new Error(t("gas.errors.customerRequired"));
      await recordDepositIssuedInTx(ctx.db, {
        customerId: ctx.customerId,
        productId,
        quantity: deposits,
        referenceType: "sale",
        referenceId: ctx.saleId,
        userId: ctx.userId,
        collect: { method, userId: ctx.userId, storeId: ctx.storeId },
      });
    }
  }
});

// Réception de gaz chez le fournisseur : les bouteilles pleines entrent par l'achat normal ; les VIDES rendues
// en échange sortent du magasin dans la même transaction (impossible d'en rendre plus qu'on n'en a). La consigne des
// bouteilles neuves (achat sans vide à rendre) est payée à part : hors facture, hors coût du gaz et hors charges.
export interface GasPurchaseData {
  lines: { variantId: number; emptiesReturned: number; consigned?: number; unitDeposit?: number }[];
  /** Mode de paiement des consignes ; espèces par défaut. */
  depositMethod?: GasDepositMethod;
}

registerPurchaseExtension(GAS_MODULE_ID, async (ctx) => {
  const data = ctx.data as GasPurchaseData;
  if (!data || !Array.isArray(data.lines)) return;
  assertMasterOnly("operation");
  const purchase = await ctx.db.select({ supplierId: schema.purchases.supplierId }).from(schema.purchases).where(eq(schema.purchases.id, ctx.purchaseId)).get();
  for (const line of data.lines) {
    if (!line.emptiesReturned && !line.consigned) continue;
    const item = ctx.items.find((i) => i.variantId === line.variantId);
    if (!item) throw new Error(t("gas.errors.lineNotInSale"));
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, line.variantId)).get();
    if (!variant) throw new Error(t("gas.errors.productNotFound"));
    if (line.emptiesReturned) {
      await recordEmptyMovementInTx(ctx.db, {
        productId: variant.productId,
        storeId: ctx.storeId,
        delta: -line.emptiesReturned,
        movementType: "supplier_return",
        referenceType: "purchase",
        referenceId: ctx.purchaseId,
        userId: ctx.userId,
      });
    }
    if (line.consigned) {
      const received = ctx.items.filter((i) => i.variantId === line.variantId).reduce((n, i) => n + i.quantity, 0);
      if (line.consigned > received) throw new Error(t("gas.errors.consignedExceedsReceived"));
      await payGasSupplierDepositInTx(ctx.db, {
        supplierId: purchase!.supplierId,
        productId: variant.productId,
        storeId: ctx.storeId,
        quantity: line.consigned,
        unitDeposit: line.unitDeposit,
        method: data.depositMethod ?? "cash",
        userId: ctx.userId,
        referenceType: "purchase",
        referenceId: ctx.purchaseId,
      });
    }
  }
});

// Remboursement d'une vente gaz. Une vente sans consigne ni échange n'est pas touchée (ni contrôle Maître, ni écriture).
//
//  - Consigne : le client rend la bouteille, on lui rend la consigne versée à la vente (au prorata des bouteilles
//    remboursées, jamais plus que ce qui reste dû sur cette vente ni que ce que le client détient encore). Une bouteille remise en stock vendable (restock)
//    revient PLEINE dans le stock normal ; sinon elle revient vide et entre dans les vides du magasin.
//    `data.lines[{ variantId, emptiesReturned }]` corrige ce nombre de vides (ex. bouteille jamais rendue).
//  - Échange : le client avait donné une vide. S'il rend la pleine (remise en stock), on lui rend sa vide : elle sort des
//    vides du magasin. Sans remise en stock (bouteille défectueuse rapportée contre sa vide, ou geste commercial), les
//    vides ne bougent pas. `data.lines[{ variantId, emptiesGivenBack }]` corrige ce nombre. On ne rend jamais plus de
//    vides que le magasin n'en a : le remboursement est alors refusé en entier.
export interface GasRefundData {
  lines?: { variantId: number; emptiesReturned?: number; emptiesGivenBack?: number }[];
}

registerRefundExtension(GAS_MODULE_ID, async (ctx) => {
  const issued = await ctx.db
    .select()
    .from(schema.gasDepositMovements)
    .where(
      and(
        eq(schema.gasDepositMovements.referenceType, "sale"),
        eq(schema.gasDepositMovements.referenceId, ctx.saleId),
        eq(schema.gasDepositMovements.movementType, "deposit_sale"),
      ),
    );
  const exchanged = await ctx.db
    .select()
    .from(schema.gasEmptyMovements)
    .where(
      and(
        eq(schema.gasEmptyMovements.referenceType, "sale"),
        eq(schema.gasEmptyMovements.referenceId, ctx.saleId),
        eq(schema.gasEmptyMovements.movementType, "exchange"),
      ),
    );
  if (issued.length === 0 && exchanged.length === 0) return;
  assertMasterOnly("operation");
  const data = (ctx.data ?? {}) as GasRefundData;

  // Ce qui a déjà été rendu pour cette vente par des remboursements précédents.
  const priorRefunds = await ctx.db.select({ id: schema.refunds.id }).from(schema.refunds).where(eq(schema.refunds.saleId, ctx.saleId));
  const priorIds = priorRefunds.map((r) => r.id).filter((id) => id !== ctx.refundId);
  const returned = priorIds.length
    ? await ctx.db
        .select()
        .from(schema.gasDepositMovements)
        .where(
          and(
            eq(schema.gasDepositMovements.referenceType, "refund"),
            eq(schema.gasDepositMovements.movementType, "deposit_refund"),
            inArray(schema.gasDepositMovements.referenceId, priorIds),
          ),
        )
    : [];
  const givenBack = priorIds.length
    ? await ctx.db
        .select()
        .from(schema.gasEmptyMovements)
        .where(
          and(
            eq(schema.gasEmptyMovements.referenceType, "refund"),
            eq(schema.gasEmptyMovements.movementType, "exchange_return"),
            inArray(schema.gasEmptyMovements.referenceId, priorIds),
          ),
        )
    : [];

  // Soldes encore dus par produit, mis à jour ligne après ligne (deux lignes du même produit ne rendent pas deux fois).
  const rest = new Map<number, { bottles: number; amount: number; empties: number }>();
  const restOf = (productId: number) => {
    let entry = rest.get(productId);
    if (!entry) {
      const sum = <T extends { productId: number }>(rows: T[], value: (row: T) => number) =>
        rows.filter((r) => r.productId === productId).reduce((n, r) => n + value(r), 0);
      entry = {
        bottles: sum(issued, (m) => m.bottlesDelta) + sum(returned, (m) => m.bottlesDelta),
        amount: sum(issued, (m) => m.amountDelta) + sum(returned, (m) => m.amountDelta),
        empties: sum(exchanged, (m) => m.quantityDelta) + sum(givenBack, (m) => m.quantityDelta),
      };
      rest.set(productId, entry);
    }
    return entry;
  };

  for (const line of ctx.lines) {
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, line.variantId)).get();
    if (!variant) continue;
    const productId = variant.productId;
    const due = restOf(productId);
    const override = data.lines?.find((l) => l.variantId === line.variantId);
    const consigned = Math.max(0, Math.min(line.quantity, due.bottles));
    const mine = issued.filter((m) => m.productId === productId);
    // Une bouteille déjà rapportée (écran Consignes) a déjà eu sa consigne : on ne la rend pas deux fois.
    const held = consigned > 0 ? await getCustomerHolding(ctx.db, mine[0]!.customerId, productId) : null;
    const bottles = held ? Math.max(0, Math.min(consigned, held.bottles)) : 0;
    // Les bouteilles de la ligne qui n'étaient pas à consigne viennent d'un échange.
    const swapped = Math.max(0, Math.min(line.quantity - consigned, due.empties));

    if (bottles > 0) {
      const issuedBottles = mine.reduce((n, m) => n + m.bottlesDelta, 0);
      const issuedAmount = mine.reduce((n, m) => n + m.amountDelta, 0);
      const amount = roundMoney(Math.min((issuedAmount / issuedBottles) * bottles, due.amount, Math.max(0, held!.deposit)));
      due.bottles -= bottles;
      due.amount -= amount;

      const movement = await ctx.db
        .insert(schema.gasDepositMovements)
        .values({
          customerId: mine[0]!.customerId,
          productId,
          bottlesDelta: -bottles,
          amountDelta: -amount,
          movementType: "deposit_refund",
          referenceType: "refund",
          referenceId: ctx.refundId,
          createdBy: ctx.userId,
        })
        .returning()
        .get();
      // La consigne rendue sort du tiroir ; ce n'est pas du chiffre d'affaires (voir GasPaymentKinds).
      if (amount > 0) {
        await ctx.db.insert(schema.payments).values({
          referenceType: "gas_deposit_refund",
          referenceId: movement.id,
          method: "cash",
          amount,
          receivedBy: ctx.userId,
          storeId: ctx.storeId,
        });
      }
      const empties = override?.emptiesReturned ?? (line.restock ? 0 : bottles);
      if (!Number.isInteger(empties) || empties < 0 || empties > bottles) throw new Error(t("gas.errors.returnExceedsHeld", { held: bottles }));
      if (empties > 0) {
        await recordEmptyMovementInTx(ctx.db, {
          productId,
          storeId: ctx.storeId,
          delta: empties,
          movementType: "customer_return",
          referenceType: "refund",
          referenceId: ctx.refundId,
          userId: ctx.userId,
        });
      }
    }

    if (swapped > 0) {
      const back = override?.emptiesGivenBack ?? (line.restock ? swapped : 0);
      if (!Number.isInteger(back) || back < 0 || back > swapped) throw new Error(t("gas.errors.givenBackExceeds", { max: swapped }));
      if (back > 0) {
        const available = await getEmptyBalance(ctx.db, productId, ctx.storeId);
        if (back > available) throw new Error(t("gas.errors.noEmptyToGiveBack", { needed: back, available }));
        due.empties -= back;
        await recordEmptyMovementInTx(ctx.db, {
          productId,
          storeId: ctx.storeId,
          delta: -back,
          movementType: "exchange_return",
          referenceType: "refund",
          referenceId: ctx.refundId,
          userId: ctx.userId,
        });
      }
    }
  }
}, { masterOnlySector: "gaz" });

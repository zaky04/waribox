import { schema, type Database } from "@gestion-boutique/database";
import type { MobileChannel } from "../../services/paymentChannels";
import { t } from "@gestion-boutique/i18n";
import { and, eq, inArray } from "drizzle-orm";
import { utcToLocalDay } from "../../domain/localDay";
import { roundMoney } from "../../domain/money";
import { assertMasterOnly, isRelayDevice } from "../../domain/relayGuard";
import { assertDayOpen } from "../../services/dayLocks";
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
import { getCustomerLoan, recordLoanMovementInTx } from "./GasLoanService";
import { recordDeliveryCommission } from "./GasDriverCommissions";
import { recordMobilePaymentInTx } from "./GasTreasuryService";
import "./GasMobileAccounts";
import { getGasCustomerPricing } from "./GasClients";
import { gasUnitPrice } from "./gasPricing";

export const GAS_MODULE_ID = "gaz";

// Bouteilles d'une vente de gaz (clé `extensions.gaz`), une entrée par variante :
//  - « exchange » : le client rapporte une vide ; elle entre en stock, pas de consigne.
//  - « deposit »  : le client garde la bouteille ; sa consigne est encaissée À PART du prix du gaz
//    (jamais dans le total de la vente, qui reste du chiffre d'affaires) et rattachée au client.
//  - « loan »     : la bouteille est prêtée : ni vide ni consigne, le client la doit (voir GasLoanService).
//  - « troc »     : le client rapporte une vide d'un AUTRE modèle de même contenance (`trocProductId`) ; son
//    supplément éventuel est compris dans le prix unitaire de la ligne, vérifié ici.
//  - `deposits` / `loans` : nombres de bouteilles consignées / prêtées quand la vente mêle les cas (le reste est échangé).
//
// C'est un CROCHET : il s'applique à toute vente d'un dépôt de gaz, d'où qu'elle vienne. Une bouteille sans entrée
// (devis converti, autre écran) est un échange, la recharge simple.
export interface GasSaleData {
  lines: { variantId: number; mode: "exchange" | "deposit" | "loan" | "troc"; deposits?: number; loans?: number; trocProductId?: number }[];
  /**
   * Vente issue d'une livraison (voir GasDeliveryService) : la commande passe à « livrée » DANS la transaction de la
   * vente, de sorte qu'un arrêt brutal laisse soit les deux, soit aucun des deux, et qu'elle ne soit vendue qu'une fois.
   */
  delivery?: { id: number; driverId: number; collectedCash: number };
  /** Paiement mobile (obligatoire quand la vente est payée en mobile money) : opérateur et référence de la transaction. */
  mobile?: { operator: string; reference: string };
}

// Une journée dont le contrôle du soir est validé est close : ni vente ni remboursement de plus dans la boutique, tant
// que le propriétaire ne l'a pas rouverte (mêmes verrous que les dépenses, voir GasAuditService).
const assertTodayOpen = (db: Database, storeId: number) => assertDayOpen(db, utcToLocalDay(new Date().toISOString().replace("T", " ").slice(0, 19)), storeId);

registerSaleHook(GAS_MODULE_ID, async (ctx) => {
  await assertTodayOpen(ctx.db, ctx.storeId);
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
    // Commission du livreur, écrite avec la vente (taux figé, repris au prorata si la vente est remboursée).
    await recordDeliveryCommission(ctx.db, {
      storeId: ctx.storeId,
      driverId,
      deliveryId: id,
      saleId: ctx.saleId,
      bottles: (JSON.parse(row.items) as { quantity: number }[]).reduce((n, i) => n + i.quantity, 0),
      deliveryFee: row.deliveryFee,
    });
  }
  // Paiement mobile : opérateur et référence obligatoires (pointage du soir sur le téléphone marchand).
  if (ctx.paymentMethod === "mobile_money" && ctx.amountPaid > 0) {
    await recordMobilePaymentInTx(ctx.db, { storeId: ctx.storeId, saleId: ctx.saleId, amount: ctx.amountPaid, userId: ctx.userId, data: data?.mobile });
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
    const loans = entry?.loans ?? (entry?.mode === "loan" ? bottles : 0);
    if (![bottles, deposits, loans].every((n) => Number.isInteger(n) && n >= 0) || deposits + loans > bottles) {
      throw new Error(t("gas.errors.quantityPositive"));
    }
    const productId = profile.productId;
    const swapped = bottles - deposits - loans;

    if (entry?.mode === "troc") {
      if (swapped !== bottles) throw new Error(t("gas.errors.quantityPositive"));
      const other = entry.trocProductId
        ? await ctx.db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, entry.trocProductId)).get()
        : undefined;
      if (!other || other.productId === productId) throw new Error(t("gas.errors.trocModel"));
      if (other.sizeKg !== profile.sizeKg) throw new Error(t("gas.errors.trocSize"));
      if (other.trocRefused) throw new Error(t("gas.errors.trocRefused"));
      const fee = roundMoney(other.trocSurcharge * bottles);
      if (fee > 0) {
        // Comparé au prix AVANT remise : une remise approuvée reste possible, l'oubli du supplément non.
        const product = await ctx.db.select().from(schema.products).where(eq(schema.products.id, productId)).get();
        const sold = await ctx.db.select().from(schema.saleItems).where(and(eq(schema.saleItems.saleId, ctx.saleId), eq(schema.saleItems.variantId, variantId)));
        const gross = sold.reduce((n, i) => n + i.quantity * i.unitPrice, 0);
        // Le prix de ce client (négocié ou de gros) sert de base s'il est sous le catalogue.
        const list = variant!.priceOverride ?? product!.salePrice;
        const own = gasUnitPrice({ ...profile, salePrice: list }, bottles, await getGasCustomerPricing(ctx.db, ctx.customerId)).price;
        const expected = Math.min(list, own) * bottles + fee;
        if (gross < expected - 0.005) throw new Error(t("gas.errors.trocFeeMissing", { amount: fee }));
      }
      await recordEmptyMovementInTx(ctx.db, {
        productId: other.productId,
        storeId: ctx.storeId,
        delta: bottles,
        movementType: "troc",
        swapProductId: productId,
        swapFee: fee,
        referenceType: "sale",
        referenceId: ctx.saleId,
        userId: ctx.userId,
      });
    } else if (swapped > 0) {
      await recordExchangeInTx(ctx.db, { productId, storeId: ctx.storeId, quantity: swapped, referenceType: "sale", referenceId: ctx.saleId, userId: ctx.userId });
    }
    if (loans > 0) {
      if (ctx.customerId == null) throw new Error(t("gas.errors.loanCustomerRequired"));
      await recordLoanMovementInTx(ctx.db, { customerId: ctx.customerId, productId, delta: loans, movementType: "loan_sale", referenceType: "sale", referenceId: ctx.saleId, userId: ctx.userId });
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
  depositMobile?: MobileChannel;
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
        mobile: data.depositMobile,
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
//  - Prêt : la bouteille rapportée n'est plus due ; sans remise en stock elle entre dans les vides.
//  - Troc : comme l'échange, mais la vide rendue au client est celle du modèle qu'il avait donné.
//  - Échange : le client avait donné une vide. S'il rend la pleine (remise en stock), on lui rend sa vide : elle sort des
//    vides du magasin. Sans remise en stock (bouteille défectueuse rapportée contre sa vide, ou geste commercial), les
//    vides ne bougent pas. `data.lines[{ variantId, emptiesGivenBack }]` corrige ce nombre. On ne rend jamais plus de
//    vides que le magasin n'en a : le remboursement est alors refusé en entier.
export interface GasRefundData {
  lines?: { variantId: number; emptiesReturned?: number; emptiesGivenBack?: number }[];
}

registerRefundExtension(GAS_MODULE_ID, async (ctx) => {
  await assertTodayOpen(ctx.db, ctx.storeId);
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
        inArray(schema.gasEmptyMovements.movementType, ["exchange", "troc"]),
      ),
    );
  const lentBySale = await ctx.db
    .select()
    .from(schema.gasLoanMovements)
    .where(
      and(
        eq(schema.gasLoanMovements.referenceType, "sale"),
        eq(schema.gasLoanMovements.referenceId, ctx.saleId),
        eq(schema.gasLoanMovements.movementType, "loan_sale"),
      ),
    );
  if (issued.length === 0 && exchanged.length === 0 && lentBySale.length === 0) return;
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

  const loanCancelled = priorIds.length
    ? await ctx.db
        .select()
        .from(schema.gasLoanMovements)
        .where(
          and(
            eq(schema.gasLoanMovements.referenceType, "refund"),
            eq(schema.gasLoanMovements.movementType, "refund"),
            inArray(schema.gasLoanMovements.referenceId, priorIds),
          ),
        )
    : [];
  // Le produit VENDU d'une ligne de vides : pour un troc, celui contre lequel la vide a été reçue.
  const soldAs = (m: { productId: number; swapProductId: number | null }) => m.swapProductId ?? m.productId;

  // Soldes encore dus par produit, mis à jour ligne après ligne (deux lignes du même produit ne rendent pas deux fois).
  const rest = new Map<number, { bottles: number; amount: number; empties: number; loans: number }>();
  const restOf = (productId: number) => {
    let entry = rest.get(productId);
    if (!entry) {
      const sum = <T extends { productId: number }>(rows: T[], value: (row: T) => number) =>
        rows.filter((r) => r.productId === productId).reduce((n, r) => n + value(r), 0);
      entry = {
        bottles: sum(issued, (m) => m.bottlesDelta) + sum(returned, (m) => m.bottlesDelta),
        amount: sum(issued, (m) => m.amountDelta) + sum(returned, (m) => m.amountDelta),
        empties: [...exchanged, ...givenBack].filter((m) => soldAs(m) === productId).reduce((n, m) => n + m.quantityDelta, 0),
        loans: sum(lentBySale, (m) => m.bottlesDelta) + sum(loanCancelled, (m) => m.bottlesDelta),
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
    // Puis les prêtées de cette vente, jamais plus que ce que le client doit encore.
    const lentHere = Math.max(0, Math.min(line.quantity - consigned, due.loans));
    const borrower = lentBySale.find((m) => m.productId === productId)?.customerId;
    const unlent = lentHere > 0 ? Math.max(0, Math.min(lentHere, await getCustomerLoan(ctx.db, borrower!, productId))) : 0;
    // Les bouteilles de la ligne qui n'étaient ni consignées ni prêtées viennent d'un échange ou d'un troc.
    const swapped = Math.max(0, Math.min(line.quantity - consigned - lentHere, due.empties));
    const emptyProductId = exchanged.find((m) => soldAs(m) === productId)?.productId ?? productId;

    if (unlent > 0) {
      due.loans -= unlent;
      await recordLoanMovementInTx(ctx.db, { customerId: borrower!, productId, delta: -unlent, movementType: "refund", referenceType: "refund", referenceId: ctx.refundId, userId: ctx.userId });
      if (!line.restock) {
        await recordEmptyMovementInTx(ctx.db, { productId, storeId: ctx.storeId, delta: unlent, movementType: "loan_return", referenceType: "refund", referenceId: ctx.refundId, userId: ctx.userId });
      }
    }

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
        const available = await getEmptyBalance(ctx.db, emptyProductId, ctx.storeId);
        if (back > available) throw new Error(t("gas.errors.noEmptyToGiveBack", { needed: back, available }));
        due.empties -= back;
        await recordEmptyMovementInTx(ctx.db, {
          productId: emptyProductId,
          swapProductId: emptyProductId === productId ? undefined : productId,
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

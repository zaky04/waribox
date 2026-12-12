import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, inArray } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { assertMasterOnly } from "../../domain/relayGuard";
import { registerPurchaseExtension, registerRefundExtension, registerSaleExtension } from "../../services/saleExtensions";
import { recordDepositIssuedInTx, recordEmptyMovementInTx, recordExchangeInTx } from "./GasService";

export const GAS_MODULE_ID = "gaz";

// Données que l'écran de vente gaz joint à `createSale` (clé `extensions.gaz`).
//  - « exchange » : le client rapporte une vide ; elle entre en stock, pas de consigne.
//  - « deposit »  : le client garde la bouteille ; sa consigne est encaissée À PART du prix du gaz
//    (jamais dans le total de la vente, qui reste du chiffre d'affaires) et rattachée au client.
export interface GasSaleData {
  lines: { variantId: number; mode: "exchange" | "deposit" }[];
}

registerSaleExtension(GAS_MODULE_ID, async (ctx) => {
  const data = ctx.data as GasSaleData;
  if (!data || !Array.isArray(data.lines) || data.lines.length === 0) return;
  // Ces écritures ne sont pas répliquées vers un appareil relié.
  assertMasterOnly("operation");
  // Le crédit ne s'applique pas à la consigne : elle est payée tout de suite, en espèces par défaut.
  const method = ctx.paymentMethod === "credit" ? "cash" : ctx.paymentMethod;

  for (const line of data.lines) {
    const item = ctx.items.find((i) => i.variantId === line.variantId);
    if (!item) throw new Error(t("gas.errors.lineNotInSale"));
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, line.variantId)).get();
    if (!variant) throw new Error(t("gas.errors.productNotFound"));
    const productId = variant.productId;

    if (line.mode === "exchange") {
      await recordExchangeInTx(ctx.db, { productId, storeId: ctx.storeId, quantity: item.quantity, referenceType: "sale", referenceId: ctx.saleId, userId: ctx.userId });
    } else {
      if (ctx.customerId == null) throw new Error(t("gas.errors.customerRequired"));
      await recordDepositIssuedInTx(ctx.db, {
        customerId: ctx.customerId,
        productId,
        quantity: item.quantity,
        referenceType: "sale",
        referenceId: ctx.saleId,
        userId: ctx.userId,
        collect: { method, userId: ctx.userId, storeId: ctx.storeId },
      });
    }
  }
});

// Réception de gaz chez le fournisseur : les bouteilles pleines entrent par l'achat normal ; les VIDES rendues
// en échange sortent du magasin dans la même transaction (impossible d'en rendre plus qu'on n'en a).
export interface GasPurchaseData {
  lines: { variantId: number; emptiesReturned: number }[];
}

registerPurchaseExtension(GAS_MODULE_ID, async (ctx) => {
  const data = ctx.data as GasPurchaseData;
  if (!data || !Array.isArray(data.lines)) return;
  assertMasterOnly("operation");
  for (const line of data.lines) {
    if (!line.emptiesReturned) continue;
    if (!ctx.items.some((i) => i.variantId === line.variantId)) throw new Error(t("gas.errors.lineNotInSale"));
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, line.variantId)).get();
    if (!variant) throw new Error(t("gas.errors.productNotFound"));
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
});

// Remboursement d'une vente avec consigne : le client rend la bouteille, on lui rend la consigne versée à la vente
// (au prorata des bouteilles remboursées, jamais plus que ce qui reste dû sur cette vente). Une bouteille remise en stock
// vendable (restock) revient PLEINE dans le stock normal ; sinon elle revient vide et entre dans les vides du magasin.
// `data.lines[{ variantId, emptiesReturned }]` permet de corriger ce nombre de vides (ex. bouteille jamais rendue).
// Une vente sans consigne n'est pas touchée (ni contrôle Maître, ni écriture).
export interface GasRefundData {
  lines?: { variantId: number; emptiesReturned: number }[];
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
  if (issued.length === 0) return;
  assertMasterOnly("operation");
  const data = (ctx.data ?? {}) as GasRefundData;

  // Consigne déjà rendue pour cette vente par un remboursement précédent.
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

  for (const line of ctx.lines) {
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, line.variantId)).get();
    if (!variant) continue;
    const productId = variant.productId;
    const mine = issued.filter((m) => m.productId === productId);
    if (mine.length === 0) continue;
    const issuedBottles = mine.reduce((n, m) => n + m.bottlesDelta, 0);
    const issuedAmount = mine.reduce((n, m) => n + m.amountDelta, 0);
    const alreadyBottles = returned.filter((m) => m.productId === productId).reduce((n, m) => n - m.bottlesDelta, 0);
    const alreadyAmount = returned.filter((m) => m.productId === productId).reduce((n, m) => n - m.amountDelta, 0);
    // Les bouteilles de la vente qui n'étaient pas à consigne (échange) ne rendent pas de consigne.
    const bottles = Math.min(line.quantity, issuedBottles - alreadyBottles);
    if (bottles <= 0) continue;
    const amount = roundMoney(Math.min((issuedAmount / issuedBottles) * bottles, issuedAmount - alreadyAmount));
    const customerId = mine[0]!.customerId;

    const movement = await ctx.db
      .insert(schema.gasDepositMovements)
      .values({
        customerId,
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
    const override = data.lines?.find((l) => l.variantId === line.variantId)?.emptiesReturned;
    const empties = override ?? (line.restock ? 0 : bottles);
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
});

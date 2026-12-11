import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import { assertMasterOnly } from "../../domain/relayGuard";
import { registerPurchaseExtension, registerSaleExtension } from "../../services/saleExtensions";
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

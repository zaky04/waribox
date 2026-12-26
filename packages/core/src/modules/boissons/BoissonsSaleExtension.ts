import { schema } from "@gestion-boutique/database";
import { formatAmountPlain, t } from "@gestion-boutique/i18n";
import { and, eq, inArray } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { assertMasterOnly, isRelayDevice } from "../../domain/relayGuard";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { registerPurchaseExtension, registerRefundExtension, registerSaleHook } from "../../services/saleExtensions";
import {
  BOISSONS_MODULE_ID,
  getContainerHolding,
  getEmptyContainerBalance,
  paySupplierDepositInTx,
  recordContainerMovementInTx,
  recoverSupplierDepositInTx,
  type SupplierDepositMethod,
} from "./BoissonsService";
import { mixKeyOf } from "./pricing";

// Emballages d'une vente de boissons. Les écrans joignent (clé `extensions.boissons`) une entrée par variante :
//  - `crates` : casiers qui partent avec la vente (les quantités de la vente restent en bouteilles) ;
//  - `bottlesReturned` / `cratesReturned` : emballages qui restent au magasin (vides rendues en échange, ou boisson
//    consommée sur place) — ils entrent dans les vides.
// Le reste part avec le client : consigne encaissée À PART du total de la vente (ce n'est pas du chiffre d'affaires).
//
// C'est un CROCHET : il s'applique à toute vente de l'activité, d'où qu'elle vienne. Une boisson à consigne sans entrée
// (autre écran, devis converti) part avec le client : bouteilles consignées, client obligatoire.
//  - `mixed` : casiers panachés (plusieurs boissons au même type de casier), avec la part de chaque boisson. `crates` de
//    `lines` ne compte que les casiers d'une seule boisson.
export interface BoissonsSaleData {
  lines: { variantId: number; crates: number; bottlesReturned: number; cratesReturned: number }[];
  mixed?: MixedCrates[];
}

export interface MixedCrates {
  crates: number;
  cratesReturned: number;
  parts: { variantId: number; bottles: number }[];
}

const isCount = (n: number, max: number) => Number.isInteger(n) && n >= 0 && n <= max;

registerSaleHook(BOISSONS_MODULE_ID, async (ctx) => {
  const data = ctx.data as BoissonsSaleData | undefined;
  const given = data && Array.isArray(data.lines) ? data.lines : null;
  if (given) {
    assertMasterOnly("operation");
    // Deux entrées pour une même variante compteraient deux fois les mêmes bouteilles.
    if (new Set(given.map((l) => l.variantId)).size !== given.length) throw new Error(t("boissons.errors.lineNotInSale"));
    if (given.some((l) => !ctx.items.some((i) => i.variantId === l.variantId))) throw new Error(t("boissons.errors.lineNotInSale"));
  } else {
    // Sans saisie : l'appareil relié ne tient pas les grands livres, et une autre activité ne consigne rien.
    if (isRelayDevice()) return;
    const settings = await ctx.db.select({ sectorType: schema.businessSettings.sectorType }).from(schema.businessSettings).get();
    if (settings?.sectorType !== BOISSONS_MODULE_ID) return;
  }
  // La consigne n'est pas à crédit : payée tout de suite, en espèces par défaut.
  const method = ctx.paymentMethod === "credit" ? "cash" : ctx.paymentMethod;

  // Les emballages restés au magasin entrent dans les vides ; les autres sont consignés au nom du client.
  const handle = async (containerId: number, leaving: number, returned: number) => {
    // Une boisson à consigne se vend par bouteilles entières.
    if (!Number.isInteger(leaving)) throw new Error(t("boissons.errors.quantityPositive"));
    if (!isCount(returned, leaving)) throw new Error(t("boissons.errors.returnedExceedsSold"));
    if (returned > 0) {
      await recordContainerMovementInTx(ctx.db, {
        containerId,
        storeId: ctx.storeId,
        delta: returned,
        movementType: "exchange",
        referenceType: "sale",
        referenceId: ctx.saleId,
        userId: ctx.userId,
      });
    }
    const out = leaving - returned;
    if (out === 0) return;
    if (ctx.customerId == null) throw new Error(t("boissons.errors.customerRequired"));
    const container = await ctx.db.select().from(schema.boissonContainers).where(eq(schema.boissonContainers.id, containerId)).get();
    if (!container) throw new Error(t("boissons.errors.containerNotFound"));
    const amount = roundMoney(container.depositAmount * out);
    const movement = await ctx.db
      .insert(schema.boissonDepositMovements)
      .values({
        customerId: ctx.customerId,
        containerId,
        quantityDelta: out,
        amountDelta: amount,
        movementType: "deposit_sale",
        referenceType: "sale",
        referenceId: ctx.saleId,
        createdBy: ctx.userId,
      })
      .returning()
      .get();
    if (amount > 0) {
      await ctx.db.insert(schema.payments).values({
        referenceType: "boisson_deposit",
        referenceId: movement.id,
        method,
        amount,
        receivedBy: ctx.userId,
        storeId: ctx.storeId,
      });
    }
  };

  const profileOf = async (variantId: number) => {
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, variantId)).get();
    return variant
      ? await ctx.db.select().from(schema.boissonProfiles).where(eq(schema.boissonProfiles.productId, variant.productId)).get()
      : undefined;
  };

  // Casiers panachés : chaque groupe fait des casiers entiers d'un même type ; ses bouteilles sont prises sur la vente.
  const inMixed = new Map<number, number>();
  const mixedCrates: { containerId: number; crates: number; returned: number }[] = [];
  for (const group of data?.mixed ?? []) {
    const profiles = await Promise.all(group.parts.map((p) => profileOf(p.variantId)));
    const key = profiles[0] ? mixKeyOf(profiles[0]) : null;
    if (!key || profiles.some((p) => !p || mixKeyOf(p) !== key)) throw new Error(t("boissons.errors.mixedDifferent"));
    if (group.parts.some((p) => !Number.isInteger(p.bottles) || p.bottles <= 0)) throw new Error(t("boissons.errors.quantityPositive"));
    const bottles = group.parts.reduce((n, p) => n + p.bottles, 0);
    if (!isCount(group.crates, Infinity) || group.crates === 0 || bottles !== group.crates * profiles[0]!.bottlesPerCrate) {
      throw new Error(t("boissons.errors.mixedIncomplete", { capacity: profiles[0]!.bottlesPerCrate }));
    }
    for (const part of group.parts) inMixed.set(part.variantId, (inMixed.get(part.variantId) ?? 0) + part.bottles);
    mixedCrates.push({ containerId: profiles[0]!.crateContainerId!, crates: group.crates, returned: group.cratesReturned });
  }
  if ([...inMixed.keys()].some((id) => !ctx.items.some((i) => i.variantId === id))) throw new Error(t("boissons.errors.lineNotInSale"));

  for (const variantId of new Set(ctx.items.map((i) => i.variantId))) {
    const entry = given?.find((l) => l.variantId === variantId);
    const profile = await profileOf(variantId);
    if (!profile) {
      if (entry) throw new Error(t("boissons.errors.productNotFound"));
      continue;
    }
    const line = entry ?? { variantId, crates: 0, bottlesReturned: 0, cratesReturned: 0 };
    const bottles = ctx.items.filter((i) => i.variantId === variantId).reduce((n, i) => n + i.quantity, 0);
    const free = bottles - (inMixed.get(variantId) ?? 0);
    if (free < 0) throw new Error(t("boissons.errors.lineNotInSale"));
    const crateRoom = profile.bottlesPerCrate > 0 ? Math.floor(free / profile.bottlesPerCrate) : 0;
    if (!isCount(line.crates, crateRoom)) throw new Error(t("boissons.errors.tooManyCrates"));

    const parts = [
      { containerId: profile.bottleContainerId, leaving: bottles, returned: line.bottlesReturned },
      { containerId: profile.crateContainerId, leaving: line.crates, returned: line.cratesReturned },
    ];
    for (const { containerId, leaving, returned } of parts) {
      if (containerId == null) {
        if (returned !== 0) throw new Error(t("boissons.errors.returnedExceedsSold"));
        continue;
      }
      await handle(containerId, leaving, returned);
    }
  }
  for (const crate of mixedCrates) await handle(crate.containerId, crate.crates, crate.returned);
});

// Réception chez le fournisseur : les pleines entrent par l'achat normal ; les vides rendues sortent du magasin dans la
// même transaction (impossible d'en rendre plus qu'on n'en a). La consigne du fournisseur est à part de la facture et des
// charges : on récupère celle des vides rendues, puis on paie celle des emballages reçus pleins.
export interface BoissonsPurchaseData {
  lines: { containerId: number; emptiesReturned: number; consigned?: number; unitDeposit?: number }[];
  /** Mode de paiement (et de récupération) des consignes ; espèces par défaut. */
  depositMethod?: SupplierDepositMethod;
}

registerPurchaseExtension(BOISSONS_MODULE_ID, async (ctx) => {
  const data = ctx.data as BoissonsPurchaseData;
  if (!data || !Array.isArray(data.lines)) return;
  assertMasterOnly("operation");
  const purchase = await ctx.db.select({ supplierId: schema.purchases.supplierId }).from(schema.purchases).where(eq(schema.purchases.id, ctx.purchaseId)).get();
  const common = { supplierId: purchase!.supplierId, storeId: ctx.storeId, method: data.depositMethod ?? "cash", userId: ctx.userId, referenceType: "purchase", referenceId: ctx.purchaseId };
  for (const line of data.lines) {
    if (line.emptiesReturned !== 0) {
      if (!Number.isInteger(line.emptiesReturned) || line.emptiesReturned < 0) throw new Error(t("boissons.errors.quantityPositive"));
      await recordContainerMovementInTx(ctx.db, {
        containerId: line.containerId,
        storeId: ctx.storeId,
        delta: -line.emptiesReturned,
        movementType: "supplier_return",
        referenceType: "purchase",
        referenceId: ctx.purchaseId,
        userId: ctx.userId,
      });
      await recoverSupplierDepositInTx(ctx.db, { ...common, containerId: line.containerId, quantity: line.emptiesReturned });
    }
    if (line.consigned) {
      await paySupplierDepositInTx(ctx.db, { ...common, containerId: line.containerId, quantity: line.consigned, unitDeposit: line.unitDeposit });
    }
  }
});

// Remboursement d'une vente avec emballages. Une vente qui n'en a mouvementé aucun n'est pas touchée.
//
//  - Consigné à la vente : le client rend l'emballage, on lui rend la consigne (au prorata de ce qui est remboursé,
//    jamais plus que ce qu'il détient encore : un retour fait avant le remboursement n'est pas payé deux fois).
//    Une bouteille non remise en stock revient vide ; un casier revient toujours vide.
//  - Laissé au magasin à la vente : si la boisson revient en stock (pleine), l'emballage est rendu au client et sort des
//    vides. On n'en rend jamais plus que le magasin n'en a : le remboursement est alors refusé en entier.
//  - Les casiers suivent les lignes vendues au casier (trace du conditionnement) : seul un casier entier compte.
registerRefundExtension(BOISSONS_MODULE_ID, async (ctx) => {
  const issued = await ctx.db
    .select()
    .from(schema.boissonDepositMovements)
    .where(
      and(
        eq(schema.boissonDepositMovements.referenceType, "sale"),
        eq(schema.boissonDepositMovements.referenceId, ctx.saleId),
        eq(schema.boissonDepositMovements.movementType, "deposit_sale"),
      ),
    );
  const exchanged = await ctx.db
    .select()
    .from(schema.boissonEmptyMovements)
    .where(
      and(
        eq(schema.boissonEmptyMovements.referenceType, "sale"),
        eq(schema.boissonEmptyMovements.referenceId, ctx.saleId),
        eq(schema.boissonEmptyMovements.movementType, "exchange"),
      ),
    );
  if (issued.length === 0 && exchanged.length === 0) return;
  assertMasterOnly("operation");

  // Ce qui a déjà été rendu pour cette vente par des remboursements précédents (quantités négatives).
  const priorRefunds = await ctx.db.select({ id: schema.refunds.id }).from(schema.refunds).where(eq(schema.refunds.saleId, ctx.saleId));
  const priorIds = priorRefunds.map((r) => r.id).filter((id) => id !== ctx.refundId);
  const refunded = priorIds.length
    ? await ctx.db
        .select()
        .from(schema.boissonDepositMovements)
        .where(and(eq(schema.boissonDepositMovements.referenceType, "refund"), inArray(schema.boissonDepositMovements.referenceId, priorIds)))
    : [];
  const givenBack = priorIds.length
    ? await ctx.db
        .select()
        .from(schema.boissonEmptyMovements)
        .where(
          and(
            eq(schema.boissonEmptyMovements.referenceType, "refund"),
            eq(schema.boissonEmptyMovements.movementType, "exchange_return"),
            inArray(schema.boissonEmptyMovements.referenceId, priorIds),
          ),
        )
    : [];

  // Restes de CETTE vente par type d'emballage, mis à jour ligne après ligne.
  const rest = new Map<number, { deposited: number; amount: number; left: number }>();
  const restOf = (containerId: number) => {
    let entry = rest.get(containerId);
    if (!entry) {
      const sum = <T extends { containerId: number }>(rows: T[], value: (row: T) => number) =>
        rows.filter((r) => r.containerId === containerId).reduce((n, r) => n + value(r), 0);
      entry = {
        deposited: sum(issued, (m) => m.quantityDelta) + sum(refunded, (m) => m.quantityDelta),
        amount: sum(issued, (m) => m.amountDelta) + sum(refunded, (m) => m.amountDelta),
        left: sum(exchanged, (m) => m.quantityDelta) + sum(givenBack, (m) => m.quantityDelta),
      };
      rest.set(containerId, entry);
    }
    return entry;
  };

  // Casiers panachés : une ligne dont la quantité vendue n'est pas un compte rond de casiers partage son casier avec
  // d'autres boissons du même type ; ces lignes se comptent ensemble, un casier par `contenance` bouteilles remboursées.
  const mixedRefunded = new Map<string, number>();
  const soldLines = await ctx.db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, ctx.saleId));
  const earlierRefunds = priorIds.length ? await ctx.db.select().from(schema.refundItems).where(inArray(schema.refundItems.refundId, priorIds)) : [];
  const refundedBefore = (saleItemId: number) => earlierRefunds.filter((r) => r.saleItemId === saleItemId).reduce((n, r) => n + r.quantity, 0);
  // Une ligne « frais » a une contenance de 1 : ce n'est pas un casier.
  const isMixedLine = (item: { quantity: number; packFactor: number | null }) => (item.packFactor ?? 0) > 1 && item.quantity % item.packFactor! !== 0;
  const profileOfVariant = async (variantId: number) => {
    const variant = await ctx.db.select().from(schema.productVariants).where(eq(schema.productVariants.id, variantId)).get();
    return variant
      ? await ctx.db.select().from(schema.boissonProfiles).where(eq(schema.boissonProfiles.productId, variant.productId)).get()
      : undefined;
  };
  for (const item of soldLines.filter(isMixedLine)) {
    const crateId = (await profileOfVariant(item.variantId))?.crateContainerId;
    if (crateId == null) continue;
    const key = `${crateId}:${item.packFactor}`;
    mixedRefunded.set(key, (mixedRefunded.get(key) ?? 0) + refundedBefore(item.id));
  }

  for (const line of ctx.lines) {
    const profile = await profileOfVariant(line.variantId);
    if (!profile) continue;
    const saleItem = soldLines.find((i) => i.id === line.saleItemId);

    let crates = 0;
    if (saleItem && (saleItem.packFactor ?? 0) > 1) {
      const factor = saleItem.packFactor!;
      const key = isMixedLine(saleItem) ? `${profile.crateContainerId}:${factor}` : null;
      const before = key ? (mixedRefunded.get(key) ?? 0) : refundedBefore(line.saleItemId);
      crates = Math.floor((before + line.quantity) / factor) - Math.floor(before / factor);
      if (key) mixedRefunded.set(key, before + line.quantity);
    }

    const parts = [
      { containerId: profile.bottleContainerId, quantity: Math.floor(line.quantity), emptiesBack: !line.restock },
      { containerId: profile.crateContainerId, quantity: crates, emptiesBack: true },
    ];
    for (const { containerId, quantity, emptiesBack } of parts) {
      if (containerId == null || quantity <= 0) continue;
      const due = restOf(containerId);
      const fromDeposit = Math.max(0, Math.min(quantity, due.deposited));

      if (fromDeposit > 0) {
        const mine = issued.filter((m) => m.containerId === containerId);
        const customerId = mine[0]!.customerId;
        const held = await getContainerHolding(ctx.db, customerId, containerId);
        const count = Math.max(0, Math.min(fromDeposit, held.quantity));
        if (count > 0) {
          const issuedCount = mine.reduce((n, m) => n + m.quantityDelta, 0);
          const issuedAmount = mine.reduce((n, m) => n + m.amountDelta, 0);
          const amount = roundMoney(Math.max(0, Math.min((issuedAmount / issuedCount) * count, due.amount, held.deposit)));
          due.deposited -= count;
          due.amount -= amount;
          const movement = await ctx.db
            .insert(schema.boissonDepositMovements)
            .values({
              customerId,
              containerId,
              quantityDelta: -count,
              amountDelta: -amount,
              movementType: "deposit_refund",
              referenceType: "refund",
              referenceId: ctx.refundId,
              createdBy: ctx.userId,
            })
            .returning()
            .get();
          if (amount > 0) {
            await ctx.db.insert(schema.payments).values({
              referenceType: "boisson_deposit_refund",
              referenceId: movement.id,
              method: "cash",
              amount,
              receivedBy: ctx.userId,
              storeId: ctx.storeId,
            });
          }
          if (emptiesBack) {
            await recordContainerMovementInTx(ctx.db, {
              containerId,
              storeId: ctx.storeId,
              delta: count,
              movementType: "customer_return",
              referenceType: "refund",
              referenceId: ctx.refundId,
              userId: ctx.userId,
            });
          }
        }
      }

      const back = line.restock ? Math.max(0, Math.min(quantity - fromDeposit, due.left)) : 0;
      if (back > 0) {
        const available = await getEmptyContainerBalance(ctx.db, containerId, ctx.storeId);
        if (back > available) throw new Error(t("boissons.errors.noEmptyToGiveBack", { needed: back, available }));
        due.left -= back;
        await recordContainerMovementInTx(ctx.db, {
          containerId,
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
}, { masterOnlySector: "boissons" });

// Ticket : la consigne encaissée à part (hors total) et les emballages rendus ou bus sur place, relus dans les grands
// livres de CETTE vente.
registerReceiptExtras(BOISSONS_MODULE_ID, async (db, saleId) => {
  const deposits = await db
    .select({ name: schema.boissonContainers.name, count: schema.boissonDepositMovements.quantityDelta, amount: schema.boissonDepositMovements.amountDelta })
    .from(schema.boissonDepositMovements)
    .innerJoin(schema.boissonContainers, eq(schema.boissonContainers.id, schema.boissonDepositMovements.containerId))
    .where(
      and(
        eq(schema.boissonDepositMovements.referenceType, "sale"),
        eq(schema.boissonDepositMovements.referenceId, saleId),
        eq(schema.boissonDepositMovements.movementType, "deposit_sale"),
      ),
    );
  const returned = await db
    .select({ name: schema.boissonContainers.name, count: schema.boissonEmptyMovements.quantityDelta })
    .from(schema.boissonEmptyMovements)
    .innerJoin(schema.boissonContainers, eq(schema.boissonContainers.id, schema.boissonEmptyMovements.containerId))
    .where(
      and(
        eq(schema.boissonEmptyMovements.referenceType, "sale"),
        eq(schema.boissonEmptyMovements.referenceId, saleId),
        eq(schema.boissonEmptyMovements.movementType, "exchange"),
      ),
    );
  // Une ligne par type d'emballage, même quand plusieurs boissons le partagent.
  const sum = (rows: { name: string; count: number; amount?: number }[]) => {
    const byName = new Map<string, { count: number; amount: number }>();
    for (const row of rows) {
      const entry = byName.get(row.name) ?? { count: 0, amount: 0 };
      byName.set(row.name, { count: entry.count + row.count, amount: entry.amount + (row.amount ?? 0) });
    }
    return [...byName];
  };
  return {
    notes: [
      ...sum(returned).map(([name, r]) => t("boissons.receipt.returned", { count: r.count, name })),
      ...sum(deposits).map(([name, d]) => t("boissons.receipt.deposit", { count: d.count, name, amount: formatAmountPlain(roundMoney(d.amount)) })),
    ],
  };
});

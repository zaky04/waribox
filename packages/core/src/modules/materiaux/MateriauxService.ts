import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { variantDisplayName } from "../../domain/variantGrid";
import { roundMoney } from "../../domain/money";
import { assertValidAmount } from "../../domain/validation";
import { createSale } from "../../services/SalesService";
import { ensureLocationsForStore } from "../../services/StockService";
import { ensureInternalVariant, internalSaleTaxRate } from "./internalArticles";
import { logAction } from "../../services/AuditService";
import { registerReceiptExtras } from "../../services/receiptExtensions";
import { getStockExemptVariants, registerRefundExtension, registerSaleExtension, registerSaleHook } from "../../services/saleExtensions";

// Matériaux de construction : le client paie, puis enlève en plusieurs fois.
//
// La vente reste une vente ordinaire : la marchandise sort du stock à l'encaissement (elle appartient au client et ne
// peut plus être vendue). Ce module tient ce qui est ENCORE SUR LE PARC : vendu − enlevé − annulé par un remboursement.
// Ce reste n'est jamais stocké, toujours recalculé. Un inventaire doit le mettre de côté (voir getHeldQuantities).

export const MATERIAUX_MODULE_ID = "materiaux";

const EPSILON = 1e-9;
const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Saisie de la vente (`extensions.materiaux`) : par variante, la quantité que le client enlèvera plus tard. */
export interface MateriauxSaleData {
  lines: { variantId: number; later: number }[];
}

/** Saisie du remboursement : quantité que le client RAPPORTE (déjà enlevée) ; le reste du remboursement annule du non enlevé. */
export interface MateriauxRefundData {
  lines: { saleItemId: number; returned: number }[];
}

registerSaleHook(MATERIAUX_MODULE_ID, async (ctx) => {
  const wanted = ((ctx.data as MateriauxSaleData | undefined)?.lines ?? []).filter((l) => l.later !== 0);
  if (wanted.length === 0) return;
  assertMasterOnly("operation");
  if (ctx.customerId == null) throw new Error(t("materiaux.errors.customerRequired"));
  if (new Set(wanted.map((l) => l.variantId)).size !== wanted.length) throw new Error(t("materiaux.errors.quantity"));
  const exempt = await getStockExemptVariants(ctx.db, wanted.map((l) => l.variantId), ctx.saleId);
  const items = await ctx.db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, ctx.saleId)).orderBy(asc(schema.saleItems.id));
  for (const line of wanted) {
    const sameVariant = items.filter((i) => i.variantId === line.variantId);
    const sold = sameVariant.reduce((n, i) => n + i.quantity, 0);
    if (!(line.later > 0) || line.later > sold + EPSILON || exempt.has(line.variantId)) throw new Error(t("materiaux.errors.quantity"));
    // Un produit peut occuper deux lignes (palette + unités) : le reste se répartit dans l'ordre.
    let left = line.later;
    for (const item of sameVariant) {
      if (left <= EPSILON) break;
      const quantity = round(Math.min(left, item.quantity));
      left = round(left - quantity);
      await ctx.db.insert(schema.materiauxHolds).values({
        storeId: ctx.storeId,
        saleId: ctx.saleId,
        saleItemId: item.id,
        variantId: item.variantId,
        customerId: ctx.customerId,
        quantity,
      });
    }
  }
});

type Hold = typeof schema.materiauxHolds.$inferSelect;

export interface HoldState extends Hold {
  picked: number;
  released: number;
  remaining: number;
}

/** Enlevé, annulé et reste de chaque ligne (les enlèvements annulés ne comptent pas). */
async function withState(db: Database, holds: Hold[]): Promise<HoldState[]> {
  const ids = holds.map((h) => h.id);
  const picked = await inChunks(ids, (chunk) =>
    db
      .select({ holdId: schema.materiauxPickupLines.holdId, quantity: schema.materiauxPickupLines.quantity, cancelledAt: schema.materiauxPickups.cancelledAt })
      .from(schema.materiauxPickupLines)
      .innerJoin(schema.materiauxPickups, eq(schema.materiauxPickups.id, schema.materiauxPickupLines.pickupId))
      .where(inArray(schema.materiauxPickupLines.holdId, chunk)),
  );
  const released = await inChunks(ids, (chunk) => db.select().from(schema.materiauxReleases).where(inArray(schema.materiauxReleases.holdId, chunk)));
  return holds.map((hold) => {
    const taken = round(picked.filter((p) => p.holdId === hold.id && !p.cancelledAt).reduce((n, p) => n + p.quantity, 0));
    const freed = round(released.filter((r) => r.holdId === hold.id).reduce((n, r) => n + r.quantity, 0));
    return { ...hold, picked: taken, released: freed, remaining: Math.max(0, round(hold.quantity - taken - freed)) };
  });
}

async function saleHolds(db: Database, saleId: number): Promise<HoldState[]> {
  return withState(db, await db.select().from(schema.materiauxHolds).where(eq(schema.materiauxHolds.saleId, saleId)).orderBy(asc(schema.materiauxHolds.id)));
}

/** Reste à enlever par ligne de vente (fenêtre de remboursement). */
export async function getSalePending(db: Database, saleId: number): Promise<Map<number, number>> {
  const holds = await saleHolds(db, saleId);
  return new Map(holds.filter((h) => h.remaining > EPSILON).map((h) => [h.saleItemId, h.remaining]));
}

/** Quantités vendues encore sur place, par variante : à laisser de côté lors d'un inventaire. */
export async function getHeldQuantities(db: Database, storeId: number): Promise<Map<number, number>> {
  const holds = await withState(db, await db.select().from(schema.materiauxHolds).where(eq(schema.materiauxHolds.storeId, storeId)));
  const held = new Map<number, number>();
  for (const h of holds) if (h.remaining > EPSILON) held.set(h.variantId, round((held.get(h.variantId) ?? 0) + h.remaining));
  return held;
}

export async function variantLabels(db: Database, variantIds: number[]): Promise<Map<number, string>> {
  const variants = await inChunks([...new Set(variantIds)], (chunk) => db.select().from(schema.productVariants).where(inArray(schema.productVariants.id, chunk)));
  const products = await inChunks([...new Set(variants.map((v) => v.productId))], (chunk) =>
    db.select({ id: schema.products.id, name: schema.products.name }).from(schema.products).where(inArray(schema.products.id, chunk)),
  );
  const names = new Map(products.map((p) => [p.id, p.name]));
  return new Map(variants.map((v) => [v.id, variantDisplayName(v, names.get(v.productId) ?? "")]));
}

export interface PendingLine {
  holdId: number;
  variantId: number;
  label: string;
  /** Vendu sur cette ligne (y compris ce qui est parti avec le client à la caisse). */
  sold: number;
  /** À enlever après la vente. */
  later: number;
  /** Déjà parti avec le client : à la caisse, puis à chaque passage. */
  collected: number;
  remaining: number;
}

export interface PendingSale {
  saleId: number;
  saleNumber: string;
  date: string;
  customerId: number;
  customerName: string;
  customerPhone: string | null;
  /** Ce que le client doit encore sur cette vente (0 = payée). */
  due: number;
  lines: PendingLine[];
  remaining: number;
}

/** Ventes avec un enlèvement différé, les plus anciennes d'abord ; `includeDone` ajoute celles entièrement enlevées. */
export async function listPendingSales(db: Database, options: { storeId: number; customerId?: number; includeDone?: boolean }): Promise<PendingSale[]> {
  const table = schema.materiauxHolds;
  const rows = await db
    .select()
    .from(table)
    .where(and(eq(table.storeId, options.storeId), ...(options.customerId ? [eq(table.customerId, options.customerId)] : [])))
    .orderBy(asc(table.id));
  const holds = await withState(db, rows);
  const open = new Set(holds.filter((h) => options.includeDone || h.remaining > EPSILON).map((h) => h.saleId));
  const kept = holds.filter((h) => open.has(h.saleId));
  if (kept.length === 0) return [];

  const saleIds = [...open];
  const sales = await inChunks(saleIds, (chunk) => db.select().from(schema.sales).where(inArray(schema.sales.id, chunk)));
  const items = await inChunks(saleIds, (chunk) => db.select().from(schema.saleItems).where(inArray(schema.saleItems.saleId, chunk)));
  const credits = await inChunks(saleIds, (chunk) => db.select().from(schema.customerCredits).where(inArray(schema.customerCredits.saleId, chunk)));
  const customers = await inChunks([...new Set(kept.map((h) => h.customerId))], (chunk) => db.select().from(schema.customers).where(inArray(schema.customers.id, chunk)));
  const labels = await variantLabels(db, kept.map((h) => h.variantId));

  return saleIds
    .flatMap((saleId) => {
      const sale = sales.find((s) => s.id === saleId);
      if (!sale) return [];
      const own = kept.filter((h) => h.saleId === saleId);
      const customer = customers.find((c) => c.id === own[0]!.customerId);
      const lines = own.map((h) => {
        const sold = items.find((i) => i.id === h.saleItemId)?.quantity ?? h.quantity;
        return {
          holdId: h.id,
          variantId: h.variantId,
          label: labels.get(h.variantId) ?? "",
          sold,
          later: h.quantity,
          collected: round(sold - h.quantity + h.picked),
          remaining: h.remaining,
        };
      });
      return [
        {
          saleId,
          saleNumber: sale.number,
          date: sale.createdAt,
          customerId: own[0]!.customerId,
          customerName: customer?.fullName ?? "",
          customerPhone: customer?.phone ?? null,
          due: credits.filter((c) => c.saleId === saleId).reduce((n, c) => n + c.remainingBalance, 0),
          lines,
          remaining: round(lines.reduce((n, l) => n + l.remaining, 0)),
        },
      ];
    })
    .sort((a, b) => a.saleId - b.saleId);
}

export interface RecordPickupInput {
  saleId: number;
  lines: { holdId: number; quantity: number }[];
  takerName?: string;
  vehicle?: string;
  note?: string;
  /** Frais de camion de ce passage, TTC (0 ou absent = aucun) : encaissés par une vente à part. */
  deliveryFee?: number;
  paymentMethod?: "cash" | "card" | "mobile_money";
  userId: number;
}

export const MATERIAUX_DELIVERY_ID = "materiaux_delivery";

// Dans une transaction : contrôle le reste puis écrit le passage.
async function writePickup(db: Database, input: RecordPickupInput, delivery?: { fee: number; saleId: number }): Promise<number> {
  const lines = input.lines.filter((l) => l.quantity !== 0);
  const holds = await saleHolds(db, input.saleId);
  for (const line of lines) {
    const hold = holds.find((h) => h.id === line.holdId);
    if (!hold || !(line.quantity > 0) || line.quantity > hold.remaining + EPSILON) throw new Error(t("materiaux.errors.tooMuch"));
  }
  const pickup = await db
    .insert(schema.materiauxPickups)
    .values({
      storeId: holds[0]!.storeId,
      saleId: input.saleId,
      takerName: input.takerName?.trim() || null,
      vehicle: input.vehicle?.trim() || null,
      note: input.note?.trim() || null,
      deliveryFee: delivery?.fee ?? 0,
      deliverySaleId: delivery?.saleId ?? null,
      createdBy: input.userId,
    })
    .returning()
    .get();
  for (const line of lines) {
    await db.insert(schema.materiauxPickupLines).values({ pickupId: pickup.id, holdId: line.holdId, quantity: line.quantity });
  }
  await logAction(db, {
    userId: input.userId,
    action: "materiaux_pickup",
    entity: "materiaux_pickup",
    entityId: pickup.id,
    metadata: { saleId: input.saleId, ...(delivery ? { deliveryFee: delivery.fee } : {}) },
  });
  return pickup.id;
}

// La vente des frais de camion écrit le passage dans SA transaction : pas de frais sans passage, ni l'inverse.
registerSaleExtension(MATERIAUX_DELIVERY_ID, async (ctx) => {
  const input = ctx.data as RecordPickupInput;
  await writePickup(ctx.db, input, { fee: roundMoney(input.deliveryFee ?? 0), saleId: ctx.saleId });
});

export async function recordPickup(db: Database, input: RecordPickupInput, actingPermissions: PermissionSet): Promise<number> {
  requirePermission(actingPermissions, "manage_sales");
  assertMasterOnly("operation");
  const lines = input.lines.filter((l) => l.quantity !== 0);
  if (lines.length === 0) throw new Error(t("materiaux.errors.nothingToPick"));
  if (new Set(lines.map((l) => l.holdId)).size !== lines.length) throw new Error(t("materiaux.errors.quantity"));
  if (input.deliveryFee !== undefined) assertValidAmount(input.deliveryFee, { allowZero: true });
  const fee = roundMoney(input.deliveryFee ?? 0);
  if (fee === 0) return withTransaction(() => writePickup(db, input));

  const hold = (await db.select().from(schema.materiauxHolds).where(eq(schema.materiauxHolds.saleId, input.saleId)))[0];
  if (!hold) throw new Error(t("materiaux.errors.tooMuch"));
  const variantId = await withTransaction(() => ensureInternalVariant(db, "materiauxDeliveryVariantId", t("materiaux.delivery.productName")));
  const locations = await ensureLocationsForStore(db, hold.storeId);
  const sale = await createSale(
    db,
    {
      userId: input.userId,
      customerId: hold.customerId,
      saleMode: "form",
      items: [{ variantId, quantity: 1, unitPrice: fee, taxRate: await internalSaleTaxRate(db, variantId) }],
      paymentMethod: input.paymentMethod ?? "cash",
      surfaceLocationId: locations.surface_vente,
      storeId: hold.storeId,
      extensions: { [MATERIAUX_DELIVERY_ID]: { ...input, deliveryFee: fee } satisfies RecordPickupInput },
    },
    actingPermissions,
  );
  const pickup = await db.select({ id: schema.materiauxPickups.id }).from(schema.materiauxPickups).where(eq(schema.materiauxPickups.deliverySaleId, sale.id)).get();
  return pickup!.id;
}

/** Saisie erronée : le reste à enlever remonte. Motif obligatoire, rien n'est supprimé. */
export async function cancelPickup(db: Database, input: { pickupId: number; reason: string; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  requirePermission(actingPermissions, "approve_actions");
  assertMasterOnly("operation");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("materiaux.errors.reasonRequired"));
  await withTransaction(async () => {
    const pickup = await db.select().from(schema.materiauxPickups).where(eq(schema.materiauxPickups.id, input.pickupId)).get();
    if (!pickup || pickup.cancelledAt) throw new Error(t("materiaux.errors.alreadyCancelled"));
    // Les frais encaissés d'un passage annulé seraient gardés sans livraison : rembourser leur vente d'abord.
    if (pickup.deliverySaleId != null) {
      const sale = await db.select({ total: schema.sales.total }).from(schema.sales).where(eq(schema.sales.id, pickup.deliverySaleId)).get();
      const refunds = await db.select({ total: schema.refunds.total }).from(schema.refunds).where(eq(schema.refunds.saleId, pickup.deliverySaleId));
      if (refunds.reduce((n, r) => n + r.total, 0) < (sale?.total ?? 0) - 0.005) throw new Error(t("materiaux.errors.refundDeliveryFirst"));
    }
    await db
      .update(schema.materiauxPickups)
      .set({ cancelledBy: input.userId, cancelledAt: new Date().toISOString(), cancelReason: reason })
      .where(eq(schema.materiauxPickups.id, pickup.id))
      .run();
    // Si ces marchandises ont depuis été rapportées et remboursées, les remettre « à enlever » les devrait deux fois.
    const holds = await saleHolds(db, pickup.saleId);
    for (const hold of holds) {
      const item = await db.select({ quantity: schema.saleItems.quantity }).from(schema.saleItems).where(eq(schema.saleItems.id, hold.saleItemId)).get();
      const refunded = await db.select({ quantity: schema.refundItems.quantity }).from(schema.refundItems).where(eq(schema.refundItems.saleItemId, hold.saleItemId));
      const stillOwned = (item?.quantity ?? 0) - refunded.reduce((n, r) => n + r.quantity, 0);
      if (hold.remaining > stillOwned + EPSILON) throw new Error(t("materiaux.errors.pickupReturned"));
    }
    await logAction(db, { userId: input.userId, action: "materiaux_pickup_cancel", entity: "materiaux_pickup", entityId: pickup.id, metadata: { saleId: pickup.saleId } });
  });
}

export interface PickupRecord {
  id: number;
  date: string;
  takerName: string | null;
  vehicle: string | null;
  note: string | null;
  cancelReason: string | null;
  cancelled: boolean;
  deliveryFee: number;
  deliverySaleId: number | null;
  lines: { holdId: number; label: string; quantity: number }[];
}

/** Historique des passages d'une vente, le plus récent d'abord. */
export async function listPickups(db: Database, saleId: number): Promise<PickupRecord[]> {
  const pickups = await db.select().from(schema.materiauxPickups).where(eq(schema.materiauxPickups.saleId, saleId)).orderBy(desc(schema.materiauxPickups.id));
  if (pickups.length === 0) return [];
  const lines = await inChunks(
    pickups.map((p) => p.id),
    (chunk) => db.select().from(schema.materiauxPickupLines).where(inArray(schema.materiauxPickupLines.pickupId, chunk)),
  );
  const holds = await saleHolds(db, saleId);
  const labels = await variantLabels(db, holds.map((h) => h.variantId));
  return pickups.map((p) => ({
    id: p.id,
    date: p.createdAt,
    takerName: p.takerName,
    vehicle: p.vehicle,
    note: p.note,
    cancelled: !!p.cancelledAt,
    cancelReason: p.cancelReason,
    deliveryFee: p.deliveryFee,
    deliverySaleId: p.deliverySaleId,
    lines: lines
      .filter((l) => l.pickupId === p.id)
      .map((l) => ({ holdId: l.holdId, label: labels.get(holds.find((h) => h.id === l.holdId)?.variantId ?? 0) ?? "", quantity: l.quantity })),
  }));
}

// Remboursement : ce qui n'a pas été enlevé est annulé en premier, sauf la part que le client déclare rapporter.
registerRefundExtension(
  MATERIAUX_MODULE_ID,
  async (ctx) => {
    const holds = await saleHolds(ctx.db, ctx.saleId);
    if (holds.length === 0) return;
    assertMasterOnly("operation");
    const given = (ctx.data as MateriauxRefundData | undefined)?.lines ?? [];
    for (const line of ctx.lines) {
      const own = holds.filter((h) => h.saleItemId === line.saleItemId);
      if (own.length === 0) continue;
      const pending = round(own.reduce((n, h) => n + h.remaining, 0));
      const returned = given.find((g) => g.saleItemId === line.saleItemId)?.returned ?? 0;
      if (!(returned >= 0) || returned > line.quantity + EPSILON) throw new Error(t("materiaux.errors.quantity"));
      const release = round(Math.min(line.quantity - returned, pending));
      // Rapporté = au plus ce que le client a réellement emporté (les lignes de ce remboursement sont déjà écrites).
      const item = await ctx.db.select({ quantity: schema.saleItems.quantity }).from(schema.saleItems).where(eq(schema.saleItems.id, line.saleItemId)).get();
      const refunded = await ctx.db.select({ quantity: schema.refundItems.quantity }).from(schema.refundItems).where(eq(schema.refundItems.saleItemId, line.saleItemId));
      const stillOwned = round((item?.quantity ?? 0) - refunded.reduce((n, r) => n + r.quantity, 0));
      if (round(pending - release) > stillOwned + EPSILON) throw new Error(t("materiaux.errors.returnedTooMuch"));
      if (release <= EPSILON) continue;
      // La marchandise jamais enlevée est toujours là : elle retourne au stock.
      if (!line.restock) throw new Error(t("materiaux.errors.mustRestock"));
      let left = release;
      for (const hold of own) {
        if (left <= EPSILON) break;
        const quantity = round(Math.min(left, hold.remaining));
        if (quantity <= EPSILON) continue;
        left = round(left - quantity);
        await ctx.db.insert(schema.materiauxReleases).values({ holdId: hold.id, refundId: ctx.refundId, quantity });
      }
    }
  },
  { masterOnlySector: MATERIAUX_MODULE_ID },
);

registerReceiptExtras(MATERIAUX_MODULE_ID, async (db, saleId) => {
  const holds = await saleHolds(db, saleId);
  const open = holds.filter((h) => h.remaining > EPSILON);
  if (open.length === 0) return {};
  const labels = await variantLabels(db, open.map((h) => h.variantId));
  return { notes: [t("materiaux.receipt.title"), ...open.map((h) => t("materiaux.receipt.line", { name: labels.get(h.variantId) ?? "", quantity: h.remaining }))] };
});

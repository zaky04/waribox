import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import { and, desc, eq, sql } from "drizzle-orm";
import { roundMoney } from "../domain/money";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { checkApprovalDeferrable, createApprovalRequest, verifyApprovalInput, type ApprovalInput } from "./ApprovalService";
import { logAction } from "./AuditService";
import { consumeStockFefo, recordMovement } from "./StockService";
import { isRelayDevice } from "../domain/relayGuard";
import { loadActorPermissions } from "../sync/workerApproval";
import { assertReplayTime } from "../sync/replay";
import { buildSyncEvent, emitSyncEvent, type StockCountClosedEventPayload } from "../sync/syncEvents";

// Inventaire physique d'un emplacement. Démarrage : on fige la liste des
// produits avec leur coût (la quantité théorique du moment est gardée mais NE
// s'affiche PAS pendant le comptage — comptage en aveugle). Clôture : pour
// chaque ligne comptée, l'écart est calculé contre le stock théorique AU
// MOMENT de la clôture (compter et clôturer dans la même séance, sans vendre
// entre-temps), puis régularisé par un mouvement "inventaire" tracé.
// Mode réseau : un inventaire fait sur un appareil relié part au Maître à sa
// clôture (rien avant). Le Maître ne l'accepte que si son stock des produits
// comptés est le même que celui sur lequel l'écart a été calculé.

type StockCount = typeof schema.stockCounts.$inferSelect;
type StockCountLine = typeof schema.stockCountLines.$inferSelect;

async function balanceAt(db: Database, variantId: number, locationId: number): Promise<number> {
  const row = await db
    .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
    .from(schema.stockMovements)
    .where(and(eq(schema.stockMovements.variantId, variantId), eq(schema.stockMovements.locationId, locationId)))
    .get();
  return row?.total ?? 0;
}

const nowSql = () => new Date().toISOString().replace("T", " ").slice(0, 19);

export async function getOpenStockCount(db: Database, locationId: number): Promise<StockCount | undefined> {
  return db
    .select()
    .from(schema.stockCounts)
    .where(and(eq(schema.stockCounts.locationId, locationId), eq(schema.stockCounts.status, "open")))
    .get();
}

export async function listStockCounts(db: Database, locationId?: number): Promise<StockCount[]> {
  const query = db.select().from(schema.stockCounts).orderBy(desc(schema.stockCounts.id));
  return locationId ? query.where(eq(schema.stockCounts.locationId, locationId)) : query;
}

export async function getStockCountLines(db: Database, countId: number): Promise<StockCountLine[]> {
  return db.select().from(schema.stockCountLines).where(eq(schema.stockCountLines.countId, countId));
}

export interface StartStockCountInput {
  locationId: number;
  storeId?: number;
  userId: number;
}

export async function startStockCount(db: Database, input: StartStockCountInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_inventory");
  if (await getOpenStockCount(db, input.locationId)) {
    throw new Error(t("coreErrors.inventory.alreadyOpen"));
  }

  const count = await withTransaction(async () => {
    const created = await db
      .insert(schema.stockCounts)
      .values({ storeId: input.storeId, locationId: input.locationId, startedBy: input.userId })
      .returning()
      .get();

    const variants = await db
      .select({ variantId: schema.productVariants.id, cost: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId));
    for (const v of variants) {
      await db.insert(schema.stockCountLines).values({
        countId: created.id,
        variantId: v.variantId,
        systemQuantity: await balanceAt(db, v.variantId, input.locationId),
        unitCost: v.cost,
      });
    }
    return created;
  });

  await logAction(db, {
    userId: input.userId,
    action: "stock_count_start",
    entity: "stock_count",
    entityId: count.id,
    metadata: { locationId: input.locationId },
  });
  return count;
}

/**
 * Abandonne un inventaire encore ouvert : ses lignes et lui-même sont supprimés. Sans risque pour le stock : une
 * régularisation n'est écrite qu'à la CLÔTURE. Un inventaire clôturé ne s'annule jamais (ses mouvements existent).
 */
export async function cancelStockCount(db: Database, input: { countId: number; userId: number }, actingPermissions: PermissionSet): Promise<void> {
  requirePermission(actingPermissions, "manage_inventory");
  const count = await withTransaction(async () => {
    const fresh = await db.select().from(schema.stockCounts).where(eq(schema.stockCounts.id, input.countId)).get();
    if (!fresh) throw new Error(t("coreErrors.inventory.notFound"));
    if (fresh.status !== "open") throw new Error(t("coreErrors.inventory.notOpen"));
    await db.delete(schema.stockCountLines).where(eq(schema.stockCountLines.countId, fresh.id)).run();
    await db.delete(schema.stockCounts).where(eq(schema.stockCounts.id, fresh.id)).run();
    return fresh;
  });
  await logAction(db, {
    userId: input.userId,
    action: "stock_count_cancel",
    entity: "stock_count",
    entityId: count.id,
    metadata: { locationId: count.locationId },
  });
}

export interface SaveCountedQuantityInput {
  countId: number;
  variantId: number;
  // null efface la saisie (produit non compté).
  countedQuantity: number | null;
}

export async function saveCountedQuantity(db: Database, input: SaveCountedQuantityInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_inventory");
  const count = await db.select().from(schema.stockCounts).where(eq(schema.stockCounts.id, input.countId)).get();
  if (!count || count.status !== "open") throw new Error(t("coreErrors.inventory.notOpen"));
  if (input.countedQuantity != null && input.countedQuantity < 0) throw new Error(t("coreErrors.inventory.negative"));
  await db
    .update(schema.stockCountLines)
    .set({ countedQuantity: input.countedQuantity })
    .where(and(eq(schema.stockCountLines.countId, input.countId), eq(schema.stockCountLines.variantId, input.variantId)))
    .run();
}

export interface CloseStockCountInput {
  countId: number;
  userId: number;
  note?: string;
  approval?: ApprovalInput;
}

export interface StockCountVariance {
  variantId: number;
  systemQuantity: number;
  countedQuantity: number;
  difference: number;
  unitCost: number;
  value: number; // écart valorisé au coût (négatif = manquant)
}

export interface CloseStockCountResult {
  count: StockCount;
  variances: StockCountVariance[];
  missingValue: number; // valeur des manquants (positif)
  surplusValue: number; // valeur des surplus (positif)
  uncountedLines: number;
}

// Calcule les écarts d'un inventaire (fonction pure).
export function computeVariances(
  lines: { variantId: number; countedQuantity: number | null; unitCost: number | null }[],
  systemNow: Map<number, number>,
): StockCountVariance[] {
  const out: StockCountVariance[] = [];
  for (const line of lines) {
    if (line.countedQuantity == null) continue;
    const system = systemNow.get(line.variantId) ?? 0;
    const difference = roundMoney(line.countedQuantity - system);
    const unitCost = line.unitCost ?? 0;
    out.push({
      variantId: line.variantId,
      systemQuantity: system,
      countedQuantity: line.countedQuantity,
      difference,
      unitCost,
      value: roundMoney(difference * unitCost),
    });
  }
  return out;
}

export async function closeStockCount(
  db: Database,
  input: CloseStockCountInput,
  actingPermissions: PermissionSet,
): Promise<CloseStockCountResult> {
  requirePermission(actingPermissions, "manage_inventory");
  const count = await db.select().from(schema.stockCounts).where(eq(schema.stockCounts.id, input.countId)).get();
  if (!count || count.status !== "open") throw new Error(t("coreErrors.inventory.notOpen"));

  // Vérifié hors transaction (compteur d'essais du responsable).
  const verifiedApproverId = await verifyApprovalInput(db, input.userId, input.approval);

  const lines = await getStockCountLines(db, input.countId);
  const uncountedLines = lines.filter((l) => l.countedQuantity == null).length;
  if (uncountedLines === lines.length) throw new Error(t("coreErrors.inventory.nothingCounted"));

  const { result, event } = await withTransaction(async () => {
    const done = await closeCountInTransaction(db, input, count, lines, actingPermissions, verifiedApproverId);
    return { result: done, event: await buildCountEvent(db, input, done.count, verifiedApproverId) };
  });
  emitSyncEvent(event);

  await logCountClosed(db, input.userId, count, lines.length, uncountedLines, result);
  return { ...result, uncountedLines };
}

async function logCountClosed(db: Database, userId: number, count: StockCount, total: number, uncounted: number, result: Omit<CloseStockCountResult, "uncountedLines">) {
  await logAction(db, {
    userId,
    action: "stock_count_close",
    entity: "stock_count",
    entityId: count.id,
    metadata: {
      locationId: count.locationId,
      counted: total - uncounted,
      uncounted,
      missingValue: result.missingValue,
      surplusValue: result.surplusValue,
      approvedBy: result.count.approvedBy,
    },
  });
}

// Pas de transaction propre : l'appelant l'a ouverte.
async function closeCountInTransaction(
  db: Database,
  input: CloseStockCountInput,
  count: StockCount,
  lines: StockCountLine[],
  actingPermissions: PermissionSet,
  verifiedApproverId: number | null,
  closedAt = nowSql(),
): Promise<Omit<CloseStockCountResult, "uncountedLines">> {
    // Même raison que receivePurchase : le statut lu avant la transaction peut
    // être périmé si une autre clôture vient de passer.
    const fresh = await db.select({ status: schema.stockCounts.status }).from(schema.stockCounts).where(eq(schema.stockCounts.id, count.id)).get();
    if (fresh?.status !== "open") throw new Error(t("coreErrors.inventory.notOpen"));
    const systemNow = new Map<number, number>();
    for (const line of lines) {
      if (line.countedQuantity != null) systemNow.set(line.variantId, await balanceAt(db, line.variantId, count.locationId));
    }
    const variances = computeVariances(lines, systemNow);
    const missingValue = roundMoney(variances.filter((v) => v.difference < 0).reduce((s, v) => s + Math.abs(v.value), 0));
    const surplusValue = roundMoney(variances.filter((v) => v.difference > 0).reduce((s, v) => s + v.value, 0));

    // Plafond : la régularisation est un mouvement de stock sensible (elle peut
    // effacer un vol) — même contrôle que les pertes/entrées manuelles.
    const approval = await checkApprovalDeferrable(db, {
      kind: "stock",
      amount: roundMoney(missingValue + surplusValue),
      userId: input.userId,
      actingPermissions,
      verifiedApproverId,
    });
    const approvedBy = approval.approvedBy;
    const movementIds: number[] = [];

    const note = t("inventory.movementNote", { id: count.id });
    for (const v of variances) {
      if (v.difference === 0) continue;
      if (v.difference < 0) {
        const consumed = await consumeStockFefo(db, {
          variantId: v.variantId,
          locationId: count.locationId,
          quantity: Math.abs(v.difference),
          movementType: "adjustment",
          referenceType: "inventory",
          referenceId: count.id,
          userId: input.userId,
          note,
          approvedBy: approvedBy ?? undefined,
        });
        movementIds.push(...consumed.map((m) => m.id));
      } else {
        const added = await recordMovement(db, {
          variantId: v.variantId,
          locationId: count.locationId,
          quantityDelta: v.difference,
          movementType: "adjustment",
          referenceType: "inventory",
          referenceId: count.id,
          userId: input.userId,
          note,
          approvedBy: approvedBy ?? undefined,
        });
        movementIds.push(added.id);
      }
    }

    // Sur un appareil relié, la demande est créée par le Maître quand il enregistre l'inventaire.
    if (approval.deferred && movementIds.length > 0 && !isRelayDevice()) {
      await createApprovalRequest(db, {
        kind: "stock",
        amount: roundMoney(missingValue + surplusValue),
        requestedBy: input.userId,
        storeId: count.storeId,
        summary: t("approvalRequests.summary.inventory", { id: count.id, missing: formatMoneyPlain(missingValue), surplus: formatMoneyPlain(surplusValue) }),
        payload: { movementIds, countId: count.id },
      });
    }

    // Fige la quantité théorique réellement utilisée pour chaque ligne comptée.
    for (const v of variances) {
      await db
        .update(schema.stockCountLines)
        .set({ systemQuantity: v.systemQuantity })
        .where(and(eq(schema.stockCountLines.countId, count.id), eq(schema.stockCountLines.variantId, v.variantId)))
        .run();
    }

    const closed = await db
      .update(schema.stockCounts)
      .set({
        status: "closed",
        closedBy: input.userId,
        closedAt,
        approvedBy: approvedBy ?? undefined,
        note: input.note?.trim() || undefined,
      })
      .where(eq(schema.stockCounts.id, count.id))
      .returning()
      .get();

    return { count: closed, variances, missingValue, surplusValue };
}

async function buildCountEvent(db: Database, input: CloseStockCountInput, count: StockCount, verifiedApproverId: number | null) {
  const lines = await getStockCountLines(db, count.id);
  const payload: StockCountClosedEventPayload = {
    count: {
      syncId: count.syncId!,
      locationId: count.locationId,
      storeId: count.storeId,
      startedBy: count.startedBy,
      startedAt: count.startedAt,
      closedBy: input.userId,
      closedAt: count.closedAt!,
      note: input.note,
    },
    lines: lines.map((l) => ({ variantId: l.variantId, systemQuantity: l.systemQuantity, countedQuantity: l.countedQuantity })),
  };
  return buildSyncEvent("stockCount.closed", payload, { actorId: input.userId, approverId: verifiedApproverId });
}

/**
 * Maître : rejoue un inventaire clôturé sur un appareil relié. Refus si le stock d'un produit compté a bougé ici sans
 * que l'appareil le sache : l'écart serait faux, il faut recompter.
 */
export async function replayStockCountClosed(db: Database, payload: StockCountClosedEventPayload, verifiedApproverId: number | null): Promise<void> {
  const { count } = payload;
  if (await db.select({ id: schema.stockCounts.id }).from(schema.stockCounts).where(eq(schema.stockCounts.syncId, count.syncId)).get()) return;
  const actingPermissions = await loadActorPermissions(db, count.closedBy);
  requirePermission(actingPermissions, "manage_inventory");
  if (await getOpenStockCount(db, count.locationId)) throw new Error(t("coreErrors.inventory.alreadyOpen"));

  const counted = payload.lines.filter((l) => l.countedQuantity != null);
  if (counted.length === 0) throw new Error(t("coreErrors.inventory.nothingCounted"));
  if (counted.some((l) => !(l.countedQuantity! >= 0))) throw new Error(t("coreErrors.inventory.negative"));
  if (new Set(payload.lines.map((l) => l.variantId)).size !== payload.lines.length) throw new Error(t("coreErrors.inventory.notFound"));
  for (const line of counted) {
    if (Math.abs((await balanceAt(db, line.variantId, count.locationId)) - line.systemQuantity) > 1e-6) {
      throw new Error(t("coreErrors.network.stockCountOutdated"));
    }
  }

  const created = await db
    .insert(schema.stockCounts)
    .values({ syncId: count.syncId, storeId: count.storeId, locationId: count.locationId, startedBy: count.startedBy, startedAt: assertReplayTime(count.startedAt) })
    .returning()
    .get();
  for (const line of payload.lines) {
    // Le coût qui valorise l'écart est celui du Maître, pas celui qu'annonce l'appareil.
    const cost = await db
      .select({ cost: schema.products.purchasePrice })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(eq(schema.productVariants.id, line.variantId))
      .get();
    if (!cost) throw new Error(t("coreErrors.inventory.notFound"));
    await db.insert(schema.stockCountLines).values({
      countId: created.id,
      variantId: line.variantId,
      systemQuantity: line.systemQuantity,
      countedQuantity: line.countedQuantity,
      unitCost: cost.cost,
    });
  }
  const lines = await getStockCountLines(db, created.id);
  const input: CloseStockCountInput = { countId: created.id, userId: count.closedBy, note: count.note };
  const result = await closeCountInTransaction(db, input, created, lines, actingPermissions, verifiedApproverId, assertReplayTime(count.closedAt));
  await logCountClosed(db, count.closedBy, created, lines.length, lines.length - counted.length, result);
}

// Rapport d'un inventaire clôturé : lignes comptées avec leur écart valorisé.
export async function getStockCountReport(
  db: Database,
  countId: number,
): Promise<{ count: StockCount; variances: StockCountVariance[]; missingValue: number; surplusValue: number }> {
  const count = await db.select().from(schema.stockCounts).where(eq(schema.stockCounts.id, countId)).get();
  if (!count) throw new Error(t("coreErrors.inventory.notFound"));
  const lines = await getStockCountLines(db, countId);
  const systemMap = new Map(lines.map((l) => [l.variantId, l.systemQuantity] as const));
  const variances = computeVariances(lines, systemMap);
  return {
    count,
    variances,
    missingValue: roundMoney(variances.filter((v) => v.difference < 0).reduce((s, v) => s + Math.abs(v.value), 0)),
    surplusValue: roundMoney(variances.filter((v) => v.difference > 0).reduce((s, v) => s + v.value, 0)),
  };
}

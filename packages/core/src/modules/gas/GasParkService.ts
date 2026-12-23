import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { cleanProductImage } from "../../domain/productImage";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { consumeStockFefo, createBatch, getStockLevels, recordMovement } from "../../services/StockService";
import { getLentByProduct } from "./GasLoanService";
import { listGasStock, recordEmptyMovementInTx, type GasStockRow } from "./GasService";

// Parc de bouteilles : les défectueuses (fuite, valve cassée) et le comptage du soir.
//
// - Une défectueuse reste dans le parc jusqu'à son échange chez le fournisseur : elle quitte le stock vendable (ou les
//   vides) pour un grand livre à part (gas_defective_movements). Le gaz d'une pleine garde son coût (actif au bilan),
//   ce n'est pas une perte.
// - Le comptage est « à l'aveugle » : la personne saisit ce qu'elle voit, l'attendu n'est calculé qu'à la validation.
//   Il n'ajuste RIEN : il enregistre l'écart, qu'un responsable corrige ensuite s'il le faut.
// Réservé au Maître (grands livres non répliqués).

export type GasContent = "full" | "empty";

export async function getDefectiveBalance(db: Database, productId: number, storeId: number, content: GasContent) {
  const table = schema.gasDefectiveMovements;
  const row = await db
    .select({ bottles: sql<number>`COALESCE(SUM(${table.quantityDelta}), 0)`, cost: sql<number>`COALESCE(SUM(${table.costDelta}), 0)` })
    .from(table)
    .where(and(eq(table.productId, productId), eq(table.storeId, storeId), eq(table.content, content)))
    .get();
  return { bottles: Number(row?.bottles ?? 0), cost: Number(row?.cost ?? 0) };
}

async function storeLocations(db: Database, storeId: number) {
  const locations = await db.select().from(schema.stockLocations).where(eq(schema.stockLocations.storeId, storeId));
  // Le type d'une boutique supplémentaire est suffixé (« surface_vente#2 »).
  const byType = (type: string) => locations.find((l) => l.type.split("#")[0] === type);
  return { surface: byType("surface_vente"), reserve: byType("reserve") };
}

/** Sort `quantity` pleines du stock (surface d'abord) et renvoie le coût de ce gaz. SANS transaction. */
async function takeFullInTx(db: Database, input: { productId: number; storeId: number; quantity: number; referenceId: number; userId: number }): Promise<number> {
  const product = await db.select().from(schema.products).where(eq(schema.products.id, input.productId)).get();
  const variants = await db.select().from(schema.productVariants).where(eq(schema.productVariants.productId, input.productId));
  const variantIds = new Set(variants.map((v) => v.id));
  const { surface, reserve } = await storeLocations(db, input.storeId);
  const order = [surface?.id, reserve?.id];
  const levels = (await getStockLevels(db, input.storeId))
    .filter((l) => variantIds.has(l.variantId) && l.quantity > 0)
    .sort((a, b) => order.indexOf(a.locationId) - order.indexOf(b.locationId));
  const available = levels.reduce((sum, l) => sum + l.quantity, 0);
  if (input.quantity > available) throw new Error(t("gas.errors.notEnoughFull", { available }));

  let left = input.quantity;
  let cost = 0;
  for (const level of levels) {
    if (left <= 0) break;
    const movements = await consumeStockFefo(db, {
      variantId: level.variantId,
      locationId: level.locationId,
      quantity: Math.min(left, level.quantity),
      movementType: "gas_defective",
      referenceType: "gas_defective",
      referenceId: input.referenceId,
      userId: input.userId,
    });
    const batchIds = movements.flatMap((m) => (m.batchId == null ? [] : [m.batchId]));
    const batches = batchIds.length ? await db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, batchIds)) : [];
    const unitCost = new Map(batches.map((b) => [b.id, b.unitCost]));
    for (const m of movements) {
      cost += -m.quantityDelta * ((m.batchId == null ? null : unitCost.get(m.batchId)) ?? product?.purchasePrice ?? 0);
      left += m.quantityDelta;
    }
  }
  return roundMoney(cost);
}

export interface DeclareDefectiveInput {
  productId: number;
  storeId: number;
  content: GasContent;
  quantity: number;
  /** Photo de la valve ou de la fuite (vignette en URL de données), obligatoire. */
  photo: string;
  note?: string;
  userId: number;
}

async function requireProfile(db: Database, productId: number) {
  const profile = await db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, productId)).get();
  if (!profile) throw new Error(t("gas.errors.notGasProduct"));
  return profile;
}

function assertQuantity(quantity: number) {
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error(t("gas.errors.quantityPositive"));
}

export async function declareDefective(db: Database, input: DeclareDefectiveInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  assertQuantity(input.quantity);
  await requireProfile(db, input.productId);
  const photo = cleanProductImage(input.photo);
  if (!photo) throw new Error(t("gas.errors.photoRequired"));

  const id = await withTransaction(async () => {
    const row = await db
      .insert(schema.gasDefectiveMovements)
      .values({
        productId: input.productId,
        storeId: input.storeId,
        content: input.content,
        quantityDelta: input.quantity,
        costDelta: 0,
        movementType: "declared",
        photo,
        note: input.note?.trim() || null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    if (input.content === "empty") {
      await recordEmptyMovementInTx(db, { productId: input.productId, storeId: input.storeId, delta: -input.quantity, movementType: "defective", referenceType: "gas_defective", referenceId: row.id, userId: input.userId });
    } else {
      const cost = await takeFullInTx(db, { ...input, referenceId: row.id });
      await db.update(schema.gasDefectiveMovements).set({ costDelta: cost }).where(eq(schema.gasDefectiveMovements.id, row.id)).run();
    }
    return row.id;
  });
  await logAction(db, { userId: input.userId, action: "gas_declare_defective", entity: "product", entityId: input.productId, metadata: { content: input.content, quantity: input.quantity, note: input.note } });
  return id;
}

export interface ResolveDefectiveInput {
  productId: number;
  storeId: number;
  content: GasContent;
  quantity: number;
  /** Échangée par le fournisseur contre une saine, ou déclaration faite par erreur (motif obligatoire). */
  outcome: "supplier_exchange" | "cancelled";
  note?: string;
  userId: number;
}

/** La bouteille revient saine : en réserve si c'est une pleine (au même coût), dans les vides sinon. */
export async function resolveDefective(db: Database, input: ResolveDefectiveInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  assertQuantity(input.quantity);
  if (input.outcome === "cancelled" && !input.note?.trim()) throw new Error(t("gas.errors.reasonRequired"));

  await withTransaction(async () => {
    const held = await getDefectiveBalance(db, input.productId, input.storeId, input.content);
    if (input.quantity > held.bottles) throw new Error(t("gas.errors.notEnoughDefective", { available: held.bottles }));
    const cost = input.quantity === held.bottles ? held.cost : roundMoney((held.cost / held.bottles) * input.quantity);
    const row = await db
      .insert(schema.gasDefectiveMovements)
      .values({
        productId: input.productId,
        storeId: input.storeId,
        content: input.content,
        quantityDelta: -input.quantity,
        costDelta: -cost,
        movementType: input.outcome,
        note: input.note?.trim() || null,
        createdBy: input.userId,
      })
      .returning()
      .get();
    if (input.content === "empty") {
      await recordEmptyMovementInTx(db, { productId: input.productId, storeId: input.storeId, delta: input.quantity, movementType: "defective_return", referenceType: "gas_defective", referenceId: row.id, userId: input.userId });
      return;
    }
    const variant = await db.select().from(schema.productVariants).where(eq(schema.productVariants.productId, input.productId)).orderBy(schema.productVariants.id).get();
    const { reserve } = await storeLocations(db, input.storeId);
    if (!variant || !reserve) throw new Error(t("gas.errors.productNotFound"));
    const batch = await createBatch(db, { variantId: variant.id, locationId: reserve.id, quantity: input.quantity, lotNumber: `DEF-${row.id}`, unitCost: cost / input.quantity });
    await recordMovement(db, {
      variantId: variant.id,
      locationId: reserve.id,
      quantityDelta: input.quantity,
      movementType: "gas_defective_return",
      referenceType: "gas_defective",
      referenceId: row.id,
      batchId: batch.id,
      userId: input.userId,
    });
  });
  await logAction(db, { userId: input.userId, action: "gas_resolve_defective", entity: "product", entityId: input.productId, metadata: { content: input.content, quantity: input.quantity, outcome: input.outcome, note: input.note } });
}

export interface GasDefectiveRow {
  productId: number;
  content: GasContent;
  bottles: number;
  /** Photo, motif et date de la dernière déclaration. */
  photo: string | null;
  note: string | null;
  declaredAt: string | null;
}

export async function listDefective(db: Database, storeId: number): Promise<GasDefectiveRow[]> {
  const rows = await db
    .select()
    .from(schema.gasDefectiveMovements)
    .where(eq(schema.gasDefectiveMovements.storeId, storeId))
    .orderBy(schema.gasDefectiveMovements.id);
  const byKey = new Map<string, GasDefectiveRow>();
  for (const row of rows) {
    const key = `${row.productId}:${row.content}`;
    const entry = byKey.get(key) ?? { productId: row.productId, content: row.content as GasContent, bottles: 0, photo: null, note: null, declaredAt: null };
    entry.bottles += row.quantityDelta;
    if (row.movementType === "declared") Object.assign(entry, { photo: row.photo, note: row.note, declaredAt: row.createdAt });
    byKey.set(key, entry);
  }
  return [...byKey.values()].filter((r) => r.bottles > 0);
}

export interface GasParkRow extends GasStockRow {
  defective: number;
  /** Bouteilles consignées chez des clients (tous magasins : la consigne suit le client). */
  atCustomers: number;
  /** Bouteilles prêtées, pas encore rapportées (tous magasins aussi). */
  lent: number;
  /** Déséquilibre dû aux trocs dans cette boutique : vides reçues de ce modèle moins pleines vendues contre un autre. */
  trocNet: number;
  park: number;
}

/** Parc d'emballages par modèle : pleines + vides + défectueuses + consignées et prêtées chez les clients. */
export async function listGasPark(db: Database, storeId: number): Promise<GasParkRow[]> {
  const stock = await listGasStock(db, storeId);
  const defective = await listDefective(db, storeId);
  const held = await db
    .select({ productId: schema.gasDepositMovements.productId, bottles: sql<number>`SUM(${schema.gasDepositMovements.bottlesDelta})` })
    .from(schema.gasDepositMovements)
    .groupBy(schema.gasDepositMovements.productId);
  const heldByProduct = new Map(held.map((h) => [h.productId, Number(h.bottles)]));
  const lentByProduct = await getLentByProduct(db);
  // Les lignes d'un troc (et leurs reprises au remboursement) portent les deux modèles.
  const swaps = await db
    .select({ received: schema.gasEmptyMovements.productId, sold: schema.gasEmptyMovements.swapProductId, bottles: schema.gasEmptyMovements.quantityDelta })
    .from(schema.gasEmptyMovements)
    .where(and(eq(schema.gasEmptyMovements.storeId, storeId), isNotNull(schema.gasEmptyMovements.swapProductId)));
  const trocNet = (productId: number) =>
    swaps.reduce((n, s) => n + (s.received === productId ? s.bottles : 0) - (s.sold === productId ? s.bottles : 0), 0);
  return stock.map((row) => {
    const broken = defective.filter((d) => d.productId === row.productId).reduce((sum, d) => sum + d.bottles, 0);
    const atCustomers = heldByProduct.get(row.productId) ?? 0;
    const lent = lentByProduct.get(row.productId) ?? 0;
    return { ...row, defective: broken, atCustomers, lent, trocNet: trocNet(row.productId), park: row.full + row.empty + broken + atCustomers + lent };
  });
}

export interface GasCountValues {
  full: number;
  empty: number;
  defective: number;
}

export interface GasCountLine {
  productId: number;
  name: string;
  expected: GasCountValues;
  counted: GasCountValues;
  /** Bouteilles qui manquent au total (négatif = il y en a en trop). */
  missing: number;
  /** Consigne unitaire au moment du comptage. */
  depositAmount: number;
  /** Chez les clients à l'heure du comptage (absents des comptages d'avant le prêt de bouteilles). */
  atCustomers?: number;
  lent?: number;
}

export interface GasCountResult {
  id: number;
  createdAt: string;
  createdBy: number | null;
  note: string | null;
  lines: GasCountLine[];
  missing: number;
  /** Valeur des bouteilles manquantes, au prix de la consigne. */
  missingValue: number;
}

export interface SubmitGasCountInput {
  storeId: number;
  lines: ({ productId: number } & GasCountValues)[];
  note?: string;
  userId: number;
}

export async function submitGasCount(db: Database, input: SubmitGasCountInput, actingPermissions: PermissionSet): Promise<GasCountResult> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  const counted = new Map(input.lines.map((l) => [l.productId, l]));
  if (input.lines.some((l) => [l.full, l.empty, l.defective].some((n) => !Number.isInteger(n) || n < 0))) throw new Error(t("gas.errors.countedInvalid"));

  const result = await withTransaction(async () => {
    const park = await listGasPark(db, input.storeId);
    // Tout le parc se compte d'un coup : un modèle oublié passerait pour une disparition, ou la masquerait.
    if (park.length === 0 || counted.size !== park.length || park.some((r) => !counted.has(r.productId))) {
      throw new Error(t("gas.errors.countIncomplete"));
    }
    const lines: GasCountLine[] = park.map((r) => {
      const c = counted.get(r.productId)!;
      const expected = { full: r.full, empty: r.empty, defective: r.defective };
      return {
        productId: r.productId,
        name: `${r.brand || r.name} ${r.sizeKg} kg`,
        expected,
        counted: { full: c.full, empty: c.empty, defective: c.defective },
        missing: expected.full + expected.empty + expected.defective - (c.full + c.empty + c.defective),
        depositAmount: r.depositAmount,
        atCustomers: r.atCustomers,
        lent: r.lent,
      };
    });
    const missing = lines.reduce((sum, l) => sum + Math.max(0, l.missing), 0);
    const missingValue = roundMoney(lines.reduce((sum, l) => sum + Math.max(0, l.missing) * l.depositAmount, 0));
    const row = await db
      .insert(schema.gasCounts)
      .values({ storeId: input.storeId, lines: JSON.stringify(lines), missing, missingValue, note: input.note?.trim() || null, createdBy: input.userId })
      .returning()
      .get();
    return { id: row.id, createdAt: row.createdAt, createdBy: row.createdBy, note: row.note, lines, missing, missingValue };
  });
  await logAction(db, { userId: input.userId, action: "container_count", entity: "gas_count", entityId: result.id, metadata: { missing: result.missing, value: result.missingValue } });
  return result;
}

/** Comptages passés, du plus récent au plus ancien : aucun ne se modifie ni ne se supprime. */
export async function listGasCounts(db: Database, storeId: number, limit = 30): Promise<GasCountResult[]> {
  const rows = await db.select().from(schema.gasCounts).where(eq(schema.gasCounts.storeId, storeId)).orderBy(desc(schema.gasCounts.id)).limit(limit);
  return rows.map((row) => ({ ...row, lines: JSON.parse(row.lines) as GasCountLine[] }));
}

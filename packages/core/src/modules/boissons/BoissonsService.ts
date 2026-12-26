import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import { requireApproval, type ApprovalInput } from "../../services/ApprovalService";
import { logAction } from "../../services/AuditService";
import { registerPurchaseUnits } from "../../services/purchaseUnits";
import { registerPriceRule } from "../../services/saleExtensions";
import { getSettings } from "../../services/SettingsService";
import { getStockLevels } from "../../services/StockService";
import "./BoissonsPaymentKinds";
import { mixKeyOf, wholeCrates } from "./pricing";

// Module « Dépôt de boissons / buvette » : emballages consignés (bouteilles et casiers), stock de vides et soldes par
// client.
//
// - Les boissons PLEINES sont le stock normal de WariBox, tenu en bouteilles ; un casier vendu = N bouteilles.
// - Les vides en magasin et les consignes détenues par les clients ont chacun un grand livre : le solde se calcule
//   toujours par SUM, jamais stocké.
// - Les réglages (types d'emballage, fiches produits) sont du catalogue du Maître, inclus dans l'instantané. Les
//   grands livres ne sont pas répliqués : leurs écritures sont réservées au Maître.
// - Les fonctions `…InTx` n'ouvrent PAS de transaction (withTransaction n'est pas réentrante).

export const BOISSONS_MODULE_ID = "boissons";

export type Container = typeof schema.boissonContainers.$inferSelect;
export type BoissonProfile = typeof schema.boissonProfiles.$inferSelect;
export type ContainerKind = "bottle" | "crate";

function assertPositiveInt(quantity: number): void {
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error(t("boissons.errors.quantityPositive"));
}

async function requireContainer(db: Database, containerId: number): Promise<Container> {
  const container = await db.select().from(schema.boissonContainers).where(eq(schema.boissonContainers.id, containerId)).get();
  if (!container) throw new Error(t("boissons.errors.containerNotFound"));
  return container;
}

export async function listContainers(db: Database): Promise<Container[]> {
  const rows = await db.select().from(schema.boissonContainers);
  return rows.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

export async function listProfiles(db: Database): Promise<BoissonProfile[]> {
  return db.select().from(schema.boissonProfiles);
}

export interface ContainerInput {
  /** Présent = modification (le genre ne change plus). */
  id?: number;
  name: string;
  kind: ContainerKind;
  depositAmount: number;
  userId?: number;
}

export async function saveContainer(db: Database, input: ContainerInput, actingPermissions: PermissionSet): Promise<Container> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const name = input.name.trim();
  if (!name) throw new Error(t("boissons.errors.nameRequired"));
  if (input.kind !== "bottle" && input.kind !== "crate") throw new Error(t("boissons.errors.wrongKind"));
  if (!Number.isFinite(input.depositAmount) || input.depositAmount < 0) throw new Error(t("boissons.errors.depositInvalid"));
  const saved =
    input.id == null
      ? await db.insert(schema.boissonContainers).values({ name, kind: input.kind, depositAmount: input.depositAmount }).returning().get()
      : await db
          .update(schema.boissonContainers)
          .set({ name, depositAmount: input.depositAmount })
          .where(eq(schema.boissonContainers.id, input.id))
          .returning()
          .get();
  if (!saved) throw new Error(t("boissons.errors.containerNotFound"));
  await logAction(db, { userId: input.userId, action: "boisson_container", entity: "boisson_container", entityId: saved.id, metadata: { name, depositAmount: input.depositAmount } });
  return saved;
}

export async function removeContainer(db: Database, containerId: number, actingPermissions: PermissionSet, userId?: number) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await withTransaction(async () => {
    const used =
      (await db
        .select({ id: schema.boissonProfiles.id })
        .from(schema.boissonProfiles)
        .where(or(eq(schema.boissonProfiles.bottleContainerId, containerId), eq(schema.boissonProfiles.crateContainerId, containerId)))
        .get()) ||
      (await db.select({ id: schema.boissonEmptyMovements.id }).from(schema.boissonEmptyMovements).where(eq(schema.boissonEmptyMovements.containerId, containerId)).get()) ||
      (await db.select({ id: schema.boissonDepositMovements.id }).from(schema.boissonDepositMovements).where(eq(schema.boissonDepositMovements.containerId, containerId)).get());
    if (used) throw new Error(t("boissons.errors.containerInUse"));
    await db.delete(schema.boissonContainers).where(eq(schema.boissonContainers.id, containerId)).run();
  });
  await logAction(db, { userId, action: "boisson_container_removed", entity: "boisson_container", entityId: containerId });
}

export interface ProfileInput {
  productId: number;
  bottleContainerId: number | null;
  crateContainerId: number | null;
  /** 0 = pas de vente au casier. */
  bottlesPerCrate: number;
  /** Prix TTC du casier de boisson (consigne en plus), 0 = prix unitaire × contenance. */
  cratePrice: number;
  /** Prix TTC d'une bouteille servie fraîche, 0 = pas de prix frais (le prix du produit est le prix ambiant). */
  coldPrice?: number;
  userId?: number;
  approval?: ApprovalInput;
}

async function unitPriceOf(db: Database, productId: number): Promise<number> {
  const product = await db.select().from(schema.products).where(eq(schema.products.id, productId)).get();
  if (!product) throw new Error(t("boissons.errors.productNotFound"));
  const variants = await db.select().from(schema.productVariants).where(eq(schema.productVariants.productId, productId));
  return variants.sort((a, b) => a.id - b.id)[0]?.priceOverride ?? product.salePrice;
}

export async function saveProfile(db: Database, input: ProfileInput, actingPermissions: PermissionSet): Promise<BoissonProfile> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const capacity = input.bottlesPerCrate;
  if (!Number.isInteger(capacity) || capacity < 0 || capacity === 1) throw new Error(t("boissons.errors.capacityInvalid"));
  if (!Number.isFinite(input.cratePrice) || input.cratePrice < 0) throw new Error(t("boissons.errors.priceInvalid"));
  if (capacity === 0 && (input.crateContainerId != null || input.cratePrice > 0)) throw new Error(t("boissons.errors.capacityRequired"));
  if (input.bottleContainerId != null && (await requireContainer(db, input.bottleContainerId)).kind !== "bottle") {
    throw new Error(t("boissons.errors.wrongKind"));
  }
  if (input.crateContainerId != null && (await requireContainer(db, input.crateContainerId)).kind !== "crate") {
    throw new Error(t("boissons.errors.wrongKind"));
  }
  const unitPrice = await unitPriceOf(db, input.productId);
  const coldPrice = input.coldPrice ?? 0;
  if (!Number.isFinite(coldPrice) || coldPrice < 0) throw new Error(t("boissons.errors.priceInvalid"));
  if (coldPrice > 0 && coldPrice < unitPrice) throw new Error(t("boissons.errors.coldBelowUnit"));
  const previous = await db.select().from(schema.boissonProfiles).where(eq(schema.boissonProfiles.productId, input.productId)).get();
  if (coldPrice !== (previous?.coldPrice ?? 0)) requirePermission(actingPermissions, "edit_product_prices");
  // Vendre le casier sous le prix des bouteilles est une décision de prix (comme un conditionnement de quincaillerie).
  const reduction = input.cratePrice > 0 ? roundMoney(unitPrice * capacity - input.cratePrice) : 0;
  let approvedBy: number | null = null;
  if (reduction > 0.01) {
    requirePermission(actingPermissions, "edit_product_prices");
    // Approbation hors transaction (un PIN faux doit laisser son compteur d'essais).
    approvedBy = await requireApproval(db, { kind: "price", amount: reduction, userId: input.userId, actingPermissions, approval: input.approval });
  }
  const values = {
    productId: input.productId,
    bottleContainerId: input.bottleContainerId,
    crateContainerId: input.crateContainerId,
    bottlesPerCrate: capacity,
    cratePrice: input.cratePrice,
    coldPrice,
  };
  const saved = await db
    .insert(schema.boissonProfiles)
    .values(values)
    .onConflictDoUpdate({ target: schema.boissonProfiles.productId, set: values })
    .returning()
    .get();
  await logAction(db, {
    userId: input.userId,
    action: "boisson_profile",
    entity: "product",
    entityId: input.productId,
    metadata: { ...values, ...(approvedBy != null ? { approvedBy } : {}) },
  });
  return saved;
}

/** Retirer la fiche ne touche ni aux vides ni aux consignes (ils sont tenus par type d'emballage). */
export async function removeProfile(db: Database, productId: number, actingPermissions: PermissionSet, userId?: number) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  await db.delete(schema.boissonProfiles).where(eq(schema.boissonProfiles.productId, productId)).run();
  await logAction(db, { userId, action: "boisson_profile_removed", entity: "product", entityId: productId });
}

/** Les variantes vendables au casier, seulement quand l'activité est « boissons ». */
async function crateVariants(db: Database): Promise<Array<{ variantId: number; profile: BoissonProfile }>> {
  if ((await getSettings(db)).sectorType !== BOISSONS_MODULE_ID) return [];
  const rows = await db
    .select({ variantId: schema.productVariants.id, profile: schema.boissonProfiles })
    .from(schema.boissonProfiles)
    .innerJoin(schema.productVariants, eq(schema.productVariants.productId, schema.boissonProfiles.productId));
  return rows.filter((r) => r.profile.bottlesPerCrate > 0);
}

// Sans cette règle, un casier vendu sous le prix des bouteilles exigerait un responsable à chaque vente. Des fiches
// laissées par une activité précédente n'autorisent rien.
registerPriceRule(BOISSONS_MODULE_ID, async (db, lines) => {
  const crates = new Map((await crateVariants(db)).map((c) => [c.variantId, c.profile]));
  // Casier panaché : les lignes marquées (conditionnement de la contenance, quantité partielle) comptent ensemble par
  // type de casier ; le prix casier n'est autorisé que si elles font des casiers entiers.
  const mixedKey = (line: (typeof lines)[number]) => {
    const profile = crates.get(line.variantId);
    if (!profile || line.pack?.factor !== profile.bottlesPerCrate || wholeCrates(line.quantity, profile.bottlesPerCrate)) return null;
    return mixKeyOf(profile);
  };
  const mixed = new Map<string, number>();
  for (const line of lines) {
    const key = mixedKey(line);
    if (key) mixed.set(key, (mixed.get(key) ?? 0) + line.quantity);
  }
  return lines.map((line) => {
    const profile = crates.get(line.variantId);
    if (!profile || profile.cratePrice <= 0) return null;
    const key = mixedKey(line);
    const whole = key ? wholeCrates(mixed.get(key)!, profile.bottlesPerCrate) : wholeCrates(line.quantity, profile.bottlesPerCrate);
    return whole ? profile.cratePrice / profile.bottlesPerCrate : null;
  });
});

// La page Achats peut saisir des casiers, convertis en bouteilles avant l'achat.
registerPurchaseUnits(BOISSONS_MODULE_ID, async (db) =>
  (await crateVariants(db)).map((c) => ({ id: c.profile.id, variantId: c.variantId, name: t("boissons.crate"), factor: c.profile.bottlesPerCrate })),
);

export async function getEmptyContainerBalance(db: Database, containerId: number, storeId: number): Promise<number> {
  const row = await db
    .select({ total: sql<number>`COALESCE(SUM(${schema.boissonEmptyMovements.quantityDelta}), 0)` })
    .from(schema.boissonEmptyMovements)
    .where(and(eq(schema.boissonEmptyMovements.containerId, containerId), eq(schema.boissonEmptyMovements.storeId, storeId)))
    .get();
  return Number(row?.total ?? 0);
}

export interface ContainerMovementInput {
  containerId: number;
  storeId: number;
  /** Positif = des vides entrent en magasin, négatif = ils en sortent. */
  delta: number;
  movementType: "exchange" | "exchange_return" | "customer_return" | "supplier_return" | "adjustment";
  referenceType?: string;
  referenceId?: number;
  note?: string;
  userId?: number;
}

/** Écrit un mouvement de vides SANS transaction ni contrôle de droit (depuis une opération déjà gardée). */
export async function recordContainerMovementInTx(db: Database, input: ContainerMovementInput): Promise<void> {
  if (!Number.isInteger(input.delta) || input.delta === 0) throw new Error(t("boissons.errors.quantityPositive"));
  const container = await requireContainer(db, input.containerId);
  if (input.delta < 0) {
    const balance = await getEmptyContainerBalance(db, input.containerId, input.storeId);
    if (balance + input.delta < 0) {
      throw new Error(t("boissons.errors.notEnoughEmpties", { name: container.name, available: balance }));
    }
  }
  await db
    .insert(schema.boissonEmptyMovements)
    .values({
      containerId: input.containerId,
      storeId: input.storeId,
      quantityDelta: input.delta,
      movementType: input.movementType,
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      note: input.note ?? null,
      createdBy: input.userId ?? null,
    })
    .run();
}

export async function getContainerHolding(db: Database, customerId: number, containerId: number): Promise<{ quantity: number; deposit: number }> {
  const row = await db
    .select({
      quantity: sql<number>`COALESCE(SUM(${schema.boissonDepositMovements.quantityDelta}), 0)`,
      deposit: sql<number>`COALESCE(SUM(${schema.boissonDepositMovements.amountDelta}), 0)`,
    })
    .from(schema.boissonDepositMovements)
    .where(and(eq(schema.boissonDepositMovements.customerId, customerId), eq(schema.boissonDepositMovements.containerId, containerId)))
    .get();
  return { quantity: Number(row?.quantity ?? 0), deposit: Number(row?.deposit ?? 0) };
}

export interface ContainerReturnInput {
  customerId: number;
  containerId: number;
  storeId: number;
  quantity: number;
  userId: number;
}

/** Le client rend des emballages : sa consigne diminue au prorata (sortie en espèces), les vides rentrent. */
export async function recordContainerReturnInTx(db: Database, input: ContainerReturnInput): Promise<{ refundAmount: number }> {
  assertPositiveInt(input.quantity);
  const held = await getContainerHolding(db, input.customerId, input.containerId);
  if (input.quantity > held.quantity) throw new Error(t("boissons.errors.returnExceedsHeld", { held: held.quantity }));
  // Consigne moyenne réellement versée par ce client (le montant de la consigne a pu changer).
  const refundAmount = roundMoney((held.deposit / held.quantity) * input.quantity);
  const movement = await db
    .insert(schema.boissonDepositMovements)
    .values({
      customerId: input.customerId,
      containerId: input.containerId,
      quantityDelta: -input.quantity,
      amountDelta: -refundAmount,
      movementType: "deposit_return",
      createdBy: input.userId,
    })
    .returning()
    .get();
  if (refundAmount > 0) {
    await db.insert(schema.payments).values({
      referenceType: "boisson_deposit_refund",
      referenceId: movement.id,
      method: "cash",
      amount: refundAmount,
      receivedBy: input.userId,
      storeId: input.storeId,
    });
  }
  await recordContainerMovementInTx(db, { containerId: input.containerId, storeId: input.storeId, delta: input.quantity, movementType: "customer_return", userId: input.userId });
  return { refundAmount };
}

export async function recordContainerReturn(db: Database, input: ContainerReturnInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  // Relu et écrit dans la même transaction : deux retours ne peuvent pas dépasser la consigne.
  const result = await withTransaction(() => recordContainerReturnInTx(db, input));
  await logAction(db, { userId: input.userId, action: "boisson_customer_return", entity: "customer", entityId: input.customerId, metadata: { ...input, ...result } });
  return result;
}

export async function adjustEmptyContainers(
  db: Database,
  input: { containerId: number; storeId: number; delta: number; reason: string; userId?: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  if (!input.reason.trim()) throw new Error(t("boissons.errors.reasonRequired"));
  await withTransaction(() => recordContainerMovementInTx(db, { ...input, movementType: "adjustment", note: input.reason.trim() }));
  await logAction(db, { userId: input.userId, action: "boisson_adjust_empties", entity: "boisson_container", entityId: input.containerId, metadata: { delta: input.delta, reason: input.reason } });
}

/** Des vides repartent chez le fournisseur hors d'un achat. Avec un fournisseur, sa consigne est récupérée. */
export async function returnContainersToSupplier(
  db: Database,
  input: { containerId: number; storeId: number; quantity: number; supplierId?: number; method?: SupplierDepositMethod; userId?: number },
  actingPermissions: PermissionSet,
): Promise<{ refundAmount: number }> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  assertPositiveInt(input.quantity);
  const refundAmount = await withTransaction(async () => {
    await recordContainerMovementInTx(db, { containerId: input.containerId, storeId: input.storeId, delta: -input.quantity, movementType: "supplier_return", userId: input.userId });
    if (input.supplierId == null || input.userId == null) return 0;
    return recoverSupplierDepositInTx(db, {
      supplierId: input.supplierId,
      containerId: input.containerId,
      storeId: input.storeId,
      quantity: input.quantity,
      method: input.method ?? "cash",
      userId: input.userId,
    });
  });
  await logAction(db, { userId: input.userId, action: "boisson_return_empties_to_supplier", entity: "boisson_container", entityId: input.containerId, metadata: { quantity: input.quantity, supplierId: input.supplierId, refundAmount } });
  return { refundAmount };
}

/** Vides en magasin par type d'emballage, dans une boutique. */
export async function listEmptyStock(db: Database, storeId: number): Promise<Array<Container & { empty: number }>> {
  const [containers, sums] = await Promise.all([
    listContainers(db),
    db
      .select({ containerId: schema.boissonEmptyMovements.containerId, total: sql<number>`SUM(${schema.boissonEmptyMovements.quantityDelta})` })
      .from(schema.boissonEmptyMovements)
      .where(eq(schema.boissonEmptyMovements.storeId, storeId))
      .groupBy(schema.boissonEmptyMovements.containerId),
  ]);
  const byContainer = new Map(sums.map((s) => [s.containerId, Number(s.total)]));
  return containers.map((c) => ({ ...c, empty: byContainer.get(c.id) ?? 0 }));
}

export interface BoissonRow {
  productId: number;
  name: string;
  variantId: number;
  unitPrice: number;
  /** Bouteilles en boutique, tous emplacements / sur la surface de vente. */
  stock: number;
  surface: number;
  profile: BoissonProfile;
  bottle: Container | null;
  crate: Container | null;
}

/** Les boissons qui ont une fiche, avec leur stock en bouteilles (variante de base). */
export async function listBoissons(db: Database, storeId: number): Promise<BoissonRow[]> {
  const profiles = await listProfiles(db);
  if (profiles.length === 0) return [];
  const ids = profiles.map((p) => p.productId);
  const [products, variants, containers, levels, locations] = await Promise.all([
    db.select().from(schema.products).where(inArray(schema.products.id, ids)),
    db.select().from(schema.productVariants).where(inArray(schema.productVariants.productId, ids)),
    listContainers(db),
    getStockLevels(db, storeId),
    db.select({ id: schema.stockLocations.id, type: schema.stockLocations.type }).from(schema.stockLocations).where(eq(schema.stockLocations.storeId, storeId)),
  ]);
  // Le type d'une boutique supplémentaire est suffixé (« surface_vente#2 »).
  const surfaceIds = new Set(locations.filter((l) => l.type.split("#")[0] === "surface_vente").map((l) => l.id));
  const containerById = new Map(containers.map((c) => [c.id, c]));
  const rows: BoissonRow[] = [];
  for (const profile of profiles) {
    const product = products.find((p) => p.id === profile.productId);
    const variant = variants.filter((v) => v.productId === profile.productId).sort((a, b) => a.id - b.id)[0];
    if (!product || !variant) continue;
    const mine = levels.filter((l) => l.variantId === variant.id);
    rows.push({
      productId: product.id,
      name: product.name,
      variantId: variant.id,
      unitPrice: variant.priceOverride ?? product.salePrice,
      stock: mine.reduce((n, l) => n + l.quantity, 0),
      surface: mine.filter((l) => surfaceIds.has(l.locationId)).reduce((n, l) => n + l.quantity, 0),
      profile,
      bottle: containerById.get(profile.bottleContainerId ?? -1) ?? null,
      crate: containerById.get(profile.crateContainerId ?? -1) ?? null,
    });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

export interface BoissonHoldingRow {
  customerId: number;
  customerName: string;
  containerId: number;
  containerName: string;
  quantity: number;
  deposit: number;
}

/** Qui détient quoi : une ligne par client et type d'emballage encore consigné. */
export async function listBoissonHoldings(db: Database): Promise<BoissonHoldingRow[]> {
  const rows = await db
    .select({
      customerId: schema.boissonDepositMovements.customerId,
      containerId: schema.boissonDepositMovements.containerId,
      quantity: sql<number>`SUM(${schema.boissonDepositMovements.quantityDelta})`,
      deposit: sql<number>`SUM(${schema.boissonDepositMovements.amountDelta})`,
    })
    .from(schema.boissonDepositMovements)
    .groupBy(schema.boissonDepositMovements.customerId, schema.boissonDepositMovements.containerId);
  const held = rows.filter((r) => Number(r.quantity) > 0);
  if (held.length === 0) return [];
  const [customers, containers] = await Promise.all([
    db.select({ id: schema.customers.id, fullName: schema.customers.fullName }).from(schema.customers),
    listContainers(db),
  ]);
  const customerName = new Map(customers.map((c) => [c.id, c.fullName]));
  const containerName = new Map(containers.map((c) => [c.id, c.name]));
  return held
    .map((r) => ({
      customerId: r.customerId,
      customerName: customerName.get(r.customerId) ?? "",
      containerId: r.containerId,
      containerName: containerName.get(r.containerId) ?? "",
      quantity: Number(r.quantity),
      deposit: Number(r.deposit),
    }))
    .sort((a, b) => a.customerName.localeCompare(b.customerName) || a.containerName.localeCompare(b.containerName));
}

// ------------------------------------------------------------------------------------ Consignes versées aux fournisseurs

export type SupplierDepositMethod = "cash" | "card" | "mobile_money";

export async function getSupplierContainerHolding(db: Database, supplierId: number, containerId: number): Promise<{ quantity: number; deposit: number }> {
  const table = schema.boissonSupplierDeposits;
  const row = await db
    .select({ quantity: sql<number>`COALESCE(SUM(${table.quantityDelta}), 0)`, deposit: sql<number>`COALESCE(SUM(${table.amountDelta}), 0)` })
    .from(table)
    .where(and(eq(table.supplierId, supplierId), eq(table.containerId, containerId)))
    .get();
  return { quantity: Number(row?.quantity ?? 0), deposit: Number(row?.deposit ?? 0) };
}

interface SupplierDepositInput {
  supplierId: number;
  containerId: number;
  storeId: number;
  quantity: number;
  method: SupplierDepositMethod;
  userId: number;
  referenceType?: string;
  referenceId?: number;
}

async function writeSupplierDepositInTx(db: Database, input: SupplierDepositInput, direction: 1 | -1, amount: number): Promise<void> {
  if (!["cash", "card", "mobile_money"].includes(input.method)) throw new Error(t("boissons.errors.depositMethod"));
  const movement = await db
    .insert(schema.boissonSupplierDeposits)
    .values({
      supplierId: input.supplierId,
      containerId: input.containerId,
      quantityDelta: direction * input.quantity,
      amountDelta: direction * amount,
      movementType: direction > 0 ? "deposit_paid" : "deposit_recovered",
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      createdBy: input.userId,
    })
    .returning()
    .get();
  if (amount > 0) {
    await db.insert(schema.payments).values({
      referenceType: direction > 0 ? "boisson_supplier_deposit" : "boisson_supplier_deposit_refund",
      referenceId: movement.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: input.storeId,
    });
  }
}

/** Consigne payée au fournisseur pour des emballages reçus pleins. SANS transaction (depuis l'achat). */
export async function paySupplierDepositInTx(db: Database, input: SupplierDepositInput & { unitDeposit?: number }): Promise<void> {
  assertPositiveInt(input.quantity);
  const unit = input.unitDeposit ?? (await requireContainer(db, input.containerId)).depositAmount;
  if (!Number.isFinite(unit) || unit < 0) throw new Error(t("boissons.errors.depositInvalid"));
  await writeSupplierDepositInTx(db, input, 1, roundMoney(unit * input.quantity));
}

/**
 * Des vides repartent chez ce fournisseur : on récupère la consigne moyenne versée, au plus pour ce qu'il nous en doit.
 * SANS transaction. Renvoie le montant récupéré.
 */
export async function recoverSupplierDepositInTx(db: Database, input: SupplierDepositInput): Promise<number> {
  const held = await getSupplierContainerHolding(db, input.supplierId, input.containerId);
  const count = Math.min(input.quantity, held.quantity);
  if (count <= 0) return 0;
  const amount = roundMoney((held.deposit / held.quantity) * count);
  await writeSupplierDepositInTx(db, { ...input, quantity: count }, -1, amount);
  return amount;
}

export interface BoissonSupplierHoldingRow {
  supplierId: number;
  supplierName: string;
  containerId: number;
  containerName: string;
  quantity: number;
  deposit: number;
}

/** Ce que chaque fournisseur nous doit : une ligne par fournisseur et type d'emballage encore consigné. */
export async function listBoissonSupplierHoldings(db: Database): Promise<BoissonSupplierHoldingRow[]> {
  const table = schema.boissonSupplierDeposits;
  const rows = await db
    .select({ supplierId: table.supplierId, containerId: table.containerId, quantity: sql<number>`SUM(${table.quantityDelta})`, deposit: sql<number>`SUM(${table.amountDelta})` })
    .from(table)
    .groupBy(table.supplierId, table.containerId);
  const held = rows.filter((r) => Number(r.quantity) > 0);
  if (held.length === 0) return [];
  const [suppliers, containers] = await Promise.all([db.select({ id: schema.suppliers.id, name: schema.suppliers.name }).from(schema.suppliers), listContainers(db)]);
  const supplierName = new Map(suppliers.map((s) => [s.id, s.name]));
  const containerName = new Map(containers.map((c) => [c.id, c.name]));
  return held
    .map((r) => ({
      supplierId: r.supplierId,
      supplierName: supplierName.get(r.supplierId) ?? "",
      containerId: r.containerId,
      containerName: containerName.get(r.containerId) ?? "",
      quantity: Number(r.quantity),
      deposit: Number(r.deposit),
    }))
    .sort((a, b) => a.supplierName.localeCompare(b.supplierName) || a.containerName.localeCompare(b.containerName));
}

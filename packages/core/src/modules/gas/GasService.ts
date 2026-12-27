import type { Database } from "@gestion-boutique/database";
import { recordPaymentChannel, type MobileChannel } from "../../services/paymentChannels";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { roundMoney } from "../../domain/money";
import { requirePermission, type PermissionSet } from "../../domain/permissions";
import { assertMasterOnly } from "../../domain/relayGuard";
import "./GasPaymentKinds";
import { logAction } from "../../services/AuditService";
import { getStockLevels } from "../../services/StockService";

// Module « Dépôt de gaz » — lot 2 : bouteilles vides et consignes.
//
// - Les bouteilles PLEINES sont le stock normal de WariBox (produit + variantes) : rien n'est dupliqué.
// - Les bouteilles VIDES en magasin et les consignes détenues par les clients ont chacune un grand livre
//   (gas_empty_movements, gas_deposit_movements) : le solde se calcule toujours par SUM, jamais stocké.
// - Ces écritures ne sont pas répliquées vers un appareil relié : réservées au Maître (assertMasterOnly).
// - Les fonctions `…InTx` n'ouvrent PAS de transaction : elles sont faites pour être appelées depuis une
//   opération plus large (la vente, au lot 3). withTransaction n'est pas réentrante.

export interface GasProfileInput {
  productId: number;
  brand: string;
  sizeKg: number;
  depositAmount: number;
  /** Troc : supplément par bouteille quand le client rend une vide de ce modèle. Absent = inchangé. */
  trocSurcharge?: number;
  /** Troc : les vides de ce modèle ne sont pas reprises. Absent = inchangé. */
  trocRefused?: boolean;
  /** Couleur de la marque (« #rrggbb ») sur les tuiles de vente. Absent = inchangée, "" = automatique. */
  color?: string;
  /** Prix de gros (0 = aucun) et nombre de bouteilles à partir duquel il vaut (0 = clients professionnels seuls). Absent = inchangé. */
  wholesalePrice?: number;
  wholesaleMinQty?: number;
  /** Prix officiel (réglementé) : au-dessus, la vente le signale. 0 = aucun. Absent = inchangé. */
  officialPrice?: number;
  userId?: number;
}

export async function upsertGasProfile(db: Database, input: GasProfileInput, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  if (!Number.isFinite(input.sizeKg) || input.sizeKg <= 0) throw new Error(t("gas.errors.sizeInvalid"));
  if (!Number.isFinite(input.depositAmount) || input.depositAmount < 0) throw new Error(t("gas.errors.depositInvalid"));
  if (input.trocSurcharge !== undefined && (!Number.isFinite(input.trocSurcharge) || input.trocSurcharge < 0)) throw new Error(t("gas.errors.surchargeInvalid"));
  if (input.color && !/^#[0-9a-f]{6}$/i.test(input.color)) throw new Error(t("gas.errors.colorInvalid"));
  const product = await db.select().from(schema.products).where(eq(schema.products.id, input.productId)).get();
  if (!product) throw new Error(t("gas.errors.productNotFound"));

  const current = await db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, input.productId)).get();
  const wholesalePrice = input.wholesalePrice === undefined ? undefined : roundMoney(input.wholesalePrice);
  if (wholesalePrice !== undefined && (!Number.isFinite(wholesalePrice) || wholesalePrice < 0)) throw new Error(t("gas.errors.priceInvalid"));
  if (input.wholesaleMinQty !== undefined && (!Number.isInteger(input.wholesaleMinQty) || input.wholesaleMinQty < 0)) throw new Error(t("gas.errors.quantityPositive"));
  const officialPrice = input.officialPrice === undefined ? undefined : roundMoney(input.officialPrice);
  if (officialPrice !== undefined && (!Number.isFinite(officialPrice) || officialPrice < 0)) throw new Error(t("gas.errors.priceInvalid"));
  // Un prix de gros baisse des prix : mêmes droits que sur le catalogue, seulement quand il change.
  const pricingChanged =
    (wholesalePrice !== undefined && wholesalePrice !== (current?.wholesalePrice ?? 0)) ||
    (input.wholesaleMinQty !== undefined && input.wholesaleMinQty !== (current?.wholesaleMinQty ?? 0));
  if (pricingChanged) requirePermission(actingPermissions, "edit_product_prices");
  const values = {
    productId: input.productId,
    brand: input.brand.trim(),
    sizeKg: input.sizeKg,
    depositAmount: input.depositAmount,
    ...(input.trocSurcharge === undefined ? {} : { trocSurcharge: roundMoney(input.trocSurcharge) }),
    ...(input.trocRefused === undefined ? {} : { trocRefused: input.trocRefused }),
    ...(input.color === undefined ? {} : { color: input.color.toLowerCase() || null }),
    ...(wholesalePrice === undefined ? {} : { wholesalePrice }),
    ...(officialPrice === undefined ? {} : { officialPrice }),
    ...(input.wholesaleMinQty === undefined ? {} : { wholesaleMinQty: input.wholesaleMinQty }),
  };
  const profile = await db
    .insert(schema.gasProfiles)
    .values(values)
    .onConflictDoUpdate({ target: schema.gasProfiles.productId, set: values })
    .returning()
    .get();
  await logAction(db, { userId: input.userId, action: "upsert_gas_profile", entity: "gas_profile", entityId: profile.id, metadata: values });
  return profile;
}

export async function removeGasProfile(db: Database, productId: number, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const hasHistory =
    (await db.select({ id: schema.gasEmptyMovements.id }).from(schema.gasEmptyMovements).where(or(eq(schema.gasEmptyMovements.productId, productId), eq(schema.gasEmptyMovements.swapProductId, productId))).get()) ||
    (await db.select({ id: schema.gasDepositMovements.id }).from(schema.gasDepositMovements).where(eq(schema.gasDepositMovements.productId, productId)).get()) ||
    (await db.select({ id: schema.gasDefectiveMovements.id }).from(schema.gasDefectiveMovements).where(eq(schema.gasDefectiveMovements.productId, productId)).get()) ||
    (await db.select({ id: schema.gasLoanMovements.id }).from(schema.gasLoanMovements).where(eq(schema.gasLoanMovements.productId, productId)).get());
  if (hasHistory) throw new Error(t("gas.errors.profileHasHistory"));
  await db.delete(schema.gasCustomerPrices).where(eq(schema.gasCustomerPrices.productId, productId)).run();
  await db.delete(schema.gasProfiles).where(eq(schema.gasProfiles.productId, productId)).run();
}

export async function getEmptyBalance(db: Database, productId: number, storeId: number): Promise<number> {
  const row = await db
    .select({ total: sql<number>`COALESCE(SUM(${schema.gasEmptyMovements.quantityDelta}), 0)` })
    .from(schema.gasEmptyMovements)
    .where(and(eq(schema.gasEmptyMovements.productId, productId), eq(schema.gasEmptyMovements.storeId, storeId)))
    .get();
  return Number(row?.total ?? 0);
}

export interface GasStockRow {
  productId: number;
  name: string;
  brand: string;
  sizeKg: number;
  depositAmount: number;
  trocSurcharge: number;
  trocRefused: boolean;
  /** Variante vendue au comptoir (la variante de base) et son prix de vente TTC. */
  variantId: number | null;
  salePrice: number;
  /** Pleines de la boutique, tous emplacements (réserve comprise). */
  full: number;
  /** Dont sur la surface de vente : ce qu'une vente peut réellement prendre. */
  surface: number;
  empty: number;
  lowStockThreshold: number;
  wholesalePrice: number;
  wholesaleMinQty: number;
  officialPrice: number;
  /** Couleur choisie pour la marque ; null = automatique. */
  color: string | null;
  /** Photo du produit (vignette), si elle existe. */
  imageDataUrl: string | null;
}

/** Bouteilles pleines (stock WariBox) et vides (grand livre gaz) de chaque produit gaz d'une boutique. */
export async function listGasStock(db: Database, storeId: number): Promise<GasStockRow[]> {
  const profiles = await db.select().from(schema.gasProfiles);
  if (profiles.length === 0) return [];
  const productIds = profiles.map((p) => p.productId);
  const [products, variants, levels, empties, locations] = await Promise.all([
    db.select().from(schema.products).where(inArray(schema.products.id, productIds)),
    db.select().from(schema.productVariants).where(inArray(schema.productVariants.productId, productIds)),
    getStockLevels(db, storeId),
    db
      .select({ productId: schema.gasEmptyMovements.productId, total: sql<number>`SUM(${schema.gasEmptyMovements.quantityDelta})` })
      .from(schema.gasEmptyMovements)
      .where(eq(schema.gasEmptyMovements.storeId, storeId))
      .groupBy(schema.gasEmptyMovements.productId),
    db.select({ id: schema.stockLocations.id, type: schema.stockLocations.type }).from(schema.stockLocations).where(eq(schema.stockLocations.storeId, storeId)),
  ]);
  // Le type d'une boutique supplémentaire est suffixé (« surface_vente#2 »).
  const surfaceIds = new Set(locations.filter((l) => l.type.split("#")[0] === "surface_vente").map((l) => l.id));
  const productOfVariant = new Map(variants.map((v) => [v.id, v.productId]));
  const fullByProduct = new Map<number, number>();
  const surfaceByProduct = new Map<number, number>();
  for (const level of levels) {
    const productId = productOfVariant.get(level.variantId);
    if (productId === undefined) continue;
    fullByProduct.set(productId, (fullByProduct.get(productId) ?? 0) + level.quantity);
    if (surfaceIds.has(level.locationId)) surfaceByProduct.set(productId, (surfaceByProduct.get(productId) ?? 0) + level.quantity);
  }
  const emptyByProduct = new Map(empties.map((e) => [e.productId, Number(e.total)]));
  const productById = new Map(products.map((p) => [p.id, p]));

  return profiles
    .map((profile) => {
      const product = productById.get(profile.productId);
      return {
        productId: profile.productId,
        name: product?.name ?? "",
        brand: profile.brand,
        sizeKg: profile.sizeKg,
        depositAmount: profile.depositAmount,
        trocSurcharge: profile.trocSurcharge,
        trocRefused: profile.trocRefused,
        wholesalePrice: profile.wholesalePrice,
        wholesaleMinQty: profile.wholesaleMinQty,
        officialPrice: profile.officialPrice,
        color: profile.color,
        imageDataUrl: product?.imageDataUrl ?? null,
        variantId: variants.filter((v) => v.productId === profile.productId).sort((a, b) => a.id - b.id)[0]?.id ?? null,
        salePrice: variants.filter((v) => v.productId === profile.productId).sort((a, b) => a.id - b.id)[0]?.priceOverride ?? product?.salePrice ?? 0,
        full: fullByProduct.get(profile.productId) ?? 0,
        surface: surfaceByProduct.get(profile.productId) ?? 0,
        empty: emptyByProduct.get(profile.productId) ?? 0,
        lowStockThreshold: product?.lowStockThreshold ?? 0,
      };
    })
    .sort((a, b) => a.brand.localeCompare(b.brand) || a.sizeKg - b.sizeKg);
}

async function requireGasProfile(db: Database, productId: number) {
  const profile = await db.select().from(schema.gasProfiles).where(eq(schema.gasProfiles.productId, productId)).get();
  if (!profile) throw new Error(t("gas.errors.notGasProduct"));
  return profile;
}

function assertPositiveInt(quantity: number): void {
  if (!Number.isInteger(quantity) || quantity <= 0) throw new Error(t("gas.errors.quantityPositive"));
}

export interface EmptyMovementInput {
  productId: number;
  storeId: number;
  /** Positif = des vides entrent en magasin, négatif = ils en sortent. */
  delta: number;
  movementType: "exchange" | "troc" | "exchange_return" | "customer_return" | "loan_return" | "supplier_return" | "adjustment" | "defective" | "defective_return" | "transfer_out" | "transfer_in";
  swapProductId?: number;
  swapFee?: number;
  referenceType?: string;
  referenceId?: number;
  note?: string;
  userId?: number;
}

/** Écrit un mouvement de vides SANS transaction ni contrôle de droit (à appeler depuis une opération déjà gardée). */
export async function recordEmptyMovementInTx(db: Database, input: EmptyMovementInput): Promise<void> {
  if (!Number.isInteger(input.delta) || input.delta === 0) throw new Error(t("gas.errors.quantityPositive"));
  if (input.delta < 0) {
    const balance = await getEmptyBalance(db, input.productId, input.storeId);
    if (balance + input.delta < 0) throw new Error(t("gas.errors.notEnoughEmpties", { available: balance }));
  }
  await db
    .insert(schema.gasEmptyMovements)
    .values({
      productId: input.productId,
      storeId: input.storeId,
      quantityDelta: input.delta,
      movementType: input.movementType,
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      note: input.note ?? null,
      swapProductId: input.swapProductId ?? null,
      swapFee: input.swapFee ?? 0,
      createdBy: input.userId ?? null,
    })
    .run();
}

export async function getCustomerHolding(db: Database, customerId: number, productId: number): Promise<{ bottles: number; deposit: number }> {
  const row = await db
    .select({
      bottles: sql<number>`COALESCE(SUM(${schema.gasDepositMovements.bottlesDelta}), 0)`,
      deposit: sql<number>`COALESCE(SUM(${schema.gasDepositMovements.amountDelta}), 0)`,
    })
    .from(schema.gasDepositMovements)
    .where(and(eq(schema.gasDepositMovements.customerId, customerId), eq(schema.gasDepositMovements.productId, productId)))
    .get();
  return { bottles: Number(row?.bottles ?? 0), deposit: Number(row?.deposit ?? 0) };
}

export interface DepositIssuedInput {
  customerId: number;
  productId: number;
  quantity: number;
  referenceType?: string;
  referenceId?: number;
  userId?: number;
  /** Encaissement de la consigne au tiroir (méthode de paiement du client, jamais « crédit »). */
  collect?: { method: string; userId: number; storeId: number; mobile?: MobileChannel };
}

/** Vente « avec consigne » : le client repart avec la bouteille, la consigne est due pour chacune. */
export async function recordDepositIssuedInTx(db: Database, input: DepositIssuedInput): Promise<{ depositAmount: number }> {
  assertPositiveInt(input.quantity);
  const profile = await requireGasProfile(db, input.productId);
  const amount = profile.depositAmount * input.quantity;
  const movement = await db
    .insert(schema.gasDepositMovements)
    .values({
      customerId: input.customerId,
      productId: input.productId,
      bottlesDelta: input.quantity,
      amountDelta: amount,
      movementType: "deposit_sale",
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      createdBy: input.userId ?? null,
    })
    .returning()
    .get();
  // La consigne n'est PAS du chiffre d'affaires : elle a sa propre ligne de paiement (voir CashSessionService).
  if (input.collect && amount > 0) {
    const paid = await db.insert(schema.payments).values({
      referenceType: "gas_deposit",
      referenceId: movement.id,
      method: input.collect.method,
      amount,
      receivedBy: input.collect.userId,
      storeId: input.collect.storeId,
    }).returning({ id: schema.payments.id }).get();
    // La consigne d'une vente suit le compte de la vente ; les autres encaissements le disent eux-mêmes.
    if (input.referenceType !== "sale") {
      await recordPaymentChannel(db, input.collect.method, { source: "payment", sourceId: paid.id, channel: input.collect.mobile, userId: input.collect.userId });
    }
  }
  return { depositAmount: amount };
}

export interface ReturnBottlesInput {
  customerId: number;
  productId: number;
  storeId: number;
  quantity: number;
  userId: number;
}

/**
 * Le client rend des bouteilles vides : sa consigne diminue au prorata, les vides rentrent en magasin.
 * Renvoie la consigne remboursée, sortie du tiroir en espèces.
 */
export async function recordCustomerReturnInTx(db: Database, input: ReturnBottlesInput): Promise<{ refundAmount: number }> {
  assertPositiveInt(input.quantity);
  await requireGasProfile(db, input.productId);
  const held = await getCustomerHolding(db, input.customerId, input.productId);
  if (input.quantity > held.bottles) throw new Error(t("gas.errors.returnExceedsHeld", { held: held.bottles }));
  // Consigne moyenne réellement versée par ce client pour ce modèle (le prix de la consigne a pu changer).
  const refundAmount = Math.round((held.deposit / held.bottles) * input.quantity * 100) / 100;
  const movement = await db
    .insert(schema.gasDepositMovements)
    .values({
      customerId: input.customerId,
      productId: input.productId,
      bottlesDelta: -input.quantity,
      amountDelta: -refundAmount,
      movementType: "bottle_returned",
      createdBy: input.userId,
    })
    .returning()
    .get();
  // La consigne rendue sort du tiroir en espèces (voir CashSessionService).
  if (refundAmount > 0) {
    await db.insert(schema.payments).values({
      referenceType: "gas_deposit_refund",
      referenceId: movement.id,
      method: "cash",
      amount: refundAmount,
      receivedBy: input.userId,
      storeId: input.storeId,
    });
  }
  await recordEmptyMovementInTx(db, {
    productId: input.productId,
    storeId: input.storeId,
    delta: input.quantity,
    movementType: "customer_return",
    userId: input.userId,
  });
  return { refundAmount };
}

export async function recordCustomerReturn(db: Database, input: ReturnBottlesInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  // Tout est relu et écrit dans la même transaction : un retour concurrent ne peut pas dépasser la consigne.
  const result = await withTransaction(() => recordCustomerReturnInTx(db, input));
  await logAction(db, { userId: input.userId, action: "gas_customer_return", entity: "customer", entityId: input.customerId, metadata: { ...input, ...result } });
  return result;
}

/** Échange : le client rapporte une vide contre une pleine ; la vide entre en stock. */
export async function recordExchangeInTx(db: Database, input: { productId: number; storeId: number; quantity: number; referenceType?: string; referenceId?: number; userId?: number }) {
  assertPositiveInt(input.quantity);
  await requireGasProfile(db, input.productId);
  await recordEmptyMovementInTx(db, {
    productId: input.productId,
    storeId: input.storeId,
    delta: input.quantity,
    movementType: "exchange",
    referenceType: input.referenceType,
    referenceId: input.referenceId,
    userId: input.userId,
  });
}

export interface AdjustEmptiesInput {
  productId: number;
  storeId: number;
  delta: number;
  reason: string;
  userId?: number;
}

export async function adjustEmpties(db: Database, input: AdjustEmptiesInput, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  if (!input.reason.trim()) throw new Error(t("gas.errors.reasonRequired"));
  await requireGasProfile(db, input.productId);
  await withTransaction(() => recordEmptyMovementInTx(db, { ...input, movementType: "adjustment", note: input.reason.trim() }));
  await logAction(db, { userId: input.userId, action: "gas_adjust_empties", entity: "product", entityId: input.productId, metadata: { delta: input.delta, reason: input.reason } });
}

/** Des vides passent d'une boutique à une autre (un kiosque les renvoie au dépôt avant le camion). Le parc ne change pas. */
export async function transferEmpties(
  db: Database,
  input: { productId: number; fromStoreId: number; toStoreId: number; quantity: number; note?: string; userId: number },
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  assertPositiveInt(input.quantity);
  if (input.fromStoreId === input.toStoreId) throw new Error(t("gas.errors.sameStore"));
  await requireGasProfile(db, input.productId);
  await withTransaction(async () => {
    const target = await db.select({ id: schema.stores.id }).from(schema.stores).where(eq(schema.stores.id, input.toStoreId)).get();
    if (!target) throw new Error(t("gas.errors.sameStore"));
    const move = { productId: input.productId, userId: input.userId, note: input.note?.trim() || undefined, referenceType: "store" };
    // La sortie vérifie qu'il y a assez de vides : un refus annule les deux lignes.
    await recordEmptyMovementInTx(db, { ...move, storeId: input.fromStoreId, delta: -input.quantity, movementType: "transfer_out", referenceId: input.toStoreId });
    await recordEmptyMovementInTx(db, { ...move, storeId: input.toStoreId, delta: input.quantity, movementType: "transfer_in", referenceId: input.fromStoreId });
  });
  await logAction(db, { userId: input.userId, action: "gas_transfer_empties", entity: "product", entityId: input.productId, metadata: { quantity: input.quantity, fromStoreId: input.fromStoreId, toStoreId: input.toStoreId } });
}

/**
 * Des vides repartent chez le fournisseur. En échange contre des pleines (enregistrées à part en achat), sa consigne
 * reste chez lui. Avec `supplierId`, les bouteilles sont rendues définitivement : on récupère la consigne versée.
 */
export async function returnEmptiesToSupplier(
  db: Database,
  input: { productId: number; storeId: number; quantity: number; supplierName?: string; supplierId?: number; method?: GasDepositMethod; mobile?: MobileChannel; userId?: number },
  actingPermissions: PermissionSet,
): Promise<{ refundAmount: number }> {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  assertPositiveInt(input.quantity);
  await requireGasProfile(db, input.productId);
  const refundAmount = await withTransaction(async () => {
    await recordEmptyMovementInTx(db, { productId: input.productId, storeId: input.storeId, delta: -input.quantity, movementType: "supplier_return", note: input.supplierName, userId: input.userId });
    if (input.supplierId == null || input.userId == null) return 0;
    return recoverGasSupplierDepositInTx(db, {
      supplierId: input.supplierId,
      productId: input.productId,
      storeId: input.storeId,
      quantity: input.quantity,
      method: input.method ?? "cash",
      mobile: input.mobile,
      userId: input.userId,
    });
  });
  await logAction(db, { userId: input.userId, action: "gas_return_empties_to_supplier", entity: "product", entityId: input.productId, metadata: { quantity: input.quantity, supplier: input.supplierName, supplierId: input.supplierId, refundAmount } });
  return { refundAmount };
}

// Consignes versées aux fournisseurs : grand livre propre, payées à part des achats. Une créance, jamais une charge.
export type GasDepositMethod = "cash" | "card" | "mobile_money";

export async function getSupplierBottleHolding(db: Database, supplierId: number, productId: number): Promise<{ bottles: number; deposit: number }> {
  const table = schema.gasSupplierDeposits;
  const row = await db
    .select({ bottles: sql<number>`COALESCE(SUM(${table.bottlesDelta}), 0)`, deposit: sql<number>`COALESCE(SUM(${table.amountDelta}), 0)` })
    .from(table)
    .where(and(eq(table.supplierId, supplierId), eq(table.productId, productId)))
    .get();
  return { bottles: Number(row?.bottles ?? 0), deposit: Number(row?.deposit ?? 0) };
}

interface SupplierDepositInput {
  supplierId: number;
  productId: number;
  storeId: number;
  quantity: number;
  method: GasDepositMethod;
  mobile?: MobileChannel;
  userId: number;
  referenceType?: string;
  referenceId?: number;
}

async function writeSupplierDepositInTx(db: Database, input: SupplierDepositInput, direction: 1 | -1, amount: number): Promise<void> {
  if (!["cash", "card", "mobile_money"].includes(input.method)) throw new Error(t("gas.errors.depositMethod"));
  const movement = await db
    .insert(schema.gasSupplierDeposits)
    .values({
      supplierId: input.supplierId,
      productId: input.productId,
      bottlesDelta: direction * input.quantity,
      amountDelta: direction * amount,
      movementType: direction > 0 ? "deposit_paid" : "deposit_recovered",
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      createdBy: input.userId,
    })
    .returning()
    .get();
  if (amount > 0) {
    const paid = await db.insert(schema.payments).values({
      referenceType: direction > 0 ? "gas_supplier_deposit" : "gas_supplier_deposit_refund",
      referenceId: movement.id,
      method: input.method,
      amount,
      receivedBy: input.userId,
      storeId: input.storeId,
    }).returning({ id: schema.payments.id }).get();
    await recordPaymentChannel(db, input.method, { source: "payment", sourceId: paid.id, channel: input.mobile, userId: input.userId });
  }
}

/** Consigne payée au fournisseur pour des bouteilles neuves. SANS transaction (depuis l'achat). */
export async function payGasSupplierDepositInTx(db: Database, input: SupplierDepositInput & { unitDeposit?: number }): Promise<void> {
  assertPositiveInt(input.quantity);
  const unit = input.unitDeposit ?? (await requireGasProfile(db, input.productId)).depositAmount;
  if (!Number.isFinite(unit) || unit < 0) throw new Error(t("gas.errors.depositInvalid"));
  await writeSupplierDepositInTx(db, input, 1, roundMoney(unit * input.quantity));
}

/** Consigne moyenne versée, au plus pour les bouteilles que ce fournisseur nous doit encore. SANS transaction. */
export async function recoverGasSupplierDepositInTx(db: Database, input: SupplierDepositInput): Promise<number> {
  const held = await getSupplierBottleHolding(db, input.supplierId, input.productId);
  const count = Math.min(input.quantity, held.bottles);
  if (count <= 0) return 0;
  const amount = roundMoney((held.deposit / held.bottles) * count);
  await writeSupplierDepositInTx(db, { ...input, quantity: count }, -1, amount);
  return amount;
}

export interface CustomerHoldingRow {
  customerId: number;
  customerName: string;
  productId: number;
  productName: string;
  bottles: number;
  deposit: number;
}

/** Qui détient quoi : une ligne par client et modèle ayant au moins une bouteille consignée. */
export async function listCustomerHoldings(db: Database, customerId?: number): Promise<CustomerHoldingRow[]> {
  const rows = await db
    .select({
      customerId: schema.gasDepositMovements.customerId,
      productId: schema.gasDepositMovements.productId,
      bottles: sql<number>`SUM(${schema.gasDepositMovements.bottlesDelta})`,
      deposit: sql<number>`SUM(${schema.gasDepositMovements.amountDelta})`,
    })
    .from(schema.gasDepositMovements)
    .where(customerId === undefined ? undefined : eq(schema.gasDepositMovements.customerId, customerId))
    .groupBy(schema.gasDepositMovements.customerId, schema.gasDepositMovements.productId);
  const held = rows.filter((r) => Number(r.bottles) > 0);
  if (held.length === 0) return [];
  const [customers, products] = await Promise.all([
    db.select({ id: schema.customers.id, fullName: schema.customers.fullName }).from(schema.customers),
    db.select({ id: schema.products.id, name: schema.products.name }).from(schema.products),
  ]);
  const customerName = new Map(customers.map((c) => [c.id, c.fullName]));
  const productName = new Map(products.map((p) => [p.id, p.name]));
  return held
    .map((r) => ({
      customerId: r.customerId,
      customerName: customerName.get(r.customerId) ?? "",
      productId: r.productId,
      productName: productName.get(r.productId) ?? "",
      bottles: Number(r.bottles),
      deposit: Number(r.deposit),
    }))
    .sort((a, b) => a.customerName.localeCompare(b.customerName) || a.productName.localeCompare(b.productName));
}

/** Total des consignes encaissées et non remboursées : une dette envers les clients. */
export async function getDepositLiability(db: Database): Promise<{ bottles: number; amount: number }> {
  const row = await db
    .select({
      bottles: sql<number>`COALESCE(SUM(${schema.gasDepositMovements.bottlesDelta}), 0)`,
      amount: sql<number>`COALESCE(SUM(${schema.gasDepositMovements.amountDelta}), 0)`,
    })
    .from(schema.gasDepositMovements)
    .get();
  return { bottles: Number(row?.bottles ?? 0), amount: Number(row?.amount ?? 0) };
}

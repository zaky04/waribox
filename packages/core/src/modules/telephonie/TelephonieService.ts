import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, desc, eq, inArray, isNull, like, or, sql } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { requireAnyPermission, requirePermission, type PermissionSet } from "../../domain/permissions";
import { inChunks } from "../../domain/periodReads";
import { assertMasterOnly } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { MIN_SERIAL_LENGTH, normalizeSerial, splitDualSerial } from "./serials";

// Appareils à l'unité (numéro de série / IMEI) et garantie. Le stock reste celui du cœur : ici on dit seulement quels
// appareils le composent. Invariant tenu à l'enregistrement : jamais plus d'appareils « en stock » que de stock.
// Écritures réservées au Maître (les numéros ne sont pas répliqués).

export type TelephonieUnit = typeof schema.telephonieUnits.$inferSelect;
export type UnitStatus = "in_stock" | "sold" | "removed";

export interface SerialProfile {
  productId: number;
  trackSerial: boolean;
  warrantyMonths: number;
}

export async function listSerialProfiles(db: Database): Promise<SerialProfile[]> {
  return db
    .select({
      productId: schema.telephonieProfiles.productId,
      trackSerial: schema.telephonieProfiles.trackSerial,
      warrantyMonths: schema.telephonieProfiles.warrantyMonths,
    })
    .from(schema.telephonieProfiles);
}

export async function saveSerialProfile(db: Database, input: SerialProfile & { userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_products");
  const { productId, trackSerial, warrantyMonths } = input;
  if (!Number.isInteger(warrantyMonths) || warrantyMonths < 0 || warrantyMonths > 120) throw new Error(t("telephonie.errors.warrantyInvalid"));
  await withTransaction(async () => {
    await db
      .insert(schema.telephonieProfiles)
      .values({ productId, trackSerial, warrantyMonths })
      .onConflictDoUpdate({ target: schema.telephonieProfiles.productId, set: { trackSerial, warrantyMonths } })
      .run();
    await logAction(db, { userId: input.userId, action: "set_serial_profile", entity: "product", entityId: productId, metadata: { trackSerial, warrantyMonths } });
  });
}

export interface VariantProfile {
  variantId: number;
  productId: number;
  productName: string;
  trackSerial: boolean;
  warrantyMonths: number;
}

/** Fiche (suivi, garantie) de chacune des variantes demandées qui en a une. */
export async function getVariantProfiles(db: Database, variantIds: number[]): Promise<Map<number, VariantProfile>> {
  const rows = await inChunks([...new Set(variantIds)], (ids) =>
    db
      .select({
        variantId: schema.productVariants.id,
        productId: schema.products.id,
        productName: schema.products.name,
        trackSerial: schema.telephonieProfiles.trackSerial,
        warrantyMonths: schema.telephonieProfiles.warrantyMonths,
      })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .innerJoin(schema.telephonieProfiles, eq(schema.telephonieProfiles.productId, schema.products.id))
      .where(inArray(schema.productVariants.id, ids)),
  );
  return new Map(rows.map((r) => [r.variantId, r] as const));
}

async function stockOf(db: Database, variantId: number): Promise<number> {
  const row = await db
    .select({ total: sql<number>`COALESCE(SUM(${schema.stockMovements.quantityDelta}), 0)` })
    .from(schema.stockMovements)
    .where(eq(schema.stockMovements.variantId, variantId))
    .get();
  return Number(row?.total ?? 0);
}

async function countInStock(db: Database, variantId: number): Promise<number> {
  const row = await db
    .select({ n: sql<number>`COUNT(*)` })
    .from(schema.telephonieUnits)
    .where(and(eq(schema.telephonieUnits.variantId, variantId), eq(schema.telephonieUnits.status, "in_stock")))
    .get();
  return Number(row?.n ?? 0);
}

/** Appareil portant ce numéro (déjà normalisé), qu'il soit le premier ou le second. */
export async function findUnit(db: Database, serial: string): Promise<TelephonieUnit | undefined> {
  const table = schema.telephonieUnits;
  return db.select().from(table).where(or(eq(table.serial, serial), eq(table.serial2, serial))).get();
}

/**
 * Enregistre des appareils entrés en stock. À appeler DANS une transaction (réception fournisseur, saisie à part).
 * Un appareil retiré auparavant revient en stock ; un appareil déjà en stock ou vendu est refusé.
 */
export async function registerUnitsInTx(
  db: Database,
  input: {
    variantId: number;
    serials: string[];
    userId: number;
    purchaseId?: number;
    /** Rachat : un appareil que nous avons vendu peut revenir en stock. */
    buyback?: boolean;
  },
): Promise<void> {
  // Un jeton par appareil, « IMEI1+IMEI2 » pour un double SIM.
  const devices = input.serials.map((s) => splitDualSerial(normalizeSerial(s))).filter((d) => d.length > 0);
  if (devices.length === 0) return;
  const tooMany = devices.find((d) => d.length > 2);
  if (tooMany) throw new Error(t("telephonie.errors.twoSerialsMax", { serial: tooMany.join("+") }));
  const serials = devices.flat();
  const profile = (await getVariantProfiles(db, [input.variantId])).get(input.variantId);
  if (!profile?.trackSerial) throw new Error(t("telephonie.errors.notTracked"));
  const short = serials.find((s) => s.length < MIN_SERIAL_LENGTH);
  if (short) throw new Error(t("telephonie.errors.serialTooShort", { serial: short }));
  const repeated = serials.find((s, i) => serials.indexOf(s) !== i);
  if (repeated) throw new Error(t("telephonie.errors.serialRepeated", { serial: repeated }));

  for (const device of devices) {
    const [serial, serial2 = null] = device as [string, string?];
    // Aucun des deux numéros ne doit déjà désigner un autre appareil, en premier comme en second.
    const owners = new Map<number, TelephonieUnit>();
    for (const number of device) {
      const owner = await findUnit(db, number);
      if (!owner) continue;
      if (owner.status !== "removed" && !(input.buyback && owner.status === "sold")) {
        throw new Error(t(`telephonie.errors.serialAlready_${owner.status}`, { serial: number }));
      }
      owners.set(owner.id, owner);
    }
    const [existing, other] = [...owners.values()];
    if (other) throw new Error(t("telephonie.errors.serialsTwoDevices", { serial: device.join("+") }));
    // Racheté : la vente d'origine garde son article, sa garantie ne court plus et elle ne reprendra plus l'appareil.
    if (existing?.status === "sold") {
      await db
        .update(schema.telephonieUnitSales)
        .set({ boughtBackAt: sql`CURRENT_TIMESTAMP`, variantId: existing.variantId })
        .where(and(eq(schema.telephonieUnitSales.unitId, existing.id), isNull(schema.telephonieUnitSales.refundId), isNull(schema.telephonieUnitSales.boughtBackAt)))
        .run();
    }
    // Un seul des deux IMEI ressaisi : le second reste connu.
    const second = serial2 ?? (existing?.serial === serial ? existing.serial2 : null);
    const values = { serial, serial2: second, variantId: input.variantId, status: "in_stock", purchaseId: input.purchaseId ?? null, note: null, createdBy: input.userId };
    if (existing) await db.update(schema.telephonieUnits).set(values).where(eq(schema.telephonieUnits.id, existing.id)).run();
    else await db.insert(schema.telephonieUnits).values(values).run();
  }
  const stock = await stockOf(db, input.variantId);
  if ((await countInStock(db, input.variantId)) > stock + 1e-9) {
    throw new Error(t("telephonie.errors.moreSerialsThanStock", { product: profile.productName, stock }));
  }
}

/** Saisie des numéros d'un stock déjà entré (stock de départ, réception sans numéros…). */
export async function registerSerials(
  db: Database,
  input: { variantId: number; serials: string[]; userId: number },
  actingPermissions: PermissionSet,
) {
  assertMasterOnly("operation");
  requireAnyPermission(actingPermissions, ["manage_stock", "manage_purchases", "receive_purchases"]);
  await withTransaction(async () => {
    await registerUnitsInTx(db, input);
    await logAction(db, { userId: input.userId, action: "register_serials", entity: "variant", entityId: input.variantId, metadata: { serials: input.serials } });
  });
}

/** Retire un appareil du suivi (volé, perdu, défectueux, mal saisi). Le stock n'est pas touché : la perte se déclare à part. */
export async function removeUnit(db: Database, input: { unitId: number; reason: string; userId: number }, actingPermissions: PermissionSet) {
  assertMasterOnly("operation");
  requirePermission(actingPermissions, "manage_stock");
  const reason = input.reason.trim();
  if (!reason) throw new Error(t("telephonie.errors.reasonRequired"));
  await withTransaction(async () => {
    const unit = await db.select().from(schema.telephonieUnits).where(eq(schema.telephonieUnits.id, input.unitId)).get();
    if (!unit || unit.status !== "in_stock") throw new Error(t("telephonie.errors.unitNotInStock"));
    await db.update(schema.telephonieUnits).set({ status: "removed", note: reason }).where(eq(schema.telephonieUnits.id, unit.id)).run();
    await logAction(db, { userId: input.userId, action: "remove_serial", entity: "telephonie_unit", entityId: unit.id, metadata: { serial: unit.serial, reason } });
  });
}

export async function listUnitsInStock(db: Database, variantId: number): Promise<TelephonieUnit[]> {
  return db
    .select()
    .from(schema.telephonieUnits)
    .where(and(eq(schema.telephonieUnits.variantId, variantId), eq(schema.telephonieUnits.status, "in_stock")))
    .orderBy(asc(schema.telephonieUnits.id));
}

/** Appareil en stock portant exactement ce numéro (lecture d'un code-barres à la caisse). */
export async function findUnitInStock(db: Database, serial: string): Promise<TelephonieUnit | null> {
  const unit = await findUnit(db, normalizeSerial(serial));
  return unit?.status === "in_stock" ? unit : null;
}

export interface SerialStockRow {
  variantId: number;
  productId: number;
  stock: number;
  registered: number;
}

/** Pour chaque variante suivie : stock physique (toutes boutiques) et appareils enregistrés en stock. */
export async function listSerialStock(db: Database): Promise<SerialStockRow[]> {
  const variants = await db
    .select({ variantId: schema.productVariants.id, productId: schema.productVariants.productId })
    .from(schema.productVariants)
    .innerJoin(schema.telephonieProfiles, eq(schema.telephonieProfiles.productId, schema.productVariants.productId))
    .where(eq(schema.telephonieProfiles.trackSerial, true));
  const rows: SerialStockRow[] = [];
  for (const v of variants) rows.push({ ...v, stock: await stockOf(db, v.variantId), registered: await countInStock(db, v.variantId) });
  return rows;
}

export interface SaleSerial {
  variantId: number;
  serial: string;
  serial2: string | null;
  warrantyEnd: string | null;
  refunded: boolean;
}

/** Appareils partis avec une vente (ticket, remboursement). */
export async function listSaleSerials(db: Database, saleId: number): Promise<SaleSerial[]> {
  const rows = await db
    .select({
      variantId: sql<number>`COALESCE(${schema.telephonieUnitSales.variantId}, ${schema.telephonieUnits.variantId})`,
      serial: schema.telephonieUnits.serial,
      serial2: schema.telephonieUnits.serial2,
      warrantyEnd: schema.telephonieUnitSales.warrantyEnd,
      refundId: schema.telephonieUnitSales.refundId,
    })
    .from(schema.telephonieUnitSales)
    .innerJoin(schema.telephonieUnits, eq(schema.telephonieUnits.id, schema.telephonieUnitSales.unitId))
    .where(eq(schema.telephonieUnitSales.saleId, saleId))
    .orderBy(asc(schema.telephonieUnitSales.id));
  return rows.map(({ refundId, ...r }) => ({ ...r, refunded: refundId != null }));
}

export interface SerialSaleHistory {
  saleNumber: string;
  soldAt: string;
  customerName: string | null;
  customerPhone: string | null;
  warrantyMonths: number;
  warrantyEnd: string | null;
  refunded: boolean;
  /** La boutique a racheté l'appareil à ce client. */
  boughtBack: boolean;
  /** Vrai si l'appareil est chez le client et la garantie court encore. */
  underWarranty: boolean;
}

export interface SerialSearchResult {
  serial: string;
  serial2: string | null;
  productName: string | null;
  status: UnitStatus | null;
  sales: SerialSaleHistory[];
  repairs: { number: string; device: string; problem: string; status: string; createdAt: string; warrantyEnd: string | null }[];
}

/** Recherche par IMEI ou numéro de série (fragment d'au moins 4 caractères) : ventes, garantie, réparations. */
export async function searchSerial(db: Database, query: string, today: string = todayISO()): Promise<SerialSearchResult[]> {
  const q = normalizeSerial(query);
  if (q.length < MIN_SERIAL_LENGTH || /[%_]/.test(q)) return [];
  const units = await db
    .select()
    .from(schema.telephonieUnits)
    .where(or(like(schema.telephonieUnits.serial, `%${q}%`), like(schema.telephonieUnits.serial2, `%${q}%`)))
    .orderBy(asc(schema.telephonieUnits.serial))
    .limit(20);
  // Une réparation peut avoir été saisie avec l'autre numéro d'un appareil trouvé.
  const numbers = units.flatMap((u) => (u.serial2 ? [u.serial, u.serial2] : [u.serial]));
  const repairs = await db
    .select()
    .from(schema.telephonieRepairs)
    .where(or(like(schema.telephonieRepairs.serial, `%${q}%`), inArray(schema.telephonieRepairs.serial, numbers)))
    .orderBy(desc(schema.telephonieRepairs.id))
    .limit(50);
  const otherNumbers = new Set(units.map((u) => u.serial2).filter(Boolean));
  // Une réparation saisie « IMEI1+IMEI2 » se rattache à l'appareil trouvé, pas à une ligne à part.
  const isUnit = (s: string) => splitDualSerial(s).some((n) => otherNumbers.has(n) || units.some((u) => u.serial === n));
  const serials = [...new Set([...units.map((u) => u.serial), ...repairs.map((r) => r.serial!).filter((s) => !isUnit(s))])];

  const results: SerialSearchResult[] = [];
  for (const serial of serials) {
    const unit = units.find((u) => u.serial === serial);
    let productName: string | null = null;
    let sales: SerialSaleHistory[] = [];
    if (unit) {
      productName = (await getVariantProfiles(db, [unit.variantId])).get(unit.variantId)?.productName ?? null;
      const rows = await db
        .select({
          link: schema.telephonieUnitSales,
          saleNumber: schema.sales.number,
          soldAt: schema.sales.createdAt,
          customerName: schema.customers.fullName,
          customerPhone: schema.customers.phone,
        })
        .from(schema.telephonieUnitSales)
        .innerJoin(schema.sales, eq(schema.sales.id, schema.telephonieUnitSales.saleId))
        .leftJoin(schema.customers, eq(schema.customers.id, schema.sales.customerId))
        .where(eq(schema.telephonieUnitSales.unitId, unit.id))
        .orderBy(desc(schema.telephonieUnitSales.id));
      sales = rows.map((r) => ({
        saleNumber: r.saleNumber,
        soldAt: r.soldAt,
        customerName: r.customerName,
        customerPhone: r.customerPhone,
        warrantyMonths: r.link.warrantyMonths,
        warrantyEnd: r.link.warrantyEnd,
        refunded: r.link.refundId != null,
        boughtBack: r.link.boughtBackAt != null,
        underWarranty: r.link.refundId == null && r.link.boughtBackAt == null && r.link.warrantyEnd != null && today <= r.link.warrantyEnd,
      }));
    }
    results.push({
      serial,
      serial2: unit?.serial2 ?? null,
      productName,
      status: (unit?.status as UnitStatus) ?? null,
      sales,
      repairs: repairs
        .filter((r) => r.serial === serial || splitDualSerial(r.serial!).some((n) => n === serial || (unit?.serial2 != null && n === unit.serial2)))
        .map((r) => ({ number: r.number, device: r.device, problem: r.problem, status: r.status, createdAt: r.createdAt, warrantyEnd: r.warrantyEnd })),
    });
  }
  return results;
}

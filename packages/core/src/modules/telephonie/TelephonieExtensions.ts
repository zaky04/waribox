import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, asc, eq, isNull } from "drizzle-orm";
import { todayISO } from "../../domain/expiry";
import { assertMasterOnly } from "../../domain/relayGuard";
import { registerPurchaseExtension, registerRefundExtension, registerSaleHook } from "../../services/saleExtensions";
import { findUnit, getVariantProfiles, registerUnitsInTx } from "./TelephonieService";
import { normalizeSerial, warrantyEndDate } from "./serials";

// Ce que le suivi à l'IMEI déclare au cœur : vente (quels appareils partent), réception (lesquels entrent) et
// remboursement (lesquels reviennent). Tout s'exécute dans la transaction de l'opération.

export const TELEPHONIE_MODULE_ID = "telephonie";

/** Vente et remboursement : `extensions.telephonie`. */
export interface TelephonieSaleData {
  serials: string[];
}
export type TelephonieRefundData = TelephonieSaleData;
/** Achat et réception : `extensions.telephonie`. */
export interface TelephoniePurchaseData {
  lines: { variantId: number; serials: string[] }[];
}

async function isTelephonie(db: Database): Promise<boolean> {
  const row = await db.select({ sectorType: schema.businessSettings.sectorType }).from(schema.businessSettings).get();
  return row?.sectorType === TELEPHONIE_MODULE_ID;
}

// Toute vente, d'où qu'elle vienne : un appareil suivi ne part qu'avec son numéro, et un numéro ne part qu'une fois.
registerSaleHook(TELEPHONIE_MODULE_ID, async (ctx) => {
  if (!(await isTelephonie(ctx.db))) return;
  const serials = ((ctx.data as TelephonieSaleData | undefined)?.serials ?? []).map(normalizeSerial).filter(Boolean);
  const profiles = await getVariantProfiles(ctx.db, ctx.items.map((i) => i.variantId));
  const wanted = new Map<number, number>();
  for (const item of ctx.items) {
    if (profiles.get(item.variantId)?.trackSerial) wanted.set(item.variantId, (wanted.get(item.variantId) ?? 0) + item.quantity);
  }
  if (wanted.size === 0 && serials.length === 0) return;
  // Les numéros ne sont pas répliqués : un appareil relié ne vend pas un produit suivi.
  assertMasterOnly("operation");

  const repeated = serials.find((s, i) => serials.indexOf(s) !== i);
  if (repeated) throw new Error(t("telephonie.errors.serialRepeated", { serial: repeated }));

  const chosen = new Map<number, number>();
  const today = todayISO();
  // Les deux IMEI d'un même appareil ne font pas deux appareils : le second le trouve déjà vendu.
  for (const serial of serials) {
    const unit = await findUnit(ctx.db, serial);
    if (!unit) throw new Error(t("telephonie.errors.serialUnknown", { serial }));
    if (unit.status !== "in_stock") throw new Error(t(`telephonie.errors.serialAlready_${unit.status}`, { serial }));
    if (!wanted.has(unit.variantId)) throw new Error(t("telephonie.errors.serialNotInSale", { serial }));
    chosen.set(unit.variantId, (chosen.get(unit.variantId) ?? 0) + 1);
    const months = profiles.get(unit.variantId)!.warrantyMonths;
    await ctx.db.update(schema.telephonieUnits).set({ status: "sold" }).where(eq(schema.telephonieUnits.id, unit.id)).run();
    await ctx.db
      .insert(schema.telephonieUnitSales)
      .values({ unitId: unit.id, saleId: ctx.saleId, warrantyMonths: months, warrantyEnd: warrantyEndDate(today, months) })
      .run();
  }
  for (const [variantId, quantity] of wanted) {
    if ((chosen.get(variantId) ?? 0) !== quantity) {
      throw new Error(t("telephonie.errors.serialsRequired", { product: profiles.get(variantId)!.productName, count: quantity }));
    }
  }
});

registerPurchaseExtension(TELEPHONIE_MODULE_ID, async (ctx) => {
  const lines = (ctx.data as TelephoniePurchaseData | undefined)?.lines?.filter((l) => l.serials.length > 0) ?? [];
  if (lines.length === 0) return;
  const purchase = await ctx.db.select({ status: schema.purchases.status }).from(schema.purchases).where(eq(schema.purchases.id, ctx.purchaseId)).get();
  // Achat en deux temps : rien n'est entré, les numéros se saisissent à la réception.
  if (purchase?.status !== "received") throw new Error(t("telephonie.errors.serialsAtReceipt"));
  const counts = new Map<number, number>();
  for (const line of lines) counts.set(line.variantId, (counts.get(line.variantId) ?? 0) + line.serials.length);
  for (const [variantId, count] of counts) {
    const received = ctx.items.filter((i) => i.variantId === variantId).reduce((sum, i) => sum + i.quantity, 0);
    if (count > received) throw new Error(t("telephonie.errors.moreSerialsThanReceived", { entered: count, received }));
  }
  for (const line of lines) {
    await registerUnitsInTx(ctx.db, { variantId: line.variantId, serials: line.serials, userId: ctx.userId, purchaseId: ctx.purchaseId });
  }
});

// Appelé à tous les remboursements : sans appareil suivi dans la vente, rien ne se passe.
registerRefundExtension(TELEPHONIE_MODULE_ID, async (ctx) => {
  const provided = ((ctx.data as TelephonieRefundData | undefined)?.serials ?? []).map(normalizeSerial).filter(Boolean);
  const open = await ctx.db
    .select({ linkId: schema.telephonieUnitSales.id, unitId: schema.telephonieUnits.id, variantId: schema.telephonieUnits.variantId, serial: schema.telephonieUnits.serial, serial2: schema.telephonieUnits.serial2 })
    .from(schema.telephonieUnitSales)
    .innerJoin(schema.telephonieUnits, eq(schema.telephonieUnits.id, schema.telephonieUnitSales.unitId))
    .where(and(eq(schema.telephonieUnitSales.saleId, ctx.saleId), isNull(schema.telephonieUnitSales.refundId), isNull(schema.telephonieUnitSales.boughtBackAt)))
    .orderBy(asc(schema.telephonieUnitSales.id));
  const used = new Set<string>();
  for (const variantId of new Set(ctx.lines.map((l) => l.variantId))) {
    const sold = open.filter((u) => u.variantId === variantId);
    if (sold.length === 0) continue;
    const lines = ctx.lines.filter((l) => l.variantId === variantId);
    const count = Math.min(lines.reduce((sum, l) => sum + l.quantity, 0), sold.length);
    let chosen = sold.filter((u) => provided.includes(u.serial) || (u.serial2 != null && provided.includes(u.serial2)));
    // Tout revient : inutile de demander lesquels.
    if (chosen.length === 0 && count === sold.length) chosen = sold;
    if (chosen.length !== count) throw new Error(t("telephonie.errors.returnedSerialsRequired", { count }));
    let restockLeft = lines.filter((l) => l.restock).reduce((sum, l) => sum + l.quantity, 0);
    for (const unit of chosen) {
      used.add(unit.serial);
      if (unit.serial2) used.add(unit.serial2);
      const restock = restockLeft > 0;
      restockLeft -= 1;
      await ctx.db.update(schema.telephonieUnitSales).set({ refundId: ctx.refundId }).where(eq(schema.telephonieUnitSales.id, unit.linkId)).run();
      await ctx.db
        .update(schema.telephonieUnits)
        .set({ status: restock ? "in_stock" : "removed", note: restock ? null : t("telephonie.units.returnedNotRestocked") })
        .where(eq(schema.telephonieUnits.id, unit.unitId))
        .run();
    }
  }
  const stray = provided.find((s) => !used.has(s));
  if (stray) throw new Error(t("telephonie.errors.serialNotInSale", { serial: stray }));
}, { masterOnlySector: "telephonie" });

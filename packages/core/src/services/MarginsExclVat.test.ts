import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { getIncomeStatement } from "./AccountingService";
import { createProduct } from "./ProductsService";
import { createRefund } from "./RefundsService";
import { getMarginsSummary, getProductMarginsBreakdown, getTopProducts } from "./ReportsService";
import { createSale } from "./SalesService";
import { addManualStockEntry } from "./StockService";

// Les marges sont hors taxe (taux différents, remise sur la facture, remboursement, vente à l'ancien calcul) et s'accordent
// avec le compte de résultat ; « Produits les plus vendus » reste un chiffre d'affaires payé (TTC).

const range = { from: "2000-01-01", to: "2100-01-01" };
afterAll(releaseDevices);

describe("marges hors taxe", () => {
  it("retire la TVA enregistrée de chaque ligne vendue et remboursée", async () => {
    const device = await createDevice("margins-ht");
    const db = device.db!;
    const biz = await seedBusiness(db);
    const perms = biz.admin.permissions;
    const made = [];
    for (const [name, rate] of [["A", 18], ["B", 0]] as const) {
      const p = await createProduct(db, { name, purchasePrice: 40, salePrice: 118, taxRate: rate, createdBy: biz.admin.id }, perms);
      await addManualStockEntry(db, { variantId: p.defaultVariant.id, locationId: biz.locations.surface, quantity: 50, note: "d", userId: biz.admin.id }, perms);
      made.push(p);
    }
    const [a, b] = [made[0]!.defaultVariant.id, made[1]!.defaultVariant.id];
    // 2×118 (18 %) + 1×100 (0 %) = 336, remise 36 : chaque ligne garde 300/336.
    const sale = await createSale(db, { userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", discount: 36, items: [{ variantId: a, quantity: 2, unitPrice: 118, taxRate: 18 }, { variantId: b, quantity: 1, unitPrice: 100, taxRate: 0 }] }, perms);
    const f = 300 / 336;

    const summary = await getMarginsSummary(db, range);
    expect(summary.revenue).toBeCloseTo(300 - sale.taxTotal, 6);
    expect(summary.cost).toBeCloseTo(120, 6);
    expect(summary.margin).toBeCloseTo(300 - sale.taxTotal - 120, 6);
    expect(summary.byDay[0]!.margin).toBeCloseTo(summary.margin, 6);
    const rows = await getProductMarginsBreakdown(db, range);
    expect(rows.find((r) => r.name === "A")!.revenue).toBeCloseTo(236 * f - sale.taxTotal, 6);
    expect(rows.find((r) => r.name === "B")!.revenue).toBeCloseTo(100 * f, 6);
    expect((await getTopProducts(db, range)).reduce((s, r) => s + r.revenue, 0)).toBeCloseTo(300, 6);

    // Un article taxé rendu : on retire sa part hors taxe, pas son prix TTC.
    const items = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    const refund = await createRefund(db, { saleId: sale.id, items: [{ saleItemId: items[0]!.id, quantity: 1, restock: true }], reason: "r", method: "cash", userId: biz.admin.id }, perms);
    const after = await getMarginsSummary(db, range);
    expect(after.revenue).toBeCloseTo(summary.revenue - (refund.total - refund.taxTotal), 6);
    expect(after.cost).toBeCloseTo(80, 6);
    const afterRows = await getProductMarginsBreakdown(db, range);
    expect(afterRows.reduce((s, r) => s + r.revenue, 0)).toBeCloseTo(after.revenue, 6);
    expect((await getIncomeStatement(db, range)).salesRevenue).toBeCloseTo(after.revenue, 6);

    // Vente enregistrée avec l'ancien calcul de TVA : la marge suit la TVA enregistrée, comme le compte de résultat.
    await db.update(schema.sales).set({ taxTotal: 36 }).where(eq(schema.sales.id, sale.id)).run();
    await db.delete(schema.refundItems).run();
    await db.delete(schema.refunds).run();
    expect((await getMarginsSummary(db, range)).revenue).toBeCloseTo(300 - 36, 6);
    expect((await getIncomeStatement(db, range)).salesRevenue).toBeCloseTo(300 - 36, 6);
  });
});

import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { getBalanceSheet } from "./AccountingService";
import { createProduct } from "./ProductsService";
import { createPurchase } from "./PurchasesService";
import { createRefund } from "./RefundsService";
import { createSale } from "./SalesService";
import { createServiceOrder } from "./ServiceOrdersService";
import { transferStock } from "./StockService";
import { createSupplier } from "./SuppliersService";
import { getBalanceGenerale } from "./SyscohadaService";

// Le bilan porte la TVA collectée au passif ; avec des données sans apport manuel, capitaux propres = résultat cumulé.

afterAll(releaseDevices);

describe("bilan : TVA due", () => {
  it("figure au passif, correspond aux comptes 443 du journal et aligne capitaux propres et résultat", async () => {
    const device = await createDevice("balance-vat");
    const db = device.db!;
    const biz = await seedBusiness(db);
    const perms = biz.admin.permissions;
    const supplier = await createSupplier(db, { name: "F", createdBy: biz.admin.id }, perms);
    const made = await createProduct(db, { name: "A", purchasePrice: 40, salePrice: 100, taxRate: 18, createdBy: biz.admin.id }, perms);
    const variantId = made.defaultVariant.id;
    await createPurchase(db, { userId: biz.admin.id, supplierId: supplier.id, storeId: biz.storeId, paymentMethod: "cash", items: [{ variantId, quantity: 50, unitCost: 40 }] }, perms);
    await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, perms);
    const sale = await createSale(db, { userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", discount: 20, items: [{ variantId, quantity: 3, unitPrice: 100, taxRate: 18 }] }, perms);
    const items = await db.select().from(schema.saleItems);
    await createRefund(db, { saleId: sale.id, items: [{ saleItemId: items[0]!.id, quantity: 1, restock: true }], reason: "r", method: "cash", userId: biz.admin.id }, perms);
    const ticket = await createServiceOrder(db, { userId: biz.admin.id, storeId: biz.storeId, newCustomerName: "Awa", items: [{ description: "Chemise", quantity: 1, unitPrice: 118, taxRate: 18 }], paymentMethod: "cash" }, perms);

    const balance = await getBalanceSheet(db, "2100-01-01");
    const accounts = await getBalanceGenerale(db, { from: "2000-01-01", to: "2100-01-01" });
    const vatInJournal = -accounts.filter((a) => a.compte.startsWith("443")).reduce((s, a) => s + a.solde, 0);
    expect(balance.vatDue).toBeGreaterThan(0);
    expect(balance.vatDue).toBeCloseTo(vatInJournal, 2);
    // Vente à 280 TTC (20 de remise), un tiers remboursé ; ticket à 118 TTC.
    expect(balance.vatDue).toBeCloseTo((sale.taxTotal * 2) / 3 + ticket.taxTotal, 1);
    expect(balance.passifTotal).toBeCloseTo(balance.payables + balance.vatDue, 8);
    expect(balance.equity).toBeCloseTo(balance.actifTotal - balance.passifTotal, 8);
    expect(balance.equityGap).toBeCloseTo(0, 2);

    // Borne de date : avant toute vente rien n'est dû, et une vente postérieure n'est pas comptée.
    expect((await getBalanceSheet(db, "2000-01-01")).vatDue).toBe(0);
    await db.update(schema.sales).set({ createdAt: "2101-01-01 10:00:00" }).where(eq(schema.sales.id, sale.id)).run();
    await db.delete(schema.refundItems).run();
    await db.delete(schema.refunds).run();
    expect((await getBalanceSheet(db, "2100-01-01")).vatDue).toBeCloseTo(ticket.taxTotal, 2);
  });
});

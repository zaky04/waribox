import { schema } from "@gestion-boutique/database";
import { afterEach, describe, expect, it } from "vitest";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { createProduct } from "./ProductsService";
import { createPurchase } from "./PurchasesService";
import { createSale } from "./SalesService";
import { createServiceOrder } from "./ServiceOrdersService";
import { addManualStockEntry } from "./StockService";
import { createSupplier } from "./SuppliersService";

// La somme tendue n'est pas la somme encaissée : la monnaie rendue ne doit pas entrer en caisse.
afterEach(() => releaseDevices());

async function setup() {
  const db = (await createDevice("overpayment")).db!;
  const s = await seedBusiness(db);
  const perms = s.admin.permissions;
  const variantId = (await createProduct(db, { name: "P", salePrice: 1000, purchasePrice: 500 }, perms)).defaultVariant.id;
  return { db, s, perms, variantId };
}

describe("paiement supérieur au total", () => {
  it("vente : seul le total est encaissé", async () => {
    const { db, s, perms, variantId } = await setup();
    await addManualStockEntry(db, { variantId, locationId: s.locations.surface, quantity: 5, note: "départ", userId: s.admin.id }, perms);
    const sale = await createSale(db, { userId: s.admin.id, saleMode: "pos", storeId: s.storeId, surfaceLocationId: s.locations.surface, paymentMethod: "cash", amountPaid: 10000, items: [{ variantId, quantity: 1, unitPrice: 1000 }] }, perms);
    expect(sale.paymentStatus).toBe("paid");
    expect((await db.select().from(schema.payments)).map((p) => p.amount)).toEqual([1000]);
  });

  it("ticket de service : seul le total est encaissé", async () => {
    const { db, s, perms } = await setup();
    await createServiceOrder(db, { userId: s.admin.id, storeId: s.storeId, newCustomerName: "Awa", items: [{ description: "Chemise", quantity: 1, unitPrice: 500 }], paymentMethod: "cash", amountPaid: 5000 }, perms);
    expect((await db.select().from(schema.payments)).map((p) => p.amount)).toEqual([500]);
  });

  it("achat : un montant payé supérieur à la commande est refusé", async () => {
    const { db, s, perms, variantId } = await setup();
    const supplier = await createSupplier(db, { name: "F" }, perms);
    const buy = createPurchase(db, { userId: s.admin.id, supplierId: supplier.id, storeId: s.storeId, paymentMethod: "cash", amountPaid: 5000, items: [{ variantId, quantity: 1, unitCost: 500 }] }, perms);
    await expect(buy).rejects.toThrow(/dépasse le total/);
    expect(await db.select().from(schema.purchases)).toEqual([]);
    expect(await db.select().from(schema.payments)).toEqual([]);
  });
});

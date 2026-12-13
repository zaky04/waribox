import { schema } from "@gestion-boutique/database";
import { setCurrency } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planRefundAmounts } from "../domain/money";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { createProduct } from "./ProductsService";
import { createRefund } from "./RefundsService";
import { createSale } from "./SalesService";
import { addManualStockEntry } from "./StockService";

let device: TestDevice;
let biz: SeededBusiness;

beforeAll(async () => {
  device = await createDevice("refund-rounding");
  biz = await seedBusiness(device.db!);
});
afterAll(() => {
  setCurrency("XOF");
  releaseDevices();
});

// Une vente de `quantity` articles avec une remise sur la facture ; rend une fonction qui rembourse quelques unités.
async function soldWithDiscount(name: string, quantity: number, unitPrice: number, discount: number) {
  const p = await createProduct(device.db!, { name, purchasePrice: 1, salePrice: unitPrice, createdBy: biz.admin.id }, biz.admin.permissions);
  const variantId = p.defaultVariant.id;
  await addManualStockEntry(device.db!, { variantId, locationId: biz.locations.surface, quantity: 100, note: "essai", userId: biz.admin.id }, biz.admin.permissions);
  const sale = await createSale(
    device.db!,
    { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice }], discount, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
    biz.admin.permissions,
  );
  const item = (await device.db!.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)).all())[0]!;
  const refund = (q: number) =>
    createRefund(device.db!, { saleId: sale.id, userId: biz.admin.id, reason: "retour", method: "cash", items: [{ saleItemId: item.id, quantity: q, restock: true }] }, biz.admin.permissions);
  const status = async () => (await device.db!.select().from(schema.sales).where(eq(schema.sales.id, sale.id)).get())!.status;
  return { sale, refund, status };
}

describe("arrondi des remboursements à la devise", () => {
  it("francs CFA : pas de centimes, et le tout rendu fait exactement le total payé", async () => {
    setCurrency("XOF");
    // 7 × 1000 − 500 = 6500 : un article vaut 928,57.
    const { sale, refund, status } = await soldWithDiscount("Sac", 7, 1000, 500);
    const first = await refund(1);
    const second = await refund(1);
    expect([first.total, second.total]).toEqual([929, 928]);
    const items = await device.db!.select().from(schema.refundItems).where(eq(schema.refundItems.refundId, first.id)).all();
    expect(items.map((i) => i.total)).toEqual([929]);
    const last = await refund(5);
    expect(first.total + second.total + last.total).toBe(sale.total);
    expect(await status()).toBe("refunded");
  });

  it("des retours un par un ne rendent jamais plus que ce qui a été payé", async () => {
    setCurrency("XOF");
    // 20 articles payés 10 F au total : 0,5 F chacun.
    const { refund } = await soldWithDiscount("Bonbon", 20, 5, 90);
    let given = 0;
    for (let i = 0; i < 19; i++) given += (await refund(1)).total;
    expect(given).toBe(10);
    given += (await refund(1)).total;
    expect(given).toBe(10);
  });

  it("devise à centimes : on garde les centimes", async () => {
    setCurrency("EUR");
    const { refund } = await soldWithDiscount("Vase", 7, 10, 5);
    expect((await refund(1)).total).toBe(9.29);
  });

  it("des frais non remboursables ne sont pas rendus avec le dernier article", () => {
    const plan = planRefundAmounts({ lines: [1000], priorExact: 0, decimals: 0, saleTotal: 1500, refundedTotal: 0, everythingReturned: true });
    expect(plan.total).toBe(1000);
  });

  it("un ancien remboursement au centime est soldé par le dernier retour", () => {
    const plan = planRefundAmounts({ lines: [4642.857], priorExact: 4642.857, decimals: 0, saleTotal: 9285.714, refundedTotal: 4642.86, everythingReturned: true });
    expect(plan.total).toBe(4642.85);
  });
});

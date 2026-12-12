import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { getIncomeStatement } from "./AccountingService";
import { createProduct } from "./ProductsService";
import { createPurchase } from "./PurchasesService";
import { createRefund } from "./RefundsService";
import { getMarginsSummary, getProductMarginsBreakdown, getTopProducts } from "./ReportsService";
import { createSale } from "./SalesService";
import { createServiceOrder } from "./ServiceOrdersService";
import { updateSettings } from "./SettingsService";
import { transferStock } from "./StockService";
import { createSupplier } from "./SuppliersService";
import { getBalanceGenerale, getJournalVentes } from "./SyscohadaService";

// Prix TTC, remise par ligne, remise sur la facture, majoration express : les écritures doivent s'équilibrer, le compte
// de résultat être hors taxe, et un remboursement ne jamais rendre plus que ce qui a été payé.

let device: TestDevice;
let biz: SeededBusiness;
let variants: number[];
let productIds: number[];
const perms = () => biz.admin.permissions;
const range = { from: "2000-01-01", to: "2100-01-01" };
const round = (n: number) => Math.round(n * 100) / 100;

beforeAll(async () => {
  device = await createDevice("accounting-totals");
  const db = device.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { expressSurchargePercent: 50 }, perms());
  const supplier = await createSupplier(db, { name: "F", createdBy: biz.admin.id }, perms());
  const made = [];
  for (const name of ["A", "B", "C"]) made.push(await createProduct(db, { name, purchasePrice: 10, salePrice: 100, taxRate: 18, createdBy: biz.admin.id }, perms()));
  variants = made.map((m) => m.defaultVariant.id);
  productIds = made.map((m) => m.product.id);
  await createPurchase(db, { userId: biz.admin.id, supplierId: supplier.id, storeId: biz.storeId, paymentMethod: "cash", items: variants.map((variantId) => ({ variantId, quantity: 100, unitCost: 10 })) }, perms());
  for (const variantId of variants) await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 50, userId: biz.admin.id }, perms());
});
afterAll(releaseDevices);

const sell = (items: { quantity: number; discount?: number }[], discount: number) =>
  createSale(
    device.db!,
    {
      userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", discount,
      items: items.map((i, n) => ({ variantId: variants[n]!, quantity: i.quantity, unitPrice: 100, discount: i.discount, taxRate: 18 })),
    },
    perms(),
  );
const lines = async (saleId: number) => device.db!.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
const refund = (saleId: number, items: { saleItemId: number; quantity: number }[]) =>
  createRefund(device.db!, { saleId, items: items.map((i) => ({ ...i, restock: false })), reason: "retour", method: "cash", userId: biz.admin.id }, perms());

async function expectBalanced() {
  const byPiece = new Map<string, number>();
  for (const l of await getJournalVentes(device.db!, range)) byPiece.set(l.piece, (byPiece.get(l.piece) ?? 0) + l.debit - l.credit);
  expect([...byPiece].filter(([, gap]) => Math.abs(gap) > 0.005)).toEqual([]);
  const balance = await getBalanceGenerale(device.db!, range);
  expect(balance.reduce((s, l) => s + l.debit - l.credit, 0)).toBeCloseTo(0, 2);
}

describe("totaux comptables", () => {
  it("équilibre ventes, tickets et avoirs, sort la TVA du chiffre d'affaires et respecte la remise sur la facture", async () => {
    const db = device.db!;
    // Trois lignes à 100 TTC et 10 de remise sur la facture : 290 payés.
    const sale = await sell([{ quantity: 1 }, { quantity: 1 }, { quantity: 1 }], 10);
    expect(sale.total).toBe(290);
    // Remise sur une ligne.
    const second = await sell([{ quantity: 2, discount: 20 }], 0);
    expect(second.total).toBe(180);
    // Ticket de service express avec remise sur la ligne : 80 + 50 % = 120.
    await createServiceOrder(
      db,
      { userId: biz.admin.id, storeId: biz.storeId, newCustomerName: "Awa", items: [{ description: "Chemise", quantity: 1, unitPrice: 100, discount: 20, taxRate: 18 }], paymentMethod: "cash", express: true },
      perms(),
    );
    await expectBalanced();

    const before = await getIncomeStatement(db, range);
    const taxOfSales = sale.taxTotal + second.taxTotal;
    const ticket = (await db.select().from(schema.serviceOrders))[0]!;
    expect(ticket.total).toBe(120);
    expect(round(before.salesRevenue)).toBe(round(470 - taxOfSales));
    expect(round(before.serviceRevenue)).toBe(round(120 - ticket.taxTotal));
    // Même base hors taxe que les comptes de produits du journal.
    const journal = await getJournalVentes(db, range);
    const revenue = journal.filter((l) => l.compte.startsWith("70")).reduce((s, l) => s + l.credit - l.debit, 0);
    expect(revenue).toBeCloseTo(before.salesRevenue + before.serviceRevenue, 1);

    // La marge et le classement comptent la remise sur la facture ; les marges sont hors taxe.
    expect((await getMarginsSummary(db, range)).revenue).toBeCloseTo(470 - taxOfSales, 2);
    const sum = (rows: { revenue: number }[]) => rows.reduce((s, r) => s + r.revenue, 0);
    expect(sum(await getProductMarginsBreakdown(db, range))).toBeCloseTo(470 - taxOfSales, 2);
    expect(sum(await getTopProducts(db, range))).toBeCloseTo(470, 2);
    expect((await getTopProducts(db, range)).find((p) => p.productId === productIds[2])!.revenue).toBeCloseTo(290 / 3, 2);

    // Rembourser une ligne rend sa part payée, pas le prix plein ; rendre tout rend exactement le total.
    const items = await lines(sale.id);
    const first = await refund(sale.id, [{ saleItemId: items[0]!.id, quantity: 1 }]);
    expect(first.total).toBe(96.67);
    const rest = await refund(sale.id, [{ saleItemId: items[1]!.id, quantity: 1 }, { saleItemId: items[2]!.id, quantity: 1 }]);
    expect(round(first.total + rest.total)).toBe(290);
    await expectBalanced();
    const after = await getIncomeStatement(db, range);
    expect(after.salesRevenue).toBeCloseTo(before.salesRevenue - (290 - sale.taxTotal), 1);
    expect((await getMarginsSummary(db, range)).revenue).toBeCloseTo(180 - second.taxTotal, 2);
  });

  it("ne change rien à une vente sans remise sur la facture", async () => {
    const sale = await sell([{ quantity: 3, discount: 1 }], 0);
    const [item] = await lines(sale.id);
    expect((await refund(sale.id, [{ saleItemId: item!.id, quantity: 1 }])).total).toBe(99.67);
    expect((await refund(sale.id, [{ saleItemId: item!.id, quantity: 2 }])).total).toBe(199.33);
    await expectBalanced();
  });
});

import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import "../modules/gas/GasBalanceSection";
import "../modules/gas/GasSaleExtension";
import { upsertGasProfile, recordCustomerReturn } from "../modules/gas/GasService";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { getBalanceSheet } from "./AccountingService";
import { createCustomer } from "./CustomersService";
import { createProduct } from "./ProductsService";
import { createPurchase, receivePurchase } from "./PurchasesService";
import { recordDebtPayment } from "./DebtsService";
import { createSale } from "./SalesService";
import { cancelServiceOrder, createServiceOrder, listServiceOrderItems, recordServiceOrderPayment, updateServiceOrderItemStatus } from "./ServiceOrdersService";
import { recordMovement, recordStockLoss, transferStock } from "./StockService";
import { createSupplier } from "./SuppliersService";
import { recordVatPayment } from "./VatPaymentsService";

// Le bilan a été complété (tickets non encaissés, consignes détenues, stock au coût des lots). Ce test compare sa
// sortie, sur un jeu de données mêlé, à un instantané pris avec l'ANCIEN code (ancien AccountingService) :
//   CAPTURE_BALANCE=1 pnpm --filter @gestion-boutique/core exec vitest run src/services/BalanceComplete.test.ts
const SNAPSHOT = join(__dirname, "BalanceComplete.snapshot.json");

afterAll(releaseDevices);

// `manual` : corrections de stock saisies à la main, que le compte de résultat ne compte pas.
async function dataset(name: string, manual = true) {
  const device = await createDevice(name);
  const db = device.db!;
  const biz = await seedBusiness(db);
  const perms = biz.admin.permissions;
  const by = biz.admin.id;
  const supplier = await createSupplier(db, { name: "F", createdBy: by }, perms);
  const product = (name: string, purchasePrice: number, salePrice: number) => createProduct(db, { name, purchasePrice, salePrice, taxRate: 18, createdBy: by }, perms);
  const buy = (variantId: number, quantity: number, unitCost: number, paid?: number) =>
    createPurchase(db, { userId: by, supplierId: supplier.id, storeId: biz.storeId, paymentMethod: "cash", amountPaid: paid, items: [{ variantId, quantity, unitCost }] }, perms);
  const move = (variantId: number, quantity: number) => transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity, userId: by }, perms);

  // Deux lots à des coûts différents, puis le prix d'achat du produit change.
  const a = await product("A", 40, 100);
  const aId = a.defaultVariant.id;
  await buy(aId, 50, 40);
  await buy(aId, 30, 55, 500);
  await move(aId, 60);
  await createSale(db, { userId: by, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", items: [{ variantId: aId, quantity: 55, unitPrice: 100, taxRate: 18 }] }, perms);
  await recordStockLoss(db, { variantId: aId, locationId: biz.locations.surface, quantity: 2, reason: "damaged", userId: by }, perms);
  await db.update(schema.products).set({ purchasePrice: 70 }).where(eq(schema.products.id, a.product.id)).run();

  // Stock sans lot (surplus), et sortie sans lot (ajustement d'inventaire) d'un produit suivi par lot.
  const b = await product("B", 10, 30);
  if (manual) await recordMovement(db, { variantId: b.defaultVariant.id, locationId: biz.locations.reserve, quantityDelta: 4, movementType: "adjustment", userId: by });
  const c = await product("C", 100, 150);
  await buy(c.defaultVariant.id, 10, 80);
  await buy(c.defaultVariant.id, 10, 90);
  if (manual) await recordMovement(db, { variantId: c.defaultVariant.id, locationId: biz.locations.reserve, quantityDelta: -13, movementType: "adjustment", userId: by });
  // Article sans prix d'achat (fabriqué) : stock sans lot évalué à la moyenne de ses lots.
  const d = await product("D", 0, 20);
  await buy(d.defaultVariant.id, 5, 6);
  if (manual) await recordMovement(db, { variantId: d.defaultVariant.id, locationId: biz.locations.reserve, quantityDelta: 3, movementType: "adjustment", userId: by });

  // Vente à crédit.
  const customer = await createCustomer(db, { fullName: "Awa", createdBy: by }, perms);
  await createSale(db, { userId: by, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "credit", amountPaid: 0, customerId: customer.id, items: [{ variantId: aId, quantity: 2, unitPrice: 100, taxRate: 18 }] }, perms);

  // Tickets : non payé, partiellement payé, payé ensuite, devenu créance au retrait, payé.
  const ticket = (price: number, amountPaid: number) =>
    createServiceOrder(db, { userId: by, storeId: biz.storeId, customerId: customer.id, items: [{ description: "Chemise", quantity: 1, unitPrice: price, taxRate: 18 }], paymentMethod: "cash", amountPaid }, perms);
  await ticket(118, 0);
  await ticket(236, 36);
  const later = await ticket(59, 0);
  await recordServiceOrderPayment(db, { orderId: later.id, amount: 9, method: "cash", userId: by }, perms);
  const picked = await ticket(300, 100);
  for (const item of await listServiceOrderItems(db, picked.id)) {
    await updateServiceOrderItemStatus(db, { itemId: item.id, status: "picked_up", userId: by }, perms);
  }
  await ticket(70, 70);

  // Consignes : trois bouteilles parties, une rendue.
  const g = await product("Gaz", 5000, 6500);
  await buy(g.defaultVariant.id, 5, 5000);
  await move(g.defaultVariant.id, 5);
  await upsertGasProfile(db, { productId: g.product.id, brand: "P", sizeKg: 12, depositAmount: 10000 }, perms);
  await createSale(db, { userId: by, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", customerId: customer.id, items: [{ variantId: g.defaultVariant.id, quantity: 3, unitPrice: 6500 }], extensions: { gaz: { lines: [{ variantId: g.defaultVariant.id, mode: "deposit" }] } } }, perms);
  await recordCustomerReturn(db, { customerId: customer.id, productId: g.product.id, storeId: biz.storeId, quantity: 1, userId: by }, perms);

  await recordVatPayment(db, { paymentDate: "2026-01-15", periodFrom: "2025-12-01", periodTo: "2025-12-31", amount: 100, method: "cash", userId: by, storeId: biz.storeId }, perms);
  return { db, biz, customerId: customer.id, gasProductId: g.product.id, perms };
}

describe("bilan complet", () => {
  // CAPTURE_BALANCE=1 n'a de sens que sur l'ancien code (commit « Versements de TVA »).
  it("ne change que ce qui devait changer par rapport à l'ancienne implémentation", async () => {
    const { db } = await dataset("balance-old");
    const got = await getBalanceSheet(db, "2100-01-01");
    if (process.env.CAPTURE_BALANCE) writeFileSync(SNAPSHOT, JSON.stringify(got, null, 2) + "\n");
    expect(existsSync(SNAPSHOT)).toBe(true);
    const old = JSON.parse(readFileSync(SNAPSHOT, "utf-8")) as Record<string, number>;

    for (const key of ["cash", "payables", "vatCollected", "vatPaid", "vatDue", "cumulativeResult"] as const) {
      expect(got[key], key).toBeCloseTo(old[key]!, 6);
    }
    // Tickets : 118 non payé, 200 et 50 restant dus. Celui retiré sans être soldé était déjà une créance.
    expect(got.ticketReceivables).toBe(368);
    expect(got.receivables).toBe(old.receivables! + 368);
    // Deux bouteilles encore consignées à 10 000.
    expect(got.moduleLiabilities).toEqual([{ id: "gaz", label: "Consignes à rendre", amount: 20000 }]);
    expect(got.passifTotal).toBeCloseTo(old.passifTotal! + 20000, 6);
    // Stock, calculé à la main. A : 20 x 55 en réserve + 1 x 55 en rayon (le prix d'achat est passé à 70).
    // B : 4 x 10. C : 7 restants du lot à 90 (13 sortis sans lot). D : 5 x 6 + 3 x 6. Gaz : 2 x 5 000.
    expect(old.stockValue).toBe(12210);
    expect(got.stockValue).toBe(1155 + 40 + 630 + 48 + 10000);
    expect(got.actifTotal).toBeCloseTo(got.cash + got.stockValue + got.receivables, 6);
    expect(got.equity).toBeCloseTo(got.actifTotal - got.passifTotal, 6);
    // L'écart qui reste est exactement la valeur des corrections manuelles : +4 x 10, -1 070 (13 bouteilles de
    // C sorties de deux lots), +3 x 6.
    expect(got.equityGap).toBeCloseTo(40 - 1070 + 18, 2);
  });

  it("sans correction à la main, les capitaux propres égalent le résultat cumulé", async () => {
    const { db } = await dataset("balance-clean", false);
    const got = await getBalanceSheet(db, "2100-01-01");
    expect(got.ticketReceivables).toBe(368);
    expect(got.equityGap).toBeCloseTo(0, 2);
  });

  it("porte la part payée d'une commande non reçue en avance, sans dette avant la réception", async () => {
    const { db, biz, perms } = await dataset("balance-orders", false);
    const before = await getBalanceSheet(db, "2100-01-01");
    expect(before.supplierAdvances).toBe(0);
    const variantId = (await createProduct(db, { name: "E", purchasePrice: 100, salePrice: 150, createdBy: biz.admin.id }, perms)).defaultVariant.id;
    const supplier = (await db.select().from(schema.suppliers))[0]!;
    await db.update(schema.businessSettings).set({ requirePurchaseReceipt: true }).run();
    const order = (quantity: number, amountPaid: number) =>
      createPurchase(db, { userId: biz.admin.id, supplierId: supplier.id, storeId: biz.storeId, paymentMethod: "cash", amountPaid, items: [{ variantId, quantity, unitCost: 100 }] }, perms);

    // Une commande payée en partie (400 sur 1 000), une non payée, une payée entièrement.
    const partial = await order(10, 400);
    const unpaid = await order(5, 0);
    await order(2, 200);
    const ordered = await getBalanceSheet(db, "2100-01-01");
    expect(ordered.supplierAdvances).toBe(600);
    expect(ordered.cash).toBeCloseTo(before.cash - 600, 2);
    expect(ordered.payables).toBeCloseTo(before.payables, 2);
    expect(ordered.stockValue).toBeCloseTo(before.stockValue, 2);
    expect(ordered.actifTotal).toBeCloseTo(before.actifTotal, 2);
    expect(ordered.equityGap).toBeCloseTo(0, 2);

    // Un règlement de la dette avant la réception grossit l'avance, pas davantage.
    const debt = (await db.select().from(schema.supplierDebts).where(eq(schema.supplierDebts.purchaseId, partial.id)))[0]!;
    await recordDebtPayment(db, { debtId: debt.id, amount: 100, method: "cash", userId: biz.admin.id }, perms);
    const repaid = await getBalanceSheet(db, "2100-01-01");
    expect(repaid.supplierAdvances).toBe(700);
    expect(repaid.payables).toBeCloseTo(before.payables, 2);
    expect(repaid.equityGap).toBeCloseTo(0, 2);

    // À la réception : le stock entre, l'avance disparaît et le reste dû devient une dette.
    const lines = await db.select().from(schema.purchaseItems).where(eq(schema.purchaseItems.purchaseId, partial.id));
    await receivePurchase(db, { purchaseId: partial.id, userId: biz.admin.id, lines: [{ purchaseItemId: lines[0]!.id, receivedQuantity: 10 }] }, perms);
    const received = await getBalanceSheet(db, "2100-01-01");
    expect(received.supplierAdvances).toBe(200);
    expect(received.payables).toBeCloseTo(before.payables + 500, 2);
    expect(received.stockValue).toBeCloseTo(before.stockValue + 1000, 2);
    expect(received.equityGap).toBeCloseTo(0, 2);
    expect(unpaid.status).toBe("ordered");
  });

  it("ignore les tickets annulés et borne les consignes à la date du bilan", async () => {
    const { db, biz, customerId, gasProductId, perms } = await dataset("balance-dates", false);
    const ticket = await createServiceOrder(db, { userId: biz.admin.id, storeId: biz.storeId, customerId, items: [{ description: "Veste", quantity: 1, unitPrice: 500 }], paymentMethod: "cash", amountPaid: 0 }, perms);
    expect((await getBalanceSheet(db, "2100-01-01")).ticketReceivables).toBe(868);
    await cancelServiceOrder(db, { orderId: ticket.id, reason: "r", userId: biz.admin.id }, perms);
    const after = await getBalanceSheet(db, "2100-01-01");
    expect(after.ticketReceivables).toBe(368);
    expect(after.equityGap).toBeCloseTo(0, 2);

    expect((await getBalanceSheet(db, "2000-01-01")).moduleLiabilities).toEqual([]);
    // Tout est rendu : plus de dette, donc plus de ligne.
    await recordCustomerReturn(db, { customerId, productId: gasProductId, storeId: biz.storeId, quantity: 2, userId: biz.admin.id }, perms);
    expect((await getBalanceSheet(db, "2100-01-01")).moduleLiabilities).toEqual([]);
  });
});

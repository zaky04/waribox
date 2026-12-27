import { MIGRATIONS, schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { getIncomeStatement } from "./AccountingService";
import { createProduct } from "./ProductsService";
import { createRefund } from "./RefundsService";
import { getTaxCollected } from "./ReportsService";
import { createSale } from "./SalesService";
import { cancelServiceOrder, createServiceOrder, listServiceOrderItems, updateServiceOrderItem, type CreateServiceOrderInput } from "./ServiceOrdersService";
import { createServiceTariff } from "./ServiceTariffsService";
import { updateSettings } from "./SettingsService";
import { addManualStockEntry } from "./StockService";
import { getVatPosition } from "./VatPaymentsService";

// Pressing : points de fidélité, TVA des tickets et prix saisis à la main.

let device: TestDevice;
let biz: SeededBusiness;
let customerId: number;
let variantId: number;
const db = () => device.db!;
const admin = () => biz.admin;
const range = { from: "2000-01-01", to: "2999-12-31" };

beforeEach(async () => {
  device = await createDevice("pressing");
  biz = await seedBusiness(db());
  await updateSettings(db(), { loyaltyPointsRatio: 0.01, taxEnabled: true, approvalDiscountThreshold: 0 }, admin().permissions);
  customerId = (await db().insert(schema.customers).values({ fullName: "Awa", syncId: "c1" }).returning().get()).id;
  const p = await createProduct(db(), { name: "Savon", purchasePrice: 400, salePrice: 1000, createdBy: admin().id }, admin().permissions);
  variantId = p.defaultVariant.id;
  await addManualStockEntry(db(), { variantId, locationId: biz.locations.surface, quantity: 10, note: "stock de départ", userId: admin().id }, admin().permissions);
}, 60_000);

afterEach(releaseDevices);

const ticket = (extra: Partial<CreateServiceOrderInput> = {}, permissions = admin().permissions, userId = admin().id) =>
  createServiceOrder(
    db(),
    { userId, storeId: biz.storeId, customerId, items: [{ description: "Costume", quantity: 1, unitPrice: 50_000, taxRate: 18 }], paymentMethod: "cash", ...extra },
    permissions,
  );
const sale = () =>
  createSale(
    db(),
    { userId: admin().id, storeId: biz.storeId, customerId, saleMode: "pos", surfaceLocationId: biz.locations.surface, items: [{ variantId, quantity: 1, unitPrice: 1000 }], paymentMethod: "cash", amountPaid: 1000 },
    admin().permissions,
  );
const points = async () => {
  const c = (await db().select().from(schema.customers).where(eq(schema.customers.id, customerId)).get())!;
  return [c.loyaltyPoints, c.lifetimeLoyaltyPoints];
};
const refundAll = async (saleId: number) => {
  const [item] = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
  await createRefund(db(), { saleId, userId: admin().id, reason: "retour", method: "cash", items: [{ saleItemId: item!.id, quantity: 1, restock: false }] }, admin().permissions);
};
const migrate89 = async () => {
  for (const statement of MIGRATIONS.find((m) => m.id === 89)!.statements) await db().run(sql.raw(statement));
};

describe("points de fidélité des tickets", { timeout: 60_000 }, () => {
  it("rembourser la vente n°1 ne reprend pas les points du ticket n°1", async () => {
    const order = await ticket();
    const s = await sale();
    expect([order.id, s.id]).toEqual([1, 1]);
    expect(await points()).toEqual([510, 510]);
    await refundAll(s.id);
    expect(await points()).toEqual([500, 500]);
  });

  it("annuler un ticket reprend ses points, une seule fois", async () => {
    await sale();
    const order = await ticket();
    await cancelServiceOrder(db(), { orderId: order.id, userId: admin().id, reason: "erreur" }, admin().permissions);
    expect(await points()).toEqual([10, 10]);
  });

  it("des points déjà dépensés ne rendent pas le solde négatif", async () => {
    const order = await ticket();
    await db().update(schema.customers).set({ loyaltyPoints: 100 }).where(eq(schema.customers.id, customerId));
    await cancelServiceOrder(db(), { orderId: order.id, userId: admin().id, reason: "erreur" }, admin().permissions);
    expect(await points()).toEqual([0, 0]);
  });

  // Reproduit les lignes écrites avant la correction (raison 'purchase', reprise calculée sur la vente ET le ticket).
  const asBefore = async () => {
    await db().update(schema.loyaltyTransactions).set({ reason: "purchase" }).where(eq(schema.loyaltyTransactions.reason, "service_order"));
  };

  it("migration : sépare les anciennes lignes et rend les points repris à tort", async () => {
    await ticket();
    const s = await sale();
    await asBefore();
    await refundAll(s.id);
    expect(await points()).toEqual([0, 0]);

    await migrate89();
    expect(await points()).toEqual([500, 500]);
    const rows = await db().select().from(schema.loyaltyTransactions).orderBy(schema.loyaltyTransactions.id);
    expect(rows.map((r) => [r.reason, r.pointsDelta])).toEqual([
      ["service_order", 500],
      ["purchase", 10],
      ["refund_reversal", -510],
      ["refund_reversal", 500],
    ]);
  });

  it("migration : reconnaît un ticket sans journal et reprend les points d'un ticket déjà annulé", async () => {
    const order = await ticket();
    await asBefore();
    await db().update(schema.serviceOrders).set({ cancelledAt: "2026-01-01 10:00:00" }).where(eq(schema.serviceOrders.id, order.id));
    await db().delete(schema.auditLog);
    await migrate89();
    expect(await points()).toEqual([0, 0]);
    expect((await db().select().from(schema.loyaltyTransactions)).map((r) => r.reason)).toEqual(["service_order", "service_order_cancel"]);
  });
});

describe("TVA des tickets", { timeout: 60_000 }, () => {
  it("le rapport TVA égale le bilan et le compte de résultat ne la retire qu'une fois", async () => {
    await ticket();
    const report = await getTaxCollected(db(), range);
    expect(report.totalTaxCollected).toBeCloseTo(7627.12, 2);
    expect(report.serviceTaxTotal).toBeCloseTo(7627.12, 2);
    expect(report.taxableRevenue).toBe(50_000);
    expect(report.byDay).toHaveLength(1);
    expect((await getVatPosition(db(), "2999-12-31")).collected).toBeCloseTo(report.totalTaxCollected, 2);
    const income = await getIncomeStatement(db(), range);
    expect(income.salesRevenue).toBeCloseTo(0, 6);
    expect(income.revenue).toBeCloseTo(50_000 - 7627.12, 2);
  });

  it("un ticket annulé ne compte pas, et le filtre de boutique s'applique", async () => {
    const order = await ticket();
    expect((await getTaxCollected(db(), range, biz.storeId + 1)).totalTaxCollected).toBe(0);
    await cancelServiceOrder(db(), { orderId: order.id, userId: admin().id, reason: "erreur" }, admin().permissions);
    expect((await getTaxCollected(db(), range)).totalTaxCollected).toBe(0);
  });
});

describe("prix saisi à la main", { timeout: 60_000 }, () => {
  const manual = (description: string, unitPrice: number) => ({ items: [{ description, quantity: 2, unitPrice }] });
  const asCashier = (extra: Partial<CreateServiceOrderInput>) => ticket(extra, biz.cashier.permissions, biz.cashier.id);

  beforeEach(async () => {
    await createServiceTariff(db(), { name: "Chemise Repassée", price: 500 }, admin().permissions);
  });

  it("sous le tarif du même nom : approbation ; sans tarif de ce nom : libre", async () => {
    await expect(asCashier(manual("  chemise  repassee ", 100))).rejects.toMatchObject({ name: "ApprovalRequiredError", kind: "discount", amount: 800 });
    await asCashier(manual("chemise repassee", 500));
    await asCashier(manual("Rideau", 100));
  });

  it("baisser après coup un prix non encaissé demande l'approbation", async () => {
    const order = await ticket({ ...manual("Rideau", 1000), amountPaid: 0, paymentMethod: "credit" });
    const [item] = await listServiceOrderItems(db(), order.id);
    // Gérant autorisé à corriger les tickets, mais pas à accorder une remise.
    const editor = { ...biz.cashier.permissions, edit_service_orders: true };
    const change = (unitPrice: number) => updateServiceOrderItem(db(), item!.id, { unitPrice }, biz.cashier.id, editor);
    await expect(change(100)).rejects.toMatchObject({ name: "ApprovalRequiredError", kind: "discount", amount: 1800 });
    await change(1200);
  });

  it("baisser après coup sous le tarif demande l'approbation, corriger sans baisser non", async () => {
    const order = await ticket({ ...manual("Chemise repassée", 500), amountPaid: 0, paymentMethod: "credit" });
    const [item] = await listServiceOrderItems(db(), order.id);
    const editor = { ...biz.cashier.permissions, edit_service_orders: true };
    await updateServiceOrderItem(db(), item!.id, { quantity: 3 }, biz.cashier.id, editor);
    await expect(updateServiceOrderItem(db(), item!.id, { unitPrice: 400 }, biz.cashier.id, editor)).rejects.toMatchObject({ kind: "discount", amount: 300 });
  });
});

import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProduct } from "../services/ProductsService";
import { createRefund } from "../services/RefundsService";
import { createSale } from "../services/SalesService";
import { getJournalVentes } from "../services/SyscohadaService";
import { addManualStockEntry } from "../services/StockService";
import { createNetwork, type Network, type Relay } from "../test/twoDevices";

let net: Network;
let phone: Relay;
let variantId = 0;
const today = new Date().toISOString().slice(0, 10);

const sell = (db: Parameters<typeof createSale>[0]) =>
  createSale(db, { userId: net.biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 2, unitPrice: 1000 }], paymentMethod: "cash", surfaceLocationId: net.biz.locations.surface, storeId: net.biz.storeId }, net.biz.admin.permissions);

const payments = (target: Relay | Network["master"]) =>
  net.read(target, async (db) => (await db.select().from(schema.payments).where(eq(schema.payments.referenceType, "sale"))).map((p) => [p.syncId, p.amount, p.method]));
const journal = (target: Relay | Network["master"]) =>
  net.read(target, async (db) => (await getJournalVentes(db, { from: today, to: today })).map((l) => [l.piece, l.compte, l.debit, l.credit]));

beforeAll(async () => {
  net = await createNetwork(async (db, biz) => {
    const created = await createProduct(db, { name: "Savon", purchasePrice: 400, salePrice: 1000, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = created.defaultVariant.id;
    await addManualStockEntry(db, { variantId, locationId: biz.locations.surface, quantity: 100, userId: biz.admin.id, note: "départ" }, biz.admin.permissions);
  });
  phone = await net.addRelay("phone");
});
afterAll(() => net.dispose());

describe("paiements des ventes faites sur le Maître", () => {
  it("l'appareil relié reçoit la ligne de paiement et son journal des ventes égale celui du Maître", async () => {
    const sale = await net.on(net.master, (db) => sell(db));
    await net.refresh(phone);
    await net.on(net.master, async (db) => {
      const items = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
      await createRefund(db, { saleId: sale.id, items: [{ saleItemId: items[0]!.id, quantity: 1, restock: true }], reason: "x", method: "cash", userId: net.biz.admin.id }, net.biz.admin.permissions);
    });
    await net.refresh(phone);
    expect(await payments(phone)).toEqual(await payments(net.master));
    expect((await payments(phone)).length).toBe(1);
    expect(await journal(phone)).toEqual(await journal(net.master));
    const refundPay = (target: Relay | Network["master"]) =>
      net.read(target, async (db) => (await db.select().from(schema.payments).where(eq(schema.payments.referenceType, "refund"))).map((p) => [p.syncId, p.amount]));
    expect(await refundPay(phone)).toEqual(await refundPay(net.master));
    expect((await refundPay(phone)).length).toBe(1);
  });

  it("un remboursement fait sur l'appareil relié n'y est pas compté deux fois", async () => {
    const sale = await net.on(net.master, (db) => sell(db));
    await net.refresh(phone);
    await net.on(phone, async (db) => {
      const items = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, (await db.select().from(schema.sales).where(eq(schema.sales.syncId, sale.syncId!)).get())!.id));
      const local = (await db.select().from(schema.sales).where(eq(schema.sales.syncId, sale.syncId!)).get())!;
      await createRefund(db, { saleId: local.id, items: [{ saleItemId: items[0]!.id, quantity: 1, restock: true }], reason: "x", method: "cash", userId: net.biz.admin.id }, net.biz.admin.permissions);
    });
    await net.refresh(phone);
    const refundPay = (target: Relay | Network["master"]) =>
      net.read(target, async (db) => (await db.select().from(schema.payments).where(eq(schema.payments.referenceType, "refund"))).map((p) => [p.syncId, p.amount]).sort());
    expect(await refundPay(phone)).toEqual(await refundPay(net.master));
    expect(await journal(phone)).toEqual(await journal(net.master));
  });
});

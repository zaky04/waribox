import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordCreditRepayment } from "../services/CreditsService";
import { recordDebtPayment } from "../services/DebtsService";
import { createProduct } from "../services/ProductsService";
import { createPurchase } from "../services/PurchasesService";
import { createSale } from "../services/SalesService";
import { updateSettings } from "../services/SettingsService";
import { addManualStockEntry } from "../services/StockService";
import { createSupplier } from "../services/SuppliersService";
import { createNetwork, type Network, type Relay } from "../test/twoDevices";
import { onSyncEvent, type SyncEvent } from "./syncEvents";

let net: Network;
let phone: Relay;
let tablet: Relay;
let variantId = 0;
let supplierId = 0;
let creditSync = "";
let debtSync = "";

type Db = Parameters<typeof createSale>[0];
const all = (target: Relay | Network["master"]) =>
  net.read(target, async (db) => ({
    credit: (await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.syncId, creditSync)).get())!,
    debt: (await db.select().from(schema.supplierDebts).where(eq(schema.supplierDebts.syncId, debtSync)).get())!,
    repayments: await db.select().from(schema.creditRepayments),
    payments: await db.select().from(schema.supplierDebtPayments),
  }));

const repay = async (db: Db, amount: number, userId = net.biz.admin.id) => {
  const credit = (await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.syncId, creditSync)).get())!;
  return recordCreditRepayment(db, { creditId: credit.id, amount, userId }, net.biz.admin.permissions);
};
const payDebt = async (db: Db, amount: number, userId = net.biz.admin.id) => {
  const debt = (await db.select().from(schema.supplierDebts).where(eq(schema.supplierDebts.syncId, debtSync)).get())!;
  return recordDebtPayment(db, { debtId: debt.id, amount, userId }, net.biz.admin.permissions);
};

beforeAll(async () => {
  net = await createNetwork(async (db, biz) => {
    const created = await createProduct(db, { name: "Savon", purchasePrice: 400, salePrice: 1000, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = created.defaultVariant.id;
    await addManualStockEntry(db, { variantId, locationId: biz.locations.surface, quantity: 100, userId: biz.admin.id, note: "départ" }, biz.admin.permissions);
    supplierId = (await createSupplier(db, { name: "Grossiste", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  });
  // Créance et dette créées sur le Maître avant tout appairage.
  await net.on(net.master, async (db) => {
    const sale = await createSale(db, { userId: net.biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 5, unitPrice: 1000 }], paymentMethod: "cash", amountPaid: 0, newCustomerName: "Awa", surfaceLocationId: net.biz.locations.surface, storeId: net.biz.storeId }, net.biz.admin.permissions);
    creditSync = (await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, sale.id)).get())!.syncId!;
    const purchase = await createPurchase(db, { userId: net.biz.admin.id, supplierId, items: [{ variantId, quantity: 10, unitCost: 400 }], paymentMethod: "cash", amountPaid: 0, storeId: net.biz.storeId }, net.biz.admin.permissions);
    debtSync = (await db.select().from(schema.supplierDebts).where(eq(schema.supplierDebts.purchaseId, purchase.id)).get())!.syncId!;
  });
  phone = await net.addRelay("phone");
  tablet = await net.addRelay("tablet");
});

afterAll(() => net.dispose());

describe("règlements de créances et de dettes entre appareils", () => {
  it("un appareil relié voit les soldes ouverts du Maître et les règle", async () => {
    expect((await all(phone)).credit.remainingBalance).toBe(5000);
    expect((await all(phone)).debt.remainingBalance).toBe(4000);
    await net.on(phone, (db) => repay(db, 2000));
    await net.on(phone, (db) => payDebt(db, 1000));
    expect(await net.rejected(phone)).toEqual([]);
    const m = await all(net.master);
    expect([m.credit.remainingBalance, m.debt.remainingBalance]).toEqual([3000, 3000]);
    expect(m.repayments.map((r) => [r.amount, r.receivedBy, r.method])).toEqual([[2000, net.biz.admin.id, "cash"]]);
    await net.refresh(tablet);
    const t = await all(tablet);
    expect([t.credit.remainingBalance, t.debt.remainingBalance, t.repayments.length, t.payments.length]).toEqual([3000, 3000, 1, 1]);
  });

  it("un renvoi ne règle pas deux fois", async () => {
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    await net.on(phone, (db) => repay(db, 500));
    await net.on(phone, (db) => payDebt(db, 500));
    off();
    for (const event of events.filter((e) => e.type !== "approvalRequest.created")) await net.resend(phone, event);
    const m = await all(net.master);
    expect([m.credit.remainingBalance, m.debt.remainingBalance]).toEqual([2500, 2500]);
    expect(await net.rejected(phone)).toEqual([]);
  });

  it("deux appareils hors connexion règlent la même créance : le trop-perçu est refusé, les soldes se réalignent", async () => {
    await net.setOnline(phone, false);
    await net.setOnline(tablet, false);
    await net.on(phone, (db) => repay(db, 2500));
    await net.on(tablet, (db) => repay(db, 2000));
    await net.on(tablet, (db) => payDebt(db, 500));
    await net.setOnline(phone, true);
    await net.setOnline(tablet, true);
    const m = await all(net.master);
    expect([m.credit.remainingBalance, m.credit.status, m.debt.remainingBalance]).toEqual([0, "settled", 2000]);
    expect(await net.rejected(tablet)).toHaveLength(1);
    expect((await all(tablet)).credit.remainingBalance).toBe(0);
    expect((await all(tablet)).debt.remainingBalance).toBe(2000);
  });

  it("un règlement fait sur le Maître arrive sur l'appareil relié, même quand il solde la dette", async () => {
    await net.on(net.master, (db) => payDebt(db, 1500));
    await net.refresh(phone);
    expect((await all(phone)).debt.remainingBalance).toBe(500);
    await net.on(net.master, (db) => payDebt(db, 500));
    await net.refresh(phone);
    expect((await all(phone)).debt.status).toBe("settled");
  });

  it("le seuil d'approbation des paiements et le droit sont revérifiés par le Maître", async () => {
    await net.on(net.master, async (db) => {
      const sale = await createPurchase(db, { userId: net.biz.admin.id, supplierId, items: [{ variantId, quantity: 100, unitCost: 400 }], paymentMethod: "cash", amountPaid: 0, storeId: net.biz.storeId }, net.biz.admin.permissions);
      debtSync = (await db.select().from(schema.supplierDebts).where(eq(schema.supplierDebts.purchaseId, sale.id)).get())!.syncId!;
      await updateSettings(db, { approvalPaymentThreshold: 100 }, net.biz.admin.permissions);
    });
    await net.refresh(phone);
    // L'appareil s'accorde les droits d'un administrateur ; le Maître juge sur l'utilisateur annoncé.
    await net.on(phone, (db) => payDebt(db, 10000, net.biz.cashier.id));
    expect((await all(net.master)).debt.remainingBalance).toBe(40000);
    expect(await net.rejected(phone)).toHaveLength(1);
  });
});

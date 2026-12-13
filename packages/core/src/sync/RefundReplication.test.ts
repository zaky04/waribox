import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MasterOnlyError } from "../domain/relayGuard";
import "../modules/gas/GasSaleExtension";
import { recordCreditRepayment } from "../services/CreditsService";
import { createProduct } from "../services/ProductsService";
import { createRefund } from "../services/RefundsService";
import { createSale } from "../services/SalesService";
import { addManualStockEntry, getStockLevels } from "../services/StockService";
import { createNetwork, type Network, type Relay } from "../test/twoDevices";
import { onSyncEvent, type SyncEvent } from "./syncEvents";

let net: Network;
let phone: Relay;
let tablet: Relay;
let variantId = 0;

const sell = (db: Parameters<typeof createSale>[0], quantity: number, extra: Partial<Parameters<typeof createSale>[1]> = {}) =>
  createSale(
    db,
    { userId: net.biz.admin.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice: 1000 }], paymentMethod: "cash", surfaceLocationId: net.biz.locations.surface, storeId: net.biz.storeId, ...extra },
    net.biz.admin.permissions,
  );

const itemOf = async (db: Parameters<typeof createSale>[0], saleSyncId: string) => {
  const sale = (await db.select().from(schema.sales).where(eq(schema.sales.syncId, saleSyncId)).get())!;
  const item = (await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)).get())!;
  return { sale, item };
};

const refund = (db: Parameters<typeof createSale>[0], saleSyncId: string, quantity: number) =>
  itemOf(db, saleSyncId).then(({ sale, item }) =>
    createRefund(db, { saleId: sale.id, items: [{ saleItemId: item.id, quantity, restock: true }], reason: "abîmé", method: "cash", userId: net.biz.admin.id }, net.biz.admin.permissions),
  );

const stock = (target: Relay | Network["master"]) =>
  net.read(target, async (db) => (await getStockLevels(db, net.biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0));

const refunds = (target: Relay | Network["master"]) => net.read(target, (db) => db.select().from(schema.refunds));

let beforePairing = "";

beforeAll(async () => {
  net = await createNetwork(async (db, biz) => {
    const created = await createProduct(db, { name: "Savon", purchasePrice: 400, salePrice: 1000, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = created.defaultVariant.id;
    await addManualStockEntry(db, { variantId, locationId: biz.locations.surface, quantity: 100, userId: biz.admin.id, note: "départ" }, biz.admin.permissions);
  });
  beforePairing = (await net.on(net.master, (db) => sell(db, 3))).syncId!;
  phone = await net.addRelay("phone");
  tablet = await net.addRelay("tablet");
});

afterAll(() => net.dispose());

describe("remboursements entre appareils", () => {
  it("un appareil relié rembourse une vente faite sur le Maître AVANT son appairage", async () => {
    await net.on(phone, (db) => refund(db, beforePairing, 1));
    expect(await net.rejected(phone)).toEqual([]);
    const [mine] = await refunds(net.master);
    expect(mine!.total).toBe(1000);
    const paid = await net.read(net.master, (db) => db.select().from(schema.payments).where(eq(schema.payments.referenceType, "refund")));
    expect(paid.map((p) => [p.amount, p.method, p.receivedBy])).toEqual([[1000, "cash", net.biz.admin.id]]);
    expect(await stock(net.master)).toBe(98);
    await net.refresh(phone);
    expect(await stock(phone)).toBe(98);
    expect(await refunds(phone)).toHaveLength(1);
  });

  it("l'autre appareil voit ce remboursement, et ne peut plus rendre que le reste", async () => {
    await net.refresh(tablet);
    expect(await refunds(tablet)).toHaveLength(1);
    await expect(net.on(tablet, (db) => refund(db, beforePairing, 3))).rejects.toThrow();
  });

  it("un renvoi après un accusé perdu ne rembourse pas deux fois", async () => {
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    await net.on(phone, (db) => refund(db, beforePairing, 1));
    off();
    const before = { refunds: (await refunds(net.master)).length, stock: await stock(net.master) };
    await net.resend(phone, events.find((e) => e.type === "refund.created")!);
    expect({ refunds: (await refunds(net.master)).length, stock: await stock(net.master) }).toEqual(before);
    expect(await net.rejected(phone)).toEqual([]);
  });

  it("deux appareils hors connexion rendent le même article : le second est refusé, et se réaligne", async () => {
    const sale = (await net.on(net.master, (db) => sell(db, 1))).syncId!;
    await net.refresh(phone);
    await net.refresh(tablet);
    await net.setOnline(phone, false);
    await net.setOnline(tablet, false);
    await net.on(phone, (db) => refund(db, sale, 1));
    await net.on(tablet, (db) => refund(db, sale, 1));
    const count = (await refunds(net.master)).length;
    await net.setOnline(phone, true);
    await net.setOnline(tablet, true);
    expect((await refunds(net.master)).length).toBe(count + 1);
    expect(await net.rejected(phone)).toEqual([]);
    expect(await net.rejected(tablet)).toHaveLength(1);
    await net.refresh(tablet);
    expect(await stock(tablet)).toBe(await stock(net.master));
  });

  it("vente puis remboursement faits hors connexion arrivent dans l'ordre", async () => {
    await net.setOnline(phone, false);
    const sale = (await net.on(phone, (db) => sell(db, 2))).syncId!;
    await net.on(phone, (db) => refund(db, sale, 1));
    const before = await stock(net.master);
    await net.setOnline(phone, true);
    expect(await stock(net.master)).toBe(before - 1);
    expect(await stock(phone)).toBe(before - 1);
  });

  it("un remboursement fait sur le Maître arrive sur les appareils reliés, statut de la vente compris", async () => {
    const sale = (await net.on(net.master, (db) => sell(db, 2))).syncId!;
    await net.refresh(phone);
    await net.on(net.master, (db) => refund(db, sale, 2));
    await net.refresh(phone);
    const row = await net.read(phone, (db) => db.select().from(schema.sales).where(eq(schema.sales.syncId, sale)).get());
    expect(row!.status).toBe("refunded");
    expect(await stock(phone)).toBe(await stock(net.master));
  });

  it("créance réglée chez le Maître entre-temps : le Maître refuse le remboursement au montant différent", async () => {
    const sale = (await net.on(net.master, (db) => sell(db, 1, { newCustomerName: "Awa", amountPaid: 0 }))).syncId!;
    await net.refresh(phone);
    await net.setOnline(phone, false);
    await net.on(phone, (db) => refund(db, sale, 1)); // à crédit ici : aucun argent rendu
    await net.on(net.master, async (db) => {
      const { sale: s } = await itemOf(db, sale);
      const credit = (await db.select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, s.id)).get())!;
      await recordCreditRepayment(db, { creditId: credit.id, amount: 1000, userId: net.biz.admin.id }, net.biz.admin.permissions);
    });
    const count = (await refunds(net.master)).length;
    await net.setOnline(phone, true);
    expect((await refunds(net.master)).length).toBe(count);
    expect((await net.rejected(phone)).at(-1)).toMatch(/Remboursement refusé/);
  });

  it("le Maître refuse l'opération d'un utilisateur sans le droit de rembourser", async () => {
    const sale = (await net.on(net.master, (db) => sell(db, 1))).syncId!;
    await net.refresh(tablet);
    const rejectedBefore = (await net.rejected(tablet)).length;
    const count = (await refunds(net.master)).length;
    // L'appareil s'accorde un droit que l'utilisateur n'a pas.
    await net.on(tablet, async (db) => {
      const { sale: s, item } = await itemOf(db, sale);
      await createRefund(db, { saleId: s.id, items: [{ saleItemId: item.id, quantity: 1, restock: false }], reason: "x", method: "cash", userId: net.biz.cashier.id }, net.biz.admin.permissions);
    });
    expect((await refunds(net.master)).length).toBe(count);
    expect((await net.rejected(tablet)).length).toBe(rejectedBefore + 1);
  });

  it("dépôt de gaz : le remboursement reste sur le Maître", async () => {
    const sale = (await net.on(net.master, (db) => sell(db, 1))).syncId!;
    await net.on(net.master, (db) => db.update(schema.businessSettings).set({ sectorType: "gaz" }).run());
    await net.refresh(phone);
    await expect(net.on(phone, (db) => refund(db, sale, 1))).rejects.toThrow(MasterOnlyError);
    await net.on(net.master, (db) => db.update(schema.businessSettings).set({ sectorType: null }).run());
  });
});

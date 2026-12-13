import { schema } from "@gestion-boutique/database";
import { isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeSession, getActiveSession, getExpectedCashAmount, openSession } from "../services/CashSessionService";
import { createExpense } from "../services/ExpensesService";
import { createProduct } from "../services/ProductsService";
import { createSale } from "../services/SalesService";
import { updateSettings } from "../services/SettingsService";
import { addManualStockEntry } from "../services/StockService";
import { createNetwork, type Network, type Relay } from "../test/twoDevices";
import { onSyncEvent, type SyncEvent } from "./syncEvents";

let net: Network;
let phone: Relay;
let variantId = 0;
type Db = Parameters<typeof createSale>[0];

const open = (db: Db, amount: number, user = net.biz.cashier) => openSession(db, { userId: user.id, storeId: net.biz.storeId, openingAmount: amount }, user.permissions);
const sell = (db: Db, quantity: number, user = net.biz.cashier) =>
  createSale(
    db,
    { userId: user.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice: 1000 }], paymentMethod: "cash", surfaceLocationId: net.biz.locations.surface, storeId: net.biz.storeId },
    user.permissions,
  );
const close = async (db: Db, amount: number, user = net.biz.cashier) => {
  const session = (await getActiveSession(db, user.id, net.biz.storeId))!;
  return closeSession(db, { sessionId: session.id, closingAmount: amount }, user.permissions);
};
const sessions = (target: Relay | Network["master"]) => net.read(target, (db) => db.select().from(schema.cashSessions).orderBy(schema.cashSessions.openedAt, schema.cashSessions.id));

beforeAll(async () => {
  net = await createNetwork(async (db, biz) => {
    const created = await createProduct(db, { name: "Savon", purchasePrice: 400, salePrice: 1000, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = created.defaultVariant.id;
    await updateSettings(db, { approvalExpenseThreshold: 1000 }, biz.admin.permissions);
    await addManualStockEntry(db, { variantId, locationId: biz.locations.surface, quantity: 100, userId: biz.admin.id, note: "départ" }, biz.admin.permissions);
  });
  phone = await net.addRelay("phone");
});

afterAll(() => net.dispose());

describe("sessions de caisse entre appareils", () => {
  it("une journée hors connexion (ouverture, vente, dépense, clôture) arrive au Maître avec le même écart", async () => {
    await net.setOnline(phone, false);
    await net.on(phone, (db) => open(db, 5000, net.biz.manager));
    await net.on(phone, (db) => sell(db, 2, net.biz.manager));
    await net.on(phone, (db) => createExpense(db, { category: "Eau", amount: 300, expenseDate: "2026-10-31", paymentMethod: "cash", userId: net.biz.manager.id, storeId: net.biz.storeId }, net.biz.manager.permissions));
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    const local = await net.on(phone, (db) => close(db, 6500, net.biz.manager));
    off();
    expect([local.expectedAmount, local.difference]).toEqual([6700, -200]);
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toEqual([]);
    const [mine] = await sessions(net.master);
    expect([mine!.openingAmount, mine!.expectedAmount, mine!.closingAmount, mine!.closedAt]).toEqual([5000, 6700, 6500, local.session.closedAt]);
    // Renvoi de la clôture : rien ne change, rien n'est refusé.
    await net.resend(phone, events[0]!);
    expect(await sessions(net.master)).toHaveLength(1);
    expect(await net.rejected(phone)).toEqual([]);
  });

  it("l'appareil relié voit la caisse ouverte sur le Maître et ses encaissements y comptent", async () => {
    await net.on(net.master, (db) => open(db, 1000));
    await net.refresh(phone);
    await net.on(phone, (db) => sell(db, 1));
    const expected = await net.read(net.master, async (db) => getExpectedCashAmount(db, (await getActiveSession(db, net.biz.cashier.id, net.biz.storeId))!));
    expect(expected).toBe(2000);
  });

  it("une seconde ouverture hors connexion ne crée pas de seconde caisse ; sa clôture ferme celle du Maître", async () => {
    await net.on(phone, (db) => close(db, 2000));
    await net.refresh(phone);
    await net.setOnline(phone, false);
    await net.on(net.master, (db) => open(db, 3000));
    await net.on(phone, (db) => open(db, 999));
    await net.setOnline(phone, true);
    expect((await net.read(net.master, (db) => db.select().from(schema.cashSessions).where(isNull(schema.cashSessions.closedAt)))).map((s) => s.openingAmount)).toEqual([3000]);
    expect((await net.read(phone, (db) => db.select().from(schema.cashSessions).where(isNull(schema.cashSessions.closedAt)))).map((s) => s.openingAmount)).toEqual([3000]);
    await net.on(phone, (db) => close(db, 3000));
    expect(await net.read(net.master, (db) => db.select().from(schema.cashSessions).where(isNull(schema.cashSessions.closedAt)))).toEqual([]);
    expect(await net.rejected(phone)).toEqual([]);
  });

  it("clôturer une caisse déjà clôturée sur le Maître est refusé, et l'appareil relié reprend celle du Maître", async () => {
    await net.on(net.master, (db) => open(db, 100));
    await net.refresh(phone);
    await net.setOnline(phone, false);
    await net.on(net.master, (db) => close(db, 100));
    await net.on(phone, (db) => close(db, 50));
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toHaveLength(1);
    expect((await sessions(net.master)).at(-1)!.closingAmount).toBe(100);
    expect((await sessions(phone)).at(-1)!.closingAmount).toBe(100);
  });
});

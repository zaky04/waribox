import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordDebtPayment } from "../services/DebtsService";
import { createProduct } from "../services/ProductsService";
import { createPurchase, receivePurchase, listPurchaseItems, type CreatePurchaseInput } from "../services/PurchasesService";
import { updateSettings } from "../services/SettingsService";
import { getStockLevels } from "../services/StockService";
import { createSupplier } from "../services/SuppliersService";
import { createNetwork, type Network, type Relay } from "../test/twoDevices";
import { onSyncEvent, type SyncEvent } from "./syncEvents";

let net: Network;
let phone: Relay;
let variantId = 0;
let supplierId = 0;
type Db = Parameters<typeof createPurchase>[0];

const buy = (db: Db, quantity: number, extra: Partial<CreatePurchaseInput> = {}) =>
  createPurchase(
    db,
    { userId: net.biz.manager.id, supplierId, storeId: net.biz.storeId, items: [{ variantId, quantity, unitCost: 400 }], paymentMethod: "cash", ...extra },
    net.biz.manager.permissions,
  );
const purchases = (target: Relay | Network["master"]) => net.read(target, (db) => db.select().from(schema.purchases).orderBy(schema.purchases.id));
const debts = (target: Relay | Network["master"]) => net.read(target, (db) => db.select().from(schema.supplierDebts).orderBy(schema.supplierDebts.id));
const stock = (target: Relay | Network["master"]) =>
  net.read(target, async (db) => (await getStockLevels(db)).filter((s) => s.variantId === variantId).reduce((sum, s) => sum + s.quantity, 0));
const captured = async <T>(run: () => Promise<T>) => {
  const events: SyncEvent[] = [];
  const off = onSyncEvent((e) => events.push(e));
  try {
    return { result: await run(), events };
  } finally {
    off();
  }
};

beforeAll(async () => {
  net = await createNetwork(async (db, biz) => {
    const created = await createProduct(db, { name: "Riz", purchasePrice: 400, salePrice: 600, createdBy: biz.admin.id }, biz.admin.permissions);
    variantId = created.defaultVariant.id;
    supplierId = (await createSupplier(db, { name: "Grossiste" }, biz.admin.permissions)).id;
    await updateSettings(db, { approvalStockThreshold: 1_000_000, approvalPaymentThreshold: 1_000_000 }, biz.admin.permissions);
  });
  phone = await net.addRelay("phone");
});

afterAll(() => net.dispose());

describe("achats et réceptions entre appareils", () => {
  it("un achat à crédit saisi hors connexion arrive une seule fois : stock, dette et paiement", async () => {
    await net.setOnline(phone, false);
    const { events } = await captured(() => net.on(phone, (db) => buy(db, 10, { amountPaid: 1000, invoiceReference: "F-1" })));
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toEqual([]);
    expect(await stock(net.master)).toBe(10);
    await net.resend(phone, events.find((e) => e.type === "purchase.created")!);
    expect(await purchases(net.master)).toHaveLength(1);
    expect(await stock(net.master)).toBe(10);
    expect((await debts(net.master)).map((d) => d.remainingBalance)).toEqual([3000]);
    await net.refresh(phone);
    expect(await stock(phone)).toBe(10);
    expect((await debts(phone)).map((d) => d.remainingBalance)).toEqual([3000]);
  });

  it("la dette née hors connexion se règle ensuite depuis l'appareil relié", async () => {
    const [debt] = await debts(phone);
    await net.on(phone, (db) => recordDebtPayment(db, { debtId: debt!.id, amount: 500, method: "cash", userId: net.biz.manager.id }, net.biz.manager.permissions));
    expect((await debts(net.master))[0]!.remainingBalance).toBe(2500);
  });

  it("la même facture déjà saisie sur le Maître est refusée, et son stock n'est compté qu'une fois", async () => {
    await net.setOnline(phone, false);
    await net.on(net.master, (db) => buy(db, 5, { invoiceReference: "F-2" }));
    await net.on(phone, (db) => buy(db, 5, { invoiceReference: "F-2" }));
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toHaveLength(1);
    expect(await stock(net.master)).toBe(15);
    expect(await stock(phone)).toBe(15);
  });

  it("une commande du Maître réceptionnée sur l'appareil relié entre une seule fois en stock", async () => {
    await net.on(net.master, (db) => updateSettings(db, { requirePurchaseReceipt: true }, net.biz.admin.permissions));
    const order = await net.on(net.master, (db) => buy(db, 8));
    await net.refresh(phone);
    const receive = async (db: Db, received: number) => {
      const local = (await db.select().from(schema.purchases).where(eq(schema.purchases.number, order.number)).get())!;
      const [item] = await listPurchaseItems(db, local.id);
      return receivePurchase(db, { purchaseId: local.id, userId: net.biz.manager.id, lines: [{ purchaseItemId: item!.id, receivedQuantity: received }] }, net.biz.manager.permissions);
    };
    const { events } = await captured(() => net.on(phone, (db) => receive(db, 7)));
    expect(await stock(net.master)).toBe(22);
    await net.resend(phone, events.find((e) => e.type === "purchase.received")!);
    expect(await stock(net.master)).toBe(22);
    expect((await purchases(net.master)).at(-1)!.status).toBe("received");
    expect(await net.rejected(phone)).toHaveLength(1); // toujours le seul refus du test précédent
  });

  it("deux réceptions de la même commande : la première arrivée l'emporte", async () => {
    const order = await net.on(net.master, (db) => buy(db, 4));
    await net.refresh(phone);
    const receive = async (db: Db, userId: number, permissions: typeof net.biz.manager.permissions) => {
      const local = (await db.select().from(schema.purchases).where(eq(schema.purchases.number, order.number)).get())!;
      const [item] = await listPurchaseItems(db, local.id);
      return receivePurchase(db, { purchaseId: local.id, userId, lines: [{ purchaseItemId: item!.id, receivedQuantity: 4 }] }, permissions);
    };
    await net.setOnline(phone, false);
    await net.on(net.master, (db) => receive(db, net.biz.admin.id, net.biz.admin.permissions));
    await net.on(phone, (db) => receive(db, net.biz.manager.id, net.biz.manager.permissions));
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toHaveLength(2);
    expect(await stock(net.master)).toBe(26);
    expect(await stock(phone)).toBe(26);
  });

  it("un achat saisi sans réception contrôlée est refusé si le Maître l'exige désormais", async () => {
    await net.on(net.master, (db) => updateSettings(db, { requirePurchaseReceipt: false }, net.biz.admin.permissions));
    await net.refresh(phone);
    await net.setOnline(phone, false);
    await net.on(net.master, (db) => updateSettings(db, { requirePurchaseReceipt: true }, net.biz.admin.permissions));
    await net.on(phone, (db) => buy(db, 3));
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toHaveLength(3);
    expect(await stock(net.master)).toBe(26);
  });
});

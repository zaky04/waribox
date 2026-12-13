import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordCreditRepayment } from "../services/CreditsService";
import {
  cancelServiceOrder,
  createServiceOrder,
  getServiceOrderBalanceDue,
  listServiceOrderItems,
  recordServiceOrderPayment,
  updateServiceOrder,
  updateServiceOrderItem,
  updateServiceOrderItemStatus,
  type CreateServiceOrderInput,
} from "../services/ServiceOrdersService";
import { createServiceTariff } from "../services/ServiceTariffsService";
import { updateSettings } from "../services/SettingsService";
import { createNetwork, type Network, type Relay } from "../test/twoDevices";
import { onSyncEvent, type SyncEvent } from "./syncEvents";

let net: Network;
let phone: Relay;
let tariffId = 0;
type Db = Parameters<typeof createServiceOrder>[0];

const admin = () => net.biz.admin;
const ticket = (db: Db, extra: Partial<CreateServiceOrderInput> = {}) =>
  createServiceOrder(
    db,
    {
      userId: admin().id,
      storeId: net.biz.storeId,
      newCustomerName: "Awa",
      newCustomerPhone: "0700000001",
      items: [{ description: "Chemise", quantity: 2, unitPrice: 500, tariffId }],
      paymentMethod: "cash",
      amountPaid: 300,
      ...extra,
    },
    admin().permissions,
  );
const orderByNumber = async (db: Db, number: string) => (await db.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.number, number)).get())!;
const orders = (target: Relay | Network["master"]) => net.read(target, (db) => db.select().from(schema.serviceOrders).orderBy(schema.serviceOrders.id));
const credits = (target: Relay | Network["master"]) => net.read(target, (db) => db.select().from(schema.customerCredits));
const due = (target: Relay | Network["master"], number: string) => net.read(target, async (db) => getServiceOrderBalanceDue(db, (await orderByNumber(db, number)).id));
const captured = async (run: () => Promise<unknown>) => {
  const events: SyncEvent[] = [];
  const off = onSyncEvent((e) => events.push(e));
  try {
    await run();
  } finally {
    off();
  }
  return events;
};
const pickUp = async (db: Db, number: string) => {
  const [item] = await listServiceOrderItems(db, (await orderByNumber(db, number)).id);
  await updateServiceOrderItemStatus(db, { itemId: item!.id, status: "picked_up", userId: admin().id }, admin().permissions);
};

beforeAll(async () => {
  net = await createNetwork(async (db, biz) => {
    tariffId = (await createServiceTariff(db, { name: "Chemise", price: 500 }, biz.admin.permissions)).id;
    await updateSettings(db, { approvalPaymentThreshold: 1_000_000 }, biz.admin.permissions);
  });
  phone = await net.addRelay("phone");
});

afterAll(() => net.dispose());

describe("tickets de service entre appareils", () => {
  let number = "";

  it("dépôt, encaissement, retrait à crédit et règlement hors connexion arrivent une seule fois", async () => {
    await net.setOnline(phone, false);
    const events = await captured(async () => {
      number = (await net.on(phone, (db) => ticket(db))).number;
      await net.on(phone, async (db) => recordServiceOrderPayment(db, { orderId: (await orderByNumber(db, number)).id, amount: 200, method: "cash", userId: admin().id }, admin().permissions));
      await net.on(phone, (db) => pickUp(db, number));
      await net.on(phone, async (db) => {
        const [credit] = await db.select().from(schema.customerCredits);
        await recordCreditRepayment(db, { creditId: credit!.id, amount: 100, userId: admin().id }, admin().permissions);
      });
    });
    await net.setOnline(phone, true);
    expect(await net.rejected(phone)).toEqual([]);
    // Numéro suffixé sur l'appareil relié : les étiquettes déjà imprimées restent valables.
    expect(number).toMatch(/^TCK-\d{4}-\d{6}-[0-9A-F]{3}$/);
    const check = async () => {
      expect((await orders(net.master)).map((o) => [o.number, o.paymentStatus, !!o.closedAt])).toEqual([[number, "credit", true]]);
      expect((await credits(net.master)).map((c) => [c.originalAmount, c.remainingBalance])).toEqual([[500, 400]]);
      expect(await due(net.master, number)).toBe(0);
      const paid = await net.read(net.master, (db) => db.select().from(schema.payments).where(eq(schema.payments.referenceType, "service_order")));
      expect(paid.map((p) => p.amount)).toEqual([300, 200]);
    };
    await check();
    for (const event of events) await net.resend(phone, event);
    await check();
    expect(await net.rejected(phone)).toEqual([]);
    await net.refresh(phone);
    expect((await credits(phone)).map((c) => c.remainingBalance)).toEqual([400]);
    expect(await orders(phone)).toHaveLength(1);
  });

  it("un ticket du Maître arrive avec ses paiements : l'appareil relié l'encaisse, le corrige et l'annule", async () => {
    const onMaster = (await net.on(net.master, (db) => ticket(db, { newCustomerName: "Kofi", newCustomerPhone: "0700000002" }))).number;
    await net.refresh(phone);
    expect(await due(phone, onMaster)).toBe(700);
    await net.on(phone, async (db) => recordServiceOrderPayment(db, { orderId: (await orderByNumber(db, onMaster)).id, amount: 100, method: "cash", userId: admin().id }, admin().permissions));
    expect(await due(net.master, onMaster)).toBe(600);
    await net.on(phone, async (db) => updateServiceOrder(db, (await orderByNumber(db, onMaster)).id, { notes: "urgent" }, admin().id, admin().permissions));
    await net.on(phone, async (db) => {
      const [item] = await listServiceOrderItems(db, (await orderByNumber(db, onMaster)).id);
      await updateServiceOrderItem(db, item!.id, { quantity: 3 }, admin().id, admin().permissions);
    });
    const corrected = (await orders(net.master)).at(-1)!;
    expect([corrected.notes, corrected.total]).toEqual(["urgent", 1500]);
    await net.on(phone, async (db) => cancelServiceOrder(db, { orderId: (await orderByNumber(db, onMaster)).id, userId: admin().id, reason: "erreur" }, admin().permissions));
    expect((await orders(net.master)).at(-1)!.cancelReason).toBe("erreur");
    const paid = await net.read(net.master, (db) => db.select().from(schema.payments).where(eq(schema.payments.referenceId, corrected.id)));
    expect(paid.reduce((sum, p) => sum + (p.referenceType === "service_order" ? p.amount : 0), 0)).toBe(0);
    expect(await net.rejected(phone)).toEqual([]);
  });

  it("un ticket express dont la majoration a changé entre-temps est refusé par le Maître", async () => {
    await net.on(net.master, (db) => updateSettings(db, { expressSurchargePercent: 20 }, admin().permissions));
    await net.refresh(phone);
    await net.setOnline(phone, false);
    await net.on(phone, (db) => ticket(db, { express: true }));
    await net.on(net.master, (db) => updateSettings(db, { expressSurchargePercent: 30 }, admin().permissions));
    const before = (await orders(net.master)).length;
    await net.setOnline(phone, true);
    expect((await net.rejected(phone))[0]).toMatch(/Ticket refusé/);
    expect(await orders(net.master)).toHaveLength(before);
  });
});

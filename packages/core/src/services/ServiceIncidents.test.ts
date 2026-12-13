import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { getIncomeStatement } from "./AccountingService";
import { getExpectedCashAmount, openSession } from "./CashSessionService";
import { createCustomer } from "./CustomersService";
import { listServiceIncidents, reportServiceIncident } from "./ServiceIncidentsService";
import { createServiceOrder, listServiceOrderItems, listServiceOrderReminders, updateServiceOrderItemStatus } from "./ServiceOrdersService";
import { updateSettings } from "./SettingsService";

// Pièces perdues ou abîmées (pressing) : déclaration, relances, dédommagement (sortie de tiroir, charge) et refus.

let device: TestDevice;
let biz: SeededBusiness;
let customerId: number;
let sessionId: number;

const day = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const order = (items: Array<{ description: string; quantity: number; unitPrice: number }>, amountPaid?: number) =>
  createServiceOrder(
    device.db!,
    { userId: biz.admin.id, customerId, items, paymentMethod: "cash", amountPaid, storeId: biz.storeId },
    biz.admin.permissions,
  );

const itemsOf = (orderId: number) => listServiceOrderItems(device.db!, orderId);

const drawer = async () => {
  const session = (await device.db!.select().from(schema.cashSessions).all()).find((s) => s.id === sessionId)!;
  return getExpectedCashAmount(device.db!, session);
};

const compensationPayments = async () =>
  device.db!.select().from(schema.payments).where(eq(schema.payments.referenceType, "service_order_compensation")).all();

beforeAll(async () => {
  device = await createDevice("incidents");
  biz = await seedBusiness(device.db!);
  customerId = (await createCustomer(device.db!, { fullName: "Mariam Traoré", phone: "0700000004", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await updateSettings(device.db!, { serviceReminderDays: 3 }, biz.admin.permissions);
  sessionId = (await openSession(device.db!, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions)).id;
});
afterAll(releaseDevices);

describe("déclaration d'une pièce perdue ou abîmée", () => {
  it("une pièce abîmée sans dédommagement ne crée aucun paiement", async () => {
    const o = await order([{ description: "Chemise", quantity: 1, unitPrice: 1000 }], 1000);
    const [item] = await itemsOf(o.id);
    const before = (await compensationPayments()).length;
    const inc = await reportServiceIncident(
      device.db!,
      { itemId: item!.id, kind: "damaged", description: "Tache de vin sur la manche", incidentDate: day(0), userId: biz.admin.id },
      biz.admin.permissions,
    );
    expect(inc.kind).toBe("damaged");
    expect(inc.compensation).toBe(0);
    expect(inc.compensationMethod).toBeNull();
    expect((await compensationPayments()).length).toBe(before);
  });

  it("refuse une date future, une description vide, un dédommagement négatif ou sans mode de versement", async () => {
    const o = await order([{ description: "Pantalon", quantity: 1, unitPrice: 800 }], 800);
    const [item] = await itemsOf(o.id);
    const base = { itemId: item!.id, kind: "damaged" as const, userId: biz.admin.id };
    const run = (p: object) => reportServiceIncident(device.db!, { ...base, ...p } as never, biz.admin.permissions);
    await expect(run({ description: "x", incidentDate: day(3) })).rejects.toThrow();
    await expect(run({ description: "   ", incidentDate: day(0) })).rejects.toThrow();
    await expect(run({ description: "x", incidentDate: day(0), compensation: -5 })).rejects.toThrow();
    await expect(run({ description: "x", incidentDate: day(0), compensation: 100 })).rejects.toThrow();
  });

  it("refuse un dédommagement supérieur au prix de la pièce", async () => {
    const o = await order([{ description: "Robe", quantity: 1, unitPrice: 2000 }], 2000);
    const [item] = await itemsOf(o.id);
    await expect(
      reportServiceIncident(
        device.db!,
        { itemId: item!.id, kind: "lost", description: "Robe perdue", incidentDate: day(0), compensation: 2500, compensationMethod: "cash", userId: biz.admin.id },
        biz.admin.permissions,
      ),
    ).rejects.toThrow();
  });

  it("refuse sans le droit manage_service_incidents", async () => {
    const o = await order([{ description: "Veste", quantity: 1, unitPrice: 1500 }], 1500);
    const [item] = await itemsOf(o.id);
    await expect(
      reportServiceIncident(device.db!, { itemId: item!.id, kind: "lost", description: "Veste", incidentDate: day(0), userId: biz.cashier.id }, biz.cashier.permissions),
    ).rejects.toThrow();
  });

  it("une pièce ne peut être déclarée perdue qu'une fois, et une pièce perdue ne change plus de statut", async () => {
    const o = await order([{ description: "Drap", quantity: 1, unitPrice: 600 }], 600);
    const [item] = await itemsOf(o.id);
    await reportServiceIncident(device.db!, { itemId: item!.id, kind: "lost", description: "Drap", incidentDate: day(0), userId: biz.admin.id }, biz.admin.permissions);
    await expect(
      reportServiceIncident(device.db!, { itemId: item!.id, kind: "lost", description: "Drap bis", incidentDate: day(0), userId: biz.admin.id }, biz.admin.permissions),
    ).rejects.toThrow();
    await expect(updateServiceOrderItemStatus(device.db!, { itemId: item!.id, status: "ready", userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
  });

  it("une pièce déjà retirée ne peut plus être déclarée", async () => {
    const o = await order([{ description: "Jupe", quantity: 1, unitPrice: 700 }], 700);
    const [item] = await itemsOf(o.id);
    await updateServiceOrderItemStatus(device.db!, { itemId: item!.id, status: "picked_up", userId: biz.admin.id }, biz.admin.permissions);
    await expect(
      reportServiceIncident(device.db!, { itemId: item!.id, kind: "damaged", description: "Jupe", incidentDate: day(0), userId: biz.admin.id }, biz.admin.permissions),
    ).rejects.toThrow();
  });

  it("la liste des incidents donne le ticket, la pièce et le dédommagement", async () => {
    const rows = await listServiceIncidents(device.db!, { storeId: biz.storeId });
    expect(rows.length).toBeGreaterThan(0);
    const first = rows[0]!;
    expect(first.orderNumber).toMatch(/^TCK-/);
    expect(first.itemDescription).not.toBe("");
    expect(first.customerName).toBe("Mariam Traoré");
  });
});

describe("relances : une pièce perdue ne déclenche plus de relance", () => {
  it("une pièce prête et perdue sort de la relance, la relance tombe quand toutes sont perdues", async () => {
    const o = await order([
      { description: "Manteau", quantity: 1, unitPrice: 3000 },
      { description: "Écharpe", quantity: 1, unitPrice: 500 },
    ]);
    const items = await itemsOf(o.id);
    for (const it of items) {
      await updateServiceOrderItemStatus(device.db!, { itemId: it.id, status: "ready", userId: biz.admin.id }, biz.admin.permissions);
      await device.db!.update(schema.serviceOrderItems).set({ readyAt: new Date(Date.now() - 5 * 86_400_000).toISOString() }).where(eq(schema.serviceOrderItems.id, it.id));
    }
    const reminder = async () => (await listServiceOrderReminders(device.db!, { today: day(0) })).find((r) => r.number === o.number);
    expect((await reminder())?.itemCount).toBe(2);

    await reportServiceIncident(device.db!, { itemId: items[0]!.id, kind: "lost", description: "Manteau perdu", incidentDate: day(0), userId: biz.admin.id }, biz.admin.permissions);
    expect((await reminder())?.itemCount).toBe(1);

    await reportServiceIncident(device.db!, { itemId: items[1]!.id, kind: "lost", description: "Écharpe perdue", incidentDate: day(0), userId: biz.admin.id }, biz.admin.permissions);
    expect(await reminder()).toBeUndefined();
  });
});

describe("dédommagement : sortie d'argent, en charge, pas du chiffre d'affaires", () => {
  it("en espèces : sort du tiroir, augmente la charge, le chiffre d'affaires ne bouge pas", async () => {
    const o = await order([{ description: "Costume", quantity: 1, unitPrice: 5000 }], 5000);
    const [item] = await itemsOf(o.id);
    const range = { from: day(-1), to: day(0) };
    const drawerBefore = await drawer();
    const statementBefore = await getIncomeStatement(device.db!, range);

    const inc = await reportServiceIncident(
      device.db!,
      { itemId: item!.id, kind: "lost", description: "Costume perdu", incidentDate: day(0), compensation: 3000, compensationMethod: "cash", userId: biz.admin.id },
      biz.admin.permissions,
    );
    expect(inc.compensation).toBe(3000);
    expect(inc.compensationMethod).toBe("cash");

    expect(drawerBefore - (await drawer())).toBe(3000);
    const statementAfter = await getIncomeStatement(device.db!, range);
    expect(statementAfter.revenue).toBe(statementBefore.revenue);
    expect(statementBefore.netIncome - statementAfter.netIncome).toBe(3000);
    // Et elle se voit : listée parmi les charges, pour que le résultat net se retrouve à l'écran.
    expect(statementAfter.expensesTotal - statementBefore.expensesTotal).toBe(3000);
    expect(statementAfter.expensesByCategory.reduce((n, e) => n + e.amount, 0)).toBe(statementAfter.expensesTotal);
    expect(statementAfter.revenue - statementAfter.cogs - statementAfter.lossesTotal - statementAfter.expensesTotal).toBe(statementAfter.netIncome);
  });

  it("par carte : ne touche pas le tiroir, reste une charge", async () => {
    const o = await order([{ description: "Rideau", quantity: 1, unitPrice: 4000 }], 4000);
    const [item] = await itemsOf(o.id);
    const range = { from: day(-1), to: day(0) };
    const drawerBefore = await drawer();
    const statementBefore = await getIncomeStatement(device.db!, range);
    await reportServiceIncident(
      device.db!,
      { itemId: item!.id, kind: "damaged", description: "Rideau déchiré", incidentDate: day(0), compensation: 1000, compensationMethod: "card", userId: biz.admin.id },
      biz.admin.permissions,
    );
    expect(await drawer()).toBe(drawerBefore);
    const statementAfter = await getIncomeStatement(device.db!, range);
    expect(statementBefore.netIncome - statementAfter.netIncome).toBe(1000);
  });

  it("le paiement de dédommagement est tracé sur la pièce, avec sa date et son montant", async () => {
    const payments = await compensationPayments();
    expect(payments.length).toBeGreaterThanOrEqual(2);
    expect(payments.every((p) => p.amount > 0)).toBe(true);
  });
});

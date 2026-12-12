import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { createCustomer } from "./CustomersService";
import {
  buildTagCode,
  computeExpressSurcharge,
  createServiceOrder,
  findServiceOrderByCode,
  listServiceOrderItems,
  listServiceOrderItemsForOrders,
  listServiceOrderReminders,
  updateServiceOrderItem,
  updateServiceOrderItemStatus,
} from "./ServiceOrdersService";
import { createServiceTariff, updateServiceTariff } from "./ServiceTariffsService";
import { updateSettings } from "./SettingsService";

// Logique métier du pressing : pièces repérées (code + état à la réception), service express, tarif au kilo,
// relances des pièces prêtes non retirées et des retards.

let device: TestDevice;
let biz: SeededBusiness;
let customerId: number;

const day = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

const order = (
  items: Array<{ description: string; quantity: number; unitPrice: number; conditionNotes?: string }>,
  extra: { express?: boolean; promisedDate?: string } = {},
) =>
  createServiceOrder(
    device.db!,
    { userId: biz.admin.id, customerId, items, paymentMethod: "cash", storeId: biz.storeId, ...extra },
    biz.admin.permissions,
  );

beforeAll(async () => {
  device = await createDevice("pressing");
  biz = await seedBusiness(device.db!);
  customerId = (await createCustomer(device.db!, { fullName: "Awa Koné", phone: "0700000002", createdBy: biz.admin.id }, biz.admin.permissions)).id;
});
afterAll(releaseDevices);

describe("calculs purs", () => {
  it("majoration express arrondie, nulle si le pourcentage est nul ou négatif", () => {
    expect(computeExpressSurcharge(3000, 50)).toBe(1500);
    expect(computeExpressSurcharge(1999, 25)).toBe(499.75);
    expect(computeExpressSurcharge(1001, 33)).toBe(330.33);
    expect(computeExpressSurcharge(3000, 0)).toBe(0);
    expect(computeExpressSurcharge(3000, -10)).toBe(0);
  });
  it("code de pièce = numéro de ticket + rang, en majuscules", () => {
    expect(buildTagCode("tck-2026-000123", 2)).toBe("TCK-2026-000123-2");
  });
});

describe("pièces repérées", () => {
  it("chaque pièce reçoit un code unique et garde l'état constaté à la réception", async () => {
    const o = await order([
      { description: "Chemise blanche", quantity: 1, unitPrice: 800, conditionNotes: "  tache de café au col  " },
      { description: "Pantalon", quantity: 2, unitPrice: 1000 },
    ]);
    const items = await listServiceOrderItems(device.db!, o.id);
    expect(items.map((i) => i.tagCode)).toEqual([`${o.number}-1`, `${o.number}-2`]);
    expect(items[0]!.conditionNotes).toBe("tache de café au col");
    expect(items[1]!.conditionNotes).toBeNull();
  });

  it("retrouve une pièce par son code (insensible à la casse) ou le ticket par son numéro", async () => {
    const o = await order([{ description: "Robe", quantity: 1, unitPrice: 2500 }]);
    const [item] = await listServiceOrderItems(device.db!, o.id);
    expect(await findServiceOrderByCode(device.db!, ` ${item!.tagCode!.toLowerCase()} `)).toEqual({ orderId: o.id, itemId: item!.id });
    expect(await findServiceOrderByCode(device.db!, o.number)).toEqual({ orderId: o.id, itemId: null });
    expect(await findServiceOrderByCode(device.db!, "INCONNU-1")).toBeUndefined();
    expect(await findServiceOrderByCode(device.db!, "   ")).toBeUndefined();
  });
});

describe("service express", () => {
  it("refusé tant que la majoration est à 0", async () => {
    await expect(order([{ description: "Veste", quantity: 1, unitPrice: 2000 }], { express: true })).rejects.toThrow();
  });

  it("majore le total, fige le pourcentage sur le ticket, et reste appliqué quand une ligne est corrigée", async () => {
    await updateSettings(device.db!, { expressSurchargePercent: 50 }, biz.admin.permissions);
    const o = await order(
      [{ description: "Costume", quantity: 1, unitPrice: 4000 }, { description: "Cravate", quantity: 1, unitPrice: 1000 }],
      { express: true },
    );
    expect(o.total).toBe(7500); // 5 000 + 50 %
    expect(o.subtotal).toBe(5000);
    expect(o.expressPercent).toBe(50);

    // Le réglage change ensuite : le ticket garde SON pourcentage.
    await updateSettings(device.db!, { expressSurchargePercent: 10 }, biz.admin.permissions);
    const [costume] = await listServiceOrderItems(device.db!, o.id);
    await updateServiceOrderItem(device.db!, costume!.id, { unitPrice: 5000 }, biz.admin.id, biz.admin.permissions);
    const after = (await device.db!.select().from(schema.serviceOrders).where(eq(schema.serviceOrders.id, o.id)).get())!;
    expect(after.total).toBe(9000); // 6 000 + 50 %
    await updateSettings(device.db!, { expressSurchargePercent: 0 }, biz.admin.permissions);
  });

  it("un ticket normal n'a aucune majoration", async () => {
    const o = await order([{ description: "Jupe", quantity: 1, unitPrice: 1500 }]);
    expect(o.total).toBe(1500);
    expect(o.expressPercent).toBe(0);
  });

  it("une majoration hors bornes est refusée dans les réglages", async () => {
    await expect(updateSettings(device.db!, { expressSurchargePercent: -5 }, biz.admin.permissions)).rejects.toThrow();
    await expect(updateSettings(device.db!, { expressSurchargePercent: 500 }, biz.admin.permissions)).rejects.toThrow();
    await expect(updateSettings(device.db!, { serviceReminderDays: 1.5 }, biz.admin.permissions)).rejects.toThrow();
  });
});

describe("tarif au kilo", () => {
  it("un tarif a une unité (pièce par défaut), le kilo accepte une quantité décimale", async () => {
    const piece = await createServiceTariff(device.db!, { name: "Repassage chemise", price: 300 }, biz.admin.permissions);
    const kg = await createServiceTariff(device.db!, { name: "Lavage au kilo", price: 700, unit: "kg" }, biz.admin.permissions);
    expect(piece.unit).toBe("piece");
    expect(kg.unit).toBe("kg");
    const o = await createServiceOrder(
      device.db!,
      { userId: biz.admin.id, customerId, items: [{ description: kg.name, quantity: 3.5, unitPrice: 700, tariffId: kg.id }], paymentMethod: "cash", storeId: biz.storeId },
      biz.admin.permissions,
    );
    expect(o.total).toBe(2450);
    const changed = await updateServiceTariff(device.db!, piece.id, { unit: "kg" }, biz.admin.id, biz.admin.permissions);
    expect(changed.unit).toBe("kg");
    await expect(createServiceTariff(device.db!, { name: "X", price: 1, unit: "litre" as never }, biz.admin.permissions)).rejects.toThrow();
  });
});

describe("relances", () => {
  const status = (itemId: number, s: "in_progress" | "ready" | "picked_up" | "received") =>
    updateServiceOrderItemStatus(device.db!, { itemId, status: s, userId: biz.admin.id }, biz.admin.permissions);

  it("« prêt le » est posé au passage à prêt, conservé au retrait, effacé si la pièce revient en arrière", async () => {
    const o = await order([{ description: "Manteau", quantity: 1, unitPrice: 3000 }]);
    const [item] = await listServiceOrderItems(device.db!, o.id);
    expect(item!.readyAt).toBeNull();
    const ready = await status(item!.id, "ready");
    expect(ready.readyAt).not.toBeNull();
    const back = await status(item!.id, "in_progress");
    expect(back.readyAt).toBeNull();
  });

  it("une pièce prête depuis assez longtemps est à relancer ; trop récente, non ; retirée, plus du tout", async () => {
    const db = device.db!;
    await updateSettings(db, { serviceReminderDays: 3 }, biz.admin.permissions);
    const old = await order([{ description: "Rideau", quantity: 1, unitPrice: 5000 }]);
    const fresh = await order([{ description: "Nappe", quantity: 1, unitPrice: 1200 }]);
    for (const o of [old, fresh]) {
      const [i] = await listServiceOrderItems(db, o.id);
      await status(i!.id, "ready");
    }
    // Antidate « prêt le » du premier ticket de 5 jours.
    const [oldItem] = await listServiceOrderItems(db, old.id);
    await db.update(schema.serviceOrderItems).set({ readyAt: new Date(Date.now() - 5 * 86_400_000).toISOString() }).where(eq(schema.serviceOrderItems.id, oldItem!.id));

    const reminders = await listServiceOrderReminders(db, { today: day(0) });
    const mine = reminders.filter((r) => r.kind === "ready_waiting");
    expect(mine.map((r) => r.number)).toContain(old.number);
    expect(mine.map((r) => r.number)).not.toContain(fresh.number);
    const r = mine.find((x) => x.number === old.number)!;
    expect(r.days).toBe(5);
    expect(r.customerName).toBe("Awa Koné");
    expect(r.customerPhone).toBe("0700000002");

    await status(oldItem!.id, "picked_up"); // l'administrateur approuve lui-même le solde dû
    const stillThere = (await listServiceOrderReminders(db, { today: day(0) })).some((x) => x.number === old.number);
    expect(stillThere).toBe(false); // tout retiré → ticket clos → plus de relance
  });

  it("un ticket en retard (date promise dépassée, pièce pas prête) est signalé ; prêt ou dans les temps, non", async () => {
    const db = device.db!;
    const late = await order([{ description: "Tailleur", quantity: 1, unitPrice: 6000 }], { promisedDate: day(-2) });
    const onTime = await order([{ description: "Short", quantity: 1, unitPrice: 900 }], { promisedDate: day(2) });
    const readyOne = await order([{ description: "Polo", quantity: 1, unitPrice: 900 }], { promisedDate: day(-4) });
    const [readyItem] = await listServiceOrderItems(db, readyOne.id);
    await status(readyItem!.id, "ready");

    const overdue = (await listServiceOrderReminders(db, { today: day(0) })).filter((r) => r.kind === "overdue");
    const numbers = overdue.map((r) => r.number);
    expect(numbers).toContain(late.number);
    expect(numbers).not.toContain(onTime.number);
    expect(numbers).not.toContain(readyOne.number);
    expect(overdue.find((r) => r.number === late.number)!.days).toBe(2);
  });

  it("un ticket annulé ou d'une autre boutique n'est jamais relancé", async () => {
    const db = device.db!;
    const o = await order([{ description: "Veste", quantity: 1, unitPrice: 2000 }], { promisedDate: day(-1) });
    expect((await listServiceOrderReminders(db, { today: day(0) })).some((r) => r.number === o.number)).toBe(true);
    expect((await listServiceOrderReminders(db, { today: day(0), storeId: biz.storeId + 999 })).some((r) => r.number === o.number)).toBe(false);
    await db.update(schema.serviceOrders).set({ cancelledAt: "2026-01-01 00:00:00" }).where(eq(schema.serviceOrders.id, o.id));
    expect((await listServiceOrderReminders(db, { today: day(0) })).some((r) => r.number === o.number)).toBe(false);
  });
});

describe("Suivi : pièces de plusieurs tickets", () => {
  it("rend d'un coup les mêmes pièces que ticket par ticket, et rien des autres tickets", async () => {
    const a = await order([{ description: "Veste", quantity: 1, unitPrice: 2000 }]);
    const b = await order([{ description: "Robe", quantity: 1, unitPrice: 1500 }, { description: "Jupe", quantity: 1, unitPrice: 900 }]);
    await order([{ description: "Drap", quantity: 1, unitPrice: 700 }]);
    const both = await listServiceOrderItemsForOrders(device.db!, [b.id, a.id]);
    expect(both).toEqual([...(await listServiceOrderItems(device.db!, a.id)), ...(await listServiceOrderItems(device.db!, b.id))]);
    expect(await listServiceOrderItemsForOrders(device.db!, [])).toEqual([]);
  });
});

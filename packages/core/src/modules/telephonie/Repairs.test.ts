import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { getCashFlow } from "../../services/ReportsService";
import { getIngredientVariants, getNothingToRestockVariants, getPrepaidAmountForSale, getStockExemptVariants } from "../../services/saleExtensions";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getBalanceGenerale, getJournalTresorerie } from "../../services/SyscohadaService";
import { ADMIN_APPROVAL_PIN, seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import "./RepairExtensions";
import {
  addRepairDeposit,
  cancelRepair,
  createRepair,
  deliverRepair,
  listRepairs,
  listRepairParts,
  setRepairParts,
  setRepairStatus,
  updateRepair,
  type OpenRepairStatus,
} from "./RepairService";
import { searchSerial } from "./TelephonieService";
import { getStockLosses } from "../../services/LossesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";

let device: TestDevice;
let biz: SeededBusiness;

const range = { from: "2000-01-01", to: todayISO() };
const db = () => device.db!;
const admin = () => biz.admin.permissions;

const repair = (over: Partial<Parameters<typeof createRepair>[1]> = {}) =>
  createRepair(
    db(),
    { storeId: biz.storeId, customerName: "Awa", customerPhone: "0700", device: "Tecno Spark", serial: "imei 7777", problem: "écran cassé", quote: 11800, deposit: 4000, depositMethod: "cash", userId: biz.admin.id, ...over },
    admin(),
  );
const fields = { device: "Tecno Spark", problem: "écran cassé", userId: 0 };
const reload = async (id: number) => (await db().select().from(schema.telephonieRepairs).where(eq(schema.telephonieRepairs.id, id)).get())!;
const status = (repairId: number, value: OpenRepairStatus) => setRepairStatus(db(), { repairId, status: value, userId: biz.admin.id }, admin());
const ready = async (id: number) => status(id, "ready");
const deliver = (repairId: number) => deliverRepair(db(), { repairId, paymentMethod: "cash", userId: biz.admin.id }, admin());
const cashFlow = async () => (await getCashFlow(db(), range)).byMonth.reduce((sum, m) => sum + m.net, 0);
const drawer = async () => getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).get())!);
const paymentsFor = async (type: string, id: number) =>
  (await db().select().from(schema.payments).where(eq(schema.payments.referenceId, id))).filter((r) => r.referenceType === type);
const balance = () => getBalanceSheet(db(), todayISO());
const liability = async () => (await balance()).moduleLiabilities.find((l) => l.id === "telephonie-repair")?.amount ?? 0;
const gap = async () => (await balance()).equityGap;
const revenue = async () => (await getIncomeStatement(db(), range)).revenue;
const salesCount = async () => (await db().select().from(schema.sales)).length;

beforeAll(async () => {
  device = await createDevice("telephonie-atelier");
  biz = await seedBusiness(db());
  fields.userId = biz.admin.id;
  await updateSettings(db(), { sectorType: "telephonie", taxEnabled: true, defaultTaxRate: 18 }, admin());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 1000 }, admin());
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("atelier — dépôt et devis", () => {
  it("refuse ce qui n'a pas de sens", async () => {
    await expect(repair({ device: " " })).rejects.toThrow();
    await expect(repair({ problem: "" })).rejects.toThrow();
    await expect(repair({ customerName: " ", customerPhone: "" })).rejects.toThrow();
    await expect(repair({ quote: -5 })).rejects.toThrow();
    await expect(repair({ deposit: 12000 })).rejects.toThrow();
    await expect(repair({ depositMethod: "credit" as never })).rejects.toThrow();
    expect(await db().select().from(schema.telephonieRepairs)).toHaveLength(0);
    expect(await db().select().from(schema.payments)).toHaveLength(0);
  });

  it("sans devis, seul l'état « reçu » est possible", async () => {
    const o = await repair({ quote: null, deposit: 0 });
    await expect(status(o.id, "repairing")).rejects.toThrow();
    await expect(ready(o.id)).rejects.toThrow();
    await updateRepair(db(), { ...fields, repairId: o.id, quote: 5000 }, admin());
    await status(o.id, "quoted");
    expect((await reload(o.id)).status).toBe("quoted");
    await expect(updateRepair(db(), { ...fields, repairId: o.id, quote: null }, admin())).rejects.toThrow();
    await expect(status(o.id, "delivered" as never)).rejects.toThrow();
    await cancelRepair(db(), { reason: "test", repairId: o.id, userId: biz.admin.id }, admin());
  });

  it("appareil relié : aucune écriture", async () => {
    const o = await repair({ deposit: 0 });
    setRelayDevice(true);
    try {
      await expect(repair()).rejects.toThrow(MasterOnlyError);
      await expect(updateRepair(db(), { ...fields, repairId: o.id }, admin())).rejects.toThrow(MasterOnlyError);
      await expect(status(o.id, "ready")).rejects.toThrow(MasterOnlyError);
      await expect(addRepairDeposit(db(), { repairId: o.id, amount: 10, method: "cash", userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
      await expect(deliver(o.id)).rejects.toThrow(MasterOnlyError);
      await expect(cancelRepair(db(), { reason: "test", repairId: o.id, userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
    } finally {
      setRelayDevice(false);
    }
    await cancelRepair(db(), { reason: "test", repairId: o.id, userId: biz.admin.id }, admin());
  });
});

describe("atelier — acompte puis remise", () => {
  let id: number;

  it("l'acompte entre en caisse sans chiffre d'affaires et reste dû au client", async () => {
    const flow = await cashFlow();
    const cash = await drawer();
    const created = await repair();
    id = created.id;
    expect(created.number).toMatch(/^REP-\d{4}-\d{6}$/);
    expect(created.serial).toBe("IMEI7777");
    expect(await cashFlow()).toBe(flow + 4000);
    expect(await drawer()).toBe(cash + 4000);
    expect(await salesCount()).toBe(0);
    expect(await revenue()).toBe(0);
    expect(await liability()).toBe(4000);
    expect(await gap()).toBe(0);
    const settings = await db().select().from(schema.businessSettings).get();
    expect((await getIngredientVariants(db())).has(settings!.telephonieRepairVariantId!)).toBe(true);
  });

  it("un second acompte s'ajoute, sans dépasser le devis ; le devis ne descend pas dessous", async () => {
    const add = (amount: number) => addRepairDeposit(db(), { repairId: id, amount, method: "mobile_money", userId: biz.admin.id }, admin());
    await expect(add(8000)).rejects.toThrow();
    await expect(add(0)).rejects.toThrow();
    await add(1000);
    expect((await reload(id)).deposit).toBe(5000);
    expect(await liability()).toBe(5000);
    await expect(updateRepair(db(), { ...fields, repairId: id, quote: 4500 }, admin())).rejects.toThrow();
  });

  it("la remise exige « prêt », encaisse le solde seul et vend le prix du devis", async () => {
    await expect(deliver(id)).rejects.toThrow();
    await ready(id);
    const flow = await cashFlow();
    const cash = await drawer();
    const sale = (await deliver(id))!;
    expect(sale.total).toBe(11800);
    expect(sale.paymentStatus).toBe("paid");
    expect(sale.taxTotal).toBe(1800);
    expect(await cashFlow()).toBe(flow + 6800);
    expect(await drawer()).toBe(cash + 6800);
    expect((await paymentsFor("sale", sale.id)).map((p) => p.amount)).toEqual([6800]);
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(5000);
    expect([(await reload(id)).status, (await reload(id)).saleId]).toEqual(["delivered", sale.id]);
    expect(await liability()).toBe(0);
    expect(await revenue()).toBeCloseTo(10000, 2);
    expect(await gap()).toBe(0);
    // Remboursement de cette vente : rien à « remettre en stock », l'écran ne le propose pas.
    const [item] = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    expect((await getNothingToRestockVariants(db(), [item!.variantId], sale.id)).has(item!.variantId)).toBe(true);
  });

  it("une réparation close ne bouge plus", async () => {
    await expect(deliver(id)).rejects.toThrow();
    await expect(status(id, "ready")).rejects.toThrow();
    await expect(cancelRepair(db(), { reason: "test", repairId: id, deposit: "refund", userId: biz.admin.id }, admin())).rejects.toThrow();
    await expect(addRepairDeposit(db(), { repairId: id, amount: 1, method: "cash", userId: biz.admin.id }, admin())).rejects.toThrow();
    expect(await salesCount()).toBe(1);
  });

  it("journal de trésorerie et compte Clients soldés", async () => {
    const treasury = await getJournalTresorerie(db(), range);
    expect(treasury.filter((l) => l.piece.startsWith("REP-") && l.compte === "411").reduce((s, l) => s + l.credit - l.debit, 0)).toBeGreaterThanOrEqual(5000);
    expect((await getBalanceGenerale(db(), range)).find((r) => r.compte === "411")?.solde ?? 0).toBeCloseTo(0, 2);
  });

  it("réparation gratuite : remise sans vente", async () => {
    const o = await repair({ quote: 0, deposit: 0 });
    await expect(deliver(o.id)).rejects.toThrow(/« prêt »/);
    await ready(o.id);
    const before = await salesCount();
    expect(await deliver(o.id)).toBeNull();
    expect((await reload(o.id)).status).toBe("delivered");
    expect(await salesCount()).toBe(before);
  });
});

describe("atelier — annulation", () => {
  it("exige un choix pour l'acompte, puis le rend", async () => {
    const o = await repair({ deposit: 2000 });
    await expect(cancelRepair(db(), { reason: "test", repairId: o.id, userId: biz.admin.id }, admin())).rejects.toThrow();
    const flow = await cashFlow();
    const cash = await drawer();
    const before = await salesCount();
    await cancelRepair(db(), { reason: "test", repairId: o.id, deposit: "refund", refundMethod: "cash", userId: biz.admin.id }, admin());
    expect(await cashFlow()).toBe(flow - 2000);
    expect(await drawer()).toBe(cash - 2000);
    expect(await salesCount()).toBe(before);
    expect((await reload(o.id)).depositOutcome).toBe("refunded");
    expect(await liability()).toBe(0);
    expect(await gap()).toBe(0);
  });

  it("conservé : recette sans TVA ni client, sans argent nouveau", async () => {
    const o = await repair({ deposit: 3000 });
    const flow = await cashFlow();
    const before = await revenue();
    await cancelRepair(db(), { reason: "test", repairId: o.id, deposit: "keep", userId: biz.admin.id }, admin());
    const done = await reload(o.id);
    expect([done.status, done.depositOutcome]).toEqual(["cancelled", "kept"]);
    const sale = (await db().select().from(schema.sales).where(eq(schema.sales.id, done.saleId!)).get())!;
    expect([sale.total, sale.taxTotal, sale.customerId]).toEqual([3000, 0, null]);
    expect(await cashFlow()).toBe(flow);
    expect(await revenue()).toBeCloseTo(before + 3000, 2);
    expect(await liability()).toBe(0);
    expect(await gap()).toBe(0);
  });

  it("rendre l'argent demande le droit de rembourser, et un responsable au-delà du seuil", async () => {
    const o = await repair({ deposit: 4000 });
    const granted = { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN };
    await expect(
      cancelRepair(db(), { reason: "test", repairId: o.id, deposit: "refund", userId: biz.cashier.id, approval: granted }, { ...biz.cashier.permissions, manage_refunds: false }),
    ).rejects.toThrow();
    await updateSettings(db(), { approvalRefundThreshold: 1000 }, admin());
    const perms = { ...biz.cashier.permissions, manage_refunds: true };
    await expect(cancelRepair(db(), { reason: "test", repairId: o.id, deposit: "refund", userId: biz.cashier.id }, perms)).rejects.toThrow(ApprovalRequiredError);
    expect((await reload(o.id)).status).toBe("received");
    expect(await paymentsFor("phone_repair_refund", o.id)).toHaveLength(0);
    await cancelRepair(db(), { reason: "test", repairId: o.id, deposit: "refund", userId: biz.cashier.id, approval: granted }, perms);
    expect((await reload(o.id)).depositOutcome).toBe("refunded");
    await updateSettings(db(), { approvalRefundThreshold: null }, admin());
  });
});

describe("atelier — protections et lectures", () => {
  it("la vente ne peut pas détourner un acompte", async () => {
    const o = await repair({ quote: 9000, deposit: 5000 });
    const variantId = (await db().select().from(schema.businessSettings).get())!.telephonieRepairVariantId!;
    const sellAt = (unitPrice: number, repairId: number) =>
      createSale(
        db(),
        { userId: biz.admin.id, saleMode: "form", items: [{ variantId, quantity: 1, unitPrice }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, extensions: { "telephonie-repair": { repairId, outcome: "delivered" } } },
        admin(),
      );
    const before = await salesCount();
    await expect(sellAt(9000, o.id)).rejects.toThrow(); // pas encore « prêt »
    await ready(o.id);
    await expect(sellAt(6000, o.id)).rejects.toThrow();
    await expect(sellAt(9000, 999)).rejects.toThrow();
    expect(await salesCount()).toBe(before);
    expect((await reload(o.id)).status).toBe("ready");
    await cancelRepair(db(), { reason: "test", repairId: o.id, deposit: "refund", userId: biz.admin.id }, admin());
  });

  it("liste, recherche par IMEI et dossier comptable", async () => {
    const o = await repair({ deposit: 0, serial: "IMEI-LISTE-1" });
    const list = await listRepairs(db(), biz.storeId);
    expect(list.open.map((r) => r.id)).toEqual([o.id]);
    expect(list.closed.length).toBeGreaterThan(0);
    const [found] = await searchSerial(db(), "liste1");
    expect([found!.serial, found!.status, found!.repairs.map((r) => r.number)]).toEqual(["IMEILISTE1", null, [o.number]]);
    const exported = await buildAccountantExport(db(), range);
    expect(exported.sheets.at(-1)!.rows.length).toBeGreaterThan(0);
  });
});

describe("atelier — pièces détachées", () => {
  const part = async (name: string, quantity: number) => {
    const p = await createProduct(db(), { name, purchasePrice: 1000, salePrice: 2000, createdBy: biz.admin.id }, admin());
    const variantId = p.defaultVariant.id;
    const supplierId = (await createSupplier(db(), { name: `Grossiste ${name}`, createdBy: biz.admin.id }, admin())).id;
    await createPurchase(db(), { userId: biz.admin.id, supplierId, storeId: biz.storeId, paymentMethod: "card", items: [{ variantId, quantity, unitCost: 1500 }] }, admin());
    return variantId;
  };
  const stock = async (variantId: number) =>
    (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
  const set = (repairId: number, parts: { variantId: number; quantity: number }[]) => setRepairParts(db(), { repairId, parts, userId: biz.admin.id }, admin());
  const cogs = async () => (await getIncomeStatement(db(), range)).cogs;

  it("sorties à la remise seulement, au coût de leur lot, sans changer le prix", async () => {
    const screen = await part("Écran", 3);
    const before = await cogs();
    const o = await repair({ deposit: 0, serial: "IMEI5551" });
    await set(o.id, [{ variantId: screen, quantity: 1 }, { variantId: screen, quantity: 1 }]);
    expect(await listRepairParts(db(), [o.id])).toMatchObject([{ variantId: screen, quantity: 2 }]);
    await ready(o.id);
    expect(await stock(screen)).toBe(3);
    const sale = await deliver(o.id);
    expect(sale!.total).toBe(11800);
    expect(await stock(screen)).toBe(1);
    expect((await cogs()) - before).toBeCloseTo(3000, 6);
  });

  it("une pièce manquante refuse la remise sans rien écrire", async () => {
    const battery = await part("Batterie", 1);
    const o = await repair({ deposit: 0, serial: "IMEI5552" });
    await set(o.id, [{ variantId: battery, quantity: 2 }]);
    await ready(o.id);
    const sales = await salesCount();
    await expect(deliver(o.id)).rejects.toThrow("Batterie");
    expect(await salesCount()).toBe(sales);
    expect(await stock(battery)).toBe(1);
    expect((await reload(o.id)).status).toBe("ready");
    await expect(set(o.id, [{ variantId: battery, quantity: 0 }])).rejects.toThrow();
  });

  it("réparation offerte : les pièces passent en perte", async () => {
    const glass = await part("Vitre", 2);
    const o = await repair({ deposit: 0, quote: 0, serial: "IMEI5553" });
    await set(o.id, [{ variantId: glass, quantity: 1 }]);
    await ready(o.id);
    const before = (await getStockLosses(db(), range)).total;
    await deliver(o.id);
    expect(await stock(glass)).toBe(1);
    expect((await getStockLosses(db(), range)).total - before).toBeCloseTo(1500, 6);
  });
});

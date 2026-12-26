import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, ADMIN_APPROVAL_PIN, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { todayISO } from "../../domain/expiry";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createRefund } from "../../services/RefundsService";
import { getPrepaidAmountForSale, getIngredientVariants } from "../../services/saleExtensions";
import { createSale, listSaleItems } from "../../services/SalesService";
import { getCashFlow } from "../../services/ReportsService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels } from "../../services/StockService";
import { getBalanceGenerale, getJournalTresorerie, getJournalVentes } from "../../services/SyscohadaService";
import { buildCatalogSnapshot } from "../../sync/snapshot";
import "./BakeryOrderExtensions";
import {
  cancelBakeryOrder,
  completeBakeryOrder,
  createBakeryOrder,
  listBakeryOrders,
  pickupUrgency,
  updateBakeryOrder,
} from "./BakeryOrdersService";

let device: TestDevice;
let biz: SeededBusiness;

const day = todayISO();
const range = { from: "2000-01-01", to: day };
const db = () => device.db!;
const admin = () => biz.admin.permissions;

const order = (over: Partial<Parameters<typeof createBakeryOrder>[1]> = {}) =>
  createBakeryOrder(
    db(),
    { storeId: biz.storeId, customerName: "Awa", customerPhone: "0700", description: "Gâteau 20 parts", pickupDate: day, pickupTime: "17:30", price: 11800, deposit: 4000, depositMethod: "cash", userId: biz.admin.id, ...over },
    admin(),
  );
const reload = async (id: number) => (await db().select().from(schema.bakeryOrders).where(eq(schema.bakeryOrders.id, id)).get())!;
const cashFlow = async () => (await getCashFlow(db(), range)).byMonth.reduce((sum, m) => sum + m.net, 0);
const drawer = async () => {
  const session = await db().select().from(schema.cashSessions).get();
  return getExpectedCashAmount(db(), session!);
};
const paymentsFor = (type: string, id: number) =>
  db().select().from(schema.payments).where(eq(schema.payments.referenceId, id)).then((rows) => rows.filter((r) => r.referenceType === type));
const balance = () => getBalanceSheet(db(), day);
const liability = async () => (await balance()).moduleLiabilities.find((l) => l.id === "boulangerie")?.amount ?? 0;
// Les comptes s'équilibrent sans saisie à la main : capitaux propres = résultat cumulé.
const gap = async () => (await balance()).equityGap;
const clientsAccount = async () => (await getBalanceGenerale(db(), range)).find((r) => r.compte === "411")?.solde ?? 0;

beforeAll(async () => {
  device = await createDevice("boulangerie-commandes");
  biz = await seedBusiness(db());
  await updateSettings(db(), { taxEnabled: true, defaultTaxRate: 18 }, admin());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 1000 }, admin());
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("commandes spéciales — saisie", () => {
  it("refuse ce qui n'a pas de sens", async () => {
    await expect(order({ description: "  " })).rejects.toThrow();
    await expect(order({ pickupDate: "2000-01-01" })).rejects.toThrow();
    await expect(order({ pickupDate: "2999-02-30" })).rejects.toThrow();
    await expect(order({ pickupTime: "25:00" })).rejects.toThrow();
    await expect(order({ price: 0 })).rejects.toThrow();
    await expect(order({ deposit: 12000 })).rejects.toThrow();
    await expect(order({ customerName: " ", customerPhone: "" })).rejects.toThrow();
    await expect(order({ depositMethod: "credit" as never })).rejects.toThrow();
    expect(await db().select().from(schema.bakeryOrders)).toHaveLength(0);
    expect(await db().select().from(schema.payments)).toHaveLength(0);
  });

  it("classe les retraits : en retard, aujourd'hui, à venir", () => {
    expect(pickupUrgency("2026-05-01", "2026-05-02")).toBe("late");
    expect(pickupUrgency("2026-05-02", "2026-05-02")).toBe("today");
    expect(pickupUrgency("2026-05-03", "2026-05-02")).toBe("upcoming");
  });

  it("appareil relié : aucune écriture", async () => {
    const o = await order({ deposit: 0 });
    setRelayDevice(true);
    try {
      await expect(order()).rejects.toThrow(MasterOnlyError);
      await expect(
        updateBakeryOrder(db(), { orderId: o.id, description: "x", pickupDate: day, pickupTime: "10:00", price: 100, userId: biz.admin.id }, admin()),
      ).rejects.toThrow(MasterOnlyError);
      await expect(completeBakeryOrder(db(), { orderId: o.id, paymentMethod: "cash", userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
      await expect(cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
    } finally {
      setRelayDevice(false);
    }
    await cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, userId: biz.admin.id }, admin());
  });
});

describe("commandes spéciales — acompte puis remise", () => {
  let id: number;
  let saleId: number;

  it("l'acompte entre en caisse et en trésorerie, sans chiffre d'affaires, et reste dû au client", async () => {
    const flow = await cashFlow();
    const cash = await drawer();
    const created = await order();
    id = created.id;
    expect(created.number).toMatch(/^CMD-\d{4}-000002$/);
    expect(await cashFlow()).toBe(flow + 4000);
    expect(await drawer()).toBe(cash + 4000);
    expect(await db().select().from(schema.sales)).toHaveLength(0);
    expect((await getIncomeStatement(db(), range)).revenue).toBe(0);
    expect(await liability()).toBe(4000);
    expect(await gap()).toBe(0);
    // L'article interne n'est pas proposé dans la grille de la caisse.
    const settings = await db().select().from(schema.businessSettings).get();
    expect((await getIngredientVariants(db())).has(settings!.bakeryOrderVariantId!)).toBe(true);
  });

  it("une commande corrigée garde son acompte, et le prix ne descend pas dessous", async () => {
    const input = { orderId: id, description: "Gâteau 25 parts", pickupDate: day, pickupTime: "18:00", userId: biz.admin.id };
    await expect(updateBakeryOrder(db(), { ...input, price: 3000 }, admin())).rejects.toThrow();
    await updateBakeryOrder(db(), { ...input, price: 11800 }, admin());
    expect((await reload(id)).description).toBe("Gâteau 25 parts");
  });

  it("la remise encaisse le solde seul et crée une vente du prix entier", async () => {
    const flow = await cashFlow();
    const cash = await drawer();
    const sale = await completeBakeryOrder(db(), { orderId: id, paymentMethod: "cash", userId: biz.admin.id }, admin());
    saleId = sale.id;
    expect(sale.total).toBe(11800);
    expect(sale.paymentStatus).toBe("paid");
    expect(sale.taxTotal).toBe(1800);
    expect(await cashFlow()).toBe(flow + 7800);
    expect(await drawer()).toBe(cash + 7800);
    expect((await paymentsFor("sale", sale.id)).map((p) => p.amount)).toEqual([7800]);
    expect(await db().select().from(schema.customerCredits)).toHaveLength(0);
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(4000);
    expect(await listSaleItems(db(), sale.id)).toHaveLength(1);
    expect((await reload(id)).status).toBe("delivered");
    expect((await reload(id)).saleId).toBe(sale.id);
    expect(await liability()).toBe(0);
    expect((await getIncomeStatement(db(), range)).revenue).toBeCloseTo(10000, 2);
    expect(await gap()).toBe(0);
    expect(await getStockLevels(db(), biz.storeId)).toEqual(expect.not.arrayContaining([expect.objectContaining({ quantity: -1 })]));
  });

  it("une commande remise ne se remet pas, ne s'annule pas, ne se modifie pas", async () => {
    await expect(completeBakeryOrder(db(), { orderId: id, paymentMethod: "cash", userId: biz.admin.id }, admin())).rejects.toThrow();
    await expect(cancelBakeryOrder(db(), { reason: "Essai", orderId: id, deposit: "refund", userId: biz.admin.id }, admin())).rejects.toThrow();
    await expect(updateBakeryOrder(db(), { orderId: id, description: "x", pickupDate: day, pickupTime: "10:00", price: 9000, userId: biz.admin.id }, admin())).rejects.toThrow();
    expect(await db().select().from(schema.sales)).toHaveLength(1);
  });

  it("les journaux comptables soldent le compte Clients et restent équilibrés", async () => {
    const treasury = await getJournalTresorerie(db(), range);
    expect(treasury.filter((l) => l.piece.startsWith("CMD-")).map((l) => [l.compte, l.debit, l.credit])).toEqual(
      expect.arrayContaining([["571", 4000, 0], ["411", 0, 4000]]),
    );
    const sales = await getJournalVentes(db(), range);
    expect(sales.reduce((s, l) => s + l.debit - l.credit, 0)).toBeCloseTo(0, 2);
    expect(await clientsAccount()).toBeCloseTo(0, 2);
  });

  it("un remboursement de la vente rend tout ce que le client a payé, sans rien remettre en stock", async () => {
    const items = await listSaleItems(db(), saleId);
    const flow = await cashFlow();
    await createRefund(db(), { saleId, items: [{ saleItemId: items[0]!.id, quantity: 1, restock: true }], reason: "erreur", method: "cash", userId: biz.admin.id }, admin());
    expect(await cashFlow()).toBe(flow - 11800);
    expect(await gap()).toBe(0);
  });
});

describe("commandes spéciales — annulation", () => {
  it("un acompte versé exige un choix explicite", async () => {
    const o = await order();
    await expect(cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, userId: biz.admin.id }, admin())).rejects.toThrow();
    expect((await reload(o.id)).status).toBe("pending");
    await cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "refund", userId: biz.admin.id }, admin());
  });

  it("remboursé : l'argent ressort, rien n'est vendu, la dette disparaît", async () => {
    const o = await order({ deposit: 2000, depositMethod: "mobile_money" });
    const flow = await cashFlow();
    const cash = await drawer();
    const salesBefore = (await db().select().from(schema.sales)).length;
    expect(await liability()).toBe(2000);
    await cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "refund", refundMethod: "cash", userId: biz.admin.id }, admin());
    expect(await cashFlow()).toBe(flow - 2000);
    expect(await drawer()).toBe(cash - 2000);
    expect(await db().select().from(schema.sales)).toHaveLength(salesBefore);
    expect((await reload(o.id)).depositOutcome).toBe("refunded");
    expect(await liability()).toBe(0);
    expect(await gap()).toBe(0);
    await expect(cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "refund", userId: biz.admin.id }, admin())).rejects.toThrow();
  });

  it("conservé : il devient un produit sans TVA et sans argent nouveau", async () => {
    const o = await order({ deposit: 3000 });
    const flow = await cashFlow();
    const cash = await drawer();
    const before = (await getIncomeStatement(db(), range)).revenue;
    await cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "keep", userId: biz.admin.id }, admin());
    const done = await reload(o.id);
    expect([done.status, done.depositOutcome]).toEqual(["cancelled", "kept"]);
    const sale = (await db().select().from(schema.sales).where(eq(schema.sales.id, done.saleId!)).get())!;
    expect([sale.total, sale.taxTotal, sale.paymentStatus, sale.customerId]).toEqual([3000, 0, "paid", null]);
    expect(await paymentsFor("sale", sale.id)).toHaveLength(0);
    expect(await cashFlow()).toBe(flow);
    expect(await drawer()).toBe(cash);
    expect((await getIncomeStatement(db(), range)).revenue).toBeCloseTo(before + 3000, 2);
    expect(await liability()).toBe(0);
    expect(await gap()).toBe(0);
    expect(await clientsAccount()).toBeCloseTo(0, 2);
  });

  it("sans acompte : annulation simple, sans aucun paiement", async () => {
    const payments = (await db().select().from(schema.payments)).length;
    const o = await order({ deposit: 0 });
    await cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, userId: biz.admin.id }, admin());
    expect((await reload(o.id)).status).toBe("cancelled");
    expect(await db().select().from(schema.payments)).toHaveLength(payments);
  });

  it("rendre l'argent demande le droit de rembourser, et un responsable au-delà du seuil", async () => {
    const o = await order({ deposit: 4000 });
    const cashierPerms = biz.cashier.permissions;
    // Même avec l'accord d'un responsable : sans le droit de rembourser, l'argent ne sort pas.
    const granted = { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN };
    await expect(
      cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "refund", userId: biz.cashier.id, approval: granted }, { ...cashierPerms, manage_refunds: false }),
    ).rejects.toThrow();
    expect((await reload(o.id)).status).toBe("pending");
    await updateSettings(db(), { approvalRefundThreshold: 1000 }, admin());
    const perms = { ...cashierPerms, manage_refunds: true };
    await expect(cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "refund", userId: biz.cashier.id }, perms)).rejects.toThrow(ApprovalRequiredError);
    expect((await reload(o.id)).status).toBe("pending");
    expect(await paymentsFor("bakery_order_refund", o.id)).toHaveLength(0);
    await cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "refund", userId: biz.cashier.id, approval: granted }, perms);
    expect((await reload(o.id)).depositOutcome).toBe("refunded");
    await updateSettings(db(), { approvalRefundThreshold: null }, admin());
  });
});

describe("commandes spéciales — protections et lectures", () => {
  it("la vente ne peut pas détourner un acompte : autre article, autre montant ou commande close", async () => {
    const o = await order({ price: 9000, deposit: 5000 });
    const variantId = (await db().select().from(schema.businessSettings).get())!.bakeryOrderVariantId!;
    const sell = (unitPrice: number, orderId: number) =>
      createSale(
        db(),
        { userId: biz.admin.id, saleMode: "form", items: [{ variantId, quantity: 1, unitPrice }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, extensions: { boulangerie: { orderId, outcome: "delivered" } } },
        admin(),
      );
    const before = (await db().select().from(schema.sales)).length;
    await expect(sell(6000, o.id)).rejects.toThrow();
    await expect(sell(9000, 999)).rejects.toThrow();
    expect(await db().select().from(schema.sales)).toHaveLength(before);
    expect((await reload(o.id)).status).toBe("pending");
    await cancelBakeryOrder(db(), { reason: "Essai", orderId: o.id, deposit: "refund", userId: biz.admin.id }, admin());
    await expect(sell(9000, o.id)).rejects.toThrow();
  });

  it("liste les commandes en attente par date et heure de retrait", async () => {
    const late = await order({ pickupDate: "2999-03-02", pickupTime: "09:00", deposit: 0 });
    const early = await order({ pickupDate: "2999-03-01", pickupTime: "15:00", deposit: 0 });
    const earlier = await order({ pickupDate: "2999-03-01", pickupTime: "08:00", deposit: 0 });
    const { pending, closed } = await listBakeryOrders(db(), biz.storeId);
    expect(pending.map((o) => o.id)).toEqual([earlier.id, early.id, late.id]);
    expect(closed.length).toBeGreaterThan(0);
    expect(closed.every((o) => o.status !== "pending")).toBe(true);
  });

  it("dossier comptable et instantané d'un appareil relié", async () => {
    const exported = await buildAccountantExport(db(), range);
    const sheet = exported.sheets.at(-1)!;
    expect(sheet.rows.length).toBeGreaterThan(0);
    const snapshot = await buildCatalogSnapshot(db());
    expect(snapshot.bakeryOrders?.length).toBeGreaterThan(0);
  });
});

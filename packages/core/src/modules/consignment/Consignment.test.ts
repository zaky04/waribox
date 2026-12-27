import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { setRelayDevice } from "../../domain/relayGuard";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createProduct } from "../../services/ProductsService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels, recordStockLoss, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getBalanceGenerale, getJournalOperationsDiverses, getSyscohadaAccountSettings, getJournalTresorerie } from "../../services/SyscohadaService";
import {
  cancelConsignmentPayment,
  listConsignmentAccounts,
  payConsignment,
  receiveConsignment,
  returnConsignment,
} from "./ConsignmentService";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let variantId: number;

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const db = () => device.db!;
const account = async () => (await listConsignmentAccounts(db(), biz.storeId))[0]!;
const stockTotal = async () => (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
const balanceSheet = () => getBalanceSheet(db(), today());

const sell = (quantity: number) =>
  createSale(
    db(),
    {
      userId: biz.admin.id,
      saleMode: "pos",
      items: [{ variantId, quantity, unitPrice: 1500 }],
      paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface,
      storeId: biz.storeId,
    },
    biz.admin.permissions,
  );

const pay = (amount: number) =>
  payConsignment(db(), { supplierId, storeId: biz.storeId, amount, method: "cash", userId: biz.admin.id }, biz.admin.permissions);

beforeAll(async () => {
  device = await createDevice("consignment");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "boutique" }, biz.admin.permissions);
  supplierId = (await createSupplier(db(), { name: "Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  variantId = (await createProduct(db(), { name: "Sac artisanal", purchasePrice: 0, salePrice: 1500, createdBy: biz.admin.id }, biz.admin.permissions)).defaultVariant.id;
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions);
});

afterAll(releaseDevices);

describe("dépôt-vente fournisseur", () => {
  it("réception : le stock entre, rien n'est dû et rien n'entre à l'actif", async () => {
    await receiveConsignment(
      db(),
      { supplierId, storeId: biz.storeId, locationId: biz.locations.reserve, lines: [{ variantId, quantity: 10, unitCost: 1000 }], userId: biz.admin.id },
      biz.admin.permissions,
    );
    expect(await stockTotal()).toBe(10);
    expect(await account()).toMatchObject({ due: 0, balance: 0, stockValue: 10000 });
    const sheet = await balanceSheet();
    expect(sheet.stockValue).toBe(0);
    expect(sheet.moduleLiabilities).toEqual([]);
    expect(sheet.equityGap).toBe(0);
  });

  it("vente : le prix convenu devient dû, et suit le lot à travers un transfert", async () => {
    await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 8, userId: biz.admin.id }, biz.admin.permissions);
    expect((await account()).due).toBe(0);
    await sell(4);
    const a = await account();
    expect(a).toMatchObject({ due: 4000, balance: 4000, stockValue: 6000 });
    expect(a.lines[0]).toMatchObject({ consumed: 4, remaining: 6 });
    const income = await getIncomeStatement(db(), { from: today(), to: today() });
    expect(income.cogs).toBe(4000);
    const sheet = await balanceSheet();
    expect(sheet.stockValue).toBe(0);
    expect(sheet.moduleLiabilities).toMatchObject([{ id: "consignment", amount: 4000 }]);
    expect(sheet.equityGap).toBe(0);
  });

  it("remboursement avec remise en stock : la dette baisse ; sans remise, elle reste", async () => {
    const sale = (await db().select().from(schema.sales).all())[0]!;
    const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)).all())[0]!;
    const refund = (quantity: number, restock: boolean) =>
      createRefund(db(), { saleId: sale.id, items: [{ saleItemId: item.id, quantity, restock }], reason: "retour", method: "cash", userId: biz.admin.id }, biz.admin.permissions);
    await refund(1, true);
    expect((await account()).due).toBe(3000);
    await refund(1, false);
    expect((await account()).due).toBe(3000);
    expect((await balanceSheet()).equityGap).toBe(0);
  });

  it("règlement : plafonné au dû, sorti du tiroir, sans charge ni double compte", async () => {
    await expect(pay(3500)).rejects.toThrow();
    const before = await getIncomeStatement(db(), { from: today(), to: today() });
    const drawerBefore = await getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).all())[0]!);
    await pay(3000);
    expect(await account()).toMatchObject({ due: 3000, paid: 3000, balance: 0 });
    const session = (await db().select().from(schema.cashSessions).all())[0]!;
    expect(await getExpectedCashAmount(db(), session)).toBe(drawerBefore - 3000);
    expect((await getIncomeStatement(db(), { from: today(), to: today() })).netIncome).toBe(before.netIncome);
    const sheet = await balanceSheet();
    expect(sheet.moduleLiabilities).toEqual([]);
    expect(sheet.equityGap).toBe(0);
  });

  it("annulation d'un règlement : motif exigé, l'argent revient, rien n'est supprimé", async () => {
    const payment = (await db().select().from(schema.consignmentPayments).all())[0]!;
    const cancel = (reason: string) => cancelConsignmentPayment(db(), { paymentId: payment.id, reason, userId: biz.admin.id }, biz.admin.permissions);
    await expect(cancel(" ")).rejects.toThrow();
    await cancel("saisi deux fois");
    await expect(cancel("encore")).rejects.toThrow();
    expect((await account()).balance).toBe(3000);
    expect(await db().select().from(schema.consignmentPayments).all()).toHaveLength(1);
    expect((await balanceSheet()).equityGap).toBe(0);
    await pay(3000);
  });

  it("retour des invendus : sortie du stock sans perte ni dette", async () => {
    const line = (await account()).lines[0]!;
    const lossesBefore = (await getIncomeStatement(db(), { from: today(), to: today() })).lossesTotal;
    const give = (quantity: number) => returnConsignment(db(), { lineId: line.id, quantity, userId: biz.admin.id }, biz.admin.permissions);
    await expect(give(line.remaining + 1)).rejects.toThrow();
    await give(2);
    const after = await account();
    expect(after.lines[0]).toMatchObject({ returned: 2, remaining: line.remaining - 2, consumed: 3 });
    expect(after.due).toBe(3000);
    expect((await getIncomeStatement(db(), { from: today(), to: today() })).lossesTotal).toBe(lossesBefore);
    expect((await balanceSheet()).equityGap).toBe(0);
  });

  it("une marchandise confiée perdue est due", async () => {
    await recordStockLoss(db(), { variantId, locationId: biz.locations.surface, quantity: 1, reason: "damaged", userId: biz.admin.id }, biz.admin.permissions);
    expect(await account()).toMatchObject({ due: 4000, balance: 1000 });
    expect((await balanceSheet()).equityGap).toBe(0);
  });

  it("retour d'un client après règlement : trop-payé au bilan", async () => {
    await pay(1000);
    const sale = (await db().select().from(schema.sales).all())[0]!;
    const item = (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)).all())[0]!;
    await createRefund(db(), { saleId: sale.id, items: [{ saleItemId: item.id, quantity: 1, restock: true }], reason: "retour", method: "cash", userId: biz.admin.id }, biz.admin.permissions);
    expect((await account()).balance).toBe(-1000);
    const sheet = await balanceSheet();
    expect(sheet.moduleAssets).toMatchObject([{ id: "consignment", amount: 1000 }]);
    expect(sheet.equityGap).toBe(0);
  });

  it("journaux : achat à la sortie, règlements en trésorerie, balance équilibrée et compte Fournisseurs juste", async () => {
    const range = { from: today(), to: today() };
    const misc = (await getJournalOperationsDiverses(db(), range)).filter((l) => l.piece.startsWith("DV-"));
    const suppliersAccount = (await getSyscohadaAccountSettings(db())).fournisseurs.code;
    const owed = misc.filter((l) => l.compte === suppliersAccount).reduce((n, l) => n + l.credit - l.debit, 0);
    expect(owed).toBe((await account()).due);
    const treasury = (await getJournalTresorerie(db(), range)).filter((l) => l.piece.startsWith("DV-R") && l.compte === suppliersAccount);
    const paid = treasury.reduce((n, l) => n + l.debit - l.credit, 0);
    expect(paid).toBe((await account()).paid);
    const trial = await getBalanceGenerale(db(), range);
    expect(trial.reduce((n, r) => n + r.debit - r.credit, 0)).toBeCloseTo(0, 2);
    const exported = await buildAccountantExport(db(), range);
    expect(exported.sheets.some((s) => s.rows.length === 4)).toBe(true);
  });

  it("refuse hors boutique et sur un appareil relié", async () => {
    const input = { supplierId, storeId: biz.storeId, locationId: biz.locations.reserve, lines: [{ variantId, quantity: 1, unitCost: 100 }], userId: biz.admin.id };
    setRelayDevice(true);
    await expect(receiveConsignment(db(), input, biz.admin.permissions)).rejects.toThrow();
    await expect(pay(1)).rejects.toThrow();
    setRelayDevice(false);
    await updateSettings(db(), { sectorType: "pharmacie" }, biz.admin.permissions);
    await expect(receiveConsignment(db(), input, biz.admin.permissions)).rejects.toThrow();
    await updateSettings(db(), { sectorType: "boutique" }, biz.admin.permissions);
  });
});

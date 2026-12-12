import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { getBalanceSheet, getIncomeStatement } from "./AccountingService";
import { decideApprovalRequest, listApprovalRequests } from "./ApprovalRequestsService";
import { getDailySummary } from "./DailySummaryService";
import { closeStockCount, saveCountedQuantity, startStockCount } from "./InventoryService";
import { getStockLosses } from "./LossesService";
import { createProduct } from "./ProductsService";
import { createPurchase } from "./PurchasesService";
import { createRefund } from "./RefundsService";
import { createSale } from "./SalesService";
import { updateSettings } from "./SettingsService";
import { addManualStockEntry, recordStockLoss, transferStock, writeOffExpiredBatches } from "./StockService";
import { createSupplier } from "./SuppliersService";
import { getBalanceGenerale, getJournalOperationsDiverses } from "./SyscohadaService";

// Les pertes (casse, invendus, périmés, écarts d'inventaire) sont des charges, au coût du lot, sans double comptage
// avec le coût des ventes ; l'écriture comptable reclasse la marchandise déjà achetée, sans changer le total des charges.

const range = { from: "2000-01-01", to: "2100-01-01" };
const round = (n: number) => Math.round(n * 100) / 100;

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
const db = () => device.db!;
const perms = () => biz.admin.permissions;

async function product(name: string, purchasePrice: number) {
  const made = await createProduct(db(), { name, purchasePrice, salePrice: 100, taxRate: 0, createdBy: biz.admin.id }, perms());
  return made.defaultVariant.id;
}
// Achat en réserve puis mise en surface : un lot par achat, à son coût.
async function buy(variantId: number, quantity: number, unitCost: number, expiryDate?: string) {
  await createPurchase(db(), { userId: biz.admin.id, supplierId, storeId: biz.storeId, paymentMethod: "cash", items: [{ variantId, quantity, unitCost, expiryDate }] }, perms());
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity, userId: biz.admin.id }, perms());
}
const lose = (variantId: number, quantity: number, reason = "damage") =>
  recordStockLoss(db(), { variantId, locationId: biz.locations.surface, quantity, reason, userId: biz.admin.id }, perms());
const reasonAmount = async (reason: string) => (await getStockLosses(db(), range)).byReason.find((r) => r.reason === reason)?.amount ?? 0;

beforeAll(async () => {
  device = await createDevice("losses");
  biz = await seedBusiness(db());
  supplierId = (await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, perms())).id;
});
afterAll(releaseDevices);

describe("pertes au compte de résultat", () => {
  it("sortent des lots au coût de chacun, sans toucher au coût des ventes, et le bilan s'accorde avec le résultat", async () => {
    const variant = await product("Lait", 40);
    await buy(variant, 10, 40, "2099-01-01");
    await buy(variant, 10, 50, "2099-06-01");
    await lose(variant, 12); // 10 à 40 puis 2 à 50
    expect(await reasonAmount("damage")).toBeCloseTo(500, 6);
    await createSale(db(), { userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", items: [{ variantId: variant, quantity: 5, unitPrice: 100 }] }, perms());

    const income = await getIncomeStatement(db(), range);
    expect(income.cogs).toBeCloseTo(250, 6); // 5 à 50 : les 10 à 40 sont partis dans la perte
    expect(income.lossesTotal).toBeCloseTo(500, 6);
    expect(income.netIncome).toBeCloseTo(income.revenue - 250 - 500 - income.expensesTotal, 6);
    // Une saisie répartie sur deux lots reste une perte.
    expect((await getDailySummary(db(), new Date().toLocaleDateString("sv-SE"))).lossCount).toBe(1);
    // Stock restant au prix d'achat de la fiche : 3 × 40 contre 3 × 50 au coût des lots, seul écart attendu.
    expect((await getBalanceSheet(db(), "2100-01-01")).equityGap).toBeCloseTo(3 * 40 - 3 * 50, 2);
  });

  it("comptent les périmés rebutés, les écarts d'inventaire (surplus déduits) et ignorent un remboursement sans remise en stock", async () => {
    const expired = await product("Yaourt", 30);
    await buy(expired, 4, 35, "2099-01-01");
    await db().update(schema.stockBatches).set({ expiryDate: "2000-01-01" }).where(eq(schema.stockBatches.variantId, expired)).run();
    await writeOffExpiredBatches(db(), { userId: biz.admin.id }, perms());
    expect(await reasonAmount("expiry")).toBeCloseTo(140, 6);

    const short = await product("Riz", 20);
    const surplus = await product("Sel", 5);
    await buy(short, 10, 22);
    await buy(surplus, 10, 5);
    const sale = await createSale(db(), { userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", items: [{ variantId: short, quantity: 2, unitPrice: 100 }] }, perms());
    const before = (await getStockLosses(db(), range)).total;
    const [item] = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    await createRefund(db(), { saleId: sale.id, items: [{ saleItemId: item!.id, quantity: 1, restock: false }], reason: "abîmé", method: "cash", userId: biz.admin.id }, perms());
    expect((await getStockLosses(db(), range)).total).toBeCloseTo(before, 6);

    const count = await startStockCount(db(), { locationId: biz.locations.surface, userId: biz.admin.id }, perms());
    await saveCountedQuantity(db(), { countId: count.id, variantId: short, countedQuantity: 5 }, perms()); // 3 manquants à 22
    await saveCountedQuantity(db(), { countId: count.id, variantId: surplus, countedQuantity: 12 }, perms()); // 2 en trop à 5
    await closeStockCount(db(), { countId: count.id, userId: biz.admin.id }, perms());
    expect(await reasonAmount("inventory")).toBeCloseTo(3 * 22 - 2 * 5, 6);
  });

  it("une perte refusée par un responsable s'annule, et une entrée manuelle refusée n'est pas une perte", async () => {
    await updateSettings(db(), { approvalModeStock: "later", approvalStockThreshold: 0 }, perms());
    const variant = await product("Huile", 100);
    await buy(variant, 10, 90);
    const before = (await getStockLosses(db(), range)).total;
    await recordStockLoss(db(), { variantId: variant, locationId: biz.locations.surface, quantity: 3, reason: "theft", userId: biz.cashier.id }, { record_stock_losses: true });
    await addManualStockEntry(db(), { variantId: variant, locationId: biz.locations.surface, quantity: 2, note: "n", userId: biz.cashier.id }, { add_stock_entries: true, create_stock_entries: true, manage_stock: true, record_stock_entries: true });
    expect((await getStockLosses(db(), range)).total).toBeCloseTo(before + 270, 6);
    for (const request of await listApprovalRequests(db(), { status: "pending" })) {
      await decideApprovalRequest(db(), { requestId: request.id, approve: false, note: "non", userId: biz.admin.id }, perms());
    }
    expect((await getStockLosses(db(), range)).total).toBeCloseTo(before, 6);
    expect(await reasonAmount("theft")).toBeCloseTo(0, 6);
    await updateSettings(db(), { approvalModeStock: "pin", approvalStockThreshold: null }, perms());
  });

  it("valorise une ancienne perte sans lot d'un article sans prix d'achat à la moyenne de ses lots", async () => {
    const bread = await product("Pain", 0);
    await buy(bread, 10, 60);
    await buy(bread, 30, 80);
    await db().insert(schema.stockMovements).values({ variantId: bread, locationId: biz.locations.surface, quantityDelta: -4, movementType: "loss", referenceType: "unsold" });
    expect(await reasonAmount("unsold")).toBeCloseTo(4 * 75, 6);
  });

  it("écrit un journal équilibré qui reclasse la perte sans la compter deux fois", async () => {
    const losses = await getStockLosses(db(), range);
    const journal = await getJournalOperationsDiverses(db(), range);
    const sum = (compte: string) => round(journal.filter((l) => l.compte === compte).reduce((s, l) => s + l.debit - l.credit, 0));
    expect(sum("658")).toBeCloseTo(losses.total, 1);
    expect(sum("6031")).toBeCloseTo(-losses.total, 1);
    expect(round(journal.reduce((s, l) => s + l.debit - l.credit, 0))).toBeCloseTo(0, 8);
    const balance = await getBalanceGenerale(db(), range);
    expect(balance.reduce((s, l) => s + l.debit - l.credit, 0)).toBeCloseTo(0, 6);
    expect(balance.find((l) => l.compte === "658")!.solde).toBeCloseTo(losses.total, 1);
    expect(balance.find((l) => l.compte === "6031")!.solde).toBeCloseTo(-losses.total, 1);
    // Le total des charges (classe 6) reste celui des achats et des dépenses.
    const charges = balance.filter((l) => l.compte.startsWith("6")).reduce((s, l) => s + l.solde, 0);
    const purchases = (await db().select().from(schema.purchases)).reduce((s, p) => s + p.total, 0);
    expect(charges).toBeCloseTo(purchases, 6);
  });

  it("respecte la boutique et la période", async () => {
    expect((await getStockLosses(db(), range, biz.storeId)).total).toBeCloseTo((await getStockLosses(db(), range)).total, 8);
    expect((await getStockLosses(db(), range, 999)).total).toBe(0);
    expect((await getStockLosses(db(), { from: "2000-01-01", to: "2000-12-31" })).entries).toEqual([]);
  });
});

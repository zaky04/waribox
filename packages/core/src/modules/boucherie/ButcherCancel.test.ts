import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { setRelayDevice } from "../../domain/relayGuard";
import { todayISO } from "../../domain/expiry";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getControlsReport } from "../../services/ControlsService";
import { getDailySummary } from "../../services/DailySummaryService";
import { getStockLosses } from "../../services/LossesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getBatchRemainingMap, getStockLevels, recordStockLoss } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { addDaysISO } from "../bakery/BakeryService";
import { cancelCutting, cutPiece, getFreshness, getPieceYield, listCuttings, setPieceLossPercent } from "./ButcherService";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let quarter: number;
let filet: number;
let stew: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const mk = async (name: string, salePrice: number) =>
  (await createProduct(db(), { name, purchasePrice: 0, salePrice, unit: "kg", createdBy: biz.admin.id }, perms())).defaultVariant.id;
const buy = (quantity: number, unitCost: number, expiryDate?: string) =>
  createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId: quarter, quantity, unitCost, expiryDate }], paymentMethod: "cash", storeId: biz.storeId }, perms());
const stock = async (variantId: number) => (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
const losses = () => getStockLosses(db(), { from: todayISO(), to: todayISO() }, biz.storeId);
const cut = (inputWeight = 20, filetWeight = 5, stewWeight = 13) =>
  cutPiece(
    db(),
    { sourceVariantId: quarter, storeId: biz.storeId, inputWeight, outputs: [{ variantId: filet, weight: filetWeight, shelfLifeDays: 2 }, { variantId: stew, weight: stewWeight }], userId: biz.admin.id },
    perms(),
  );
const cancel = (cuttingId: number, reason = "erreur de pesée") => cancelCutting(db(), { cuttingId, reason, userId: biz.admin.id }, perms());
const sourceLots = async () => {
  const lots = await db().select().from(schema.stockBatches).where(eq(schema.stockBatches.variantId, quarter));
  const remaining = await getBatchRemainingMap(db(), lots.map((l) => l.id));
  return lots.sort((a, b) => a.id - b.id).map((l) => remaining.get(l.id) ?? 0);
};

beforeAll(async () => {
  device = await createDevice("boucherie-annulation");
  biz = await seedBusiness(db());
  quarter = await mk("Quartier", 0);
  filet = await mk("Filet", 8000);
  stew = await mk("Ragoût", 3000);
  supplierId = (await createSupplier(db(), { name: "Abattoir", createdBy: biz.admin.id }, perms())).id;
  // Deux lots à des coûts différents : la découpe de 20 kg et sa perte sortent des deux.
  await buy(12, 2000, addDaysISO(todayISO(), 4));
  await buy(30, 2500, addDaysISO(todayISO(), 6));
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("boucherie — annuler une découpe", () => {
  it("remet la pièce dans ses lots, retire les morceaux et reprend la perte", async () => {
    const first = await cut();
    expect(await sourceLots()).toEqual([0, 22]);
    expect((await losses()).total).toBeCloseTo(first.lossCost);
    expect(first.lossCost).toBeGreaterThan(0);
    await cancel(first.id);
    expect(await sourceLots()).toEqual([12, 30]);
    expect(await stock(filet)).toBeCloseTo(0);
    expect(await stock(stew)).toBeCloseTo(0);
    const after = await losses();
    expect(after.total).toBeCloseTo(0);
    expect(after.byReason).toEqual([{ reason: "cutting", amount: 0 }]);
    const [view] = await listCuttings(db(), biz.storeId);
    expect(view!.cancelReason).toBe("erreur de pesée");
    const row = (await getFreshness(db(), biz.storeId)).rows.find((r) => r.variantId === filet);
    expect(row?.cut ?? 0).toBe(0);
    expect((await getPieceYield(db(), quarter)).count).toBe(0);
    await expect(cancel(first.id)).rejects.toThrow(/déjà annulée/);
  });

  it("ne touche qu'à SA découpe quand une autre suit, et exige un motif", async () => {
    const one = await cut(10, 3, 6);
    const two = await cut(10, 2, 7);
    await expect(cancel(one.id, "  ")).rejects.toThrow(/motif/);
    await cancel(one.id);
    expect(await stock(filet)).toBeCloseTo(2);
    expect(await stock(quarter)).toBeCloseTo(32);
    expect((await losses()).total).toBeCloseTo(two.lossCost);
    await cancel(two.id);
    expect(await sourceLots()).toEqual([12, 30]);
  });

  it("refuse dès qu'un morceau a été vendu ou jeté, sans rien changer", async () => {
    const done = await cut();
    await createSale(
      db(),
      { userId: biz.admin.id, saleMode: "pos", items: [{ variantId: filet, quantity: 1, unitPrice: 8000, taxRate: 0 }], paymentMethod: "cash", amountPaid: 8000, surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
      perms(),
    );
    await expect(cancel(done.id)).rejects.toThrow(/Filet/);
    expect(await stock(quarter)).toBeCloseTo(22);
    expect(await stock(stew)).toBeCloseTo(13);
    const other = await cut(10, 3, 7);
    await recordStockLoss(db(), { variantId: stew, locationId: biz.locations.surface, quantity: 14, reason: "breakage", userId: biz.admin.id }, perms());
    await expect(cancel(other.id)).rejects.toThrow(/Ragoût/);
  });

  it("demande un responsable au-delà du seuil « stock » et le Maître", async () => {
    const done = await cut(2, 1, 1);
    await updateSettings(db(), { approvalStockThreshold: 100 }, perms());
    const clerk = { manage_stock: true, record_stock_losses: true };
    await expect(cancelCutting(db(), { cuttingId: done.id, reason: "x", userId: biz.cashier.id }, clerk)).rejects.toThrow(ApprovalRequiredError);
    setRelayDevice(true);
    await expect(cancel(done.id)).rejects.toThrow();
    setRelayDevice(false);
    await updateSettings(db(), { approvalStockThreshold: 0 }, perms());
    await cancel(done.id);
  });
});

describe("boucherie — rendement habituel par pièce", () => {
  it("lit les découpes non annulées et remplace la tolérance générale pour cette pièce", async () => {
    await buy(100, 2000);
    const before = await getPieceYield(db(), quarter);
    expect(before.toleratedPercent).toBe(10);
    expect(before.averageLossPercent).toBeCloseTo(6.7, 1); // 20 kg → 2 perdus, 10 kg → 0
    expect(before.outputs.find((o) => o.variantId === filet)!.weightPerUnit).toBeCloseTo(8 / 30);

    await setPieceLossPercent(db(), quarter, 30, biz.admin.id, perms());
    expect((await getPieceYield(db(), quarter)).toleratedPercent).toBe(30);
    await updateSettings(db(), { approvalStockThreshold: 100 }, perms());
    const clerk = { manage_stock: true, record_stock_losses: true };
    const cutAs = (lost: number) =>
      cutPiece(db(), { sourceVariantId: quarter, storeId: biz.storeId, inputWeight: 10, outputs: [{ variantId: stew, weight: 10 - lost }], userId: biz.cashier.id }, clerk);
    await cutAs(2.5); // 25 % : au-delà des 10 % généraux, sous les 30 % de la pièce
    await setPieceLossPercent(db(), quarter, null, biz.admin.id, perms());
    await expect(cutAs(2.5)).rejects.toThrow(ApprovalRequiredError);
    await setPieceLossPercent(db(), quarter, 5, biz.admin.id, perms());
    await expect(cutAs(0.8)).rejects.toThrow(ApprovalRequiredError); // 8 % : sous le général, au-dessus de la pièce
    await expect(setPieceLossPercent(db(), quarter, 101, biz.admin.id, perms())).rejects.toThrow();
    await expect(setPieceLossPercent(db(), quarter, 5, biz.admin.id, { manage_stock: true })).rejects.toThrow();
  });
});

describe("boucherie — découpe annulée dans les contrôles et le résumé du jour", () => {
  it("ne compte plus sa perte, et garde celle des autres", async () => {
    await buy(100, 2000);
    await db().update(schema.products).set({ purchasePrice: 1000 }).run();
    const counted = async () => {
      const day = await getDailySummary(db(), todayISO(), biz.storeId);
      const report = await getControlsReport(db(), { from: todayISO(), to: todayISO() }, biz.storeId);
      return {
        day: [day.lossCount, day.lossValue],
        controls: [report.employees.reduce((n, e) => n + e.lossCount, 0), report.employees.reduce((n, e) => n + e.lossValue, 0)],
        events: report.events.filter((e) => e.kind === "loss").length,
      };
    };
    const before = await counted();
    const kept = await cut(10, 3, 6);
    const withOne = await counted();
    expect(withOne.day).toEqual([before.day[0]! + 1, before.day[1]! + 1000]);
    expect(withOne.controls).toEqual([before.controls[0]! + 1, before.controls[1]! + 1000]);
    const wrong = await cut(10, 3, 5);
    expect((await counted()).day).toEqual([before.day[0]! + 2, before.day[1]! + 3000]);
    await cancel(wrong.id);
    expect(await counted()).toEqual(withOne);
    await cancel(kept.id);
    expect(await counted()).toEqual(before);
  });
});

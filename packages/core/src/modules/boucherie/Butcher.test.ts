import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, ADMIN_APPROVAL_PIN, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { setRelayDevice } from "../../domain/relayGuard";
import { todayISO } from "../../domain/expiry";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getStockLosses } from "../../services/LossesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { getIngredientVariants } from "../../services/saleExtensions";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels, recordStockLoss, writeOffExpiredBatches } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { addDaysISO, recordUnsold } from "../bakery/BakeryService";
import { resolveScaleBarcode, scaleCheckDigit, setPlu } from "../supermarche/SupermarcheService";
import { allocateCuttingCost } from "./cutting";
import { cutPiece, getFreshness, listCuttings } from "./ButcherService";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let quarter: number;
let filet: number;
let stew: number;
let bone: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const mk = async (name: string, salePrice: number, purchasePrice = 0) =>
  (await createProduct(db(), { name, purchasePrice, salePrice, unit: "kg", createdBy: biz.admin.id }, perms())).defaultVariant.id;
const buy = (variantId: number, quantity: number, unitCost: number, expiryDate?: string) =>
  createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity, unitCost, expiryDate }], paymentMethod: "cash", storeId: biz.storeId }, perms());
const stockOf = async (variantId: number, locationId: number) =>
  (await getStockLevels(db(), biz.storeId)).find((l) => l.variantId === variantId && l.locationId === locationId)?.quantity ?? 0;
const batchesOf = (variantId: number) => db().select().from(schema.stockBatches).where(eq(schema.stockBatches.variantId, variantId));
const losses = () => getStockLosses(db(), { from: todayISO(), to: todayISO() }, biz.storeId);
const cut = (over: Partial<Parameters<typeof cutPiece>[1]> = {}) =>
  cutPiece(
    db(),
    {
      sourceVariantId: quarter,
      storeId: biz.storeId,
      inputWeight: 40,
      outputs: [
        { variantId: filet, weight: 10, shelfLifeDays: 2 },
        { variantId: stew, weight: 20, shelfLifeDays: 30 },
        { variantId: bone, weight: 5 },
      ],
      userId: biz.admin.id,
      ...over,
    },
    perms(),
  );

beforeAll(async () => {
  device = await createDevice("boucherie");
  biz = await seedBusiness(db());
  quarter = await mk("Quartier de bœuf", 0);
  filet = await mk("Filet", 8000);
  stew = await mk("Ragoût", 3000);
  bone = await mk("Os", 0);
  supplierId = (await createSupplier(db(), { name: "Abattoir", createdBy: biz.admin.id }, perms())).id;
  await buy(quarter, 100, 2000, addDaysISO(todayISO(), 5));
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("boucherie — répartition du coût", () => {
  it("au prorata de la valeur de vente, et la somme redonne le coût", () => {
    const [a, b, c] = allocateCuttingCost([{ weight: 10, salePrice: 8000 }, { weight: 20, salePrice: 3000 }, { weight: 5, salePrice: 0 }], 70000);
    expect(a).toBeCloseTo(4000);
    expect(b).toBeCloseTo(1500);
    expect(c).toBe(0);
    expect(a! * 10 + b! * 20 + c! * 5).toBeCloseTo(70000);
  });
  it("au poids si aucun morceau n'a de prix", () => {
    const unit = allocateCuttingCost([{ weight: 1, salePrice: 0 }, { weight: 3, salePrice: 0 }], 800);
    expect(unit).toEqual([200, 200]);
  });
});

describe("boucherie — découpe", () => {
  it("sort la pièce, entre les morceaux au coût réparti, et passe la perte en charge", async () => {
    const done = await cut();
    expect(done.lossWeight).toBe(5);
    expect(done.inputCost).toBe(80000);
    expect(done.lossCost).toBe(10000);
    expect(await stockOf(quarter, biz.locations.reserve)).toBe(60);
    expect(await stockOf(filet, biz.locations.surface)).toBe(10);
    expect(await stockOf(stew, biz.locations.surface)).toBe(20);
    expect(await stockOf(bone, biz.locations.surface)).toBe(5);

    const [filetBatch] = await batchesOf(filet);
    const [stewBatch] = await batchesOf(stew);
    const [boneBatch] = await batchesOf(bone);
    expect(filetBatch!.unitCost).toBeCloseTo(4000);
    expect(stewBatch!.unitCost).toBeCloseTo(1500);
    expect(boneBatch!.unitCost).toBe(0);
    expect(filetBatch!.expiryDate).toBe(addDaysISO(todayISO(), 2));
    // Plafonnée par la date de la pièce (5 jours), et héritée sans durée propre.
    expect(stewBatch!.expiryDate).toBe(addDaysISO(todayISO(), 5));
    expect(boneBatch!.expiryDate).toBe(addDaysISO(todayISO(), 5));

    const l = await losses();
    expect(l.total).toBeCloseTo(10000);
    expect(l.byReason).toEqual([{ reason: "cutting", amount: 10000 }]);

    const [view] = await listCuttings(db(), biz.storeId);
    expect(view!.sourceName).toBe("Quartier de bœuf");
    expect(view!.outputs.map((o) => o.name)).toEqual(["Filet", "Ragoût", "Os"]);
  });

  it("la marge d'une vente suit le coût du morceau", async () => {
    const sale = await createSale(db(), { items: [{ variantId: filet, quantity: 1.5, unitPrice: 8000 }], paymentMethod: "cash", amountPaid: 12000, saleMode: "pos", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, userId: biz.admin.id }, perms());
    const moves = await db().select().from(schema.stockMovements).where(eq(schema.stockMovements.referenceId, sale.id));
    const [batch] = await batchesOf(filet);
    expect(moves.find((m) => m.movementType === "sale")!.batchId).toBe(batch!.id);
  });

  it("refuse un poids de morceaux supérieur à la pièce, sans rien sortir", async () => {
    await expect(cut({ inputWeight: 30 })).rejects.toThrow();
    expect(await stockOf(quarter, biz.locations.reserve)).toBe(60);
  });

  it("refuse plus que le stock et un doublon de morceau", async () => {
    await expect(cut({ inputWeight: 61 })).rejects.toThrow();
    await expect(cut({ outputs: [{ variantId: filet, weight: 1 }, { variantId: filet, weight: 1 }] })).rejects.toThrow();
    await expect(cut({ outputs: [{ variantId: quarter, weight: 1 }] })).rejects.toThrow();
    expect(await stockOf(quarter, biz.locations.reserve)).toBe(60);
  });

  it("refuse des morceaux dans une autre unité que la pièce", async () => {
    const piece = (await createProduct(db(), { name: "Saucisse", purchasePrice: 0, salePrice: 500, unit: "unite", createdBy: biz.admin.id }, perms())).defaultVariant.id;
    await expect(cut({ inputWeight: 2, outputs: [{ variantId: piece, weight: 1 }] })).rejects.toThrow();
    expect(await stockOf(quarter, biz.locations.reserve)).toBe(60);
  });

  it("ne découpe pas une pièce périmée", async () => {
    const old = await mk("Vieux quartier", 0);
    await buy(old, 10, 1000, todayISO());
    // Le lot est rendu périmé après l'achat (un achat périmé est refusé à la saisie).
    await db().update(schema.stockBatches).set({ expiryDate: addDaysISO(todayISO(), -1) }).where(eq(schema.stockBatches.variantId, old));
    await expect(cut({ sourceVariantId: old, inputWeight: 2, outputs: [{ variantId: filet, weight: 2 }] })).rejects.toThrow(/périmé/i);
    expect(await stockOf(old, biz.locations.reserve)).toBe(10);
  });

  it("perte à cheval sur deux lots : une seule perte, au coût de chaque lot", async () => {
    const fish = await mk("Thon entier", 0);
    const slice = await mk("Darne de thon", 5000);
    await buy(fish, 2, 1000, addDaysISO(todayISO(), 1));
    await buy(fish, 10, 3000, addDaysISO(todayISO(), 3));
    const before = (await losses()).total;
    const done = await cut({ sourceVariantId: fish, inputWeight: 4, outputs: [{ variantId: slice, weight: 1 }] });
    // Morceaux : 1 kg du premier lot (1000). Perte : 1 kg à 1000 puis 2 kg à 3000.
    expect(done.lossCost).toBe(7000);
    expect(done.inputCost).toBe(8000);
    expect((await losses()).total - before).toBeCloseTo(7000);
    const moves = (await db().select().from(schema.stockMovements).where(eq(schema.stockMovements.variantId, fish))).filter((m) => m.movementType === "loss");
    expect(moves).toHaveLength(2);
    expect(moves.filter((m) => m.referenceId == null)).toHaveLength(1);
    expect(moves[1]!.referenceId).toBe(moves[0]!.id);
    // La darne hérite de la date la plus proche des lots sortis.
    expect((await batchesOf(slice))[0]!.expiryDate).toBe(addDaysISO(todayISO(), 1));
  });

  it("une perte au-delà du seuil demande un responsable", async () => {
    const clerk = { ...biz.cashier, permissions: { manage_stock: true, record_stock_losses: true } };
    const input = { sourceVariantId: quarter, storeId: biz.storeId, inputWeight: 2, outputs: [{ variantId: filet, weight: 1 }], userId: clerk.id };
    await expect(cutPiece(db(), input, clerk.permissions)).rejects.toThrow(ApprovalRequiredError);
    expect(await stockOf(quarter, biz.locations.reserve)).toBe(60);
    await updateSettings(db(), { approvalStockThreshold: 3000 }, perms());
    await cutPiece(db(), input, clerk.permissions);
    expect(await stockOf(quarter, biz.locations.reserve)).toBe(58);
    await updateSettings(db(), { approvalStockThreshold: 0 }, perms());
    await cutPiece(db(), { ...input, approval: { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN } }, clerk.permissions);
    expect(await stockOf(quarter, biz.locations.reserve)).toBe(56);
  });

  it("une perte dans la part tolérée ne demande personne ; au-delà, un responsable", async () => {
    const clerk = { ...biz.cashier, permissions: { manage_stock: true, record_stock_losses: true } };
    const input = (loss: number) => ({ sourceVariantId: quarter, storeId: biz.storeId, inputWeight: 2, outputs: [{ variantId: filet, weight: 2 - loss }], userId: clerk.id });
    await cutPiece(db(), input(0.2), clerk.permissions); // 10 %
    await expect(cutPiece(db(), input(0.21), clerk.permissions)).rejects.toThrow(ApprovalRequiredError);
    await updateSettings(db(), { butcherLossTolerancePercent: 25 }, perms());
    await cutPiece(db(), input(0.5), clerk.permissions);
    await updateSettings(db(), { butcherLossTolerancePercent: 0 }, perms());
    await expect(cutPiece(db(), input(0.01), clerk.permissions)).rejects.toThrow(ApprovalRequiredError);
    await expect(updateSettings(db(), { butcherLossTolerancePercent: 101 }, perms())).rejects.toThrow();
    await updateSettings(db(), { butcherLossTolerancePercent: 10 }, perms());
  });

  it("jeter un morceau sans prix d’achat se juge au coût de son lot", async () => {
    const clerk = { ...biz.cashier, permissions: { record_stock_losses: true } };
    const made = await createProduct(db(), { name: "Morceau sans prix", unit: "kg", purchasePrice: 0, salePrice: 4000, createdBy: biz.admin.id }, perms());
    const variantId = made.defaultVariant.id;
    await addManualStockEntry(db(), { variantId, locationId: biz.locations.surface, quantity: 3, lotNumber: "DC-essai", expiryDate: "2030-01-01", note: "essai", userId: biz.admin.id }, perms());
    await db().update(schema.stockBatches).set({ unitCost: 2000 }).where(eq(schema.stockBatches.variantId, variantId));
    const loss = () => recordStockLoss(db(), { variantId, locationId: biz.locations.surface, quantity: 1, reason: "unsold", userId: clerk.id }, clerk.permissions);
    await updateSettings(db(), { approvalStockThreshold: 2500 }, perms());
    await loss(); // 2 000, sous le seuil
    await updateSettings(db(), { approvalStockThreshold: 1500 }, perms());
    await expect(loss()).rejects.toThrow(ApprovalRequiredError);
    await updateSettings(db(), { approvalStockThreshold: 0 }, perms());
  });

  it("droits et appareil relié", async () => {
    await expect(cutPiece(db(), { sourceVariantId: quarter, storeId: biz.storeId, inputWeight: 1, outputs: [{ variantId: filet, weight: 1 }] }, biz.cashier.permissions)).rejects.toThrow();
    await expect(cutPiece(db(), { sourceVariantId: quarter, storeId: biz.storeId, inputWeight: 2, outputs: [{ variantId: filet, weight: 1 }] }, { manage_stock: true })).rejects.toThrow();
    setRelayDevice(true);
    await expect(cut()).rejects.toThrow();
    setRelayDevice(false);
  });

  it("la pièce découpée est une matière première", async () => {
    expect((await getIngredientVariants(db())).has(quarter)).toBe(true);
  });

  it("la balance du supermarché pèse un morceau", async () => {
    await setPlu(db(), { variantId: stew, plu: 12 }, perms());
    const first12 = "200012000750";
    const line = await resolveScaleBarcode(db(), first12 + scaleCheckDigit(first12));
    expect(line).toMatchObject({ variantId: stew, quantity: 0.75, amount: 2250 });
  });
});

describe("boucherie — fraîcheur", () => {
  it("liste les lots datés et le bilan du jour, invendus et périmés compris", async () => {
    const before = (await getFreshness(db(), biz.storeId)).rows.find((r) => r.variantId === filet)!;
    await recordUnsold(db(), { variantId: filet, storeId: biz.storeId, quantity: 2, userId: biz.admin.id }, perms());
    const fresh = await getFreshness(db(), biz.storeId);
    const row = fresh.rows.find((r) => r.variantId === filet)!;
    expect(row.sold).toBe(1.5);
    expect(row.lost).toBe(before.lost + 2);
    expect(row.remaining).toBe(before.remaining - 2);
    expect(row.cut).toBeGreaterThanOrEqual(10);
    const stewLot = fresh.lots.find((l) => l.variantId === stew)!;
    expect(stewLot.daysLeft).toBe(5);
    expect(stewLot.value).toBeCloseTo(stewLot.remaining * 1500);
    expect(fresh.lots.map((l) => l.expiryDate)).toEqual([...fresh.lots.map((l) => l.expiryDate)].sort());

    await db().update(schema.stockBatches).set({ expiryDate: addDaysISO(todayISO(), -1) }).where(eq(schema.stockBatches.variantId, bone));
    const expired = (await getFreshness(db(), biz.storeId)).lots.filter((l) => l.daysLeft < 0 && l.variantId === bone);
    expect(expired).toHaveLength(1);
    await writeOffExpiredBatches(db(), { storeId: biz.storeId, batchIds: expired.map((l) => l.batchId), userId: biz.admin.id }, perms());
    expect((await getFreshness(db(), biz.storeId)).lots.filter((l) => l.variantId === bone)).toHaveLength(0);
  });
});

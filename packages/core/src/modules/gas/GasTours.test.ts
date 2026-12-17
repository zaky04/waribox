import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MANAGER_PIN, seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSupplier } from "../../services/SuppliersService";
import { transferStock } from "../../services/StockService";
import "./GasSaleExtension";
import { cancelDriverPayout, listDriverCommissions, payDriverCommission, saveDriverRate } from "./GasDriverCommissions";
import { completeDelivery, createDelivery, failDelivery, getReservedByProduct, listDeliveries, listDriverCashDue } from "./GasDeliveryService";
import { getCustomerLoan } from "./GasLoanService";
import { adjustEmpties, getEmptyBalance, listGasStock, upsertGasProfile } from "./GasService";
import { abandonTour, addDeliveryToTour, closeTour, getTourExpectation, listTours, startTour } from "./GasTourService";

let device: TestDevice;
let biz: SeededBusiness;
let productA: number;
let variantA: number;
let productB: number;
let customerId: number;

const perms = () => biz.admin.permissions;
const db = () => device.db!;
const order = (qty: number, extra: Record<string, unknown> = {}) =>
  createDelivery(db(), { storeId: biz.storeId, customerId, items: [{ productId: productA, quantity: qty }], mode: "exchange", paymentMethod: "cash", userId: biz.admin.id, ...extra }, perms());
const complete = (id: number) => completeDelivery(db(), { deliveryId: id, userId: biz.admin.id }, perms());
const start = (deliveryIds: number[], extra: { productId: number; quantity: number }[] = [], pin = MANAGER_PIN) =>
  startTour(db(), { storeId: biz.storeId, driverId: biz.manager.id, deliveryIds, extra, pin, userId: biz.admin.id }, perms());
const fullStock = async () => (await listGasStock(db(), biz.storeId)).find((r) => r.productId === productA)!.full;

beforeAll(async () => {
  device = await createDevice("gaz-tournees");
  biz = await seedBusiness(db());
  const a = await createProduct(db(), { name: "Butane 12,5 kg", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, perms());
  productA = a.product.id;
  variantA = a.defaultVariant.id;
  const b = await createProduct(db(), { name: "Butane autre marque 12,5 kg", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, perms());
  productB = b.product.id;
  const supplier = await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, perms());
  customerId = (await createCustomer(db(), { fullName: "Awa", address: "Cocody", createdBy: biz.admin.id }, perms())).id;
  await upsertGasProfile(db(), { productId: productA, brand: "PETROCI", sizeKg: 12.5, depositAmount: 10000 }, perms());
  await upsertGasProfile(db(), { productId: productB, brand: "OILIBYA", sizeKg: 12.5, depositAmount: 10000, trocSurcharge: 500 }, perms());
  await adjustEmpties(db(), { productId: productA, storeId: biz.storeId, delta: 20, reason: "départ" }, perms());
  await createPurchase(db(), { userId: biz.admin.id, supplierId: supplier.id, items: [{ variantId: variantA, quantity: 20, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId, extensions: { gaz: { lines: [{ variantId: variantA, emptiesReturned: 20 }] } } }, perms());
  await transferStock(db(), { variantId: variantA, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, perms());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, perms());
  await saveDriverRate(db(), { driverId: biz.manager.id, perBottle: 100, feePercent: 50, userId: biz.admin.id }, perms());
});

afterAll(releaseDevices);

describe("tournée : départ", () => {
  let tourId: number;
  let o1: number;
  let o2: number;

  it("un PIN faux refuse le départ", async () => {
    o1 = (await order(2, { deliveryFee: 0 })).id;
    o2 = (await order(1, { deliveryFee: 500 })).id;
    await expect(start([o1, o2], [], "999999")).rejects.toThrow();
    expect((await listTours(db(), biz.storeId)).length).toBe(0);
  });

  it("charge les commandes et les bouteilles en plus, au livreur de la tournée", async () => {
    const tour = await start([o1, o2], [{ productId: productA, quantity: 3 }]);
    tourId = tour.id;
    expect(tour.loaded).toEqual([expect.objectContaining({ productId: productA, quantity: 6 })]);
    const rows = await listDeliveries(db(), biz.storeId);
    expect(rows.filter((r) => r.tourId === tourId).map((r) => r.driverId)).toEqual([biz.manager.id, biz.manager.id]);
    // Les 6 bouteilles à bord sont réservées une seule fois (les commandes sont comprises dans le chargement).
    expect((await getReservedByProduct(db(), biz.storeId)).get(productA)).toBe(6);
  });

  it("un livreur n'a qu'une tournée ouverte", async () => {
    await expect(start([], [{ productId: productA, quantity: 1 }])).rejects.toThrow();
  });

  it("charger plus que le stock libre est refusé", async () => {
    // Un autre livreur : le stock libre est 20 - 5.
    await expect(
      startTour(db(), { storeId: biz.storeId, driverId: biz.admin.id, deliveryIds: [], extra: [{ productId: productA, quantity: 16 }], pin: "482915", userId: biz.admin.id }, perms()),
    ).rejects.toThrow();
  });

  it("une commande créée dans la tournée se prend sur les bouteilles à bord", async () => {
    const o3 = await order(2, { tourId });
    expect(o3.tourId).toBe(tourId);
    await expect(order(3, { tourId })).rejects.toThrow(); // 6 chargées, 5 déjà promises : 1 libre
    await complete(o3.id);
    expect(await fullStock()).toBe(18);
  });

  it("valider les livraisons écrit la commission du livreur (par bouteille + % des frais)", async () => {
    await complete(o1);
    await complete(o2);
    const [row] = await listDriverCommissions(db(), biz.storeId, perms());
    // 5 bouteilles livrées × 100 + 50 % × 500 de frais
    expect(row).toMatchObject({ driverId: biz.manager.id, earned: 750, due: 750 });
  });

  it("clôture refusée avec une commande ouverte ou un PIN faux ; l'écart est tracé", async () => {
    const last = await order(1, { tourId });
    await expect(closeTour(db(), { tourId, lines: [], pin: MANAGER_PIN, counted: 0, userId: biz.admin.id }, perms())).rejects.toThrow();
    await failDelivery(db(), last.id, "absent", biz.admin.id, perms());
    const exp = await getTourExpectation(db(), tourId);
    // chargé 6, livré 5 : 1 pleine revient (échec chez le client) ; 5 vides reprises
    expect(exp!.lines).toEqual([{ productId: productA, expectedFull: 1, expectedEmpty: 5 }]);
    const due = (await listDriverCashDue(db(), biz.storeId))[0]!;
    await expect(closeTour(db(), { tourId, lines: [{ productId: productA, fullReturned: 0, emptiesReturned: 4 }], pin: "000000", counted: due.expected, userId: biz.admin.id }, perms())).rejects.toThrow();
    // les espèces sont obligatoires tant que le livreur en détient
    await expect(closeTour(db(), { tourId, lines: [{ productId: productA, fullReturned: 0, emptiesReturned: 4 }], pin: MANAGER_PIN, userId: biz.admin.id }, perms())).rejects.toThrow();
    const { tour } = await closeTour(db(), { tourId, lines: [{ productId: productA, fullReturned: 0, emptiesReturned: 4 }], pin: MANAGER_PIN, counted: due.expected, userId: biz.admin.id }, perms());
    expect(tour).toMatchObject({ status: "closed", gapFull: 1, gapEmpty: 1 });
    expect((await listDriverCashDue(db(), biz.storeId)).length).toBe(0);
    const audit = await db().select().from(schema.auditLog).all();
    expect(audit.some((a) => a.action === "gas_tour_gap")).toBe(true);
    // le livreur peut repartir
    expect((await start([], [{ productId: productA, quantity: 1 }])).status).toBe("open");
  });
});

describe("tournée : pleines non vendues et clôture forcée", () => {
  it("les pleines qui reviennent équilibrent la clôture ; un manque de pleine est un écart", async () => {
    const [tour] = (await listTours(db(), biz.storeId)).filter((x) => x.status === "open");
    const late = await order(1);
    await addDeliveryToTour(db(), { deliveryId: late.id, tourId: tour!.id, userId: biz.admin.id }, perms());
    await expect(abandonTour(db(), { tourId: tour!.id, reason: " ", userId: biz.admin.id }, perms())).rejects.toThrow();
    const closed = await abandonTour(db(), { tourId: tour!.id, reason: "ne revient pas", userId: biz.admin.id }, perms());
    expect(closed).toMatchObject({ status: "closed", gapFull: 1, note: "ne revient pas" });
    expect((await listDeliveries(db(), biz.storeId)).find((d) => d.id === late.id)!.tourId).toBeNull();
  });
});

describe("troc et prêt sur une livraison", () => {
  it("un prêt : ni vide ni consigne, le client doit la bouteille", async () => {
    const d = await order(1, { mode: "deposit", items: [{ productId: productA, quantity: 1, mode: "loan" }], paymentMethod: "cash" });
    await complete(d.id);
    expect(await getCustomerLoan(db(), customerId, productA)).toBe(1);
  });

  it("un troc : la vide d'une autre marque entre, le supplément est dans le prix", async () => {
    const before = await getEmptyBalance(db(), productB, biz.storeId);
    const d = await order(2, { driverId: biz.manager.id, items: [{ productId: productA, quantity: 2, mode: "troc", trocProductId: productB }] });
    const { saleId, cashDue } = await complete(d.id);
    expect(cashDue).toBe(2 * (6500 + 500));
    expect(await getEmptyBalance(db(), productB, biz.storeId)).toBe(before + 2);
    const sale = await db().select().from(schema.sales).all();
    expect(sale.find((s) => s.id === saleId)!.total).toBe(14000);
  });

  it("un troc vers le même modèle ou une autre contenance est refusé dès la commande", async () => {
    await expect(order(1, { items: [{ productId: productA, quantity: 1, mode: "troc", trocProductId: productA }] })).rejects.toThrow();
  });

  it("deux lignes du même modèle sont refusées", async () => {
    await expect(order(1, { items: [{ productId: productA, quantity: 1 }, { productId: productA, quantity: 1, mode: "loan" }] })).rejects.toThrow();
  });
});

describe("commissions : remboursement et versement", () => {
  it("un remboursement reprend la part des bouteilles ; le versement est plafonné au dû et annulable", async () => {
    const before = (await listDriverCommissions(db(), biz.storeId, perms()))[0]!;
    const delivery = (await listDeliveries(db(), biz.storeId)).find((d) => d.status === "delivered" && d.items[0]!.quantity === 2 && d.items[0]!.mode === "troc")!;
    const entry = (await db().select().from(schema.gasDriverCommissionEntries).all()).find((e) => e.saleId === delivery.saleId)!;
    const item = (await db().select().from(schema.saleItems).all()).find((i) => i.saleId === delivery.saleId)!;
    await createRefund(db(), { saleId: delivery.saleId!, items: [{ saleItemId: item.id, quantity: 1, restock: false }], reason: "retour", method: "cash", userId: biz.admin.id }, perms());
    const after = (await listDriverCommissions(db(), biz.storeId, perms()))[0]!;
    expect(after.earned).toBe(before.earned - entry.bottleCommission / 2);

    await expect(payDriverCommission(db(), { driverId: biz.manager.id, storeId: biz.storeId, amount: after.due + 1, method: "cash", userId: biz.admin.id }, perms())).rejects.toThrow();
    const payout = await payDriverCommission(db(), { driverId: biz.manager.id, storeId: biz.storeId, amount: 300, method: "cash", userId: biz.admin.id }, perms());
    expect((await listDriverCommissions(db(), biz.storeId, perms()))[0]!.due).toBe(after.due - 300);
    await cancelDriverPayout(db(), { payoutId: payout.id, reason: "erreur", userId: biz.admin.id }, perms());
    expect((await listDriverCommissions(db(), biz.storeId, perms()))[0]!.due).toBe(after.due);
  });
});

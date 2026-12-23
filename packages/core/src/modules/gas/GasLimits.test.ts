import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { localDayEndUtc, localDayStartUtc } from "../../domain/localDay";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale } from "../../services/SalesService";
import { ensureLocationsForStore, transferStock } from "../../services/StockService";
import { createStore } from "../../services/StoresService";
import { createSupplier } from "../../services/SuppliersService";
import "./GasAccountantSection";
import { completeDelivery, createDelivery, listDriverCashDue, listRecoveryCandidates, recoverDelivery } from "./GasDeliveryService";
import { adjustEmpties, getEmptyBalance, listGasStock, upsertGasProfile } from "./GasService";

// Fait échouer une étape APRÈS la vente d'une livraison (journal d'audit), pour vérifier que la commande déjà vendue ne
// redevient pas vendable.
const failAfterSale = vi.hoisted(() => ({ on: false }));
vi.mock("../../services/AuditService", async (original) => {
  const real = await original<typeof import("../../services/AuditService")>();
  return {
    ...real,
    logAction: (...args: Parameters<typeof real.logAction>) => {
      if (failAfterSale.on && args[1].action === "gas_complete_delivery") return Promise.reject(new Error("panne"));
      return real.logAction(...args);
    },
  };
});

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;
let otherStoreId: number;

const db = () => device.db!;
const empties = () => getEmptyBalance(db(), productId, biz.storeId);
const sell = (qty: number, mode: "deposit" | "exchange", extra: Record<string, unknown> = {}) =>
  createSale(
    db(),
    {
      userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: qty, unitPrice: 6500 }], paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId, extensions: { gaz: { lines: [{ variantId, mode }] } }, ...extra,
    },
    biz.admin.permissions,
  );
const refund = async (saleId: number, quantity: number, restock: boolean, extensions?: Record<string, unknown>) => {
  const item = (await db().select().from(schema.saleItems).all()).find((i) => i.saleId === saleId)!;
  return createRefund(db(), { saleId, items: [{ saleItemId: item.id, quantity, restock }], reason: "retour", method: "cash", userId: biz.admin.id, extensions }, biz.admin.permissions);
};
const count = async (table: typeof schema.sales | typeof schema.refunds) => (await db().select().from(table).all()).length;
const order = (qty: number, extra: Record<string, unknown> = {}) =>
  createDelivery(db(), { storeId: biz.storeId, customerId, items: [{ productId, quantity: qty }], mode: "exchange", paymentMethod: "cash", driverId: biz.manager.id, userId: biz.admin.id, ...extra }, biz.admin.permissions);
const delivery = async (id: number) => (await db().select().from(schema.gasDeliveries).where(eq(schema.gasDeliveries.id, id)).get())!;
const stick = (id: number) => db().update(schema.gasDeliveries).set({ status: "delivering" }).where(eq(schema.gasDeliveries.id, id)).run();
const complete = (id: number) => completeDelivery(db(), { deliveryId: id, userId: biz.admin.id }, biz.admin.permissions);
const recover = (id: number, extra: { saleId?: number; confirmNoSale?: boolean } = {}) =>
  recoverDelivery(db(), { deliveryId: id, userId: biz.admin.id, ...extra }, biz.admin.permissions);
/** La vente qu'une version antérieure enregistrait pour une livraison, sans toucher à la commande. */
const legacySale = (qty: number, mode: "deposit" | "exchange" = "exchange", extra: Record<string, unknown> = {}) =>
  sell(qty, mode, { userId: biz.manager.id, ...extra });

beforeAll(async () => {
  device = await createDevice("gaz-limites");
  biz = await seedBusiness(db());
  const p = await createProduct(db(), { name: "Butane", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 100, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, biz.admin.permissions);
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 100, userId: biz.admin.id }, biz.admin.permissions);
  customerId = (await createCustomer(db(), { fullName: "Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db(), { productId, brand: "P", sizeKg: 12.5, depositAmount: 10000 }, biz.admin.permissions);
  otherStoreId = (await createStore(db(), { name: "Annexe" }, biz.admin.permissions)).id;
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions);
});
afterAll(releaseDevices);

describe("remboursement d'une vente d'échange", () => {
  it("pleine rendue (remise en stock) : la vide du client lui est rendue, une seule fois", async () => {
    const start = await empties();
    const sale = await sell(3, "exchange");
    expect(await empties()).toBe(start + 3);
    await refund(sale.id, 2, true);
    expect(await empties()).toBe(start + 1);
    await refund(sale.id, 1, true);
    expect(await empties()).toBe(start);
    const back = (await db().select().from(schema.gasEmptyMovements).all()).filter((m) => m.movementType === "exchange_return");
    expect(back.map((m) => m.quantityDelta)).toEqual([-2, -1]);
    expect((await db().select().from(schema.gasDepositMovements).all()).length).toBe(0);
  });

  it("sans remise en stock : les vides ne bougent pas, et un remboursement suivant ne rend que sa part", async () => {
    const start = await empties();
    const sale = await sell(2, "exchange");
    await refund(sale.id, 1, false);
    expect(await empties()).toBe(start + 2);
    await refund(sale.id, 1, true);
    expect(await empties()).toBe(start + 1);
  });

  it("correction du nombre rendu : bornée par la ligne et par ce qui n'a pas encore été rendu", async () => {
    const start = await empties();
    const sale = await sell(2, "exchange");
    await expect(refund(sale.id, 1, true, { gaz: { lines: [{ variantId, emptiesGivenBack: 2 }] } })).rejects.toThrow();
    await refund(sale.id, 1, false, { gaz: { lines: [{ variantId, emptiesGivenBack: 1 }] } });
    expect(await empties()).toBe(start + 1);
    await expect(refund(sale.id, 1, true, { gaz: { lines: [{ variantId, emptiesGivenBack: -1 }] } })).rejects.toThrow();
    await refund(sale.id, 1, true, { gaz: { lines: [{ variantId, emptiesGivenBack: 0 }] } });
    expect(await empties()).toBe(start + 1);
  });

  it("plus de vide en magasin : tout le remboursement est refusé", async () => {
    const sale = await sell(1, "exchange");
    const held = await empties();
    await adjustEmpties(db(), { productId, storeId: biz.storeId, delta: -held, reason: "tout parti au fournisseur" }, biz.admin.permissions);
    const refunds = await count(schema.refunds);
    await expect(refund(sale.id, 1, true)).rejects.toThrow(/rapporté une bouteille vide.*que 0/);
    expect(await count(schema.refunds)).toBe(refunds);
    await adjustEmpties(db(), { productId, storeId: biz.storeId, delta: 1, reason: "correction" }, biz.admin.permissions);
    await refund(sale.id, 1, true);
    expect(await empties()).toBe(0);
  });
});

describe("stock vendable de la vente gaz", () => {
  it("distingue la surface de vente de la réserve, dans chaque boutique", async () => {
    const of = async (storeId: number) => (await listGasStock(db(), storeId))[0]!;
    const start = await of(biz.storeId);
    await transferStock(db(), { variantId, fromLocationId: biz.locations.surface, toLocationId: biz.locations.reserve, quantity: 7, userId: biz.admin.id }, biz.admin.permissions);
    expect(await of(biz.storeId)).toMatchObject({ full: start.full, surface: start.surface - 7 });
    // La seconde boutique a des types d'emplacement suffixés.
    const other = await ensureLocationsForStore(db(), otherStoreId);
    const supplierId = (await createSupplier(db(), { name: "G", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 5, unitCost: 5000 }], paymentMethod: "card", storeId: otherStoreId }, biz.admin.permissions);
    await transferStock(db(), { variantId, fromLocationId: other.reserve, toLocationId: other.surface_vente, quantity: 2, userId: biz.admin.id }, biz.admin.permissions);
    expect(await of(otherStoreId)).toMatchObject({ full: 5, surface: 2 });
    await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 7, userId: biz.admin.id }, biz.admin.permissions);
  });
});

describe("consignes dans le dossier comptable", () => {
  const sheet = (data: Awaited<ReturnType<typeof buildAccountantExport>>) => data.sheets.find((s) => s.name === "Consignes");
  const amountOf = (data: Awaited<ReturnType<typeof buildAccountantExport>>, label: string) =>
    data.sheets[0]!.rows.find((r) => r.Libellé === label)?.Montant;
  const setDates = async (saleId: number, at: string) => {
    const movement = (await db().select().from(schema.gasDepositMovements).all()).find((m) => m.referenceType === "sale" && m.referenceId === saleId)!;
    const payment = (await db().select().from(schema.payments).all()).find((p) => p.referenceType === "gas_deposit" && p.referenceId === movement.id)!;
    await db().update(schema.payments).set({ createdAt: at }).where(eq(schema.payments.id, payment.id)).run();
  };
  const shift = (sqlUtc: string, seconds: number) => new Date(new Date(`${sqlUtc.replace(" ", "T")}Z`).getTime() + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");

  it("jours locaux, boutique et hors chiffre d'affaires", async () => {
    const range = { from: "2026-03-10", to: "2026-03-10" };
    expect(sheet(await buildAccountantExport(db(), range))).toBeUndefined();

    const first = await sell(1, "deposit"); // à la première seconde du jour local
    const last = await sell(2, "deposit"); // à la dernière
    const before = await sell(1, "deposit");
    const after = await sell(1, "deposit");
    await setDates(first.id, localDayStartUtc(range.from));
    await setDates(last.id, localDayEndUtc(range.to));
    await setDates(before.id, shift(localDayStartUtc(range.from), -1));
    await setDates(after.id, shift(localDayEndUtc(range.to), 1));
    await db().insert(schema.payments).values({ referenceType: "gas_deposit", referenceId: 999, method: "cash", amount: 777, storeId: otherStoreId, createdAt: localDayStartUtc(range.from) });
    await refund(last.id, 1, false);
    const back = (await db().select().from(schema.payments).all()).find((p) => p.referenceType === "gas_deposit_refund")!;
    await db().update(schema.payments).set({ createdAt: localDayStartUtc(range.from) }).where(eq(schema.payments.id, back.id)).run();

    const data = await buildAccountantExport(db(), range, biz.storeId);
    const rows = sheet(data)!.rows;
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => [r["Consigne encaissée"], r["Consigne rendue"]])).toEqual([
      [10000, ""],
      ["", 10000],
      [20000, ""],
    ]);
    expect(rows[0]).toMatchObject({ Client: "Awa", Modèle: "Butane", Bouteilles: 1 });
    expect(amountOf(data, "Consignes encaissées (hors chiffre d'affaires)")).toBe(30000);
    expect(amountOf(data, "Consignes rendues (hors chiffre d'affaires)")).toBe(10000);
    expect(amountOf(data, "Ventes (TTC)")).toBe(0);
    // Toutes boutiques : l'autre encaissement apparaît.
    expect(sheet(await buildAccountantExport(db(), range))!.rows).toHaveLength(4);
  });
});

describe("reprise d'une livraison bloquée", () => {
  it("la livraison ne passe à « livrée » que dans la transaction de la vente", async () => {
    const d = await order(1);
    const sales = await count(schema.sales);
    // Commande non « en cours » : la vente est refusée en entier.
    await expect(sell(1, "exchange", { extensions: { gaz: { lines: [{ variantId, mode: "exchange" }], delivery: { id: d.id, driverId: biz.manager.id, collectedCash: 6500 } } } })).rejects.toThrow();
    // Un échec après l'écriture de la livraison annule aussi cette écriture.
    await stick(d.id);
    await expect(sell(1, "exchange", { extensions: { gaz: { lines: [{ variantId, mode: "exchange" }], delivery: { id: d.id, driverId: biz.manager.id, collectedCash: 6500 } }, inconnu: {} } })).rejects.toThrow();
    expect(await delivery(d.id)).toMatchObject({ status: "delivering", saleId: null, collectedCash: 0 });
    expect(await count(schema.sales)).toBe(sales);
    await expect(recover(d.id)).resolves.toBe("pending");
    await complete(d.id);
    expect(await delivery(d.id)).toMatchObject({ status: "delivered", collectedCash: 6500, driverId: biz.manager.id });
    expect(await count(schema.sales)).toBe(sales + 1);
  });

  it("panne après la vente : la commande reste livrée, pas revendable", async () => {
    const d = await order(1);
    const sales = await count(schema.sales);
    failAfterSale.on = true;
    await expect(complete(d.id)).rejects.toThrow("panne");
    failAfterSale.on = false;
    expect((await delivery(d.id)).status).toBe("delivered");
    await expect(complete(d.id)).rejects.toThrow();
    await expect(recover(d.id)).rejects.toThrow();
    expect(await count(schema.sales)).toBe(sales + 1);
  });

  it("sans vente : remise en attente ; une commande non bloquée ne se reprend pas", async () => {
    const d = await order(2);
    await expect(recover(d.id)).rejects.toThrow();
    await stick(d.id);
    await expect(recover(d.id, { saleId: 1 })).rejects.toThrow();
    expect(await listRecoveryCandidates(db(), d.id)).toEqual([]);
    const sales = await count(schema.sales);
    await expect(recover(d.id)).resolves.toBe("pending");
    expect((await delivery(d.id)).status).toBe("pending");
    expect(await count(schema.sales)).toBe(sales);
  });

  it("vente déjà enregistrée (ancienne version) : rattachée sans seconde vente, espèces chez le livreur", async () => {
    const dueBefore = (await listDriverCashDue(db(), biz.storeId))[0]?.expected ?? 0;
    const d = await order(3, { mode: "deposit" });
    await stick(d.id);
    const sale = await legacySale(3, "deposit");
    const sales = await count(schema.sales);
    expect((await listRecoveryCandidates(db(), d.id)).map((c) => c.saleId)).toEqual([sale.id]);
    await expect(recover(d.id)).rejects.toThrow();
    expect((await delivery(d.id)).status).toBe("delivering");
    await expect(recover(d.id, { saleId: sale.id })).resolves.toBe("delivered");
    expect(await delivery(d.id)).toMatchObject({ status: "delivered", saleId: sale.id, driverId: biz.manager.id, collectedCash: 19500 + 30000 });
    expect((await listDriverCashDue(db(), biz.storeId))[0]!.expected).toBe(dueBefore + 49500);
    expect(await count(schema.sales)).toBe(sales);
    await expect(complete(d.id)).rejects.toThrow();
    // Cette vente est prise : elle n'est plus proposée à une autre commande identique.
    const twin = await order(3, { mode: "deposit" });
    await stick(twin.id);
    expect(await listRecoveryCandidates(db(), twin.id)).toEqual([]);
    await recover(twin.id);
  });

  it("ne propose que les ventes qui correspondent ; on peut écarter un faux ami", async () => {
    const old = await legacySale(4);
    await db().update(schema.sales).set({ createdAt: "2000-01-01 00:00:00" }).where(eq(schema.sales.id, old.id)).run();
    const d = await order(4);
    await stick(d.id);
    const otherCustomer = (await createCustomer(db(), { fullName: "Moussa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
    await legacySale(3); // autre quantité
    await legacySale(4, "exchange", { customerId: otherCustomer });
    await legacySale(4, "deposit"); // autre mode gaz
    await legacySale(4, "exchange", { paymentMethod: "mobile_money", extensions: { gaz: { lines: [{ variantId, mode: "exchange" }], mobile: { operator: "wave", reference: "AB12" } } } });
    await legacySale(4, "exchange", { userId: biz.admin.id }); // autre vendeur que le livreur
    await legacySale(4, "exchange", { extensions: undefined }); // vente sans gaz
    expect(await listRecoveryCandidates(db(), d.id)).toEqual([]);
    const lookalike = await legacySale(4);
    expect((await listRecoveryCandidates(db(), d.id)).map((c) => c.saleId)).toEqual([lookalike.id]);
    await expect(recover(d.id, { confirmNoSale: true })).resolves.toBe("pending");
  });

  it("commande à crédit : seule une vente à crédit est proposée, rien à remettre par le livreur", async () => {
    const d = await order(1, { paymentMethod: "credit" });
    await stick(d.id);
    await legacySale(1);
    const onCredit = await legacySale(1, "exchange", { paymentMethod: "credit", amountPaid: 0 });
    expect((await listRecoveryCandidates(db(), d.id)).map((c) => c.saleId)).toEqual([onCredit.id]);
    await recover(d.id, { saleId: onCredit.id });
    expect((await delivery(d.id)).collectedCash).toBe(0);
  });
});

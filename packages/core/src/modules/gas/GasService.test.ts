import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSupplier } from "../../services/SuppliersService";
import { setRelayDevice } from "../../domain/relayGuard";
import {
  adjustEmpties,
  getDepositLiability,
  getEmptyBalance,
  listCustomerHoldings,
  listGasStock,
  recordCustomerReturn,
  recordDepositIssuedInTx,
  recordExchangeInTx,
  removeGasProfile,
  returnEmptiesToSupplier,
  upsertGasProfile,
} from "./GasService";
import { withTransaction } from "@gestion-boutique/database";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;
let otherCustomerId: number;

beforeAll(async () => {
  device = await createDevice("gaz");
  const db = device.db!;
  biz = await seedBusiness(db);
  const p = await createProduct(db, { name: "Butane 12,5 kg", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, biz.admin.permissions);
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db, { name: "Fournisseur gaz", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await createPurchase(
    db,
    { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 20, unitCost: 5000 }], paymentMethod: "cash", storeId: biz.storeId },
    biz.admin.permissions,
  );
  customerId = (await createCustomer(db, { fullName: "Awa", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  otherCustomerId = (await createCustomer(db, { fullName: "Koffi", createdBy: biz.admin.id }, biz.admin.permissions)).id;
  await upsertGasProfile(db, { productId, brand: "PETROCI", sizeKg: 12.5, depositAmount: 10000, userId: biz.admin.id }, biz.admin.permissions);
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

const row = async () => (await listGasStock(device.db!, biz.storeId)).find((r) => r.productId === productId)!;

describe("module gaz — vides et consignes", () => {
  it("les pleines viennent du stock WariBox, les vides démarrent à zéro", async () => {
    const r = await row();
    expect(r.full).toBe(20);
    expect(r.empty).toBe(0);
    expect(r.brand).toBe("PETROCI");
  });

  it("un échange fait entrer une vide en magasin", async () => {
    await withTransaction(() => recordExchangeInTx(device.db!, { productId, storeId: biz.storeId, quantity: 3 }));
    expect((await row()).empty).toBe(3);
  });

  it("une vente avec consigne enregistre la consigne due au client", async () => {
    const { depositAmount } = await withTransaction(() => recordDepositIssuedInTx(device.db!, { customerId, productId, quantity: 2 }));
    expect(depositAmount).toBe(20000);
    const holdings = await listCustomerHoldings(device.db!, customerId);
    expect(holdings).toHaveLength(1);
    expect(holdings[0]).toMatchObject({ bottles: 2, deposit: 20000, customerName: "Awa" });
    expect(await getDepositLiability(device.db!)).toEqual({ bottles: 2, amount: 20000 });
  });

  it("le retour d'une bouteille rembourse la consigne versée et remet une vide en stock", async () => {
    const { refundAmount } = await recordCustomerReturn(device.db!, { customerId, productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions);
    expect(refundAmount).toBe(10000);
    expect((await row()).empty).toBe(4);
    expect((await listCustomerHoldings(device.db!, customerId))[0]).toMatchObject({ bottles: 1, deposit: 10000 });
  });

  it("le remboursement suit la consigne réellement versée, pas le tarif actuel", async () => {
    await upsertGasProfile(device.db!, { productId, brand: "PETROCI", sizeKg: 12.5, depositAmount: 15000, userId: biz.admin.id }, biz.admin.permissions);
    const { refundAmount } = await recordCustomerReturn(device.db!, { customerId, productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions);
    expect(refundAmount).toBe(10000);
    expect(await listCustomerHoldings(device.db!, customerId)).toHaveLength(0);
  });

  it("refuse de rendre plus de bouteilles que le client n'en détient", async () => {
    await expect(recordCustomerReturn(device.db!, { customerId: otherCustomerId, productId, storeId: biz.storeId, quantity: 1, userId: biz.admin.id }, biz.admin.permissions)).rejects.toThrow();
    expect((await row()).empty).toBe(5);
  });

  it("refuse de sortir plus de vides qu'il n'y en a", async () => {
    await expect(returnEmptiesToSupplier(device.db!, { productId, storeId: biz.storeId, quantity: 99 }, biz.admin.permissions)).rejects.toThrow();
    await returnEmptiesToSupplier(device.db!, { productId, storeId: biz.storeId, quantity: 5, supplierName: "PETROCI" }, biz.admin.permissions);
    expect(await getEmptyBalance(device.db!, productId, biz.storeId)).toBe(0);
  });

  it("un ajustement exige un motif", async () => {
    await expect(adjustEmpties(device.db!, { productId, storeId: biz.storeId, delta: 1, reason: " " }, biz.admin.permissions)).rejects.toThrow();
    await adjustEmpties(device.db!, { productId, storeId: biz.storeId, delta: 2, reason: "Inventaire" }, biz.admin.permissions);
    expect((await row()).empty).toBe(2);
  });

  it("un caissier ne peut pas créer de fiche gaz", async () => {
    await expect(upsertGasProfile(device.db!, { productId, brand: "X", sizeKg: 6, depositAmount: 1 }, biz.cashier.permissions)).rejects.toThrow();
  });

  it("la fiche gaz d'un produit avec historique ne peut plus être retirée", async () => {
    await expect(removeGasProfile(device.db!, productId, biz.admin.permissions)).rejects.toThrow();
  });

  it("un appareil relié ne modifie pas les vides", async () => {
    setRelayDevice(true);
    try {
      await expect(adjustEmpties(device.db!, { productId, storeId: biz.storeId, delta: 1, reason: "x" }, biz.admin.permissions)).rejects.toThrow();
    } finally {
      setRelayDevice(false);
    }
  });
});

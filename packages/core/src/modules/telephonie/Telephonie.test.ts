import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase, receivePurchase } from "../../services/PurchasesService";
import { createRefund } from "../../services/RefundsService";
import { createSale, listSaleItems } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { buildCatalogSnapshot } from "../../sync/snapshot";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { isValidImei, looksLikeMistypedImei, normalizeSerial, parseSerialList, warrantyEndDate } from "./serials";
import {
  findUnitInStock,
  listSaleSerials,
  listSerialStock,
  listUnitsInStock,
  registerSerials,
  removeUnit,
  saveSerialProfile,
  searchSerial,
} from "./TelephonieService";
import "./TelephonieExtensions";

let device: TestDevice;
let biz: SeededBusiness;
let supplierId: number;
let phone: number; // suivi à l'IMEI, garantie 12 mois
let phoneProduct: number;
let cable: number; // non suivi

const db = () => device.db!;
const admin = () => biz.admin.permissions;

async function newProduct(name: string, salePrice: number) {
  const p = await createProduct(db(), { name, purchasePrice: salePrice / 2, salePrice, createdBy: biz.admin.id }, admin());
  return { productId: p.product.id, variantId: p.defaultVariant.id };
}

const buy = (variantId: number, quantity: number, serials?: string[]) =>
  createPurchase(
    db(),
    {
      userId: biz.admin.id,
      supplierId,
      items: [{ variantId, quantity, unitCost: 100 }],
      paymentMethod: "card",
      storeId: biz.storeId,
      extensions: serials ? { telephonie: { lines: [{ variantId, serials }] } } : undefined,
    },
    admin(),
  );
const toShelf = (variantId: number, quantity: number) =>
  transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity, userId: biz.admin.id }, admin());

const sell = (items: { variantId: number; quantity: number }[], serials?: string[]) =>
  createSale(
    db(),
    {
      userId: biz.admin.id,
      saleMode: "pos",
      items: items.map((i) => ({ ...i, unitPrice: i.variantId === cable ? 2000 : 100000 })),
      paymentMethod: "cash",
      surfaceLocationId: biz.locations.surface,
      storeId: biz.storeId,
      extensions: serials ? { telephonie: { serials } } : undefined,
    },
    admin(),
  );

const refund = async (saleId: number, variantId: number, quantity: number, restock: boolean, serials?: string[]) => {
  const item = (await listSaleItems(db(), saleId)).find((i) => i.variantId === variantId)!;
  return createRefund(
    db(),
    {
      saleId,
      items: [{ saleItemId: item.id, quantity, restock }],
      reason: "retour",
      method: "cash",
      userId: biz.admin.id,
      extensions: serials ? { telephonie: { serials } } : undefined,
    },
    admin(),
  );
};

const unit = async (serial: string) =>
  (await db().select().from(schema.telephonieUnits).where(eq(schema.telephonieUnits.serial, serial)).get()) ?? null;
const unitStatus = async (serial: string) => (await unit(serial))?.status ?? null;
const count = async (table: typeof schema.sales | typeof schema.purchases | typeof schema.refunds) => (await db().select().from(table)).length;
const stock = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((sum, l) => sum + l.quantity, 0);

beforeAll(async () => {
  device = await createDevice("telephonie");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "telephonie" }, admin());
  supplierId = (await createSupplier(db(), { name: "Grossiste", createdBy: biz.admin.id }, admin())).id;
  ({ variantId: phone, productId: phoneProduct } = await newProduct("Smartphone X", 100000));
  ({ variantId: cable } = await newProduct("Câble", 2000));
  await saveSerialProfile(db(), { productId: phoneProduct, trackSerial: true, warrantyMonths: 12, userId: biz.admin.id }, admin());
  await buy(cable, 20);
  await toShelf(cable, 20);
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("numéros et garantie — calculs", () => {
  it("normalise et découpe une saisie", () => {
    expect(normalizeSerial(" 35-6938 03.564380/9 ")).toBe("356938035643809");
    expect(parseSerialList("abc 123\n\n def;GHI,  \n")).toEqual(["ABC123", "DEF", "GHI"]);
  });

  it("reconnaît un IMEI mal tapé sans rejeter les numéros de série", () => {
    expect(isValidImei("490154203237518")).toBe(true);
    expect(isValidImei("490154203237519")).toBe(false);
    expect(looksLikeMistypedImei("490154203237519")).toBe(true);
    expect(looksLikeMistypedImei("SN-ABC123")).toBe(false);
  });

  it("fin de garantie : même quantième, ramené à la fin du mois", () => {
    expect(warrantyEndDate("2026-03-15", 12)).toBe("2027-03-15");
    expect(warrantyEndDate("2026-01-31", 1)).toBe("2026-02-28");
    expect(warrantyEndDate("2028-01-31", 1)).toBe("2028-02-29");
    expect(warrantyEndDate("2026-11-30", 3)).toBe("2027-02-28");
    expect(warrantyEndDate("2026-03-15", 0)).toBeNull();
  });
});

describe("réception", () => {
  it("enregistre les numéros avec l'achat, dans sa transaction", async () => {
    await buy(phone, 3, ["imei-0001", "IMEI 0002", "IMEI0003"]);
    expect((await listUnitsInStock(db(), phone)).map((u) => u.serial)).toEqual(["IMEI0001", "IMEI0002", "IMEI0003"]);
  });

  it("un numéro déjà en stock ou saisi deux fois annule tout l'achat", async () => {
    const before = await count(schema.purchases);
    const stockBefore = await stock(phone);
    await expect(buy(phone, 2, ["IMEI0009", "IMEI0001"])).rejects.toThrow(/IMEI0001/);
    await expect(buy(phone, 2, ["IMEI0009", "imei0009"])).rejects.toThrow(/IMEI0009/);
    await expect(buy(phone, 2, ["AB"])).rejects.toThrow(/AB/);
    expect(await count(schema.purchases)).toBe(before);
    expect(await stock(phone)).toBe(stockBefore);
    expect(await unit("IMEI0009")).toBeNull();
  });

  it("pas plus de numéros que de pièces reçues, ni sur un produit non suivi", async () => {
    await expect(buy(phone, 1, ["IMEI0010", "IMEI0011"])).rejects.toThrow(/pièce\(s\) reçue/);
    await expect(buy(cable, 1, ["CABLE-1"])).rejects.toThrow();
    expect(await unit("IMEI0010")).toBeNull();
  });

  it("achat en deux temps : les numéros entrent à la réception comptée", async () => {
    await updateSettings(db(), { requirePurchaseReceipt: true }, admin());
    try {
      await expect(buy(phone, 2, ["IMEI0004"])).rejects.toThrow(/à la réception/);
      const purchase = await buy(phone, 3);
      const items = await db().select().from(schema.purchaseItems).where(eq(schema.purchaseItems.purchaseId, purchase.id));
      const receive = (received: number, serials: string[]) =>
        receivePurchase(
          db(),
          {
            purchaseId: purchase.id,
            userId: biz.admin.id,
            lines: [{ purchaseItemId: items[0]!.id, receivedQuantity: received }],
            extensions: { telephonie: { lines: [{ variantId: phone, serials }] } },
          },
          admin(),
        );
      await expect(receive(1, ["IMEI0004", "IMEI0005"])).rejects.toThrow();
      expect((await db().select().from(schema.purchases).where(eq(schema.purchases.id, purchase.id)).get())!.status).toBe("ordered");
      await receive(2, ["IMEI0004", "IMEI0005"]);
      expect((await unit("IMEI0005"))!.purchaseId).toBe(purchase.id);
    } finally {
      await updateSettings(db(), { requirePurchaseReceipt: false }, admin());
    }
  });

  it("saisie après coup : jamais plus de numéros que de stock", async () => {
    await buy(phone, 1); // 6 en stock, 5 numéros
    expect(await listSerialStock(db())).toEqual([{ variantId: phone, productId: phoneProduct, stock: 6, registered: 5 }]);
    const register = (serials: string[]) => registerSerials(db(), { variantId: phone, serials, userId: biz.admin.id }, admin());
    await expect(register(["IMEI0006", "IMEI0007"])).rejects.toThrow();
    expect(await unit("IMEI0006")).toBeNull();
    await register(["IMEI0006"]);
    expect(await unitStatus("IMEI0006")).toBe("in_stock");
    await expect(registerSerials(db(), { variantId: phone, serials: ["IMEI0099"], userId: biz.cashier.id }, biz.cashier.permissions)).rejects.toThrow();
  });

  it("un appareil retiré peut revenir ; le retrait exige un motif", async () => {
    const id = (await unit("IMEI0006"))!.id;
    await expect(removeUnit(db(), { unitId: id, reason: "  ", userId: biz.admin.id }, admin())).rejects.toThrow();
    await removeUnit(db(), { unitId: id, reason: "écran fêlé", userId: biz.admin.id }, admin());
    expect(await unitStatus("IMEI0006")).toBe("removed");
    await expect(removeUnit(db(), { unitId: id, reason: "encore", userId: biz.admin.id }, admin())).rejects.toThrow();
    await registerSerials(db(), { variantId: phone, serials: ["IMEI0006"], userId: biz.admin.id }, admin());
    expect(await unitStatus("IMEI0006")).toBe("in_stock");
  });
});

describe("vente", () => {
  let saleId: number;

  beforeAll(async () => {
    await toShelf(phone, 6);
  });

  it("un produit suivi ne part pas sans le bon nombre de numéros", async () => {
    const sales = await count(schema.sales);
    await expect(sell([{ variantId: phone, quantity: 1 }])).rejects.toThrow(/Smartphone X/);
    await expect(sell([{ variantId: phone, quantity: 2 }], ["IMEI0001"])).rejects.toThrow();
    await expect(sell([{ variantId: phone, quantity: 1 }], ["IMEI0001", "IMEI0002"])).rejects.toThrow();
    await expect(sell([{ variantId: phone, quantity: 2 }], ["IMEI0001", "imei 0001"])).rejects.toThrow(/deux fois/);
    await expect(sell([{ variantId: phone, quantity: 1 }], ["INCONNU1"])).rejects.toThrow(/INCONNU1/);
    await expect(sell([{ variantId: cable, quantity: 1 }], ["IMEI0001"])).rejects.toThrow(/IMEI0001 ne correspond/);
    expect(await count(schema.sales)).toBe(sales);
    expect(await stock(phone)).toBe(6);
    expect(await unitStatus("IMEI0001")).toBe("in_stock");
  });

  it("vend les numéros choisis et fige la garantie", async () => {
    const sale = await sell([{ variantId: phone, quantity: 2 }, { variantId: cable, quantity: 1 }], ["IMEI0001", "imei-0002"]);
    saleId = sale.id;
    expect(await unitStatus("IMEI0001")).toBe("sold");
    expect(await listSaleSerials(db(), sale.id)).toEqual([
      { variantId: phone, serial: "IMEI0001", serial2: null, warrantyEnd: warrantyEndDate(todayISO(), 12), refunded: false },
      { variantId: phone, serial: "IMEI0002", serial2: null, warrantyEnd: warrantyEndDate(todayISO(), 12), refunded: false },
    ]);
    expect(await findUnitInStock(db(), "IMEI0001")).toBeNull();
    expect((await findUnitInStock(db(), "imei 0003"))?.serial).toBe("IMEI0003");
  });

  it("un IMEI ne se vend pas deux fois, et un produit non suivi se vend comme avant", async () => {
    await expect(sell([{ variantId: phone, quantity: 1 }], ["IMEI0001"])).rejects.toThrow(/IMEI0001/);
    await expect(registerSerials(db(), { variantId: phone, serials: ["IMEI0001"], userId: biz.admin.id }, admin())).rejects.toThrow();
    expect((await sell([{ variantId: cable, quantity: 1 }])).id).toBeGreaterThan(saleId);
  });

  it("appareil relié : un produit suivi ne se vend pas, les autres si", async () => {
    setRelayDevice(true);
    try {
      await expect(sell([{ variantId: phone, quantity: 1 }], ["IMEI0003"])).rejects.toThrow(MasterOnlyError);
      await sell([{ variantId: cable, quantity: 1 }]);
      await expect(registerSerials(db(), { variantId: phone, serials: ["X1234"], userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
      await expect(removeUnit(db(), { unitId: 1, reason: "x", userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
      await expect(saveSerialProfile(db(), { productId: phoneProduct, trackSerial: false, warrantyMonths: 0, userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
    } finally {
      setRelayDevice(false);
    }
    expect((await buildCatalogSnapshot(db())).telephonieProfiles).toHaveLength(1);
  });

  it("hors activité téléphonie, rien n'est exigé", async () => {
    await updateSettings(db(), { sectorType: "boutique" }, admin());
    try {
      await sell([{ variantId: phone, quantity: 1 }]);
    } finally {
      await updateSettings(db(), { sectorType: "telephonie" }, admin());
    }
    // La pièce partie sans numéro laisse un numéro de trop, que l'écran signale.
    expect(await listSerialStock(db())).toEqual([{ variantId: phone, productId: phoneProduct, stock: 3, registered: 4 }]);
  });

  it("la fiche refuse une durée farfelue et demande le droit produits", async () => {
    const save = (warrantyMonths: number, permissions = admin()) =>
      saveSerialProfile(db(), { productId: phoneProduct, trackSerial: true, warrantyMonths, userId: biz.admin.id }, permissions);
    await expect(save(-1)).rejects.toThrow();
    await expect(save(1.5)).rejects.toThrow();
    await expect(save(12, biz.cashier.permissions)).rejects.toThrow();
  });

  describe("remboursement et garantie", () => {
    it("rembourser une pièce sur deux exige de dire laquelle", async () => {
      const refunds = await count(schema.refunds);
      await expect(refund(saleId, phone, 1, true)).rejects.toThrow();
      await expect(refund(saleId, phone, 1, true, ["IMEI0003"])).rejects.toThrow();
      await expect(refund(saleId, phone, 1, true, ["IMEI0002", "IMEI0001"])).rejects.toThrow();
      await expect(refund(saleId, cable, 1, true, ["IMEI0002"])).rejects.toThrow();
      expect(await count(schema.refunds)).toBe(refunds);
      expect(await unitStatus("IMEI0002")).toBe("sold");
    });

    it("la pièce rendue et remise en stock redevient vendable", async () => {
      await refund(saleId, phone, 1, true, ["imei0002"]);
      expect(await unitStatus("IMEI0002")).toBe("in_stock");
      expect(await unitStatus("IMEI0001")).toBe("sold");
      expect((await listSaleSerials(db(), saleId)).map((s) => s.refunded)).toEqual([false, true]);
    });

    it("la dernière pièce est retrouvée seule ; non remise en stock, elle est retirée", async () => {
      await refund(saleId, phone, 1, false);
      expect(await unitStatus("IMEI0001")).toBe("removed");
    });

    it("la recherche donne la garantie, les ventes passées et la reprise", async () => {
      const resale = await sell([{ variantId: phone, quantity: 1 }], ["IMEI0002"]);
      const [result] = await searchSerial(db(), "ei0002");
      expect(result!.serial).toBe("IMEI0002");
      expect(result!.productName).toBe("Smartphone X");
      expect(result!.status).toBe("sold");
      expect(result!.sales.map((s) => [s.saleNumber, s.refunded, s.underWarranty])).toEqual([
        [resale.number, false, true],
        [expect.any(String), true, false],
      ]);
      const end = result!.sales[0]!.warrantyEnd!;
      expect((await searchSerial(db(), "IMEI0002", end))[0]!.sales[0]!.underWarranty).toBe(true);
      expect((await searchSerial(db(), "IMEI0002", "2999-01-01"))[0]!.sales[0]!.underWarranty).toBe(false);
      expect(await searchSerial(db(), "IME")).toEqual([]);
      expect(await searchSerial(db(), "%%%%")).toEqual([]);
    });
  });
});

describe("appareil à deux IMEI", () => {
  const one = "356938035643809";
  const two = "356938035643817";

  it("un seul appareil, retrouvé, vendu et repris par l'un ou l'autre numéro", async () => {
    await buy(phone, 2);
    await toShelf(phone, 2);
    await registerSerials(db(), { variantId: phone, serials: [`${one} + ${two}`], userId: biz.admin.id }, admin());
    // Le second numéro est pris : il ne peut pas désigner un autre appareil.
    await expect(registerSerials(db(), { variantId: phone, serials: [two], userId: biz.admin.id }, admin())).rejects.toThrow(two);
    await expect(registerSerials(db(), { variantId: phone, serials: ["AAAA1+BBBB2+CCCC3"], userId: biz.admin.id }, admin())).rejects.toThrow("Deux numéros");
    expect((await findUnitInStock(db(), two))?.serial).toBe(one);

    // Les deux numéros d'un même appareil ne font pas deux appareils.
    await expect(sell([{ variantId: phone, quantity: 2 }], [one, two])).rejects.toThrow(two);
    const sale = await sell([{ variantId: phone, quantity: 1 }], [two]);
    expect(await listSaleSerials(db(), sale.id)).toMatchObject([{ serial: one, serial2: two }]);
    expect((await searchSerial(db(), two))[0]).toMatchObject({ serial: one, serial2: two, status: "sold" });

    // Une réparation saisie avec les deux numéros se retrouve sur la même fiche.
    await db().insert(schema.telephonieRepairs).values({ number: "REP-DUAL", storeId: biz.storeId, customerId: (await createCustomer(db(), { fullName: "Double" }, admin())).id, customerName: "Double", device: "Tecno", serial: `${one}+${two}`, problem: "batterie" }).run();
    const found = await searchSerial(db(), one);
    expect(found).toHaveLength(1);
    expect(found[0]!.repairs.map((r) => r.number)).toEqual(["REP-DUAL"]);

    await refund(sale.id, phone, 1, true, [two]);
    expect(await unitStatus(one)).toBe("in_stock");
  });
});

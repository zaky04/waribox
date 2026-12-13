import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setRelayDevice } from "../../domain/relayGuard";
import { getBalanceSheet } from "../../services/AccountingService";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { listPurchaseUnits } from "../../services/purchaseUnits";
import { createRefund } from "../../services/RefundsService";
import { getCashFlow } from "../../services/ReportsService";
import { createSale } from "../../services/SalesService";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import { updateSettings } from "../../services/SettingsService";
import { transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { buildCatalogSnapshot } from "../../sync/snapshot";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { getModuleLiabilities } from "../../services/balanceExtensions";
import { getReceiptExtras } from "../../services/receiptExtensions";
import "./BoissonsAccountantSection";
import "./BoissonsBalanceSection";
import "./BoissonsSaleExtension";
import {
  adjustEmptyContainers,
  getContainerHolding,
  getEmptyContainerBalance,
  listBoissons,
  listBoissonSupplierHoldings,
  recordContainerReturn,
  removeContainer,
  returnContainersToSupplier,
  saveContainer,
  saveProfile,
} from "./BoissonsService";

// Bouteille consignée 100, casier de 12 consigné 2000 ; soda à 300 la bouteille, 3300 le casier (au lieu de 3600).
let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let supplierId: number;
let customerId: number;
let bottleId: number;
let crateId: number;
let sessionId: number;

const perms = () => biz.admin.permissions;
const drawer = async () => {
  const session = (await device.db!.select().from(schema.cashSessions).all()).find((s) => s.id === sessionId)!;
  return getExpectedCashAmount(device.db!, session);
};
const empties = async (containerId: number) => getEmptyContainerBalance(device.db!, containerId, biz.storeId);
const holding = async (containerId: number, who = customerId) => getContainerHolding(device.db!, who, containerId);

interface Sell {
  crates?: number;
  bottles?: number;
  bottlesReturned?: number;
  cratesReturned?: number;
  customer?: number | null;
  method?: "cash" | "credit";
}
const sell = ({ crates = 0, bottles = 0, bottlesReturned = 0, cratesReturned = 0, customer = customerId, method = "cash" }: Sell) => {
  const items = [];
  if (crates > 0) items.push({ variantId, quantity: crates * 12, unitPrice: 275, pack: { name: "Casier", factor: 12 } });
  if (bottles > 0) items.push({ variantId, quantity: bottles, unitPrice: 300 });
  return createSale(
    device.db!,
    {
      userId: biz.admin.id,
      saleMode: "pos",
      items,
      paymentMethod: method,
      amountPaid: method === "credit" ? 0 : undefined,
      surfaceLocationId: biz.locations.surface,
      storeId: biz.storeId,
      customerId: customer,
      extensions: { boissons: { lines: [{ variantId, crates, bottlesReturned, cratesReturned }] } },
    },
    perms(),
  );
};
/** Rembourse `quantity` bouteilles de la ligne n° `line` d'une vente. */
const refund = async (saleId: number, quantity: number, restock: boolean, line = 0) => {
  const item = (await device.db!.select().from(schema.saleItems).all()).filter((i) => i.saleId === saleId)[line]!;
  return createRefund(device.db!, { saleId, items: [{ saleItemId: item.id, quantity, restock }], reason: "retour", method: "cash", userId: biz.admin.id }, perms());
};
const newCustomer = async (fullName: string) => (await createCustomer(device.db!, { fullName, createdBy: biz.admin.id }, perms())).id;

beforeAll(async () => {
  device = await createDevice("boissons");
  const db = device.db!;
  biz = await seedBusiness(db);
  await updateSettings(db, { sectorType: "boissons" }, perms());
  const p = await createProduct(db, { name: "Soda 30 cl", purchasePrice: 200, salePrice: 300, createdBy: biz.admin.id }, perms());
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  supplierId = (await createSupplier(db, { name: "Brasserie", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(db, { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 600, unitCost: 200 }], paymentMethod: "card", storeId: biz.storeId }, perms());
  await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 600, userId: biz.admin.id }, perms());
  customerId = await newCustomer("Awa");
  bottleId = (await saveContainer(db, { name: "Bouteille 30 cl", kind: "bottle", depositAmount: 100 }, perms())).id;
  crateId = (await saveContainer(db, { name: "Casier 12", kind: "crate", depositAmount: 2000 }, perms())).id;
  await saveProfile(db, { productId, bottleContainerId: bottleId, crateContainerId: crateId, bottlesPerCrate: 12, cratePrice: 3300 }, perms());
  sessionId = (await openSession(db, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, perms())).id;
});
afterAll(releaseDevices);

describe("vente avec emballages", () => {
  it("consigne encaissée à part, hors chiffre d'affaires ; les emballages rendus entrent dans les vides", async () => {
    const before = await drawer();
    const emptiesBefore = await empties(bottleId);
    // 1 casier : 12 bouteilles dont 5 rendues, casier gardé.
    const sale = await sell({ crates: 1, bottlesReturned: 5 });
    expect(sale.total).toBe(3300);
    expect(await drawer()).toBe(before + 3300 + 7 * 100 + 2000);
    expect(await empties(bottleId)).toBe(emptiesBefore + 5);
    expect(await holding(bottleId)).toEqual({ quantity: 7, deposit: 700 });
    expect(await holding(crateId)).toEqual({ quantity: 1, deposit: 2000 });
  });

  it("le ticket dit ce qui est consigné (hors total) et ce qui est rendu, par type d'emballage", async () => {
    const sale = await sell({ crates: 1, bottles: 3, bottlesReturned: 5 });
    const { lines, notes } = await getReceiptExtras(device.db!, sale.id);
    expect(lines).toEqual([]);
    const names = new Map((await device.db!.select().from(schema.boissonContainers).all()).map((c) => [c.id, c.name]));
    expect(notes).toEqual([
      `Emballages rendus : 5 × ${names.get(bottleId)}`,
      expect.stringMatching(new RegExp(`^Consigne 10 × ${names.get(bottleId)} : 1\\s?000.*\\(hors total\\)$`)),
      expect.stringMatching(new RegExp(`^Consigne 1 × ${names.get(crateId)} : 2\\s?000`)),
    ]);
  });

  it("tout consommé sur place : aucune consigne, aucun client exigé, tout entre dans les vides", async () => {
    const before = await drawer();
    const emptiesBefore = await empties(bottleId);
    await sell({ bottles: 3, bottlesReturned: 3, customer: null });
    expect(await drawer()).toBe(before + 900);
    expect(await empties(bottleId)).toBe(emptiesBefore + 3);
  });

  it("une consigne sans client, plus d'emballages rendus que vendus ou trop de casiers : toute la vente est refusée", async () => {
    const count = async () => (await device.db!.select().from(schema.sales).all()).length;
    const n = await count();
    const emptiesBefore = await empties(bottleId);
    await expect(sell({ bottles: 2, customer: null })).rejects.toThrow("Choisissez un client");
    await expect(sell({ bottles: 2, bottlesReturned: 3 })).rejects.toThrow();
    await expect(sell({ bottles: 2, cratesReturned: 1 })).rejects.toThrow();
    await expect(
      createSale(
        device.db!,
        {
          userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 11, unitPrice: 300 }], paymentMethod: "cash",
          surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId,
          extensions: { boissons: { lines: [{ variantId, crates: 1, bottlesReturned: 0, cratesReturned: 0 }] } },
        },
        perms(),
      ),
    ).rejects.toThrow();
    expect(await count()).toBe(n);
    expect(await empties(bottleId)).toBe(emptiesBefore);
  });

  it("à crédit : la boisson est due, la consigne est payée tout de suite en espèces", async () => {
    const before = await drawer();
    await sell({ bottles: 2, method: "credit" });
    expect(await drawer()).toBe(before + 200);
  });

  it("le casier au prix du casier ne demande aucune approbation ; en dessous, le caissier est refusé", async () => {
    const attempt = (unitPrice: number) =>
      createSale(
        device.db!,
        { userId: biz.cashier.id, saleMode: "pos", items: [{ variantId, quantity: 12, unitPrice }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId },
        biz.cashier.permissions,
      );
    await updateSettings(device.db!, { approvalDiscountThreshold: 0 }, perms());
    await expect(attempt(275)).resolves.toBeTruthy();
    await expect(attempt(274)).rejects.toThrow();
    // Cinq bouteilles ne font pas un casier : pas de prix de casier.
    await expect(
      createSale(
        device.db!,
        { userId: biz.cashier.id, saleMode: "pos", items: [{ variantId, quantity: 5, unitPrice: 275 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId },
        biz.cashier.permissions,
      ),
    ).rejects.toThrow();
    // Une autre activité : la fiche n'autorise plus rien.
    await updateSettings(device.db!, { sectorType: "boutique" }, perms());
    await expect(attempt(275)).rejects.toThrow();
    expect(await listPurchaseUnits(device.db!)).toEqual([]);
    await updateSettings(device.db!, { sectorType: "boissons" }, perms());
    expect(await listPurchaseUnits(device.db!)).toMatchObject([{ variantId, factor: 12 }]);
  });
});

describe("vente depuis un autre écran (sans saisie d'emballages)", () => {
  const plain = (quantity: number, customer: number | null) =>
    createSale(
      device.db!,
      { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice: 300 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId: customer },
      perms(),
    );

  it("consigne les bouteilles par défaut et exige un client ; hors activité ou sur un appareil relié, rien", async () => {
    await expect(plain(2, null)).rejects.toThrow(t("boissons.errors.customerRequired"));
    const before = await holding(bottleId);
    const sale = await plain(2, customerId);
    expect((await holding(bottleId)).quantity).toBe(before.quantity + 2);
    expect((await holding(bottleId)).deposit).toBe(before.deposit + 200);
    expect(sale.total).toBe(600);

    await updateSettings(device.db!, { sectorType: "boutique" }, perms());
    await plain(1, null);
    await updateSettings(device.db!, { sectorType: "boissons" }, perms());
    setRelayDevice(true);
    try {
      await plain(1, null);
    } finally {
      setRelayDevice(false);
    }
    expect((await holding(bottleId)).quantity).toBe(before.quantity + 2);
  });
});

describe("retour d'emballages", () => {
  it("rend la consigne moyenne en espèces, fait entrer les vides, et jamais plus que ce qui est détenu", async () => {
    const who = await newCustomer("Retour");
    await sell({ bottles: 4, customer: who });
    await saveContainer(device.db!, { id: bottleId, name: "Bouteille 30 cl", kind: "bottle", depositAmount: 150 }, perms());
    await sell({ bottles: 4, customer: who }); // 400 puis 600 : moyenne 125
    await saveContainer(device.db!, { id: bottleId, name: "Bouteille 30 cl", kind: "bottle", depositAmount: 100 }, perms());
    const before = await drawer();
    const emptiesBefore = await empties(bottleId);
    const input = { customerId: who, containerId: bottleId, storeId: biz.storeId, userId: biz.admin.id };
    await expect(recordContainerReturn(device.db!, { ...input, quantity: 9 }, perms())).rejects.toThrow();
    const { refundAmount } = await recordContainerReturn(device.db!, { ...input, quantity: 3 }, perms());
    expect(refundAmount).toBe(375);
    expect(await drawer()).toBe(before - 375);
    expect(await empties(bottleId)).toBe(emptiesBefore + 3);
    expect(await holding(bottleId, who)).toEqual({ quantity: 5, deposit: 625 });
  });
});

describe("remboursement", () => {
  it("consigne rendue au prorata ; bouteille non remise en stock = revient vide, remise en stock = pas de vide", async () => {
    const who = await newCustomer("Remboursée");
    const sale = await sell({ bottles: 4, customer: who });
    const before = await drawer();
    const e0 = await empties(bottleId);
    await refund(sale.id, 1, false);
    expect(await drawer()).toBe(before - 300 - 100);
    expect(await empties(bottleId)).toBe(e0 + 1);
    await refund(sale.id, 1, true);
    expect(await drawer()).toBe(before - 2 * 400);
    expect(await empties(bottleId)).toBe(e0 + 1);
    expect(await holding(bottleId, who)).toEqual({ quantity: 2, deposit: 200 });
  });

  it("casier : le casier n'est rendu qu'une fois douze bouteilles remboursées, et revient toujours vide", async () => {
    const who = await newCustomer("Casier");
    const sale = await sell({ crates: 2, customer: who });
    const e0 = await empties(crateId);
    await refund(sale.id, 6, true);
    expect((await holding(crateId, who)).quantity).toBe(2);
    await refund(sale.id, 6, true);
    expect((await holding(crateId, who)).quantity).toBe(1);
    expect(await empties(crateId)).toBe(e0 + 1);
    await refund(sale.id, 12, true);
    expect(await holding(crateId, who)).toEqual({ quantity: 0, deposit: 0 });
    expect(await holding(bottleId, who)).toEqual({ quantity: 0, deposit: 0 });
  });

  it("une consigne déjà rendue par un retour n'est pas payée une seconde fois au remboursement", async () => {
    const who = await newCustomer("Deux fois");
    const sale = await sell({ bottles: 3, customer: who });
    await recordContainerReturn(device.db!, { customerId: who, containerId: bottleId, storeId: biz.storeId, quantity: 3, userId: biz.admin.id }, perms());
    const before = await drawer();
    await refund(sale.id, 3, false);
    expect(await drawer()).toBe(before - 900);
    expect(await holding(bottleId, who)).toEqual({ quantity: 0, deposit: 0 });
  });

  it("boisson échangée puis remise en stock : la vide est rendue au client ; refus si le magasin n'en a plus", async () => {
    const sale = await sell({ bottles: 2, bottlesReturned: 2 });
    const e0 = await empties(bottleId);
    await refund(sale.id, 1, true);
    expect(await empties(bottleId)).toBe(e0 - 1);
    await adjustEmptyContainers(device.db!, { containerId: bottleId, storeId: biz.storeId, delta: -(e0 - 1), reason: "casse" }, perms());
    const refundsBefore = (await device.db!.select().from(schema.refunds).all()).length;
    await expect(refund(sale.id, 1, true)).rejects.toThrow("Il faut rendre 1 vide(s) au client");
    expect((await device.db!.select().from(schema.refunds).all()).length).toBe(refundsBefore);
    await refund(sale.id, 1, false); // sans remise en stock, les vides ne bougent pas
    expect(await empties(bottleId)).toBe(0);
  });
});

describe("fournisseur, comptabilité et réglages", () => {
  it("les vides rendues à l'achat sortent dans la même transaction, jamais plus qu'on n'en a", async () => {
    await adjustEmptyContainers(device.db!, { containerId: crateId, storeId: biz.storeId, delta: 3, reason: "inventaire" }, perms());
    const e0 = await empties(crateId);
    const purchase = (emptiesReturned: number) =>
      createPurchase(
        device.db!,
        {
          userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 12, unitCost: 200 }], paymentMethod: "cash", storeId: biz.storeId,
          extensions: { boissons: { lines: [{ containerId: crateId, emptiesReturned }] } },
        },
        perms(),
      );
    const purchases = async () => (await device.db!.select().from(schema.purchases).all()).length;
    const n = await purchases();
    await expect(purchase(e0 + 1)).rejects.toThrow();
    expect(await purchases()).toBe(n);
    await purchase(2);
    expect(await empties(crateId)).toBe(e0 - 2);
    await returnContainersToSupplier(device.db!, { containerId: crateId, storeId: biz.storeId, quantity: 1 }, perms());
    expect(await empties(crateId)).toBe(e0 - 3);
    await expect(returnContainersToSupplier(device.db!, { containerId: crateId, storeId: biz.storeId, quantity: e0 }, perms())).rejects.toThrow();
  });

  it("trésorerie, bilan et dossier comptable reprennent les consignes, hors chiffre d'affaires", async () => {
    const db = device.db!;
    const rows = await db.select().from(schema.boissonDepositMovements).all();
    const due = rows.reduce((n, r) => n + r.amountDelta, 0);
    expect(due).toBeGreaterThan(0);
    const liabilities = await getModuleLiabilities({ db, utcTo: "2100-01-01 00:00:00" });
    expect(liabilities.find((l) => l.id === "boissons")?.amount).toBe(due);
    const sheet = await getBalanceSheet(db, "2100-01-01");
    expect(JSON.stringify(sheet)).toContain(String(due));

    const pays = await db.select().from(schema.payments).all();
    const sum = (type: string) => pays.filter((p) => p.referenceType === type).reduce((n, p) => n + p.amount, 0);
    expect(sum("boisson_deposit") - sum("boisson_deposit_refund")).toBe(due);
    const flow = await getCashFlow(db, { from: "2000-01-01", to: "2100-01-01" });
    const cashIn = flow.byMonth.reduce((n, m) => n + m.cashIn, 0);
    const salePayments = sum("sale");
    expect(cashIn).toBe(salePayments + sum("boisson_deposit"));

    const exported = await buildAccountantExport(db, { from: "2000-01-01", to: "2100-01-01" });
    const sheetRows = exported.sheets.find((s) => s.name === "Consignes emballages")!.rows;
    expect(sheetRows).toHaveLength(pays.filter((p) => p.referenceType.startsWith("boisson_")).length);
  });

  it("fiche et emballage : genres contrôlés, emballage utilisé non supprimable, liste du stock", async () => {
    const db = device.db!;
    await expect(saveProfile(db, { productId, bottleContainerId: crateId, crateContainerId: null, bottlesPerCrate: 0, cratePrice: 0 }, perms())).rejects.toThrow();
    await expect(saveProfile(db, { productId, bottleContainerId: null, crateContainerId: crateId, bottlesPerCrate: 0, cratePrice: 0 }, perms())).rejects.toThrow();
    await expect(removeContainer(db, bottleId, perms())).rejects.toThrow("ne peut pas être supprimé");
    const [row] = await listBoissons(db, biz.storeId);
    expect(row).toMatchObject({ variantId, unitPrice: 300, crate: { id: crateId } });
    expect(row!.surface).toBeLessThanOrEqual(row!.stock);
  });

  it("appareil relié : pas d'écriture d'emballages, mais il reçoit les fiches", async () => {
    const snapshot = await buildCatalogSnapshot(device.db!);
    expect(snapshot.boissonContainers).toHaveLength(2);
    expect(snapshot.boissonProfiles).toHaveLength(1);
    setRelayDevice(true);
    try {
      await expect(sell({ bottles: 1, bottlesReturned: 1 })).rejects.toThrow();
      await expect(adjustEmptyContainers(device.db!, { containerId: bottleId, storeId: biz.storeId, delta: 1, reason: "x" }, perms())).rejects.toThrow();
    } finally {
      setRelayDevice(false);
    }
  });
});

describe("consignes versées aux fournisseurs", () => {
  const owed = async () => (await listBoissonSupplierHoldings(device.db!)).find((r) => r.containerId === crateId);
  const receive = (consigned: number, emptiesReturned: number) =>
    createPurchase(
      device.db!,
      {
        userId: biz.admin.id,
        supplierId,
        storeId: biz.storeId,
        paymentMethod: "cash",
        items: [{ variantId, quantity: 12, unitCost: 200 }],
        extensions: { boissons: { lines: [{ containerId: crateId, emptiesReturned, consigned, unitDeposit: 1500 }] } },
      },
      perms(),
    );

  it("payées à part à la réception, à l'actif, puis récupérées quand les vides repartent", async () => {
    await adjustEmptyContainers(device.db!, { containerId: crateId, storeId: biz.storeId, delta: 5, reason: "stock" }, perms());
    const day = new Date().toISOString().slice(0, 10);
    const flow = async () => (await getCashFlow(device.db!, { from: "2000-01-01", to: day })).byMonth.reduce((n, m) => n + m.net, 0);
    const sheet = () => getBalanceSheet(device.db!, day);
    const [before, gapBefore, cash] = [await flow(), (await sheet()).equityGap, await drawer()];

    await receive(3, 0);
    // Facture 2 400 + consigne 4 500, à part.
    expect(await flow()).toBeCloseTo(before - 2400 - 4500, 6);
    expect(await drawer()).toBe(cash - 2400 - 4500);
    expect(await owed()).toMatchObject({ quantity: 3, deposit: 4500 });
    expect((await sheet()).moduleAssets).toMatchObject([{ id: "boissons", amount: 4500 }]);
    expect((await sheet()).equityGap).toBeCloseTo(gapBefore, 6);
    const journal = await getJournalTresorerie(device.db!, { from: day, to: day });
    expect(journal.filter((l) => l.piece.startsWith("CF-")).map((l) => l.debit + l.credit)).toEqual([4500, 4500]);

    // Deux vides repartent avec la livraison suivante, sans nouvelle consigne.
    await receive(0, 2);
    expect(await owed()).toMatchObject({ quantity: 1, deposit: 1500 });
    // Puis deux hors achat : on ne récupère que ce que le fournisseur doit encore.
    const out = await returnContainersToSupplier(device.db!, { containerId: crateId, storeId: biz.storeId, quantity: 2, supplierId, userId: biz.admin.id }, perms());
    expect(out.refundAmount).toBe(1500);
    expect(await owed()).toBeUndefined();
    expect((await sheet()).moduleAssets).toEqual([]);
  });
});

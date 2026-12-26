import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { deleteExpense } from "../../services/ExpensesService";
import { getStockLosses } from "../../services/LossesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { createRefund } from "../../services/RefundsService";
import { getPrepaidAmountForSale } from "../../services/saleExtensions";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getBalanceGenerale } from "../../services/SyscohadaService";
import { ADMIN_APPROVAL_PIN, seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import "./RepairExtensions";
import "./TelephonieExtensions";
import { createBuyback, listOpenTradeIns, payOutTradeIn, type BuybackInput } from "./BuybackService";
import {
  cancelRepair,
  createRepair,
  createWarrantyRepair,
  deliverRepair,
  isUncollected,
  markRepairReminded,
  setRepairParts,
  setRepairStatus,
  updateRepair,
  type OpenRepairStatus,
} from "./RepairService";
import { cancelTechnicianPayout, getTechnicianStatement, listTechnicians, payTechnicianCommission, saveTechnician } from "./TechnicianService";
import { listSaleSerials, registerSerials, saveSerialProfile, searchSerial } from "./TelephonieService";

let device: TestDevice;
let biz: SeededBusiness;

const range = { from: "2000-01-01", to: todayISO() };
const db = () => device.db!;
const admin = () => biz.admin.permissions;
const by = () => biz.admin.id;
const granted = () => ({ approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN });

const repair = (over: Partial<Parameters<typeof createRepair>[1]> = {}) =>
  createRepair(db(), { storeId: biz.storeId, customerName: "Awa", customerPhone: "0700", device: "Tecno Spark", problem: "écran", quote: 10000, userId: by(), ...over }, admin());
const reload = async (id: number) => (await db().select().from(schema.telephonieRepairs).where(eq(schema.telephonieRepairs.id, id)).get())!;
const status = (repairId: number, value: OpenRepairStatus) => setRepairStatus(db(), { repairId, status: value, userId: by() }, admin());
const deliver = (repairId: number, warrantyDays?: number) => deliverRepair(db(), { repairId, paymentMethod: "cash", warrantyDays, userId: by() }, admin());
const drawer = async () => getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).get())!);
const gap = async () => (await getBalanceSheet(db(), todayISO())).equityGap;
const liability = async (id: string) => (await getBalanceSheet(db(), todayISO())).moduleLiabilities.find((l) => l.id === id)?.amount ?? 0;
const stock = async (variantId: number) =>
  (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === variantId).reduce((n, l) => n + l.quantity, 0);
const losses = async () => (await getStockLosses(db(), range)).total;

async function part(name: string, quantity: number) {
  const p = await createProduct(db(), { name, purchasePrice: 1000, salePrice: 2000, createdBy: by() }, admin());
  const supplierId = (await createSupplier(db(), { name: `Grossiste ${name}`, createdBy: by() }, admin())).id;
  await createPurchase(db(), { userId: by(), supplierId, storeId: biz.storeId, paymentMethod: "card", items: [{ variantId: p.defaultVariant.id, quantity, unitCost: 1500 }] }, admin());
  return p.defaultVariant.id;
}

beforeAll(async () => {
  device = await createDevice("telephonie-corrections");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "telephonie", approvalDiscountThreshold: null }, admin());
  await openSession(db(), { userId: by(), storeId: biz.storeId, openingAmount: 100000 }, admin());
});

afterAll(releaseDevices);

describe("devis baissé", () => {
  const update = (repairId: number, quote: number | null, userId: number, permissions = admin(), approval?: BuybackInput["approval"]) =>
    updateRepair(db(), { repairId, device: "Tecno Spark", problem: "écran", quote, userId, approval }, permissions);

  it("un vendeur ne baisse pas un devis sans responsable, même sans seuil réglé", async () => {
    const o = await repair();
    await expect(update(o.id, 9999, biz.cashier.id, biz.cashier.permissions)).rejects.toThrow(ApprovalRequiredError);
    expect((await reload(o.id)).quote).toBe(10000);
    await update(o.id, 9000, biz.cashier.id, biz.cashier.permissions, granted());
    expect((await reload(o.id)).quote).toBe(9000);
    // Monter un devis ne demande rien ; le responsable baisse seul.
    await update(o.id, 12000, biz.cashier.id, biz.cashier.permissions);
    await update(o.id, 11000, by());
    expect((await reload(o.id)).quote).toBe(11000);
  });

  it("un devis donné ne s'efface pas (sinon on en redonnerait un plus bas)", async () => {
    const o = await repair();
    await expect(update(o.id, null, by())).rejects.toThrow();
    expect((await reload(o.id)).quote).toBe(10000);
  });
});

describe("annulation", () => {
  const cancel = (input: Partial<Parameters<typeof cancelRepair>[1]> & { repairId: number }, permissions = admin()) =>
    cancelRepair(db(), { reason: "client renonce", userId: by(), ...input }, permissions);

  it("exige un motif, gardé sur la fiche", async () => {
    const o = await repair();
    await expect(cancel({ repairId: o.id, reason: "  " })).rejects.toThrow(/motif/);
    expect((await reload(o.id)).status).toBe("received");
    await cancel({ repairId: o.id });
    expect((await reload(o.id)).cancelReason).toBe("client renonce");
  });

  it("les pièces restées montées sortent du stock en perte, les autres y restent", async () => {
    const screen = await part("Écran", 5);
    const o = await repair();
    await setRepairParts(db(), { repairId: o.id, parts: [{ variantId: screen, quantity: 2 }], userId: by() }, admin());
    await expect(cancel({ repairId: o.id })).rejects.toThrow(/montées/);
    await expect(cancel({ repairId: o.id, mountedParts: [{ variantId: screen, quantity: 3 }] })).rejects.toThrow();
    await expect(
      cancel({ repairId: o.id, mountedParts: [{ variantId: screen, quantity: 1 }] }, { ...admin(), record_stock_losses: false }),
    ).rejects.toThrow();
    expect(await stock(screen)).toBe(5);
    const before = await losses();
    await cancel({ repairId: o.id, mountedParts: [{ variantId: screen, quantity: 1 }] });
    expect(await stock(screen)).toBe(4);
    expect((await losses()) - before).toBeCloseTo(1500, 6);

    const other = await repair();
    await setRepairParts(db(), { repairId: other.id, parts: [{ variantId: screen, quantity: 1 }], userId: by() }, admin());
    await cancel({ repairId: other.id, mountedParts: [] });
    expect(await stock(screen)).toBe(4);
  });

  it("de même quand l'acompte est conservé, et rien ne change si le stock manque", async () => {
    const battery = await part("Batterie", 1);
    const o = await repair({ deposit: 3000 });
    await setRepairParts(db(), { repairId: o.id, parts: [{ variantId: battery, quantity: 2 }], userId: by() }, admin());
    await expect(cancel({ repairId: o.id, deposit: "keep", mountedParts: [{ variantId: battery, quantity: 2 }] })).rejects.toThrow("Batterie");
    expect([(await reload(o.id)).status, await stock(battery)]).toEqual(["received", 1]);
    await cancel({ repairId: o.id, deposit: "keep", mountedParts: [{ variantId: battery, quantity: 1 }] });
    expect([(await reload(o.id)).status, (await reload(o.id)).cancelReason, await stock(battery)]).toEqual(["cancelled", "client renonce", 0]);
    expect(await gap()).toBe(0);
  });
});

describe("rachat d'occasion", () => {
  let used: number;
  let fresh: number;
  const buyback = (over: Partial<BuybackInput> = {}, permissions = admin()) =>
    createBuyback(
      db(),
      { storeId: biz.storeId, variantId: used, serial: "IMEI-OCC-1", sellerName: "Koné", sellerIdType: "CNI", sellerIdNumber: "C0012", price: 20000, method: "cash", userId: by(), ...over },
      permissions,
    );
  const sell = (serial: string, extensions: Record<string, unknown> = {}, amountPaid?: number) =>
    createSale(
      db(),
      {
        userId: by(),
        saleMode: "form",
        items: [{ variantId: fresh, quantity: 1, unitPrice: 50000 }],
        paymentMethod: "cash",
        amountPaid,
        surfaceLocationId: biz.locations.surface,
        storeId: biz.storeId,
        extensions: { telephonie: { serials: [serial] }, ...extensions },
      },
      admin(),
    );

  beforeAll(async () => {
    const make = async (name: string, salePrice: number) => {
      const p = await createProduct(db(), { name, purchasePrice: 0, salePrice, createdBy: by() }, admin());
      await saveSerialProfile(db(), { productId: p.product.id, trackSerial: true, warrantyMonths: 6, userId: by() }, admin());
      return p.defaultVariant.id;
    };
    used = await make("Occasion", 30000);
    fresh = await make("Neuf", 50000);
    const supplierId = (await createSupplier(db(), { name: "Importateur", createdBy: by() }, admin())).id;
    await createPurchase(db(), { userId: by(), supplierId, storeId: biz.storeId, paymentMethod: "card", items: [{ variantId: fresh, quantity: 3, unitCost: 30000 }] }, admin());
    const { transferStock } = await import("../../services/StockService");
    await transferStock(db(), { variantId: fresh, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 3, userId: by() }, admin());
    await registerSerials(db(), { variantId: fresh, serials: ["NEUF1", "NEUF2", "NEUF3"], userId: by() }, admin());
  });

  it("refuse un vendeur sans identité, un article non suivi, un prix nul, un droit manquant", async () => {
    await expect(buyback({ sellerName: " " })).rejects.toThrow();
    await expect(buyback({ sellerIdNumber: "" })).rejects.toThrow();
    await expect(buyback({ serial: "1" })).rejects.toThrow();
    await expect(buyback({ price: 0 })).rejects.toThrow();
    await expect(buyback({}, { ...admin(), manage_purchases: false })).rejects.toThrow();
    const plain = await part("Câble", 1);
    await expect(buyback({ variantId: plain })).rejects.toThrow();
    expect(await db().select().from(schema.telephonieBuybacks)).toHaveLength(0);
  });

  it("payé en espèces : stock au prix payé, IMEI et vendeur enregistrés, tiroir diminué", async () => {
    const cash = await drawer();
    const row = await buyback();
    expect([row.number.slice(0, 4), row.serial, row.sellerName, row.sellerIdNumber]).toEqual(["RAC-", "IMEIOCC1", "Koné", "C0012"]);
    expect(await stock(used)).toBe(1);
    expect(await drawer()).toBe(cash - 20000);
    expect(await gap()).toBe(0);
    const [found] = await searchSerial(db(), "IMEIOCC1");
    expect(found!.status).toBe("in_stock");
    await expect(buyback()).rejects.toThrow(); // déjà en stock
  });

  it("l'entrée en stock reste immédiate quand les achats se réceptionnent en deux temps", async () => {
    await updateSettings(db(), { requirePurchaseReceipt: true }, admin());
    await buyback({ serial: "IMEIOCC2" });
    expect(await stock(used)).toBe(2);
    await updateSettings(db(), { requirePurchaseReceipt: false }, admin());
  });

  it("un appareil vendu ici peut être racheté : sa garantie s'arrête et la vente garde son article", async () => {
    const sale = await sell("NEUF1");
    await buyback({ serial: "NEUF1" });
    const [found] = await searchSerial(db(), "NEUF1");
    expect([found!.status, found!.sales[0]!.underWarranty, found!.sales[0]!.boughtBack]).toEqual(["in_stock", false, true]);
    expect((await listSaleSerials(db(), sale.id)).map((s) => [s.variantId, s.serial])).toEqual([[fresh, "NEUF1"]]);
  });

  it("en troc : le tiroir ne bouge pas, la valeur est due puis déduite d'une vente", async () => {
    const cash = await drawer();
    const trade = await buyback({ serial: "IMEITROC1", method: "trade_in" });
    expect(await drawer()).toBe(cash);
    expect(await liability("telephonie-tradein")).toBe(20000);
    expect(await gap()).toBe(0);
    expect((await listOpenTradeIns(db(), biz.storeId)).map((r) => r.id)).toEqual([trade.id]);

    const extensions = { "telephonie-tradein": { buybackId: trade.id } };
    await expect(sell("NEUF2", extensions, 50000)).rejects.toThrow(); // le client ne paie que la différence
    expect((await listOpenTradeIns(db(), biz.storeId)).length).toBe(1);
    const sale = await sell("NEUF2", extensions, 30000);
    expect([sale.total, sale.paymentStatus]).toEqual([50000, "paid"]);
    expect(await drawer()).toBe(cash + 30000);
    expect(await liability("telephonie-tradein")).toBe(0);
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(20000);
    expect((await getReceiptExtras(db(), sale.id)).notes.join(" ")).toContain(trade.number);
    expect(await gap()).toBe(0);
    expect((await getBalanceGenerale(db(), range)).find((r) => r.compte === "411")?.solde ?? 0).toBeCloseTo(0, 2);
    await expect(sell("NEUF3", extensions, 30000)).rejects.toThrow(); // une reprise ne sert qu'une fois
  });

  it("une reprise plus chère que la vente est refusée ; sinon elle se paie au vendeur", async () => {
    const trade = await buyback({ serial: "IMEITROC2", method: "trade_in", price: 60000 });
    await expect(sell("NEUF3", { "telephonie-tradein": { buybackId: trade.id } })).rejects.toThrow();
    const cash = await drawer();
    await payOutTradeIn(db(), { buybackId: trade.id, method: "cash", userId: by() }, admin());
    expect(await drawer()).toBe(cash - 60000);
    expect(await liability("telephonie-tradein")).toBe(0);
    await expect(payOutTradeIn(db(), { buybackId: trade.id, method: "cash", userId: by() }, admin())).rejects.toThrow();
    expect(await gap()).toBe(0);
  });
});

describe("appareils non retirés et garantie de réparation", () => {
  it("la date « prêt » est gardée, et la relance notée", async () => {
    const o = await repair();
    await expect(markRepairReminded(db(), { repairId: o.id, userId: by() }, admin())).rejects.toThrow();
    await status(o.id, "ready");
    const ready = await reload(o.id);
    expect(ready.readyAt).toBeTruthy();
    expect(isUncollected(ready)).toBe(false);
    expect(isUncollected(ready, new Date(Date.now() + 8 * 86_400_000))).toBe(true);
    await markRepairReminded(db(), { repairId: o.id, userId: by() }, admin());
    expect((await reload(o.id)).remindedAt).toBeTruthy();
    await status(o.id, "repairing");
    expect([(await reload(o.id)).readyAt, (await reload(o.id)).remindedAt]).toEqual([null, null]);
  });

  it("la garantie court à la remise ; le retour est gratuit et lié à la réparation", async () => {
    const o = await repair({ serial: "IMEIGAR1" });
    await status(o.id, "ready");
    await expect(createWarrantyRepair(db(), { repairId: o.id, problem: "revient", userId: by() }, admin())).rejects.toThrow();
    const sale = (await deliver(o.id, 30))!;
    const done = await reload(o.id);
    const expected = new Date(Date.parse(`${todayISO()}T00:00:00Z`) + 30 * 86_400_000).toISOString().slice(0, 10);
    expect(done.warrantyEnd).toBe(expected);
    expect((await getReceiptExtras(db(), sale.id)).notes.join(" ")).toContain(o.number);
    const back = await createWarrantyRepair(db(), { repairId: o.id, problem: "écran à nouveau", userId: by() }, admin());
    expect([back.quote, back.warrantyOfId, back.serial]).toEqual([0, o.id, "IMEIGAR1"]);

    const none = await repair({ serial: "IMEIGAR2" });
    await status(none.id, "ready");
    await deliver(none.id);
    expect((await reload(none.id)).warrantyEnd).toBeNull();
    await expect(createWarrantyRepair(db(), { repairId: none.id, problem: "x", userId: by() }, admin())).rejects.toThrow();
  });
});

describe("techniciens et commissions", () => {
  let technicianId: number;
  const statement = () => getTechnicianStatement(db(), { technicianId, storeId: biz.storeId, ...range }, admin());

  beforeAll(async () => {
    await saveTechnician(db(), { storeId: biz.storeId, name: "Moussa", commissionPercent: 20, userId: by() }, admin());
    technicianId = (await listTechnicians(db(), biz.storeId))[0]!.id;
  });

  it("acquise à la remise, pièces déduites, reprise au remboursement", async () => {
    await expect(saveTechnician(db(), { storeId: biz.storeId, name: "X", commissionPercent: 120, userId: by() }, admin())).rejects.toThrow();
    const glass = await part("Vitre", 2);
    const o = await repair({ technicianId });
    await setRepairParts(db(), { repairId: o.id, parts: [{ variantId: glass, quantity: 1 }], userId: by() }, admin());
    await status(o.id, "ready");
    expect((await statement()).due).toBe(0);
    const sale = (await deliver(o.id))!;
    expect((await statement()).due).toBe(1700); // 20 % de 10 000 - 1 500 de pièce
    expect(await liability("telephonie-commission")).toBe(1700);
    expect(await gap()).toBe(0);

    const [item] = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    await createRefund(db(), { saleId: sale.id, userId: by(), method: "cash", reason: "panne non réglée", items: [{ saleItemId: item!.id, quantity: 1, restock: false }] }, admin());
    expect((await statement()).due).toBe(0);
    expect(await gap()).toBe(0);
  });

  it("se verse par une dépense verrouillée, plafonnée au dû et annulable avec motif", async () => {
    const o = await repair({ technicianId });
    await status(o.id, "ready");
    await deliver(o.id);
    const pay = (amount: number) => payTechnicianCommission(db(), { technicianId, storeId: biz.storeId, to: todayISO(), amount, method: "cash", userId: by() }, admin());
    await expect(pay(2001)).rejects.toThrow();
    const cash = await drawer();
    const charges = (await getIncomeStatement(db(), range)).netIncome;
    const payout = await pay(2000);
    expect(await drawer()).toBe(cash - 2000);
    // La charge était déjà comptée à la remise.
    expect((await getIncomeStatement(db(), range)).netIncome).toBeCloseTo(charges, 2);
    expect((await statement()).due).toBe(0);
    await expect(deleteExpense(db(), payout.expenseId, admin(), by())).rejects.toThrow();
    const cancel = (reason: string) => cancelTechnicianPayout(db(), { payoutId: payout.id, reason, userId: by() }, admin());
    await expect(cancel(" ")).rejects.toThrow();
    await cancel("erreur de saisie");
    expect((await statement()).due).toBe(2000);
    expect(await drawer()).toBe(cash);
    expect(await gap()).toBe(0);
  });
});

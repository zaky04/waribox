import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_APPROVAL_PIN, seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { getCommissionStatement } from "../salon/SalonCommissions";
import { saveSalonStaff } from "../salon/SalonService";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSupplier } from "../../services/SuppliersService";
import { createRefund } from "../../services/RefundsService";
import { getCashFlow } from "../../services/ReportsService";
import { getIngredientVariants, getPrepaidAmountForSale } from "../../services/saleExtensions";
import { createSale, listSaleItems } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import { buildCatalogSnapshot } from "../../sync/snapshot";
import { addMonths, GARAGE_LOSS_REASON, getReservedPartQuantities } from "./GarageExtensions";
import {
  addGarageDeposit,
  cancelRepairOrder,
  getActiveWarranties,
  getRepairInvoice,
  listServiceReminders,
  markServiceReminded,
  setServiceReminder,
  getRepairOrder,
  getVehicleHistory,
  invoiceRepairOrder,
  listRepairOrders,
  listVehicles,
  saveRepairOrder,
  saveVehicle,
  setGarageStatus,
  type RepairLineInput,
  type Vehicle,
} from "./GarageService";

let device: TestDevice;
let biz: SeededBusiness;
let filterId: number;
let oilId: number;
let car: Vehicle;

const day = todayISO();
const range = { from: "2000-01-01", to: day };
const db = () => device.db!;
const admin = () => biz.admin.permissions;

const stock = async (variantId: number) =>
  (await getStockLevels(db())).filter((l) => l.variantId === variantId && l.locationId === biz.locations.surface).reduce((s, l) => s + l.quantity, 0);
const cashFlow = async () => (await getCashFlow(db(), range)).byMonth.reduce((sum, m) => sum + m.net, 0);
const drawer = async () => getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).get())!);
const liability = async () => (await getBalanceSheet(db(), day)).moduleLiabilities.find((l) => l.id === "garage")?.amount ?? 0;
const gap = async () => (await getBalanceSheet(db(), day)).equityGap;
const sales = () => db().select().from(schema.sales);
const reload = async (id: number) => (await getRepairOrder(db(), id))!;

// Filtre à 3 000 (1 pièce), huile à 2 500 le litre (4 litres), main-d'œuvre 7 000 : total 20 000.
const lines = (): RepairLineInput[] => [
  { kind: "part", variantId: filterId, quantity: 1, unitPrice: 3000 },
  { kind: "part", variantId: oilId, quantity: 4, unitPrice: 2500 },
  { kind: "labor", label: "Vidange", quantity: 1, unitPrice: 7000 },
];
const quote = (over: Partial<Parameters<typeof saveRepairOrder>[1]> = {}) =>
  saveRepairOrder(db(), { storeId: biz.storeId, vehicleId: car.id, description: "Vidange", mileage: 90000, lines: lines(), userId: biz.admin.id, ...over }, admin());
const accept = (orderId: number) => setGarageStatus(db(), { orderId, status: "accepted", userId: biz.admin.id }, admin());
const deposit = (orderId: number, amount: number, method: "cash" | "card" = "cash") =>
  addGarageDeposit(db(), { orderId, amount, method, userId: biz.admin.id }, admin());
const invoice = (orderId: number, paymentMethod: "cash" | "credit" = "cash") =>
  invoiceRepairOrder(db(), { orderId, paymentMethod, userId: biz.admin.id }, admin());

beforeAll(async () => {
  device = await createDevice("garage");
  biz = await seedBusiness(db());
  await updateSettings(db(), { taxEnabled: true, defaultTaxRate: 18 }, admin());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 1000 }, admin());
  const supplierId = (await createSupplier(db(), { name: "Pièces Auto", createdBy: biz.admin.id }, admin())).id;
  const part = async (name: string, purchasePrice: number, salePrice: number) => {
    const { defaultVariant } = await createProduct(db(), { name, unit: "unite", purchasePrice, salePrice, createdBy: biz.admin.id }, admin());
    const variantId = defaultVariant.id;
    await createPurchase(
      db(),
      { userId: biz.admin.id, supplierId, storeId: biz.storeId, paymentMethod: "cash", items: [{ variantId, quantity: 20, unitCost: purchasePrice }] },
      admin(),
    );
    await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, admin());
    return variantId;
  };
  filterId = await part("Filtre à huile", 1500, 3000);
  oilId = await part("Huile moteur", 1800, 2500);
  car = await saveVehicle(db(), { customerName: "Koffi", customerPhone: "0701", plate: "ab-123-cd", model: "Toyota Corolla", mileage: 88000, userId: biz.admin.id }, admin());
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("garage — véhicules", () => {
  it("enregistre l'immatriculation en majuscules et crée le client", async () => {
    expect(car.plate).toBe("AB-123-CD");
    expect(car.customerName).toBe("Koffi");
    expect(await db().select().from(schema.customers)).toHaveLength(1);
  });

  it("refuse une immatriculation déjà prise, écrite autrement, et les saisies vides", async () => {
    const base = { customerName: "Awa", plate: "XY 1", model: "Kia", userId: biz.admin.id };
    await expect(saveVehicle(db(), { ...base, plate: "AB 123 CD" }, admin())).rejects.toThrow("AB-123-CD");
    await expect(saveVehicle(db(), { ...base, plate: " - " }, admin())).rejects.toThrow(t("garage.errors.plateRequired"));
    await expect(saveVehicle(db(), { ...base, model: " " }, admin())).rejects.toThrow(t("garage.errors.modelRequired"));
    await expect(saveVehicle(db(), { ...base, customerName: " " }, admin())).rejects.toThrow(t("garage.errors.customerRequired"));
    await expect(saveVehicle(db(), { ...base, mileage: -1 }, admin())).rejects.toThrow(t("garage.errors.mileageInvalid"));
    expect(await listVehicles(db())).toHaveLength(1);
    // La même fiche se corrige sans buter sur sa propre immatriculation.
    car = await saveVehicle(db(), { vehicleId: car.id, customerId: car.customerId, plate: "AB123CD", model: "Toyota Corolla", mileage: 88000, userId: biz.admin.id }, admin());
    expect(car.plate).toBe("AB123CD");
  });
});

describe("garage — devis, acompte, facture", () => {
  let id: number;
  let saleId: number;

  it("un devis ne touche ni au stock, ni à la caisse, ni au chiffre d'affaires ; le kilométrage suit", async () => {
    const flow = await cashFlow();
    const created = await quote();
    id = created.id;
    expect(created.number).toMatch(/^OR-\d{4}-000001$/);
    expect(created.status).toBe("quote");
    expect(created.total).toBe(20000);
    expect(created.lines.map((l) => l.label)).toEqual(["Filtre à huile", "Huile moteur", "Vidange"]);
    expect(await stock(filterId)).toBe(20);
    expect(await sales()).toHaveLength(0);
    expect(await cashFlow()).toBe(flow);
    expect((await listVehicles(db()))[0]!.mileage).toBe(90000);
    // Un relevé plus petit ne fait pas reculer le véhicule.
    await quote({ orderId: id, mileage: 100 });
    expect((await listVehicles(db()))[0]!.mileage).toBe(90000);
  });

  it("refuse les lignes incomplètes sans rien changer", async () => {
    await expect(quote({ orderId: id, lines: [{ kind: "labor", label: " ", quantity: 1, unitPrice: 100 }] })).rejects.toThrow(t("garage.errors.laborLabelRequired"));
    await expect(quote({ orderId: id, lines: [{ kind: "part", quantity: 1, unitPrice: 100 }] })).rejects.toThrow(t("garage.errors.partRequired"));
    await expect(quote({ orderId: id, lines: [{ kind: "part", variantId: filterId, quantity: 0, unitPrice: 100 }] })).rejects.toThrow();
    await expect(quote({ orderId: id, description: " " })).rejects.toThrow(t("garage.errors.descriptionRequired"));
    expect((await reload(id)).total).toBe(20000);
  });

  it("un devis non accepté ne se facture pas", async () => {
    await expect(invoice(id)).rejects.toThrow(t("garage.errors.quoteNotAccepted"));
    expect(await sales()).toHaveLength(0);
    await accept(id);
  });

  it("l'acompte entre en caisse et en trésorerie sans être du chiffre d'affaires, et reste dû au client", async () => {
    const [flow, cash, debt] = [await cashFlow(), await drawer(), await liability()];
    await deposit(id, 5000);
    await deposit(id, 3000, "card");
    expect((await reload(id)).deposit).toBe(8000);
    expect(await cashFlow()).toBe(flow + 8000);
    expect(await drawer()).toBe(cash + 5000);
    expect(await liability()).toBe(debt + 8000);
    expect(await sales()).toHaveLength(0);
    expect((await getIncomeStatement(db(), range)).revenue).toBe(0);
    expect(await gap()).toBeCloseTo(0, 6);
    const journal = await getJournalTresorerie(db(), range);
    expect(JSON.stringify(journal)).toContain(t("garage.journal.deposit", { customer: "Koffi" }));
  });

  it("l'acompte ne dépasse pas le total, et le total ne descend pas sous l'acompte", async () => {
    await expect(deposit(id, 12001)).rejects.toThrow(t("garage.errors.depositTooHigh"));
    await expect(deposit(id, 0)).rejects.toThrow();
    await expect(quote({ orderId: id, lines: [{ kind: "labor", label: "Diagnostic", quantity: 1, unitPrice: 7999 }] })).rejects.toThrow(t("garage.errors.totalBelowDeposit"));
    expect((await reload(id)).total).toBe(20000);
    expect((await reload(id)).deposit).toBe(8000);
  });

  it("la facture est une vente normale : solde encaissé, pièces sorties une seule fois, plus de dette", async () => {
    const [flow, cash] = [await cashFlow(), await drawer()];
    const sale = await invoice(id);
    saleId = sale.id;
    expect(sale.total).toBe(20000);
    expect(sale.paymentStatus).toBe("paid");
    expect(sale.customerId).toBe(car.customerId);
    expect(await stock(filterId)).toBe(19);
    expect(await stock(oilId)).toBe(16);
    expect(await cashFlow()).toBe(flow + 12000);
    expect(await drawer()).toBe(cash + 12000);
    expect(await liability()).toBe(0);
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(8000);
    expect((await getIncomeStatement(db(), range)).revenue).toBeGreaterThan(0);
    expect(await gap()).toBeCloseTo(0, 6);
    const order = await reload(id);
    expect([order.status, order.saleId]).toEqual(["invoiced", sale.id]);
    const invoiceData = (await getRepairInvoice(db(), id))!;
    expect([invoiceData.amountPaid, invoiceData.paymentMethod, invoiceData.sale.number]).toEqual([20000, "cash", sale.number]);

    await expect(invoice(id)).rejects.toThrow(t("garage.errors.orderClosed"));
    await expect(quote({ orderId: id })).rejects.toThrow(t("garage.errors.orderClosed"));
    await expect(deposit(id, 1)).rejects.toThrow(t("garage.errors.orderClosed"));
    await expect(accept(id)).rejects.toThrow(t("garage.errors.orderClosed"));
    expect(await stock(filterId)).toBe(19);
    expect(await sales()).toHaveLength(1);
  });

  it("une vente forgée sur un ordre déjà facturé ou différente de ses lignes est refusée, sans sortie de stock", async () => {
    const forge = (orderId: number, quantity: number, variantId = filterId) =>
      createSale(
        db(),
        {
          userId: biz.admin.id,
          customerId: car.customerId,
          saleMode: "form",
          items: [{ variantId, quantity, unitPrice: 3000 }],
          paymentMethod: "cash",
          surfaceLocationId: biz.locations.surface,
          storeId: biz.storeId,
          extensions: { garage: { orderId, outcome: "invoiced" } },
        },
        admin(),
      );
    await expect(forge(id, 1)).rejects.toThrow(t("garage.errors.orderClosed"));
    const other = await quote({ lines: [{ kind: "part", variantId: filterId, quantity: 1, unitPrice: 3000 }] });
    await expect(forge(other.id, 1)).rejects.toThrow(t("garage.errors.quoteNotAccepted"));
    await accept(other.id);
    await expect(forge(other.id, 1, oilId)).rejects.toThrow(t("garage.errors.saleMismatch"));
    await expect(forge(other.id, 2)).rejects.toThrow(t("garage.errors.saleMismatch"));
    expect(await stock(filterId)).toBe(19);
    expect((await reload(other.id)).status).toBe("accepted");
    await cancelRepairOrder(db(), { orderId: other.id, reason: "Test", userId: biz.admin.id }, admin());
  });

  it("le remboursement rend les pièces au stock mais jamais la main-d'œuvre", async () => {
    const items = await listSaleItems(db(), saleId);
    const labor = (await db().select().from(schema.businessSettings).get())!.garageLaborVariantId!;
    await createRefund(
      db(),
      { saleId, userId: biz.admin.id, method: "cash", reason: "erreur", items: items.map((i) => ({ saleItemId: i.id, quantity: i.quantity, restock: true })) },
      admin(),
    );
    expect(await stock(filterId)).toBe(20);
    expect((await getStockLevels(db())).filter((l) => l.variantId === labor)).toEqual([]);
    expect((await getIngredientVariants(db())).has(labor)).toBe(true);
    expect(await gap()).toBeCloseTo(0, 6);
  });

  it("l'historique du véhicule garde les interventions, les plus récentes d'abord", async () => {
    const history = await getVehicleHistory(db(), car.id);
    expect(history.map((o) => o.status)).toEqual(["cancelled", "invoiced"]);
    expect(history[1]!.lines).toHaveLength(3);
  });

  it("à crédit : le reste après acompte devient une créance", async () => {
    const created = await quote();
    await accept(created.id);
    await deposit(created.id, 5000);
    const sale = await invoice(created.id, "credit");
    expect(sale.paymentStatus).toBe("partial");
    const credit = (await db().select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, sale.id)).get())!;
    expect(credit.originalAmount).toBe(15000);
    expect(await gap()).toBeCloseTo(0, 6);
  });

  it("stock insuffisant : rien n'est facturé et l'ordre reste ouvert", async () => {
    const created = await quote({ lines: [{ kind: "part", variantId: filterId, quantity: 99, unitPrice: 3000 }] });
    await accept(created.id);
    await expect(invoice(created.id)).rejects.toThrow();
    expect((await reload(created.id)).status).toBe("accepted");
    await cancelRepairOrder(db(), { orderId: created.id, reason: "Test", userId: biz.admin.id }, admin());
  });

  it("une pièce sous le prix catalogue demande un responsable", async () => {
    const created = await quote({ lines: [{ kind: "part", variantId: filterId, quantity: 1, unitPrice: 2000 }] });
    await accept(created.id);
    await expect(
      invoiceRepairOrder(db(), { orderId: created.id, paymentMethod: "cash", userId: biz.cashier.id }, biz.cashier.permissions),
    ).rejects.toThrow(ApprovalRequiredError);
    expect((await reload(created.id)).status).toBe("accepted");
    await invoiceRepairOrder(
      db(),
      { orderId: created.id, paymentMethod: "cash", userId: biz.cashier.id, approval: { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN } },
      biz.cashier.permissions,
    );
    expect((await reload(created.id)).status).toBe("invoiced");
  });
});

describe("garage — annulation", () => {
  const open = async () => {
    const created = await quote();
    await deposit(created.id, 4000);
    return created.id;
  };
  const cancel = (orderId: number, choice?: "refund" | "keep") => cancelRepairOrder(db(), { orderId, reason: "Test", deposit: choice, userId: biz.admin.id }, admin());

  it("avec acompte, il faut choisir ; le rendre le fait sortir de caisse", async () => {
    const id = await open();
    await expect(cancel(id)).rejects.toThrow(t("garage.errors.depositChoiceRequired"));
    // Même avec le code d'un responsable : rendre de l'argent demande le droit de remboursement.
    await expect(
      cancelRepairOrder(
        db(),
        { orderId: id, reason: "Test", deposit: "refund", userId: biz.cashier.id, approval: { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN } },
        biz.cashier.permissions,
      ),
    ).rejects.toThrow();
    expect((await reload(id)).status).toBe("quote");
    const [flow, cash, count] = [await cashFlow(), await drawer(), (await sales()).length];
    await cancel(id, "refund");
    expect(await cashFlow()).toBe(flow - 4000);
    expect(await drawer()).toBe(cash - 4000);
    expect(await liability()).toBe(0);
    expect((await sales()).length).toBe(count);
    expect((await reload(id)).depositOutcome).toBe("refunded");
    const rows = (await getJournalTresorerie(db(), range)).filter((r) => r.libelle === t("garage.journal.refund", { customer: "Koffi" }) && r.compte === "571");
    expect([rows.length, rows[0]!.debit, rows[0]!.credit]).toEqual([1, 0, 4000]);
    expect(await gap()).toBeCloseTo(0, 6);
    await expect(cancel(id, "refund")).rejects.toThrow(t("garage.errors.orderClosed"));
  });

  it("le conserver en fait une recette sans TVA, sans mouvement d'argent ni de stock", async () => {
    const id = await open();
    const [flow, cash, parts] = [await cashFlow(), await drawer(), await stock(filterId)];
    await cancel(id, "keep");
    const order = await reload(id);
    expect([order.status, order.depositOutcome]).toEqual(["cancelled", "kept"]);
    const sale = (await db().select().from(schema.sales).where(eq(schema.sales.id, order.saleId!)).get())!;
    expect([sale.total, sale.taxTotal, sale.customerId]).toEqual([4000, 0, null]);
    expect(await cashFlow()).toBe(flow);
    expect(await drawer()).toBe(cash);
    expect(await stock(filterId)).toBe(parts);
    expect(await liability()).toBe(0);
    expect(await gap()).toBeCloseTo(0, 6);
  });

  it("le dossier comptable a sa feuille d'acomptes", async () => {
    const data = await buildAccountantExport(db(), range);
    const sheet = data.sheets.find((s) => s.name === t("garage.export.sheet"))!;
    const operations = sheet.rows.map((r) => r[t("accountantExport.columns.status")]);
    for (const key of ["received", "refunded", "applied", "kept"]) expect(operations).toContain(t(`garage.export.${key}`));
  });
});

describe("garage — remise et pièces en réserve", () => {
  const at = async (variantId: number, locationId: number) =>
    (await getStockLevels(db())).filter((l) => l.variantId === variantId && l.locationId === locationId).reduce((s, l) => s + l.quantity, 0);
  const newPart = async (name: string) => {
    const { defaultVariant } = await createProduct(db(), { name, unit: "unite", purchasePrice: 500, salePrice: 1000, createdBy: biz.admin.id }, admin());
    const supplierId = (await createSupplier(db(), { name: `F ${name}`, createdBy: biz.admin.id }, admin())).id;
    await createPurchase(
      db(),
      { userId: biz.admin.id, supplierId, storeId: biz.storeId, paymentMethod: "card", items: [{ variantId: defaultVariant.id, quantity: 8, unitCost: 500 }] },
      admin(),
    );
    return defaultVariant.id;
  };

  it("sort la pièce d'où l'ordre le dit, et le remboursement la rend au même endroit", async () => {
    const pad = await newPart("Plaquettes");
    await transferStock(db(), { variantId: pad, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 3, userId: biz.admin.id }, admin());
    const created = await quote({
      lines: [
        { kind: "part", variantId: pad, quantity: 1, unitPrice: 1000 },
        { kind: "part", variantId: pad, quantity: 2, unitPrice: 1000, fromReserve: true },
      ],
    });
    expect(created.lines.map((l) => l.fromReserve)).toEqual([false, true]);
    await accept(created.id);
    const sale = await invoice(created.id);
    expect([await at(pad, biz.locations.surface), await at(pad, biz.locations.reserve)]).toEqual([2, 3]);
    const items = await listSaleItems(db(), sale.id);
    await createRefund(
      db(),
      { saleId: sale.id, userId: biz.admin.id, method: "cash", reason: "erreur", items: items.map((i) => ({ saleItemId: i.id, quantity: i.quantity, restock: true })) },
      admin(),
    );
    expect([await at(pad, biz.locations.surface), await at(pad, biz.locations.reserve)]).toEqual([3, 5]);
  });

  it("réserve insuffisante : rien n'est facturé ; une vente qui ignore la provenance est refusée", async () => {
    const belt = await newPart("Courroie");
    await transferStock(db(), { variantId: belt, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 4, userId: biz.admin.id }, admin());
    const short = await quote({ lines: [{ kind: "part", variantId: belt, quantity: 5, unitPrice: 1000, fromReserve: true }] });
    await accept(short.id);
    await expect(invoice(short.id)).rejects.toThrow();
    expect((await reload(short.id)).status).toBe("accepted");
    const forged = await quote({ lines: [{ kind: "part", variantId: belt, quantity: 1, unitPrice: 1000, fromReserve: true }] });
    await accept(forged.id);
    await expect(
      createSale(
        db(),
        {
          userId: biz.admin.id,
          customerId: car.customerId,
          saleMode: "form",
          items: [{ variantId: belt, quantity: 1, unitPrice: 1000 }],
          paymentMethod: "cash",
          surfaceLocationId: biz.locations.surface,
          storeId: biz.storeId,
          extensions: { garage: { orderId: forged.id, outcome: "invoiced" } },
        },
        admin(),
      ),
    ).rejects.toThrow(t("garage.errors.saleMismatch"));
    expect([await at(belt, biz.locations.surface), await at(belt, biz.locations.reserve)]).toEqual([4, 4]);
  });

  it("remise sur la facture : jamais sous l'acompte, responsable pour un caissier, recette et caisse nettes", async () => {
    const created = await quote({ lines: [{ kind: "labor", label: "Diagnostic", quantity: 1, unitPrice: 20000 }] });
    await accept(created.id);
    await deposit(created.id, 8000);
    const bill = (discount: number, user = biz.admin, approval?: { approverId: number; pin: string }) =>
      invoiceRepairOrder(db(), { orderId: created.id, paymentMethod: "cash", userId: user.id, discount, approval }, user.permissions);
    await expect(bill(12001)).rejects.toThrow(t("garage.errors.discountBelowDeposit"));
    await expect(bill(-1)).rejects.toThrow(t("garage.errors.discountInvalid"));
    await expect(bill(2000, biz.cashier)).rejects.toThrow(ApprovalRequiredError);
    const flow = await cashFlow();
    const sale = await bill(2000, biz.cashier, { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN });
    expect([sale.total, sale.discount, sale.paymentStatus]).toEqual([18000, 2000, "paid"]);
    expect(await cashFlow()).toBe(flow + 10000);
    expect((await getRepairInvoice(db(), created.id))!.amountPaid).toBe(18000);
    expect(await gap()).toBeCloseTo(0, 6);
  });
});

describe("garage — boutiques et appareil relié", () => {
  it("la liste se limite à la boutique", async () => {
    expect((await listRepairOrders(db(), biz.storeId + 99)).closed).toEqual([]);
    expect((await listRepairOrders(db(), biz.storeId)).closed.length).toBeGreaterThan(3);
  });

  it("aucune écriture sur un appareil relié ; l'instantané porte les trois tables", async () => {
    const created = await quote();
    setRelayDevice(true);
    try {
      await expect(saveVehicle(db(), { customerName: "A", plate: "Z1", model: "M", userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
      await expect(quote()).rejects.toThrow(MasterOnlyError);
      await expect(accept(created.id)).rejects.toThrow(MasterOnlyError);
      await expect(deposit(created.id, 1)).rejects.toThrow(MasterOnlyError);
      await expect(invoice(created.id)).rejects.toThrow(MasterOnlyError);
      await expect(cancelRepairOrder(db(), { orderId: created.id, reason: "Test", userId: biz.admin.id }, admin())).rejects.toThrow(MasterOnlyError);
    } finally {
      setRelayDevice(false);
    }
    const snapshot = await buildCatalogSnapshot(db());
    expect(snapshot.garageVehicles).toHaveLength(1);
    expect(snapshot.garageOrders!.length).toBeGreaterThan(5);
    expect(snapshot.garageOrderLines!.length).toBeGreaterThan(5);
  });
});

// Un article neuf, avec `quantity` pièces en surface de vente.
async function stocked(name: string, quantity: number) {
  const { defaultVariant } = await createProduct(db(), { name, unit: "unite", purchasePrice: 500, salePrice: 1000, createdBy: biz.admin.id }, admin());
  const variantId = defaultVariant.id;
  const supplierId = (await createSupplier(db(), { name: `F ${name}`, createdBy: biz.admin.id }, admin())).id;
  await createPurchase(
    db(),
    { userId: biz.admin.id, supplierId, storeId: biz.storeId, paymentMethod: "card", items: [{ variantId, quantity, unitCost: 500 }] },
    admin(),
  );
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity, userId: biz.admin.id }, admin());
  return variantId;
}
const part = (variantId: number, quantity: number): RepairLineInput => ({ kind: "part", variantId, quantity, unitPrice: 1000 });
const labor = (unitPrice: number, label = "Pose"): RepairLineInput => ({ kind: "labor", label, quantity: 1, unitPrice });
const start = (orderId: number) => setGarageStatus(db(), { orderId, status: "in_progress", userId: biz.admin.id }, admin());
const audit = async (action: string) => db().select().from(schema.auditLog).where(eq(schema.auditLog.action, action));
const counterSale = (variantId: number, quantity: number) =>
  createSale(
    db(),
    { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity, unitPrice: 1000 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId },
    admin(),
  );

describe("garage — contrôles d'argent une fois les travaux commencés", () => {
  const edit = (orderId: number, next: RepairLineInput[], user = biz.cashier, reason?: string) =>
    saveRepairOrder(db(), { orderId, description: "Freins", lines: next, reason, userId: user.id }, user.permissions);

  it("avant le début, les lignes se corrigent librement ; après, retirer ou baisser demande un responsable et un motif", async () => {
    const pad = await stocked("Disques", 5);
    const created = await quote({ lines: [part(pad, 2), labor(7000)] });
    await accept(created.id);
    await edit(created.id, [part(pad, 2), labor(6000)]);
    await start(created.id);
    // Baisser la main-d'œuvre, retirer une pièce, en mettre moins : tous refusés au caissier.
    await expect(edit(created.id, [part(pad, 2), labor(1000)])).rejects.toThrow(t("garage.errors.reduceNeedsManager"));
    await expect(edit(created.id, [labor(6000)], biz.cashier, "x")).rejects.toThrow(t("garage.errors.reduceNeedsManager"));
    await expect(edit(created.id, [part(pad, 1), labor(9000)])).rejects.toThrow(t("garage.errors.reduceNeedsManager"));
    // Revenir en arrière ne déverrouille rien.
    await accept(created.id);
    await expect(edit(created.id, [part(pad, 2), labor(1000)])).rejects.toThrow(t("garage.errors.reduceNeedsManager"));
    // Ajouter du travail reste libre.
    await edit(created.id, [part(pad, 2), labor(6000), labor(500, "Purge")]);
    await expect(edit(created.id, [part(pad, 2), labor(5000)], biz.admin)).rejects.toThrow(t("garage.errors.reasonRequired"));
    expect((await reload(created.id)).total).toBe(8500);
    await edit(created.id, [part(pad, 2), labor(5000)], biz.admin, "Geste commercial");
    const rows = await audit("reduce_repair_order");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.metadata!)).toMatchObject({ totalBefore: 8500, totalAfter: 7000, reason: "Geste commercial" });
    await cancelRepairOrder(db(), { orderId: created.id, reason: "Fin du test", usedParts: [{ lineId: (await reload(created.id)).lines[0]!.id, quantity: 0 }], userId: biz.admin.id }, admin());
  });

  it("annuler exige un motif, un responsable après le début, et les pièces posées sortent en perte", async () => {
    const pad = await stocked("Bougies", 6);
    const created = await quote({ lines: [part(pad, 4), labor(3000)] });
    await accept(created.id);
    await start(created.id);
    await deposit(created.id, 2000);
    const lineId = (await reload(created.id)).lines[0]!.id;
    const cancel = (over: Partial<Parameters<typeof cancelRepairOrder>[1]>, user = biz.admin) =>
      cancelRepairOrder(db(), { orderId: created.id, reason: "Client parti", deposit: "keep", userId: user.id, ...over }, user.permissions);
    await expect(cancel({ reason: "  " })).rejects.toThrow(t("garage.errors.reasonRequired"));
    await expect(cancel({ usedParts: [{ lineId, quantity: 3 }] }, biz.cashier)).rejects.toThrow(t("garage.errors.cancelNeedsManager"));
    await expect(cancel({})).rejects.toThrow(t("garage.errors.usedPartsRequired"));
    await expect(cancel({ usedParts: [{ lineId, quantity: 5 }] })).rejects.toThrow(t("garage.errors.usedPartsInvalid"));
    expect((await reload(created.id)).status).toBe("in_progress");
    expect(await stock(pad)).toBe(6);
    await cancel({ usedParts: [{ lineId, quantity: 3 }] });
    expect(await stock(pad)).toBe(3);
    const losses = await db().select().from(schema.stockMovements).where(eq(schema.stockMovements.referenceType, GARAGE_LOSS_REASON));
    expect(losses.map((m) => [m.movementType, m.quantityDelta, m.note])).toEqual([["loss", -3, created.number]]);
    const order = await reload(created.id);
    expect([order.status, order.cancelReason, order.depositOutcome]).toEqual(["cancelled", "Client parti", "kept"]);
    expect(await gap()).toBeCloseTo(0, 6);
    expect((await getIncomeStatement(db(), range)).lossesTotal).toBeGreaterThanOrEqual(1500);
  });
});

describe("garage — pièces retenues", () => {
  it("un ordre accepté retient ses pièces ; un devis non", async () => {
    const pad = await stocked("Amortisseur", 3);
    const created = await quote({ lines: [part(pad, 2)] });
    await counterSale(pad, 1);
    await accept(created.id);
    expect((await getReservedPartQuantities(db(), biz.storeId, false)).get(pad)).toBe(2);
    await expect(counterSale(pad, 1)).rejects.toThrow(t("garage.errors.partsReserved", { name: "Amortisseur", quantity: 2, orders: created.number }));
    expect(await stock(pad)).toBe(2);
    // L'ordre, lui, se facture avec ses pièces ; la retenue tombe.
    await invoice(created.id);
    expect((await getReservedPartQuantities(db(), biz.storeId, false)).has(pad)).toBe(false);
  });

  it("deux ordres sur la même pièce ne se bloquent pas : le premier commencé passe", async () => {
    const pad = await stocked("Embrayage", 1);
    const second = await quote({ lines: [part(pad, 1)] });
    const first = await quote({ lines: [part(pad, 1)] });
    await accept(second.id);
    await accept(first.id);
    await start(first.id);
    await expect(invoice(second.id)).rejects.toThrow(first.number);
    await invoice(first.id);
    expect(await stock(pad)).toBe(0);
    await cancelRepairOrder(db(), { orderId: second.id, reason: "Plus de pièce", userId: biz.admin.id }, admin());
  });
});

describe("garage — mécanicien et commission", () => {
  it("la commission porte sur la main-d'œuvre payée, reprise au remboursement", async () => {
    const mechanic = await saveSalonStaff(db(), { storeId: biz.storeId, name: "Yao", commissionKind: "percent", commissionValue: 10, userId: biz.admin.id }, admin());
    const pad = await stocked("Radiateur", 2);
    const created = await quote({ lines: [part(pad, 1), labor(10000)], mechanicId: mechanic.id });
    expect(created.mechanicId).toBe(mechanic.id);
    await accept(created.id);
    const sale = await invoiceRepairOrder(db(), { orderId: created.id, paymentMethod: "cash", discount: 1100, userId: biz.admin.id }, admin());
    const statement = () => getCommissionStatement(db(), { staffId: mechanic.id, from: day, to: day }, admin());
    // Remise de 10 % répartie : la main-d'œuvre a rapporté 9 000, la commission est de 900.
    expect((await statement()).lines.map((l) => [l.baseAmount, l.commission])).toEqual([[9000, 900]]);
    expect(await gap()).toBeCloseTo(0, 6);
    const items = await listSaleItems(db(), sale.id);
    await createRefund(
      db(),
      { saleId: sale.id, userId: biz.admin.id, method: "cash", reason: "erreur", items: items.map((i) => ({ saleItemId: i.id, quantity: i.quantity, restock: false })) },
      admin(),
    );
    expect((await statement()).earned).toBe(0);
  });

  it("un mécanicien inconnu ou désactivé est refusé", async () => {
    await expect(quote({ mechanicId: 9999 })).rejects.toThrow(t("salon.errors.staffNotFound"));
    const gone = await saveSalonStaff(db(), { storeId: biz.storeId, name: "Parti", commissionKind: "percent", commissionValue: 10, isActive: false, userId: biz.admin.id }, admin());
    await expect(quote({ mechanicId: gone.id })).rejects.toThrow(t("salon.errors.staffNotFound"));
  });
});

describe("garage — garantie et entretien", () => {
  const inDays = (n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

  it("ajoute des mois sans déborder sur le mois suivant", () => {
    expect([addMonths("2026-01-31", 1), addMonths("2026-11-15", 3), addMonths("2028-02-29", 12)]).toEqual(["2026-02-28", "2027-02-15", "2029-02-28"]);
  });

  it("la garantie est fixée à la facture, figure sur le ticket et s'arrête au kilométrage", async () => {
    const created = await quote({ lines: [labor(5000, "Alternateur")], mileage: 100000 });
    await accept(created.id);
    const bill = (warrantyMonths: number, warrantyKm?: number) =>
      invoiceRepairOrder(db(), { orderId: created.id, paymentMethod: "cash", userId: biz.admin.id, warrantyMonths, warrantyKm }, admin());
    await expect(bill(-1)).rejects.toThrow(t("garage.errors.warrantyInvalid"));
    const sale = await bill(3, 5000);
    const order = await reload(created.id);
    expect([order.warrantyUntil, order.warrantyKm]).toEqual([addMonths(day, 3), 5000]);
    const note = (await getReceiptExtras(db(), sale.id)).notes.join(" ");
    expect(note).toContain("105000");
    expect(note).toContain(order.number);
    const active = async (on: string, km?: number) => (await getActiveWarranties(db(), car.id, on, km)).map((o) => o.id);
    expect(await active(day, 104000)).toContain(created.id);
    expect(await active(day, 106000)).not.toContain(created.id);
    expect(await active(inDays(200))).not.toContain(created.id);
  });

  it("le rappel d'entretien apparaît à l'approche de la date, sans rien envoyer", async () => {
    const created = await quote({ lines: [labor(5000, "Révision")] });
    await accept(created.id);
    await invoiceRepairOrder(db(), { orderId: created.id, paymentMethod: "cash", userId: biz.admin.id, nextServiceDate: inDays(90), nextServiceNote: "Vidange" }, admin());
    const due = async (on = day) => (await listServiceReminders(db(), on)).map((v) => [v.id, v.nextServiceNote, v.remindedAt != null]);
    expect(await due()).toEqual([]);
    expect(await due(inDays(80))).toEqual([[car.id, "Vidange", false]]);
    await markServiceReminded(db(), car.id, admin());
    expect(await due(inDays(95))).toEqual([[car.id, "Vidange", true]]);
    // Une nouvelle date efface le message déjà préparé ; « Fait » retire le rappel.
    const set = (date: string | null) => setServiceReminder(db(), { vehicleId: car.id, date, note: "Courroie", userId: biz.admin.id }, admin());
    await set(inDays(5));
    expect(await due()).toEqual([[car.id, "Courroie", false]]);
    await expect(set("12/01/2027")).rejects.toThrow(t("garage.errors.serviceDateInvalid"));
    await set(null);
    expect(await due(inDays(365))).toEqual([]);
    expect(await audit("set_service_reminder")).toHaveLength(2);
  });
});

import { MIGRATIONS, schema } from "@gestion-boutique/database";
import { sql } from "drizzle-orm";
import { t } from "@gestion-boutique/i18n";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { getStockLosses } from "../../services/LossesService";
import { deleteExpense } from "../../services/ExpensesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { getCashFlow } from "../../services/ReportsService";
import { getPrepaidAmountForSale } from "../../services/saleExtensions";
import { listSaleItems } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getStockLevels, transferStock } from "../../services/StockService";
import { createSupplier } from "../../services/SuppliersService";
import { getJournalTresorerie } from "../../services/SyscohadaService";
import "./CoutureExtensions";
import {
  addCoutureDeposit,
  cancelCoutureOrder,
  coutureBalance,
  deliverCoutureOrder,
  dueState,
  getCoutureInvoice,
  daysSinceReady,
  fittingState,
  getCoutureOrder,
  listCoutureDeposits,
  listCoutureOrders,
  listMeasurements,
  markCoutureReminded,
  saveCoutureOrder,
  saveMeasurements,
  setGarmentStage,
  type CoutureItemInput,
  type GarmentStage,
} from "./CoutureService";
import { cancelTailorPayout, listTailorStatements, payTailor, saveTailor } from "./CoutureWages";

let device: TestDevice;
let biz: SeededBusiness;
let clothId: number;
let tailorId: number;
let customerId: number;
let sheetId: number;

const day = todayISO();
const range = { from: "2000-01-01", to: day };
const db = () => device.db!;
const admin = () => biz.admin.permissions;

const stock = async () =>
  (await getStockLevels(db())).filter((l) => l.variantId === clothId && l.locationId === biz.locations.surface).reduce((s, l) => s + l.quantity, 0);
const cashFlow = async () => (await getCashFlow(db(), range)).byMonth.reduce((sum, m) => sum + m.net, 0);
const drawer = async () => getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).get())!);
const balance = () => getBalanceSheet(db(), day);
const liabilities = async () => (await balance()).moduleLiabilities.filter((l) => l.id.startsWith("couture")).reduce((s, l) => s + l.amount, 0);
const net = async () => (await getIncomeStatement(db(), range)).netIncome;
const reload = async (id: number) => (await getCoutureOrder(db(), id))!;
const due = async () => (await listTailorStatements(db(), biz.storeId, admin()))[0]!.due;

// Boubou 25 000 (paie 4 000) + 3 m de tissu de l'atelier à 2 000 : total 31 000.
const items = (): CoutureItemInput[] => [
  { kind: "garment", label: "Boubou", quantity: 1, unitPrice: 25000, tailorId, pieceRate: 4000, measurementId: sheetId },
  { kind: "fabric", variantId: clothId, quantity: 3, unitPrice: 2000 },
];
const order = (over: Partial<Parameters<typeof saveCoutureOrder>[1]> = {}) =>
  saveCoutureOrder(db(), { storeId: biz.storeId, customerId, promisedDate: day, items: items(), userId: biz.admin.id, ...over }, admin());
const stage = (itemId: number, value: GarmentStage) => setGarmentStage(db(), { itemId, stage: value, userId: biz.admin.id }, admin());
const deposit = (orderId: number, amount: number) => addCoutureDeposit(db(), { orderId, amount, method: "cash", userId: biz.admin.id }, admin());
const deliver = (orderId: number) => deliverCoutureOrder(db(), { orderId, paymentMethod: "cash", userId: biz.admin.id }, admin());

beforeAll(async () => {
  device = await createDevice("couture");
  biz = await seedBusiness(db());
  await updateSettings(db(), { taxEnabled: true, defaultTaxRate: 18 }, admin());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 50000 }, admin());
  const supplierId = (await createSupplier(db(), { name: "Tissus", createdBy: biz.admin.id }, admin())).id;
  const { defaultVariant } = await createProduct(db(), { name: "Bazin", unit: "unite", purchasePrice: 1200, salePrice: 2000, createdBy: biz.admin.id }, admin());
  clothId = defaultVariant.id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, storeId: biz.storeId, paymentMethod: "cash", items: [{ variantId: clothId, quantity: 20, unitCost: 1200 }] }, admin());
  await transferStock(db(), { variantId: clothId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, admin());
  tailorId = (await saveTailor(db(), { storeId: biz.storeId, name: "Moussa", userId: biz.admin.id }, admin())).id;
  customerId = (await db().insert(schema.customers).values({ fullName: "Awa", phone: "0701" }).returning().get()).id;
  sheetId = (await saveMeasurements(db(), { customerId, values: [{ name: "Poitrine", value: "96" }, { name: "Vide", value: " " }], userId: biz.admin.id }, admin())).id;
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("couture — mesures", () => {
  it("une fiche par personne, remplacée sans toucher aux commandes déjà prises", async () => {
    const first = await order();
    expect(first.items[0]!.measurements).toBe("Poitrine 96");
    const updated = await saveMeasurements(db(), { customerId, values: [{ name: "Poitrine", value: "99" }], userId: biz.admin.id }, admin());
    expect(updated.id).toBe(sheetId);
    expect((await reload(first.id)).items[0]!.measurements).toBe("Poitrine 96");
    await expect(saveMeasurements(db(), { customerId, values: [], userId: biz.admin.id }, admin())).rejects.toThrow(t("couture.errors.measuresRequired"));
    await cancelCoutureOrder(db(), { orderId: first.id, userId: biz.admin.id }, admin());
  });
});

describe("couture — commande, acompte, paie, livraison", () => {
  let id: number;
  let garmentId: number;
  let startNet: number;

  it("la commande ne touche ni au stock ni à la caisse", async () => {
    startNet = await net();
    const flow = await cashFlow();
    const created = await order();
    id = created.id;
    garmentId = created.items[0]!.id;
    expect(created.number).toMatch(/^CT-\d{4}-000002$/);
    expect(created.total).toBe(31000);
    expect(created.items[0]!.stage).toBe("to_cut");
    expect(await stock()).toBe(20);
    expect(await cashFlow()).toBe(flow);
  });

  it("l'acompte entre en caisse sans chiffre d'affaires, et reste dû au bilan", async () => {
    const before = await drawer();
    await deposit(id, 10000);
    expect(await drawer()).toBe(before + 10000);
    expect(await net()).toBe(startNet);
    expect(await liabilities()).toBe(10000);
    await expect(deposit(id, 30000)).rejects.toThrow(t("couture.errors.depositTooHigh"));
    await expect(order({ orderId: id, items: [{ kind: "garment", label: "Chemise", quantity: 1, unitPrice: 500 }] })).rejects.toThrow(t("couture.errors.totalBelowDeposit"));
  });

  it("pas de livraison tant qu'une pièce n'est pas prête", async () => {
    await expect(deliver(id)).rejects.toThrow(t("couture.errors.notReady"));
  });

  it("la paie est acquise une seule fois quand la pièce est prête, gardée en retouches, reprise sur une erreur", async () => {
    await stage(garmentId, "ready");
    expect(await due()).toBe(4000);
    expect(await net()).toBe(startNet - 4000);
    await stage(garmentId, "alterations");
    await stage(garmentId, "ready");
    expect(await due()).toBe(4000);
    await stage(garmentId, "sewing");
    expect(await due()).toBe(0);
    await stage(garmentId, "ready");
    expect(await due()).toBe(4000);
    expect(await liabilities()).toBe(14000);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
  });

  it("une paie acquise bloque le changement de tailleur, de tarif ou la suppression de la pièce", async () => {
    const current = await reload(id);
    const kept = current.items.map((i) => ({ id: i.id, kind: i.kind as "garment" | "fabric", variantId: i.variantId ?? undefined, label: i.label, quantity: i.quantity, unitPrice: i.unitPrice, tailorId: i.tailorId, pieceRate: i.pieceRate }));
    const message = t("couture.errors.wageEarned", { label: "Boubou" });
    await expect(order({ orderId: id, items: [{ ...kept[0]!, pieceRate: 9000 }, kept[1]!] })).rejects.toThrow(message);
    await expect(order({ orderId: id, items: [kept[1]!, { kind: "garment", label: "Autre", quantity: 1, unitPrice: 9000 }] })).rejects.toThrow(message);
    await order({ orderId: id, items: kept });
    expect((await reload(id)).items.map((i) => [i.id, i.stage, i.measurements])).toEqual([[garmentId, "ready", "Poitrine 99"], [current.items[1]!.id, null, null]]);
  });

  it("verse au tailleur : dépense, tiroir, plafond au dû, annulation avec motif", async () => {
    const pay = (amount: number) => payTailor(db(), { tailorId, amount, method: "cash", userId: biz.admin.id }, admin());
    await expect(pay(5000)).rejects.toThrow(t("couture.errors.payTooMuch", { due: 4000 }));
    const before = { drawer: await drawer(), net: await net() };
    const payout = await pay(4000);
    expect(await drawer()).toBe(before.drawer - 4000);
    // La charge était déjà comptée quand la paie a été gagnée.
    expect(await net()).toBe(before.net);
    expect(await due()).toBe(0);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
    await expect(deleteExpense(db(), payout.expenseId, admin(), biz.admin.id)).rejects.toThrow(t("couture.errors.expenseLocked"));
    await cancelTailorPayout(db(), { payoutId: payout.id, reason: "erreur", userId: biz.admin.id }, admin());
    expect(await due()).toBe(4000);
    expect(await drawer()).toBe(before.drawer);
  });

  it("la livraison vend une fois : tissu sorti du stock, acompte déduit, commande close", async () => {
    const before = await drawer();
    const sale = await deliver(id);
    expect(sale.total).toBe(31000);
    expect(await stock()).toBe(17);
    expect(await drawer()).toBe(before + 21000);
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(10000);
    expect((await getCoutureInvoice(db(), id))!.amountPaid).toBe(31000);
    expect(await listSaleItems(db(), sale.id)).toHaveLength(2);
    expect((await reload(id)).status).toBe("delivered");
    expect(await liabilities()).toBe(4000);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
    await expect(deliver(id)).rejects.toThrow(t("couture.errors.orderClosed"));
    await expect(stage(garmentId, "sewing")).rejects.toThrow(t("couture.errors.orderClosed"));
    expect((await getJournalTresorerie(db(), range)).some((e) => e.piece.startsWith("CT-"))).toBe(true);
    expect((await listCoutureOrders(db(), biz.storeId)).open).toHaveLength(0);
  });
});

describe("couture — annulation et garde-fous", () => {
  it("annuler avec acompte exige un choix : rendu (argent sorti) ou conservé (vendu sans TVA)", async () => {
    const a = await order();
    await deposit(a.id, 5000);
    const cancel = (orderId: number, choice?: "refund" | "keep") => cancelCoutureOrder(db(), { orderId, deposit: choice, userId: biz.admin.id }, admin());
    await expect(cancel(a.id)).rejects.toThrow(t("couture.errors.depositChoiceRequired"));
    const before = await drawer();
    await cancel(a.id, "refund");
    expect(await drawer()).toBe(before - 5000);

    const b = await order();
    await deposit(b.id, 7000);
    const drawerBefore = await drawer();
    await cancel(b.id, "keep");
    expect(await drawer()).toBe(drawerBefore);
    expect((await reload(b.id)).depositOutcome).toBe("kept");
    expect(await stock()).toBe(17);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
  });

  it("un appareil relié n'écrit rien", async () => {
    setRelayDevice(true);
    await expect(order()).rejects.toThrow(MasterOnlyError);
    setRelayDevice(false);
  });

  it("signale le retard et l'échéance proche, jamais une commande prête", () => {
    expect(dueState("2026-01-09", false, "2026-01-10")).toBe("late");
    expect(dueState("2026-01-13", false, "2026-01-10")).toBe("soon");
    expect(dueState("2026-01-14", false, "2026-01-10")).toBeNull();
    expect(dueState("2026-01-09", true, "2026-01-10")).toBeNull();
  });
});

describe("couture — essayage, mesures à la commande, commandes non retirées", () => {
  const person = (over: Partial<CoutureItemInput> = {}): CoutureItemInput => ({ kind: "garment", label: "Robe", quantity: 1, unitPrice: 10000, person: "Fatou", ...over });

  it("enregistre les mesures saisies à la commande pour un nouveau client", async () => {
    const created = await order({ customerId: undefined, customerName: "Binta", items: [person({ newMeasures: [{ name: "Taille", value: "70" }, { name: "Vide", value: "" }] })] });
    expect(created.items[0]!.measurements).toBe("Taille 70");
    const sheets = await listMeasurements(db(), created.customerId);
    expect(sheets.map((s) => [s.person, s.values])).toEqual([["Fatou", [{ name: "Taille", value: "70" }]]]);
  });

  it("ne garde aucune mesure si la commande est refusée", async () => {
    const before = (await listMeasurements(db())).length;
    await expect(order({ items: [person({ person: "Koffi", newMeasures: [{ name: "Taille", value: "80" }] }), person({ label: " " })] })).rejects.toThrow();
    expect((await listMeasurements(db())).length).toBe(before);
  });

  it("refuse un essayage après la date promise et signale celui du jour tant qu'une pièce attend", async () => {
    await expect(order({ fittingDate: "2999-01-01" })).rejects.toThrow(t("couture.errors.fittingDateInvalid"));
    const created = await order({ fittingDate: day, items: [person()] });
    expect(fittingState(created.fittingDate, created.items, day)).toBe("today");
    expect(fittingState(created.fittingDate, created.items, "2999-01-01")).toBe("passed");
    expect(fittingState(created.fittingDate, [{ kind: "garment", stage: "ready" }], day)).toBeNull();
    expect(fittingState("2999-01-01", created.items, day)).toBeNull();
  });

  it("date « prête depuis », effacée avec la relance quand une pièce recule", async () => {
    const created = await order({ items: [person()] });
    const remind = () => markCoutureReminded(db(), { orderId: created.id, userId: biz.admin.id }, admin());
    await expect(remind()).rejects.toThrow(t("couture.errors.notReady"));
    await stage(created.items[0]!.id, "ready");
    await remind();
    const ready = await reload(created.id);
    expect(daysSinceReady(ready.readyAt, day)).toBe(0);
    expect(daysSinceReady("2000-01-01 12:00:00", "2000-01-09")).toBe(8);
    expect(ready.remindedAt).not.toBeNull();

    // Ajouter un vêtement : la commande n'est plus prête.
    await saveCoutureOrder(db(), { orderId: created.id, promisedDate: day, items: [{ ...person(), id: created.items[0]!.id }, person({ label: "Pagne" })], userId: biz.admin.id }, admin());
    const reopened = await reload(created.id);
    expect([reopened.readyAt, reopened.remindedAt]).toEqual([null, null]);
  });

  it("liste les acomptes d'une commande pour le reçu", async () => {
    const created = await order({ items: [person()] });
    await deposit(created.id, 2000);
    await deposit(created.id, 1000);
    expect((await listCoutureDeposits(db(), created.id)).map((d) => d.amount)).toEqual([2000, 1000]);
  });
});


// Commande de deux boubous (25 000 pièce, paie 4 000) et 6 m de tissu à 2 000 : 62 000, acompte 31 000.
const two = async () => {
  const created = await order({
    items: [
      { kind: "garment", label: "Boubou A", quantity: 1, unitPrice: 25000, tailorId, pieceRate: 4000 },
      { kind: "garment", label: "Boubou B", quantity: 1, unitPrice: 25000, tailorId, pieceRate: 4000 },
      { kind: "fabric", variantId: clothId, quantity: 6, unitPrice: 2000 },
    ],
  });
  return { id: created.id, a: created.items[0]!.id, b: created.items[1]!.id, cloth: created.items[2]!.id };
};
const deliverPart = (orderId: number, lines: [number, number][]) =>
  deliverCoutureOrder(db(), { orderId, lines: lines.map(([itemId, quantity]) => ({ itemId, quantity })), paymentMethod: "cash", userId: biz.admin.id }, admin());

describe("couture — livraison partielle", () => {
  it("vend ce qui part, sort son tissu seulement et impute l'acompte au prorata", async () => {
    const o = await two();
    await deposit(o.id, 31000);
    const before = { drawer: await drawer(), stock: await stock(), due: await liabilities() };
    await stage(o.a, "ready");

    await expect(deliverPart(o.id, [[o.b, 1]])).rejects.toThrow(t("couture.errors.notReady"));
    const first = await deliverPart(o.id, [[o.a, 1], [o.cloth, 3]]);
    // La moitié de la valeur part : la moitié de l'acompte est imputée.
    expect(first.total).toBe(31000);
    expect(await getPrepaidAmountForSale(db(), first.id)).toBe(15500);
    expect(await drawer()).toBe(before.drawer + 15500);
    expect(await stock()).toBe(before.stock - 3);
    let current = await reload(o.id);
    expect(current.status).toBe("open");
    expect(coutureBalance(current)).toBe(15500);
    expect((await getCoutureInvoice(db(), o.id))!.lines.map((l) => [l.label, l.quantity])).toEqual([["Boubou A", 1], ["Bazin", 3]]);
    // La paie de la première pièce s'ajoute à la dette ; l'acompte imputé n'y est plus.
    expect(await liabilities()).toBe(before.due - 15500 + 4000);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);

    // Ce qui est parti ne se modifie plus.
    await expect(stage(o.a, "sewing")).rejects.toThrow(t("couture.errors.alreadyDelivered", { label: "Boubou A" }));
    await expect(deliverPart(o.id, [[o.a, 1]])).rejects.toThrow(t("couture.errors.quantityTooHigh"));
    await expect(order({ orderId: o.id, items: [{ id: o.b, kind: "garment", label: "Boubou B", quantity: 1, unitPrice: 25000 }] })).rejects.toThrow(
      t("couture.errors.alreadyDelivered", { label: "Boubou A" }),
    );
    await expect(deposit(o.id, 16000)).rejects.toThrow(t("couture.errors.depositTooHigh"));

    await stage(o.b, "ready");
    await expect(deliverPart(o.id, [[o.b, 1], [o.cloth, 1]])).rejects.toThrow(t("couture.errors.fabricLeft"));
    const drawerBefore = await drawer();
    const last = await deliver(o.id);
    expect(await drawer()).toBe(drawerBefore + 15500);
    expect(await getPrepaidAmountForSale(db(), last.id)).toBe(15500);
    expect(await getPrepaidAmountForSale(db(), first.id)).toBe(15500);
    expect(await stock()).toBe(before.stock - 6);
    current = await reload(o.id);
    expect([current.status, current.depositApplied, current.saleId]).toEqual(["delivered", 31000, last.id]);
    expect(await liabilities()).toBe(before.due - 31000 + 8000);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
  });

  it("annuler après une livraison ne rend que l'acompte non imputé", async () => {
    const o = await two();
    await deposit(o.id, 20000);
    await stage(o.a, "ready");
    await deliverPart(o.id, [[o.a, 1]]);
    const applied = (await reload(o.id)).depositApplied;
    const before = await drawer();
    // La coupe a commencé et le tissu est encore sur la commande : il faut le déclarer, ici aucun.
    await cancelCoutureOrder(db(), { orderId: o.id, deposit: "refund", cutFabric: [], userId: biz.admin.id }, admin());
    expect(await drawer()).toBe(before - (20000 - applied));
    expect(applied).toBeGreaterThan(0);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
  });
});

describe("couture — reprise des commandes livrées avant les livraisons partielles", () => {
  it("la migration leur crée leur livraison : acompte, ticket et lignes retrouvés", async () => {
    const o = await two();
    await deposit(o.id, 3000);
    await stage(o.a, "ready");
    await stage(o.b, "ready");
    const sale = await deliver(o.id);
    // État d'avant la migration 142 : rien que la commande livrée et sa vente.
    await db().run(sql`DELETE FROM couture_delivery_items`);
    await db().run(sql`DELETE FROM couture_deliveries`);
    await db().run(sql`UPDATE couture_orders SET deposit_applied = 0`);
    await db().run(sql`UPDATE couture_order_items SET delivered_quantity = 0`);
    const backfill = MIGRATIONS.find((m) => m.id === 142)!.statements.filter((s) => /^(INSERT|UPDATE couture_orders|UPDATE couture_order_items SET delivered)/.test(s));
    for (const statement of backfill) await db().run(sql.raw(statement));
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(3000);
    const invoice = (await getCoutureInvoice(db(), o.id))!;
    expect([invoice.lines.length, invoice.amountPaid]).toEqual([3, 62000]);
  });
});

describe("couture — avance au tailleur", () => {
  it("dépasse le dû, puis est retenue sur les pièces suivantes", async () => {
    const start = await due();
    const advance = (amount: number) => payTailor(db(), { tailorId, kind: "advance", amount, method: "cash", userId: biz.admin.id }, admin());
    const before = { drawer: await drawer(), net: await net(), liabilities: await liabilities() };
    const paid = await advance(start + 10000);
    expect(paid.kind).toBe("advance");
    expect(await drawer()).toBeCloseTo(before.drawer - start - 10000, 2);
    // Pas encore une charge : la charge vient quand la pièce est gagnée.
    expect(await net()).toBe(before.net);
    expect(await due()).toBe(-10000);
    expect((await balance()).moduleAssets.find((a) => a.id === "couture-advances")?.amount).toBe(10000);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);

    const o = await two();
    await stage(o.a, "ready");
    expect(await due()).toBe(-6000);
    await expect(payTailor(db(), { tailorId, amount: 1, method: "cash", userId: biz.admin.id }, admin())).rejects.toThrow(t("couture.errors.payTooMuch", { due: 0 }));
    await stage(o.b, "ready");
    await stage((await two()).a, "ready");
    expect(await due()).toBe(2000);
    expect((await balance()).moduleAssets.some((a) => a.id === "couture-advances")).toBe(false);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
  });
});

describe("couture — tissu coupé d'une commande annulée", () => {
  const cancel = (orderId: number, extra: Partial<Parameters<typeof cancelCoutureOrder>[1]> = {}, permissions = admin()) =>
    cancelCoutureOrder(db(), { orderId, userId: biz.admin.id, ...extra }, permissions);
  const losses = async () => (await getStockLosses(db(), range)).byReason.find((r) => r.reason === "couture_cut")?.amount ?? 0;

  it("sort du stock en perte, au coût des lots", async () => {
    const o = await two();
    await stage(o.a, "sewing");
    const before = { stock: await stock(), losses: await losses(), drawer: await drawer() };
    await expect(cancel(o.id)).rejects.toThrow(t("couture.errors.cutFabricRequired"));
    await expect(cancel(o.id, { cutFabric: [{ itemId: o.cloth, quantity: 7 }] })).rejects.toThrow(t("couture.errors.quantityTooHigh"));
    await expect(cancel(o.id, { cutFabric: [{ itemId: o.cloth, quantity: 4 }] }, { manage_sales: true })).rejects.toThrow();
    expect(await stock()).toBe(before.stock);
    await cancel(o.id, { cutFabric: [{ itemId: o.cloth, quantity: 4 }] });
    expect(await stock()).toBe(before.stock - 4);
    expect((await losses()) - before.losses).toBe(4 * 1200);
    expect(await drawer()).toBe(before.drawer);
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
  });

  it("aussi quand l'acompte est conservé, et le tissu ne se retire pas en douce après la coupe", async () => {
    const o = await two();
    await deposit(o.id, 5000);
    await stage(o.a, "sewing");
    await stage(o.a, "to_cut");
    const reduced: CoutureItemInput[] = [
      { id: o.a, kind: "garment", label: "Boubou A", quantity: 1, unitPrice: 25000, tailorId, pieceRate: 4000 },
      { id: o.b, kind: "garment", label: "Boubou B", quantity: 1, unitPrice: 25000, tailorId, pieceRate: 4000 },
    ];
    await expect(saveCoutureOrder(db(), { orderId: o.id, promisedDate: day, items: reduced, userId: biz.admin.id }, { manage_sales: true })).rejects.toThrow(
      t("couture.errors.fabricCut", { label: "Bazin" }),
    );
    const before = await stock();
    await cancel(o.id, { deposit: "keep", cutFabric: [{ itemId: o.cloth, quantity: 2 }] });
    expect(await stock()).toBe(before - 2);
    expect((await reload(o.id)).depositOutcome).toBe("kept");
    expect((await balance()).equityGap).toBeCloseTo(0, 0);
  });
});

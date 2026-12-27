import { schema } from "@gestion-boutique/database";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { closeSession, openSession } from "../../services/CashSessionService";
import { createCustomer } from "../../services/CustomersService";
import { createExpense } from "../../services/ExpensesService";
import { createProduct } from "../../services/ProductsService";
import { createPurchase } from "../../services/PurchasesService";
import { createSale } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { listUnsentAlerts } from "../../services/AlertService";
import { eventAlertFromAudit } from "../../services/AlertService";
import { createSupplier } from "../../services/SuppliersService";
import { transferStock } from "../../services/StockService";
import { todayISO } from "../../domain/expiry";
import "./GasSaleExtension";
import {
  addDays,
  collectLoanReminderAlerts,
  getAuditAgenda,
  getAuditPeriod,
  getAuditSettings,
  getGasKpis,
  listLoanReminders,
  markLoanReminderDone,
  setAuditSettings,
  signOffAudit, reopenGasDay,
  weekStart,
} from "./GasAuditService";
import { upsertGasProfile } from "./GasService";
import { submitGasCount } from "./GasParkService";
import { saveFixedCharge } from "./GasPayrollService";
import { recordVaultMovement } from "./GasTreasuryService";

let device: TestDevice;
let biz: SeededBusiness;
let productId: number;
let variantId: number;
let customerId: number;
let sessionId: number;

const db = () => device.db!;
const perms = () => biz.admin.permissions;
const today = () => todayISO(); // jour local, comme le service
const hours = (n: number) => new Date(Date.now() + n * 3600000);
const codes = (checks: { code: string }[]) => checks.map((c) => c.code);
const daily = (key = today()) => getAuditPeriod(db(), { storeId: biz.storeId, level: "daily", key }, perms());
const sell = (extra: Record<string, unknown> = {}, line: Record<string, unknown> = { mode: "exchange" }) =>
  createSale(
    db(),
    { userId: biz.admin.id, saleMode: "pos", items: [{ variantId, quantity: 2, unitPrice: 6500 }], paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, customerId, extensions: { gaz: { lines: [{ variantId, ...line }] } }, ...extra },
    perms(),
  );

beforeAll(async () => {
  device = await createDevice("gaz-audits");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "gaz" }, perms());
  const p = await createProduct(db(), { name: "Butane", purchasePrice: 5000, salePrice: 6500, createdBy: biz.admin.id }, perms());
  productId = p.product.id;
  variantId = p.defaultVariant.id;
  const supplierId = (await createSupplier(db(), { name: "F", createdBy: biz.admin.id }, perms())).id;
  await createPurchase(db(), { userId: biz.admin.id, supplierId, items: [{ variantId, quantity: 50, unitCost: 5000 }], paymentMethod: "card", storeId: biz.storeId }, perms());
  await transferStock(db(), { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 50, userId: biz.admin.id }, perms());
  customerId = (await createCustomer(db(), { fullName: "Awa", createdBy: biz.admin.id }, perms())).id;
  await upsertGasProfile(db(), { productId, brand: "Oryx", sizeKg: 12.5, depositAmount: 10000 }, perms());
  sessionId = (await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, perms())).id;
});

afterAll(releaseDevices);

describe("contrôle quotidien", () => {
  it("signale le comptage du soir manquant, en alerte aujourd'hui et en danger pour un jour passé", async () => {
    expect((await daily()).checks.find((c) => c.code === "countMissing")!.status).toBe("warning");
    expect((await daily(addDays(today(), -1))).checks.find((c) => c.code === "countMissing")!.status).toBe("danger");
  });

  it("relève un manque au comptage, l'écart de caisse, la caisse ouverte et la tournée ouverte", async () => {
    await sell(); // 2 pleines sorties, 2 vides attendues
    expect(codes((await daily()).checks)).toContain("cashOpen");
    // 2 vides attendues (échange), on en compte 0 : manque de 2 bouteilles
    await submitGasCount(db(), { storeId: biz.storeId, lines: [{ productId, full: 48, empty: 0, defective: 0 }], userId: biz.admin.id }, perms());
    await db().insert(schema.gasTours).values({ storeId: biz.storeId, driverId: biz.admin.id, status: "open", loaded: "[]", departPinAt: new Date().toISOString() }).run();
    await closeSession(db(), { sessionId, closingAmount: 1 }, perms());
    const checks = (await daily()).checks;
    expect(checks.find((c) => c.code === "countGap")).toMatchObject({ status: "danger", values: { count: 2, value: 20000 } });
    expect(checks.find((c) => c.code === "cashVariance")!.status).toBe("danger");
    expect(checks.find((c) => c.code === "toursOpen")).toMatchObject({ status: "warning", values: { count: 1 } });
    expect(codes(checks)).not.toContain("countMissing");
  });

  it("relève le manque d'une tournée clôturée le jour même", async () => {
    await db().insert(schema.gasTours).values({ storeId: biz.storeId, driverId: biz.admin.id, status: "closed", loaded: "[]", departPinAt: new Date().toISOString(), closedAt: new Date().toISOString(), gapFull: 1, gapEmpty: 0 }).run();
    expect((await daily()).checks.find((c) => c.code === "toursGap")).toMatchObject({ status: "danger", values: { count: 1 } });
  });

  it("un contrôle qui porte des écarts se valide avec une note, une seule fois", async () => {
    const input = { storeId: biz.storeId, level: "daily" as const, key: today(), userId: biz.admin.id };
    await expect(signOffAudit(db(), input, perms())).rejects.toThrow();
    const row = await signOffAudit(db(), { ...input, note: "perte acceptée" }, perms());
    expect(row.flags).toBeGreaterThan(0);
    await expect(signOffAudit(db(), { ...input, note: "encore" }, perms())).rejects.toThrow();
    expect((await daily()).signoff?.note).toBe("perte acceptée");
  });

  it("exige le droit d'approbation et refuse un jour à venir", async () => {
    const noRight = { ...perms(), approve_actions: false };
    await expect(getAuditPeriod(db(), { storeId: biz.storeId, level: "daily", key: today() }, noRight)).rejects.toThrow();
    await expect(signOffAudit(db(), { storeId: biz.storeId, level: "daily", key: addDays(today(), 1), note: "x", userId: biz.admin.id }, perms())).rejects.toThrow();
  });
});

describe("contrôle hebdomadaire", () => {
  const thisWeek = () => getAuditPeriod(db(), { storeId: biz.storeId, level: "weekly", key: weekStart(today()) }, perms());

  it("calcule le carburant par bouteille livrée et alerte au-dessus du seuil", async () => {
    // La journée a été validée plus haut : ses dépenses sont verrouillées jusqu'à sa réouverture.
    await reopenGasDay(db(), { storeId: biz.storeId, day: today(), reason: "ticket oublié", userId: biz.admin.id }, perms());
    await createExpense(db(), { category: "Carburant tricycle", amount: 3000, expenseDate: today(), paymentMethod: "cash", userId: biz.admin.id, storeId: biz.storeId }, perms());
    expect(codes((await thisWeek()).checks)).toContain("fuelNoDelivery");
    await db().insert(schema.gasDeliveries).values({ storeId: biz.storeId, customerId, status: "delivered", mode: "exchange", items: JSON.stringify([{ productId, variantId, quantity: 10 }]), deliveredAt: `${addDays(weekStart(today()), 6)}T12:00:00.000Z` }).run(); // dernier jour de la semaine
    expect((await thisWeek()).checks.find((c) => c.code === "fuelHigh")).toMatchObject({ status: "danger", values: { ratio: 300, max: 150, bottles: 10 } });
    await setAuditSettings(db(), { fuelMaxPerBottle: 400 }, perms());
    expect(codes((await thisWeek()).checks)).toContain("fuelOk");
    await setAuditSettings(db(), { fuelMaxPerBottle: 150 }, perms());
    await signOffAudit(db(), { storeId: biz.storeId, level: "daily", key: today(), note: "ticket saisi", userId: biz.admin.id }, perms());
  });

  it("signale l'absence de versement au coffre quand il y a eu des ventes", async () => {
    expect((await thisWeek()).checks.find((c) => c.code === "vaultNone")!.status).toBe("warning");
    await recordVaultMovement(db(), { storeId: biz.storeId, kind: "deposit", destination: "vault", amount: 5000, userId: biz.admin.id }, perms());
    expect((await thisWeek()).checks.find((c) => c.code === "vaultOk")).toMatchObject({ status: "ok", values: { amount: 5000 } });
  });

  it("n'accepte qu'un lundi, et ne se valide qu'une fois la semaine écoulée", async () => {
    await expect(getAuditPeriod(db(), { storeId: biz.storeId, level: "weekly", key: addDays(weekStart(today()), 1) }, perms())).rejects.toThrow();
    await expect(signOffAudit(db(), { storeId: biz.storeId, level: "weekly", key: weekStart(today()), note: "x", userId: biz.admin.id }, perms())).rejects.toThrow();
  });
});

describe("contrôle mensuel", () => {
  it("valorise le parc et ne montre la paie qu'avec le droit de paie", async () => {
    const key = today().slice(0, 7);
    const full = await getAuditPeriod(db(), { storeId: biz.storeId, level: "monthly", key }, perms());
    const parkCheck = full.checks.find((c) => c.code === "parkValue")!;
    // 48 pleines + 0 vide compté... le grand livre attend 2 vides : 50 bouteilles de 10 000.
    expect(parkCheck.values).toMatchObject({ bottles: 50, value: 500000 });
    const limited = await getAuditPeriod(db(), { storeId: biz.storeId, level: "monthly", key }, { ...perms(), manage_payroll: false });
    expect(codes(limited.checks).some((c) => c.startsWith("payroll") || c === "coverage")).toBe(false);
  });
});

describe("agenda et indicateurs", () => {
  it("passe en retard un contrôle non validé après son échéance", async () => {
    const future = addDays(today(), 3);
    const agenda = await getAuditAgenda(db(), { storeId: biz.storeId, today: future }, perms());
    const day = (key: string) => agenda.find((a) => a.level === "daily" && a.key === key)!;
    expect(day(future).state).toBe("todo");
    expect(day(addDays(today(), 1)).state).toBe("overdue");
    expect(day(today()).state).toBe("signed");
  });

  it("calcule la valeur du parc, la rotation par marque et masque la couverture sans le droit de paie", async () => {
    const kpis = await getGasKpis(db(), { storeId: biz.storeId }, perms());
    expect(kpis.parkValue).toBe(500000);
    expect(kpis.rotation).toHaveLength(1);
    // 2 bouteilles vendues en 30 jours, 48 pleines : 48 / (2 / 30) = 720 jours, donc lent.
    expect(kpis.rotation[0]).toMatchObject({ brand: "Oryx", full: 48, sold30: 2, days: 720, slow: true });
    expect(kpis.month.net).toBeTypeOf("number");
    expect(kpis.coverage).toBeNull(); // aucune charge fixe saisie
    await saveFixedCharge(db(), { storeId: biz.storeId, label: "Loyer", monthlyAmount: 300000, userId: biz.admin.id }, perms());
    expect((await getGasKpis(db(), { storeId: biz.storeId }, perms())).coverage).toBeTypeOf("number");
    expect((await getGasKpis(db(), { storeId: biz.storeId }, { ...perms(), manage_payroll: false })).coverage).toBeNull();
  });
});

describe("relance des bouteilles prêtées", () => {
  it("passe de « pas encore » à « à relancer » à 48 h, puis en veille quand la relance est faite", async () => {
    // La journée a été revalidée plus haut : plus de vente sans la rouvrir.
    await reopenGasDay(db(), { storeId: biz.storeId, day: today(), reason: "vente tardive", userId: biz.admin.id }, perms());
    await sell({ paymentMethod: "credit", amountPaid: 0 }, { mode: "loan" });
    const state = async (now: Date) => (await listLoanReminders(db(), { now }, perms()))[0]!;
    expect((await state(new Date())).state).toBe("pending");
    expect((await state(hours(47))).state).toBe("pending");
    // Le prêt date maintenant de 60 h : la relance est due.
    await db().update(schema.gasLoanMovements).set({ createdAt: new Date(Date.now() - 60 * 3600000).toISOString().replace("T", " ").slice(0, 19) }).run();
    expect(await state(new Date())).toMatchObject({ state: "due", bottles: 2, customerName: "Awa" });
    await markLoanReminderDone(db(), { customerId, productId, note: "appelé, rapporte demain", userId: biz.admin.id }, perms());
    expect(await state(new Date())).toMatchObject({ state: "snoozed", lastNote: "appelé, rapporte demain" });
    expect((await state(hours(47))).state).toBe("snoozed");
    expect((await state(hours(49))).state).toBe("due");
  });

  it("met une alerte unique par prêt dans la file du propriétaire, selon la gravité minimale", async () => {
    expect(await collectLoanReminderAlerts(db(), { minSeverity: "danger", now: hours(49) })).toBe(0);
    expect(await collectLoanReminderAlerts(db(), { minSeverity: "warning", now: hours(-30) })).toBe(0);
    expect(await collectLoanReminderAlerts(db(), { minSeverity: "warning", now: hours(49), businessName: "Dépôt" })).toBe(1);
    expect(await collectLoanReminderAlerts(db(), { minSeverity: "warning", now: hours(60) })).toBe(0);
    const alert = (await listUnsentAlerts(db())).find((a) => a.key.startsWith("gasloan:"))!;
    expect(alert.text).toContain("Awa");
    expect(alert.text.startsWith("[Dépôt]")).toBe(true);
  });

  it("refuse la relance d'un prêt soldé et se règle par heures", async () => {
    await expect(markLoanReminderDone(db(), { customerId, productId: productId + 999, userId: biz.admin.id }, perms())).rejects.toThrow();
    await setAuditSettings(db(), { loanReminderHours: 24 }, perms());
    expect((await getAuditSettings(db())).loanReminderHours).toBe(24);
    expect((await listLoanReminders(db(), { now: hours(25 + 200) }, perms()))[0]!.state).toBe("due");
    await expect(setAuditSettings(db(), { slowStockDays: 0 }, perms())).rejects.toThrow();
  });
});

describe("alerte de tournée", () => {
  it("un écart de clôture de tournée part en alerte", () => {
    const names = new Map([[1, "Moussa"]]);
    const alert = eventAlertFromAudit({ id: 1, userId: 1, action: "gas_tour_gap", metadata: JSON.stringify({ driverId: 1, gapFull: 2, gapEmpty: 1 }) }, names);
    expect(alert?.severity).toBe("danger");
    expect(alert?.text).toContain("Moussa");
    expect(eventAlertFromAudit({ id: 2, userId: 1, action: "gas_tour_gap", metadata: JSON.stringify({ driverId: 1, gapFull: 0, gapEmpty: 0 }) }, names)).toBeNull();
  });
});

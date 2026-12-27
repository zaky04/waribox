import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { todayISO } from "../../domain/expiry";
import { PermissionError } from "../../domain/permissions";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { buildAccountantExport } from "../../services/AccountantExportService";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { getCashFlow } from "../../services/ReportsService";
import { getSettings } from "../../services/SettingsService";
import { getJournalOperationsDiverses, getJournalTresorerie } from "../../services/SyscohadaService";
import "./MobileMoneyExtensions";
import { collectMobileMoneyAlerts } from "./MobileMoneyAlerts";
import {
  cancelMobileMoneyOperation,
  getFloatBalance,
  getMobileMoneyDaySummary,
  listMobileMoneyOperators,
  getMobileMoneyCashStatus,
  recordAirtimeSale,
  recordBalanceCheck,
  recordClientOperation,
  recordFloatOperation,
  saveMobileMoneyOperator,
  saveMobileMoneySettings,
} from "./MobileMoneyService";

let device: TestDevice;
let biz: SeededBusiness;
let orangeId: number;

const day = todayISO();
const range = { from: "2000-01-01", to: day };
const db = () => device.db!;
const admin = () => biz.admin.permissions;
const by = () => ({ userId: biz.admin.id });

const balance = () => getFloatBalance(db(), orangeId);
const drawer = async () => getExpectedCashAmount(db(), (await db().select().from(schema.cashSessions).get())!);
const cashFlow = async () => (await getCashFlow(db(), range)).byMonth.reduce((sum, m) => sum + m.net, 0);
const sheet = () => getBalanceSheet(db(), day);
const asset = async () => (await sheet()).moduleAssets.find((a) => a.id === "mobile_money")?.amount ?? 0;
const income = () => getIncomeStatement(db(), range);

beforeAll(async () => {
  device = await createDevice();
  biz = await seedBusiness(db());
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 100_000 }, admin());
  orangeId = (await saveMobileMoneyOperator(db(), { storeId: biz.storeId, name: "Orange Money", lowBalanceThreshold: 20_000, ...by() }, admin())).id;
});

afterAll(() => releaseDevices());

describe("Mobile Money", () => {
  it("droits : le caissier saisit les opérations mais ne touche pas au solde", async () => {
    const cashier = biz.cashier.permissions;
    await expect(saveMobileMoneyOperator(db(), { storeId: biz.storeId, name: "Wave", userId: biz.cashier.id }, cashier)).rejects.toThrow(PermissionError);
    await expect(recordFloatOperation(db(), { operatorId: orangeId, type: "commission", amount: 10, userId: biz.cashier.id }, cashier)).rejects.toThrow(PermissionError);
    await expect(recordBalanceCheck(db(), { operatorId: orangeId, actualBalance: 0, userId: biz.cashier.id }, cashier)).rejects.toThrow(PermissionError);
  });

  it("refuse un nom déjà pris et un dépôt sans solde", async () => {
    await expect(saveMobileMoneyOperator(db(), { storeId: biz.storeId, name: "orange money", ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.nameTaken"));
    await expect(recordClientOperation(db(), { operatorId: orangeId, type: "deposit", amount: 1000, ...by() }, admin())).rejects.toThrow(
      t("mobileMoney.errors.insufficientFloat", { operator: "Orange Money" }),
    );
  });

  it("solde de départ : au solde électronique, sans argent en caisse, une seule fois", async () => {
    await recordFloatOperation(db(), { operatorId: orangeId, type: "opening", amount: 50_000, ...by() }, admin());
    expect(await balance()).toBe(50_000);
    expect(await drawer()).toBe(100_000);
    expect(await asset()).toBe(50_000);
    await expect(recordFloatOperation(db(), { operatorId: orangeId, type: "opening", amount: 1, ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.openingTooLate"));
  });

  it("dépôt et retrait : solde, tiroir, et seuls les frais sont un revenu", async () => {
    const gapBefore = (await sheet()).equityGap;
    await recordClientOperation(db(), { operatorId: orangeId, type: "deposit", amount: 30_000, fee: 300, reference: "TX1", ...by() }, admin());
    expect(await balance()).toBe(20_000);
    expect(await drawer()).toBe(130_300);
    await recordClientOperation(db(), { operatorId: orangeId, type: "withdrawal", amount: 10_000, fee: 100, ...by() }, admin());
    expect(await balance()).toBe(30_000);
    expect(await drawer()).toBe(120_400);
    expect(await cashFlow()).toBe(20_400);
    const statement = await income();
    expect(statement.revenue).toBe(0);
    expect(statement.otherIncomeTotal).toBe(400);
    expect(statement.netIncome).toBe(400);
    // L'argent des clients n'enrichit pas l'agent : l'écart du bilan ne bouge pas.
    expect((await sheet()).equityGap).toBe(gapBefore);
    expect(await getMobileMoneyDaySummary(db(), biz.storeId, day)).toEqual({ deposits: 30_000, withdrawals: 10_000, fees: 400, commissions: 0, count: 2, airtimeSales: 0, airtimeMargin: 0 });
  });

  it("référence d'opérateur déjà saisie : refusée", async () => {
    await expect(recordClientOperation(db(), { operatorId: orangeId, type: "deposit", amount: 500, reference: " TX1 ", ...by() }, admin())).rejects.toThrow(
      t("mobileMoney.errors.duplicateReference"),
    );
  });

  it("approvisionnement, déstockage et commission", async () => {
    const gap = (await sheet()).equityGap;
    await recordFloatOperation(db(), { operatorId: orangeId, type: "supply", amount: 40_000, ...by() }, admin());
    expect(await drawer()).toBe(80_400);
    await recordFloatOperation(db(), { operatorId: orangeId, type: "cashout", amount: 5_000, method: "bank_transfer", ...by() }, admin());
    // Versement sur la banque : le tiroir ne bouge pas, la trésorerie oui.
    expect(await drawer()).toBe(80_400);
    await recordFloatOperation(db(), { operatorId: orangeId, type: "commission", amount: 1_200, ...by() }, admin());
    expect(await balance()).toBe(66_200);
    expect((await income()).netIncome).toBe(1_600);
    expect((await sheet()).equityGap).toBe(gap);
  });

  it("contrôle du solde : l'écart exige un motif et devient une perte", async () => {
    await expect(recordBalanceCheck(db(), { operatorId: orangeId, actualBalance: 66_000, ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.noteRequired"));
    await recordBalanceCheck(db(), { operatorId: orangeId, actualBalance: 66_000, note: "erreur de frappe", ...by() }, admin());
    expect(await balance()).toBe(66_000);
    expect((await income()).netIncome).toBe(1_400);
  });

  it("annulation : motif obligatoire, argent et revenu reviennent, rien n'est supprimé", async () => {
    const before = { drawer: await drawer(), net: (await income()).netIncome, balance: await balance() };
    const op = await recordClientOperation(db(), { operatorId: orangeId, type: "deposit", amount: 6_000, fee: 100, reference: "TX2", ...by() }, admin());
    await expect(cancelMobileMoneyOperation(db(), { operationId: op.id, reason: " ", ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.reasonRequired"));
    await cancelMobileMoneyOperation(db(), { operationId: op.id, reason: "mauvais numéro", ...by() }, admin());
    expect({ drawer: await drawer(), net: (await income()).netIncome, balance: await balance() }).toEqual(before);
    expect(await asset()).toBe(before.balance);
    await expect(cancelMobileMoneyOperation(db(), { operationId: op.id, reason: "encore", ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.alreadyCancelled"));
    // La référence d'une opération annulée peut être ressaisie.
    await recordClientOperation(db(), { operatorId: orangeId, type: "deposit", amount: 100, reference: "TX2", ...by() }, admin());
  });

  it("seuil bas signalé", async () => {
    expect((await listMobileMoneyOperators(db(), biz.storeId))[0]!.low).toBe(false);
    await recordFloatOperation(db(), { operatorId: orangeId, type: "cashout", amount: (await balance()) - 15_000, ...by() }, admin());
    expect((await listMobileMoneyOperators(db(), biz.storeId))[0]!.low).toBe(true);
  });

  it("journaux équilibrés et dossier comptable", async () => {
    for (const lines of [await getJournalTresorerie(db(), range), await getJournalOperationsDiverses(db(), range)]) {
      const own = lines.filter((l) => l.piece.startsWith("MM-"));
      expect(own.length).toBeGreaterThan(0);
      expect(own.reduce((s, l) => s + l.debit - l.credit, 0)).toBeCloseTo(0);
    }
    const file = await buildAccountantExport(db(), range);
    expect(file.sheets.map((s) => s.name)).toContain(t("mobileMoney.export.sheet"));
  });

  it("appareil relié : aucune écriture", async () => {
    setRelayDevice(true);
    try {
      await expect(recordClientOperation(db(), { operatorId: orangeId, type: "withdrawal", amount: 100, ...by() }, admin())).rejects.toThrow(MasterOnlyError);
    } finally {
      setRelayDevice(false);
    }
  });
});

// Identité du client, crédit téléphonique et alertes (base à part pour ne pas dépendre des soldes du dessus).
describe("Mobile Money : identité, crédit et alertes", () => {
  let cashId: number;
  let airtimeId: number;
  let session: typeof schema.cashSessions.$inferSelect;
  const units = () => getFloatBalance(db(), airtimeId);
  const assetOf = async (id: string) => (await sheet()).moduleAssets.find((a) => a.id === id)?.amount ?? 0;
  const expected = async () => getExpectedCashAmount(db(), session);
  const sell = (price: number, extra: { units?: number; label?: string } = {}) =>
    recordAirtimeSale(db(), { operatorId: airtimeId, price, ...extra, ...by() }, admin());
  const float = (type: "supply" | "opening", amount: number, cost?: number) =>
    recordFloatOperation(db(), { operatorId: airtimeId, type, amount, cost, ...by() }, admin());

  beforeAll(async () => {
    releaseDevices();
    device = await createDevice();
    biz = await seedBusiness(db());
    await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 100_000 }, admin());
    session = (await db().select().from(schema.cashSessions).get())!;
    await getSettings(db());
    await db().update(schema.businessSettings).set({ enableMobileMoney: true, sectorType: "mobile_money" }).run();
    cashId = (await saveMobileMoneyOperator(db(), { storeId: biz.storeId, name: "Wave", lowBalanceThreshold: 20_000, ...by() }, admin())).id;
    airtimeId = (await saveMobileMoneyOperator(db(), { storeId: biz.storeId, name: "Orange crédit", kind: "airtime", ...by() }, admin())).id;
    await recordFloatOperation(db(), { operatorId: cashId, type: "opening", amount: 50_000, ...by() }, admin());
  });

  it("retrait : nom et pièce enregistrés, obligatoires seulement si le réglage le demande, jamais à l'audit ni dans l'export", async () => {
    const withdraw = (extra: { customerName?: string; idDocument?: string } = {}) =>
      recordClientOperation(db(), { operatorId: cashId, type: "withdrawal", amount: 1_000, ...extra, ...by() }, admin());
    await withdraw();
    await expect(saveMobileMoneySettings(db(), { requireIdentity: true, lowCashThreshold: 0, userId: biz.cashier.id }, biz.cashier.permissions)).rejects.toThrow(PermissionError);
    await saveMobileMoneySettings(db(), { requireIdentity: true, lowCashThreshold: 0, ...by() }, admin());
    await expect(withdraw()).rejects.toThrow(t("mobileMoney.errors.identityRequired"));
    await expect(withdraw({ customerName: "Awa Koné" })).rejects.toThrow(t("mobileMoney.errors.identityRequired"));
    await expect(withdraw({ idDocument: "CNI C0099887" })).rejects.toThrow(t("mobileMoney.errors.identityRequired"));
    const operation = await withdraw({ customerName: " Awa Koné ", idDocument: "CNI C0099887" });
    expect([operation.customerName, operation.idDocument]).toEqual(["Awa Koné", "CNI C0099887"]);
    // Un dépôt reste libre.
    await recordClientOperation(db(), { operatorId: cashId, type: "deposit", amount: 500, ...by() }, admin());
    const audit = JSON.stringify(await db().select().from(schema.auditLog));
    expect(audit).not.toContain("C0099887");
    expect(audit).not.toContain("Awa");
    expect(JSON.stringify(await buildAccountantExport(db(), range))).not.toContain("C0099887");
  });

  it("crédit : achat au prix payé, vente au coût moyen, la marge seule est un revenu", async () => {
    const gap = (await sheet()).equityGap;
    const net = (await income()).netIncome;
    const cash = await expected();
    await float("supply", 10_000, 9_500);
    await float("supply", 10_000, 9_000);
    expect(await units()).toBe(20_000);
    expect(await expected()).toBe(cash - 18_500);
    expect(await assetOf("mobile_money_airtime")).toBe(18_500);
    const sale = await sell(1_000);
    expect(sale.valueDelta).toBe(-925);
    // Forfait : le prix encaissé et le crédit sorti diffèrent.
    await sell(500, { units: 400, label: "Forfait 1 Go" });
    expect(await units()).toBe(18_600);
    expect(await expected()).toBe(cash - 17_000);
    expect(await assetOf("mobile_money_airtime")).toBe(17_205);
    expect((await income()).netIncome).toBe(net + 75 + 130);
    expect((await sheet()).equityGap).toBe(gap);
    const summary = await getMobileMoneyDaySummary(db(), biz.storeId, day);
    expect([summary.airtimeSales, summary.airtimeMargin]).toEqual([1_500, 205]);
    // Le solde d'argent électronique n'a pas bougé avec le crédit.
    expect(await assetOf("mobile_money")).toBe(await getFloatBalance(db(), cashId));
  });

  it("crédit : comptes séparés, achat déjà vendu non annulable, vente annulable, écart au coût", async () => {
    await expect(recordClientOperation(db(), { operatorId: airtimeId, type: "deposit", amount: 100, ...by() }, admin())).rejects.toThrow(
      t("mobileMoney.errors.wrongAccount", { operator: "Orange crédit" }),
    );
    await expect(recordAirtimeSale(db(), { operatorId: cashId, price: 100, ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.wrongAccount", { operator: "Wave" }));
    await expect(recordFloatOperation(db(), { operatorId: airtimeId, type: "commission", amount: 10, ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.typeInvalid"));
    await expect(sell(1_000_000)).rejects.toThrow(t("mobileMoney.errors.insufficientFloat", { operator: "Orange crédit" }));
    const supply = (await db().select().from(schema.mobileMoneyOperations)).find((o) => o.type === "supply")!;
    await expect(cancelMobileMoneyOperation(db(), { operationId: supply.id, reason: "erreur", ...by() }, admin())).rejects.toThrow(t("mobileMoney.errors.airtimeAlreadyUsed"));

    const before = { units: await units(), cash: await expected(), net: (await income()).netIncome, asset: await assetOf("mobile_money_airtime") };
    const sale = await sell(2_000);
    await cancelMobileMoneyOperation(db(), { operationId: sale.id, reason: "mauvais numéro", ...by() }, admin());
    expect({ units: await units(), cash: await expected(), net: (await income()).netIncome, asset: await assetOf("mobile_money_airtime") }).toEqual(before);

    const check = await recordBalanceCheck(db(), { operatorId: airtimeId, actualBalance: 18_500, note: "manque", ...by() }, admin());
    expect(check.valueDelta).toBeCloseTo(-92.5, 0);
    expect((await income()).netIncome).toBeCloseTo(before.net + check.valueDelta, 2);
  });

  it("journaux : les écritures du crédit sont équilibrées", async () => {
    for (const lines of [await getJournalTresorerie(db(), range), await getJournalOperationsDiverses(db(), range)]) {
      const own = lines.filter((l) => l.piece.startsWith("MM-"));
      expect(own.reduce((s, l) => s + l.debit - l.credit, 0)).toBeCloseTo(0);
    }
    const treasury = await getJournalTresorerie(db(), range);
    expect(treasury.some((l) => l.compte === "7073")).toBe(true);
  });

  it("alertes : solde bas et caisse basse, une fois par passage sous le seuil", async () => {
    const collect = () => collectMobileMoneyAlerts(db(), { minSeverity: "warning" });
    const texts = async () => (await db().select().from(schema.alertOutbox)).map((a) => a.text).join("\n");
    expect(await collect()).toBe(0);
    await recordFloatOperation(db(), { operatorId: cashId, type: "cashout", amount: (await getFloatBalance(db(), cashId)) - 15_000, ...by() }, admin());
    await saveMobileMoneySettings(db(), { requireIdentity: true, lowCashThreshold: 1_000_000, ...by() }, admin());
    expect((await getMobileMoneyCashStatus(db(), session)).low).toBe(true);
    expect(await collect()).toBe(2);
    expect(await collect()).toBe(0);
    expect(await texts()).toContain("Wave");
    // Remonté puis redescendu : nouvelle alerte.
    await saveMobileMoneySettings(db(), { requireIdentity: true, lowCashThreshold: 0, ...by() }, admin());
    expect(await collect()).toBe(0);
    await saveMobileMoneySettings(db(), { requireIdentity: true, lowCashThreshold: 1_000_000, ...by() }, admin());
    expect(await collect()).toBe(1);
  });
});

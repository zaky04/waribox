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
import { getJournalOperationsDiverses, getJournalTresorerie } from "../../services/SyscohadaService";
import "./MobileMoneyExtensions";
import {
  cancelMobileMoneyOperation,
  getFloatBalance,
  getMobileMoneyDaySummary,
  listMobileMoneyOperators,
  recordBalanceCheck,
  recordClientOperation,
  recordFloatOperation,
  saveMobileMoneyOperator,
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
    expect(await getMobileMoneyDaySummary(db(), biz.storeId, day)).toEqual({ deposits: 30_000, withdrawals: 10_000, fees: 400, commissions: 0, count: 2 });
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

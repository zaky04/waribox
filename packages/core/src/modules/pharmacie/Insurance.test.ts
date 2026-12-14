import { schema } from "@gestion-boutique/database";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { getBalanceSheet, getIncomeStatement } from "../../services/AccountingService";
import { getAccountantSections } from "../../services/accountantExtensions";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { createProduct } from "../../services/ProductsService";
import { createRefund, previewRefundSplit } from "../../services/RefundsService";
import { getCashFlow } from "../../services/ReportsService";
import { createSale, type CreateSaleInput } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { createBatch, recordMovement } from "../../services/StockService";
import { getBalanceGenerale, getJournalOperationsDiverses, getJournalTresorerie, getJournalVentes } from "../../services/SyscohadaService";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { computeInsurerShare, planInsuranceRefund } from "./insurance";
import {
  cancelInsurancePayment,
  getSaleInsurance,
  listClaims,
  listInsurableProducts,
  listInsurers,
  markClaimsInvoiced,
  recordInsurancePayment,
  rejectClaim,
  saveInsurer,
  setProductInsurable,
  type InsuranceSaleData,
} from "./InsuranceService";

let device: TestDevice;
let shop: SeededBusiness;
let drug: number;
let drugProduct: number;
let cream: number;
let creamProduct: number;
let insurer: number;

const db = () => device.db!;
const perms = () => shop.admin.permissions;
const EVER = { from: "2000-01-01", to: "2100-01-01" };
const count = async (table: string) => Number((await db().all<[number]>(sql.raw(`SELECT COUNT(*) FROM ${table}`)))[0]![0]);

async function product(name: string, price: number, requiresPrescription: boolean) {
  const { product, defaultVariant } = await createProduct(db(), { name, unit: "boîte", purchasePrice: price / 2, salePrice: price, requiresPrescription }, perms());
  const batch = await createBatch(db(), { variantId: defaultVariant.id, locationId: shop.locations.surface, quantity: 100 });
  await recordMovement(db(), { variantId: defaultVariant.id, locationId: shop.locations.surface, quantityDelta: 100, movementType: "adjustment", batchId: batch.id });
  return { productId: product.id, variantId: defaultVariant.id };
}

beforeEach(async () => {
  device = await createDevice("assurance");
  shop = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "pharmacie" }, perms());
  ({ productId: drugProduct, variantId: drug } = await product("Amoxicilline", 1000, true));
  ({ productId: creamProduct, variantId: cream } = await product("Crème", 500, false));
  insurer = (await saveInsurer(db(), { name: "Mutuelle A", coverageRate: 80 }, perms())).id;
});
afterEach(() => {
  setRelayDevice(false);
  releaseDevices();
});

const insured = (data: Partial<InsuranceSaleData> = {}): InsuranceSaleData => ({ insurerId: insurer, memberNumber: "M-123", patientName: "Awa Traoré", rate: 80, ...data });

/** 2 boîtes sur ordonnance (2 000) + 1 crème (500), remise de 250 : total 2 250, base 1 800, assureur 1 440, patient 810. */
function sell(data: InsuranceSaleData | null = insured(), extra: Partial<CreateSaleInput> = {}) {
  return createSale(
    db(),
    {
      userId: shop.admin.id,
      saleMode: "pos",
      items: [
        { variantId: drug, quantity: 2, unitPrice: 1000, taxRate: 18 },
        { variantId: cream, quantity: 1, unitPrice: 500, taxRate: 18 },
      ],
      discount: 250,
      paymentMethod: "cash",
      surfaceLocationId: shop.locations.surface,
      storeId: shop.storeId,
      prescriber: "Dr K",
      patientName: "Awa Traoré",
      prescriptionDate: "2026-01-15",
      ...(data ? { extensions: { pharmacie: data } } : {}),
      ...extra,
    },
    perms(),
  );
}

const claims = () => listClaims(db(), {}, perms());
const onlyClaim = async () => (await claims())[0]!;
const balance = () => getBalanceSheet(db(), todayISO());
const asset = async () => (await balance()).moduleAssets?.find((a) => a.id === "pharmacie")?.amount ?? 0;
const cashFlowNet = async () => (await getCashFlow(db(), EVER)).byMonth.reduce((s, m) => s + m.net, 0);
const cashRefunds = async () =>
  (await db().select().from(schema.payments).where(eq(schema.payments.referenceType, "refund"))).reduce((s, p) => s + p.amount, 0);
const refund = async (saleId: number, lines: { variantId: number; quantity: number }[]) => {
  const items = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
  return createRefund(
    db(),
    { saleId, userId: shop.admin.id, method: "cash", reason: "retour", items: lines.map((l) => ({ saleItemId: items.find((i) => i.variantId === l.variantId)!.id, quantity: l.quantity, restock: true })) },
    perms(),
  );
};
const ALL = () => [{ variantId: drug, quantity: 2 }, { variantId: cream, quantity: 1 }];
const pay = (amount: number, extra: Partial<Parameters<typeof recordInsurancePayment>[1]> = {}) =>
  recordInsurancePayment(db(), { insurerId: insurer, amount, method: "cash", date: todayISO(), userId: shop.admin.id, storeId: shop.storeId, ...extra }, perms());
const totals = (lines: { debit: number; credit: number }[]) => ({
  debit: Math.round(lines.reduce((s, l) => s + l.debit, 0) * 100) / 100,
  credit: Math.round(lines.reduce((s, l) => s + l.credit, 0) * 100) / 100,
});
const account = async (code: string) => (await getBalanceGenerale(db(), EVER)).find((r) => r.compte === code)?.solde ?? 0;

describe("calculs", () => {
  it("ne prend que les produits couverts, après la remise sur la facture", () => {
    const lines = [{ variantId: 1, total: 2000 }, { variantId: 2, total: 500 }];
    expect(computeInsurerShare({ lines, insurable: new Set([1]), discount: 250, rate: 80, decimals: 0 })).toEqual({ base: 1800, share: 1440 });
    expect(computeInsurerShare({ lines, insurable: new Set(), discount: 0, rate: 80, decimals: 0 })).toEqual({ base: 0, share: 0 });
    expect(computeInsurerShare({ lines: [{ variantId: 1, total: 101 }], insurable: new Set([1]), discount: 0, rate: 70, decimals: 0 }).share).toBe(71);
  });

  it("ne rend à l'assureur que sa part, sans dépasser ce qu'il porte", () => {
    const base = { saleTotal: 1000, share: 800, rejectedToPatient: 0, rejectedToLoss: 0, alreadyReturned: 0, alreadyLost: 0, decimals: 0 };
    expect(planInsuranceRefund({ ...base, refundTotal: 500, everythingReturned: false })).toEqual({ amount: 400, lost: 0 });
    expect(planInsuranceRefund({ ...base, refundTotal: 500, alreadyReturned: 400, everythingReturned: true })).toEqual({ amount: 400, lost: 0 });
    // Ce qui a été réclamé au patient est à lui : seul le reste revient à l'assureur.
    expect(planInsuranceRefund({ ...base, refundTotal: 1000, rejectedToPatient: 300, everythingReturned: true })).toEqual({ amount: 500, lost: 0 });
    expect(planInsuranceRefund({ ...base, refundTotal: 500, rejectedToLoss: 200, everythingReturned: false })).toEqual({ amount: 400, lost: 100 });
  });
});

describe("organismes et produits", () => {
  it("refuse un nom en double et un taux impossible", async () => {
    await expect(saveInsurer(db(), { name: "mutuelle a", coverageRate: 50 }, perms())).rejects.toThrow();
    await expect(saveInsurer(db(), { name: "B", coverageRate: 0 }, perms())).rejects.toThrow();
    await expect(saveInsurer(db(), { name: "B", coverageRate: 101 }, perms())).rejects.toThrow();
    await expect(saveInsurer(db(), { name: "B", coverageRate: 50 }, shop.cashier.permissions)).rejects.toThrow();
    await saveInsurer(db(), { id: insurer, name: "Mutuelle A", coverageRate: 70, isActive: false }, perms());
    expect((await listInsurers(db())).map((i) => [i.name, i.coverageRate, i.isActive])).toEqual([["Mutuelle A", 70, false]]);
  });

  it("couvre par défaut les produits sur ordonnance, avec des exceptions", async () => {
    const state = async () => Object.fromEntries((await listInsurableProducts(db())).map((p) => [p.name, p.insurable]));
    expect(await state()).toEqual({ Amoxicilline: true, Crème: false });
    await setProductInsurable(db(), creamProduct, true, perms());
    await setProductInsurable(db(), drugProduct, false, perms());
    expect(await state()).toEqual({ Amoxicilline: false, Crème: true });
    await sell();
    expect((await onlyClaim()).amount).toBe(360); // 500 × 0,9 × 80 %
    await setProductInsurable(db(), drugProduct, true, perms());
    expect(await count("pharmacy_insurable_products")).toBe(1);
  });
});

describe("vente avec prise en charge", () => {
  it("encaisse la part du patient et met le reste en créance, la vente entière en recette", async () => {
    const before = await balance();
    const sale = await sell();
    expect(sale.paymentStatus).toBe("paid");
    expect(sale.total).toBe(2250);
    expect((await db().select().from(schema.payments)).map((p) => p.amount)).toContain(810);
    expect(await count("customer_credits")).toBe(0);
    expect(await onlyClaim()).toMatchObject({ amount: 1440, outstanding: 1440, rate: 80, memberNumber: "M-123", patientName: "Awa Traoré", status: "toInvoice", saleNumber: sale.number });
    expect(await getSaleInsurance(db(), sale.id)).toMatchObject({ insurerName: "Mutuelle A", amount: 1440, rate: 80 });
    expect(await asset()).toBe(1440);
    expect((await balance()).equityGap).toBeCloseTo(before.equityGap, 2);

    const ventes = await getJournalVentes(db(), EVER);
    expect(totals(ventes).debit).toBeCloseTo(totals(ventes).credit, 2);
    expect(ventes.filter((l) => l.compte === "4112").map((l) => l.debit)).toEqual([1440]);
    expect(ventes.filter((l) => l.compte === "411")).toEqual([]);
  });

  it("annonce qu'un retour d'une vente à crédit efface d'abord la dette", async () => {
    const sale = await sell(insured(), { paymentMethod: "credit", newCustomerName: "Koffi", amountPaid: 0 });
    const split = await previewRefundSplit(db(), { saleId: sale.id, total: 900, everythingReturned: false });
    expect(split.cash).toBe(0);
    expect(split.creditReduced).toBe(324);
    await refund(sale.id, [{ variantId: drug, quantity: 1 }]);
    expect(await cashRefunds()).toBe(split.cash);
  });

  it("met à crédit la part que le patient ne paie pas, sans toucher à celle de l'assureur", async () => {
    await expect(sell(insured(), { amountPaid: 500 })).rejects.toThrow();
    const sale = await sell(insured(), { amountPaid: 500, newCustomerName: "Awa Traoré" });
    expect(sale.paymentStatus).toBe("partial");
    const [credit] = await db().select().from(schema.customerCredits);
    expect(credit!.originalAmount).toBe(310);
    expect((await onlyClaim()).amount).toBe(1440);
  });

  it("refuse en entier : patient qui paie plus que sa part, rien de couvert, saisie incomplète, organisme inactif", async () => {
    const movements = await count("stock_movements");
    await expect(sell(insured(), { amountPaid: 900 })).rejects.toThrow(/part du patient/);
    await expect(sell(insured({ memberNumber: "  " }))).rejects.toThrow();
    await expect(sell(insured({ patientName: "" }))).rejects.toThrow();
    await expect(sell(insured({ rate: 120 }))).rejects.toThrow();
    await setProductInsurable(db(), drugProduct, false, perms());
    await expect(sell()).rejects.toThrow(/Aucun article/);
    await setProductInsurable(db(), drugProduct, true, perms());
    await saveInsurer(db(), { id: insurer, name: "Mutuelle A", coverageRate: 80, isActive: false }, perms());
    await expect(sell()).rejects.toThrow();
    expect(await count("sales")).toBe(0);
    expect(await count("insurance_claims")).toBe(0);
    expect(await count("stock_movements")).toBe(movements);
  });

  it("n'existe qu'en pharmacie et sur l'appareil principal", async () => {
    setRelayDevice(true);
    await expect(sell()).rejects.toThrow();
    setRelayDevice(false);
    await updateSettings(db(), { sectorType: "boutique" }, perms());
    await expect(sell()).rejects.toThrow(/pharmacie/);
    expect(await count("sales")).toBe(0);
  });

  it("la liste des créances et les rejets sont réservés à qui gère le tiers payant", async () => {
    await sell();
    const cashier = shop.cashier.permissions;
    await expect(listClaims(db(), {}, cashier)).rejects.toThrow();
    const id = (await onlyClaim()).id;
    await expect(rejectClaim(db(), { claimId: id, amount: 10, mode: "loss", reason: "x", userId: shop.cashier.id }, cashier)).rejects.toThrow();
    await expect(recordInsurancePayment(db(), { insurerId: insurer, amount: 10, method: "cash", date: todayISO(), userId: shop.cashier.id, storeId: shop.storeId }, cashier)).rejects.toThrow();
  });
});

describe("remboursement d'une vente assurée", () => {
  it("rend au patient ce qu'il a payé et retire le reste de la créance", async () => {
    const before = await balance();
    const sale = await sell();
    // La fenêtre de remboursement annonce ce que le caissier rendra, et l'aperçu n'écrit rien.
    expect(await previewRefundSplit(db(), { saleId: sale.id, total: 900, everythingReturned: false })).toEqual({ thirdParty: 576, creditReduced: 0, cash: 324 });
    expect(await count("insurance_claim_refunds")).toBe(0);
    await refund(sale.id, [{ variantId: drug, quantity: 1 }]);
    expect(await cashRefunds()).toBe(324); // 900 remboursés, dont 576 à l'assureur
    expect((await onlyClaim()).outstanding).toBe(864);
    expect(await asset()).toBe(864);
    expect((await balance()).equityGap).toBeCloseTo(before.equityGap, 2);

    await refund(sale.id, [{ variantId: drug, quantity: 1 }, { variantId: cream, quantity: 1 }]);
    expect(await cashRefunds()).toBe(810);
    expect(await onlyClaim()).toMatchObject({ outstanding: 0, returned: 1440 });
    const ventes = await getJournalVentes(db(), EVER);
    expect(totals(ventes).debit).toBeCloseTo(totals(ventes).credit, 2);
    expect(await account("4112")).toBeCloseTo(0, 2);
  });

  it("déduit du règlement suivant ce que l'assureur a payé pour des articles rendus", async () => {
    const first = await sell();
    await pay(1440);
    await refund(first.id, ALL());
    expect(await onlyClaim()).toMatchObject({ outstanding: -1440, status: "overpaid" });
    expect(await asset()).toBe(-1440);
    await sell();
    await sell();
    await pay(1440); // 2 880 dus, moins 1 440 déjà versés
    expect((await claims()).map((c) => c.outstanding)).toEqual([0, 0, 0]);
  });
});

describe("remboursement sur un appareil relié", () => {
  it("est refusé : l'appareil ne connaît pas la part de l'assureur et rendrait trop au client", async () => {
    const sale = await sell();
    setRelayDevice(true);
    await expect(refund(sale.id, ALL())).rejects.toThrow(MasterOnlyError);
    expect(await cashRefunds()).toBe(0);
  });
});

describe("règlements", () => {
  it("solde les plus anciennes, entre en caisse, et s'annule sans rien supprimer", async () => {
    const session = await openSession(db(), { userId: shop.admin.id, storeId: shop.storeId, openingAmount: 0 }, perms());
    await sell();
    await sell();
    const before = await balance();
    const flow = await cashFlowNet();
    const drawer = await getExpectedCashAmount(db(), session);

    await expect(pay(3000)).rejects.toThrow(/dépasse/);
    await expect(pay(100, { date: "2020-01-01" })).rejects.toThrow(/espèces/i);
    await expect(pay(100, { method: "card", date: "2999-01-01" })).rejects.toThrow();
    const payment = await pay(2000);
    expect((await claims()).map((c) => [c.outstanding, c.status])).toEqual([[0, "settled"], [880, "partial"]]);
    expect(await asset()).toBe(880);
    expect(await cashFlowNet()).toBeCloseTo(flow + 2000, 2);
    expect(await getExpectedCashAmount(db(), session)).toBeCloseTo(drawer + 2000, 2);
    expect((await balance()).equityGap).toBeCloseTo(before.equityGap, 2);
    const tresorerie = await getJournalTresorerie(db(), EVER);
    expect(tresorerie.filter((l) => l.compte === "4112").map((l) => l.credit)).toEqual([2000]);
    expect(tresorerie.filter((l) => l.compte === "571").reduce((s, l) => s + l.debit, 0)).toBe(2000);
    expect(await account("4112")).toBeCloseTo(880, 2);

    await expect(cancelInsurancePayment(db(), { paymentId: payment.id, reason: " ", userId: shop.admin.id }, perms())).rejects.toThrow();
    await cancelInsurancePayment(db(), { paymentId: payment.id, reason: "mauvais montant", userId: shop.admin.id }, perms());
    await expect(cancelInsurancePayment(db(), { paymentId: payment.id, reason: "encore", userId: shop.admin.id }, perms())).rejects.toThrow();
    expect((await claims()).map((c) => c.outstanding)).toEqual([1440, 1440]);
    expect(await cashFlowNet()).toBeCloseTo(flow, 2);
    expect(await getExpectedCashAmount(db(), session)).toBeCloseTo(drawer, 2);
    expect(await account("4112")).toBeCloseTo(2880, 2);
    expect(await count("insurance_payments")).toBe(1);
  });

  it("peut viser les créances cochées, et marque un bordereau comme envoyé", async () => {
    await sell();
    await sell();
    const [first, second] = await claims();
    await markClaimsInvoiced(db(), [second!.id], shop.admin.id, perms());
    expect((await claims()).map((c) => c.status)).toEqual(["toInvoice", "invoiced"]);
    await expect(pay(1500, { claimIds: [second!.id], method: "bank_transfer", date: "2026-01-10" })).rejects.toThrow(/dépasse/);
    await pay(1440, { claimIds: [second!.id], method: "bank_transfer", date: "2026-01-10" });
    expect((await claims()).map((c) => c.outstanding)).toEqual([1440, 0]);
    expect(first!.id).toBeLessThan(second!.id);
  });
});

describe("rejets", () => {
  it("réclamé au patient : la créance change de débiteur", async () => {
    const before = await balance();
    const sale = await sell();
    const id = (await onlyClaim()).id;
    await expect(rejectClaim(db(), { claimId: id, amount: 2000, mode: "patient", reason: "hors barème", userId: shop.admin.id }, perms())).rejects.toThrow(/dépasse/);
    await rejectClaim(db(), { claimId: id, amount: 440, mode: "patient", reason: "hors barème", userId: shop.admin.id }, perms());
    expect(await onlyClaim()).toMatchObject({ outstanding: 1000, rejected: 440, status: "partial" });
    const [credit] = await db().select().from(schema.customerCredits);
    expect(credit).toMatchObject({ saleId: sale.id, originalAmount: 440, remainingBalance: 440 });
    expect((await balance()).receivables).toBeCloseTo(before.receivables + 440, 2);
    expect((await balance()).equityGap).toBeCloseTo(before.equityGap, 2);
    const od = await getJournalOperationsDiverses(db(), EVER);
    expect(od.map((l) => [l.compte, l.debit, l.credit])).toEqual(expect.arrayContaining([["411", 440, 0], ["4112", 0, 440]]));

    // Tout est rendu : la créance client s'annule, le patient ne reçoit que ce qu'il avait payé.
    await refund(sale.id, ALL());
    expect(await cashRefunds()).toBe(810);
    expect((await db().select().from(schema.customerCredits))[0]!.remainingBalance).toBe(0);
    expect((await onlyClaim()).outstanding).toBe(0);
    expect((await balance()).equityGap).toBeCloseTo(before.equityGap, 2);
  });

  it("perte de la pharmacie : une charge, reprise si les articles reviennent", async () => {
    const before = await balance();
    const sale = await sell();
    const earned = (await getIncomeStatement(db(), EVER)).netIncome;
    const id = (await onlyClaim()).id;
    await rejectClaim(db(), { claimId: id, amount: 1440, mode: "loss", reason: "dossier refusé", userId: shop.admin.id }, perms());
    expect(await onlyClaim()).toMatchObject({ outstanding: 0, status: "rejected" });
    expect(await count("customer_credits")).toBe(0);
    const result = await getIncomeStatement(db(), EVER);
    expect(result.netIncome).toBeCloseTo(earned - 1440, 2);
    expect(result.expensesByCategory).toContainEqual({ category: "Rejets d'assurance", amount: 1440 });
    expect((await balance()).equityGap).toBeCloseTo(before.equityGap, 2);
    expect(await account("651")).toBeCloseTo(1440, 2);
    expect(await account("4112")).toBeCloseTo(0, 2);

    await refund(sale.id, ALL());
    expect(await cashRefunds()).toBe(810);
    expect((await onlyClaim()).outstanding).toBe(0);
    expect(await account("651")).toBeCloseTo(0, 2);
    expect(await account("4112")).toBeCloseTo(0, 2);
    expect((await balance()).equityGap).toBeCloseTo(before.equityGap, 2);
  });
});

describe("dossier comptable", () => {
  it("liste les prises en charge de la période, sans nom de patient", async () => {
    await sell();
    const sections = await getAccountantSections({ db: db(), ...EVER, utcFrom: "2000-01-01 00:00:00", utcTo: "2100-01-01 23:59:59" });
    const sheet = sections.flatMap((s) => s.sheets).find((s) => s.name === "Tiers payant")!;
    expect(sheet.rows).toHaveLength(1);
    expect(JSON.stringify(sheet.rows)).not.toContain("Awa");
    expect(sections.flatMap((s) => s.summary).map((s) => s.amount)).toEqual(expect.arrayContaining([1440]));
  });
});

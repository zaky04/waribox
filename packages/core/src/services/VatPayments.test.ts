import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { utcToLocalDay } from "../domain/localDay";
import { setRelayDevice } from "../domain/relayGuard";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { buildAccountantExport } from "./AccountantExportService";
import { getBalanceSheet, getIncomeStatement } from "./AccountingService";
import { getExpectedCashAmount, openSession } from "./CashSessionService";
import { createProduct } from "./ProductsService";
import { createPurchase } from "./PurchasesService";
import { getCashFlow } from "./ReportsService";
import { createSale } from "./SalesService";
import { transferStock } from "./StockService";
import { createStore } from "./StoresService";
import { createSupplier } from "./SuppliersService";
import { getBalanceGenerale, getJournalTresorerie } from "./SyscohadaService";
import { cancelVatPayment, getVatPosition, listVatPayments, recordVatPayment } from "./VatPaymentsService";

afterAll(async () => {
  setRelayDevice(false);
  await releaseDevices();
});

const today = () => utcToLocalDay(new Date().toISOString());
const WIDE = { from: "2000-01-01", to: "2100-01-01" };

async function setup(name: string) {
  const device = await createDevice(name);
  const db = device.db!;
  const biz = await seedBusiness(db);
  const perms = biz.admin.permissions;
  const supplier = await createSupplier(db, { name: "F", createdBy: biz.admin.id }, perms);
  const made = await createProduct(db, { name: "A", purchasePrice: 40, salePrice: 118, taxRate: 18, createdBy: biz.admin.id }, perms);
  const variantId = made.defaultVariant.id;
  await createPurchase(db, { userId: biz.admin.id, supplierId: supplier.id, storeId: biz.storeId, paymentMethod: "bank_transfer", items: [{ variantId, quantity: 50, unitCost: 40 }] }, perms);
  await transferStock(db, { variantId, fromLocationId: biz.locations.reserve, toLocationId: biz.locations.surface, quantity: 20, userId: biz.admin.id }, perms);
  // 10 articles à 118 TTC : 180 de TVA.
  await createSale(db, { userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", items: [{ variantId, quantity: 10, unitPrice: 118, taxRate: 18 }] }, perms);
  const input = { paymentDate: today(), periodFrom: "2026-01-01", periodTo: "2026-01-31", amount: 100, method: "cash", userId: biz.admin.id, storeId: biz.storeId };
  return { db, biz, perms, input };
}

describe("versements de TVA", () => {
  it("réduisent la TVA due et la trésorerie sans être une charge, avec une écriture équilibrée", async () => {
    const { db, perms, input } = await setup("vat-pay");
    const before = await getBalanceSheet(db, "2100-01-01");
    const incomeBefore = await getIncomeStatement(db, WIDE);
    expect(before.vatDue).toBe(180);

    await recordVatPayment(db, { ...input, note: "  quittance 12 " }, perms);

    const after = await getBalanceSheet(db, "2100-01-01");
    expect(after.vatCollected).toBe(180);
    expect(after.vatPaid).toBe(100);
    expect(after.vatDue).toBe(80);
    expect(after.cash).toBeCloseTo(before.cash - 100, 2);
    expect(after.equity).toBeCloseTo(before.equity, 2);
    expect(after.equityGap).toBeCloseTo(before.equityGap, 2);
    expect(await getIncomeStatement(db, WIDE)).toEqual(incomeBefore);

    const lines = (await getJournalTresorerie(db, WIDE)).filter((l) => l.piece.startsWith("TVA-"));
    expect(lines.map((l) => [l.date, l.compte, l.debit, l.credit])).toEqual([
      [today(), "4441", 100, 0],
      [today(), "571", 0, 100],
    ]);
    // La balance générale donne la même TVA due (comptes 443x collectés, moins le 4441 versé).
    const accounts = await getBalanceGenerale(db, WIDE);
    const vat = -accounts.filter((a) => a.compte.startsWith("443") || a.compte === "4441").reduce((s, a) => s + a.solde, 0);
    expect(vat).toBeCloseTo(after.vatDue, 2);
    expect(accounts.reduce((s, a) => s + a.solde, 0)).toBeCloseTo(0, 2);
    expect((await listVatPayments(db))[0]).toMatchObject({ note: "quittance 12", createdByName: "Admin", cancelledAt: null });
  });

  it("s'annulent sans rien effacer : contrepassation, trésorerie et TVA due rétablies", async () => {
    const { db, biz, perms, input } = await setup("vat-cancel");
    const before = await getBalanceSheet(db, "2100-01-01");
    const paid = await recordVatPayment(db, { ...input, paymentDate: "2026-02-10" }, perms);
    await expect(cancelVatPayment(db, { id: paid.id, reason: "  ", userId: biz.admin.id }, perms)).rejects.toThrow();
    await cancelVatPayment(db, { id: paid.id, reason: "saisi deux fois", userId: biz.admin.id }, perms);

    const after = await getBalanceSheet(db, "2100-01-01");
    expect(after.vatDue).toBe(180);
    expect(after.vatPaid).toBe(0);
    expect(after.cash).toBeCloseTo(before.cash, 2);
    // À une date antérieure à l'annulation, le versement compte encore.
    expect((await getVatPosition(db, "2026-02-28")).paid).toBe(100);
    expect((await getVatPosition(db, "2026-02-09")).paid).toBe(0);

    expect((await listVatPayments(db))[0]).toMatchObject({ id: paid.id, amount: 100, cancelReason: "saisi deux fois", cancelledByName: "Admin" });
    const lines = (await getJournalTresorerie(db, WIDE)).filter((l) => l.piece === `TVA-${paid.id}`);
    expect(lines.map((l) => [l.date, l.compte, l.debit, l.credit])).toEqual([
      ["2026-02-10", "4441", 100, 0],
      ["2026-02-10", "571", 0, 100],
      [today(), "571", 100, 0],
      [today(), "4441", 0, 100],
    ]);
    // Chaque écriture tombe dans sa propre période.
    expect((await getJournalTresorerie(db, { from: "2026-02-01", to: "2026-02-28" })).filter((l) => l.piece.startsWith("TVA-")).map((l) => l.debit)).toEqual([100, 0]);
    expect((await getJournalTresorerie(db, { from: today(), to: today() })).filter((l) => l.piece.startsWith("TVA-")).map((l) => l.compte)).toEqual(["571", "4441"]);
    const flow = await getCashFlow(db, { from: "2026-02-01", to: "2026-02-28" });
    expect(flow.byMonth).toEqual([{ month: "2026-02", cashIn: 0, cashOut: 100, net: -100 }]);

    await expect(cancelVatPayment(db, { id: paid.id, reason: "encore", userId: biz.admin.id }, perms)).rejects.toThrow();
    expect(await db.select().from(schema.payments).where(eq(schema.payments.referenceType, "vat_payment_cancel"))).toHaveLength(1);
  });

  it("sortent du tiroir seulement en espèces, par leur auteur, dans leur boutique, à l'heure de saisie", async () => {
    const { db, biz, perms, input } = await setup("vat-drawer");
    const opened = await openSession(db, { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 1000 }, perms);
    // Caisse ouverte depuis minuit : la ligne de paiement (datée de midi) tombe dans la session, et ne doit pas
    // compter une seconde fois.
    const session = { ...opened, openedAt: `${today()} 00:00:00` };
    const expected = () => getExpectedCashAmount(db, session);
    const base = await expected();

    const other = await createStore(db, { name: "Deux" }, perms);
    await recordVatPayment(db, { ...input, amount: 1, method: "mobile_money" }, perms);
    await recordVatPayment(db, { ...input, amount: 2, storeId: other.id }, perms);
    await recordVatPayment(db, { ...input, amount: 3, userId: biz.manager.id }, perms);
    expect(await expected()).toBe(base);

    // Daté d'il y a un mois mais saisi maintenant : l'argent sort du tiroir maintenant.
    const backdated = await recordVatPayment(db, { ...input, amount: 40, paymentDate: "2026-01-05" }, perms);
    expect(await expected()).toBe(base - 40);
    await cancelVatPayment(db, { id: backdated.id, reason: "erreur", userId: biz.admin.id }, perms);
    expect(await expected()).toBe(base);

    // Saisi avant l'ouverture de la caisse : ne la concerne pas, ni son annulation.
    const earlier = await recordVatPayment(db, { ...input, amount: 7 }, perms);
    await db.update(schema.vatPayments).set({ createdAt: "2000-01-01 00:00:00" }).where(eq(schema.vatPayments.id, earlier.id)).run();
    expect(await expected()).toBe(base);
    await cancelVatPayment(db, { id: earlier.id, reason: "erreur", userId: biz.admin.id }, perms);
    expect(await expected()).toBe(base);
  });

  it("exigent le droit, le Maître et des données cohérentes", async () => {
    const { db, biz, perms, input } = await setup("vat-guards");
    await expect(recordVatPayment(db, input, biz.cashier.permissions)).rejects.toThrow();
    await expect(recordVatPayment(db, input, biz.manager.permissions)).rejects.toThrow();
    for (const bad of [{ amount: 0 }, { amount: -5 }, { method: "credit" }, { paymentDate: "2100-01-01" }, { paymentDate: "2026-02-30" }, { periodFrom: "2026-03-01" }]) {
      await expect(recordVatPayment(db, { ...input, ...bad }, perms), JSON.stringify(bad)).rejects.toThrow();
    }
    const paid = await recordVatPayment(db, input, perms);
    await expect(cancelVatPayment(db, { id: paid.id, reason: "x", userId: biz.cashier.id }, biz.cashier.permissions)).rejects.toThrow();
    setRelayDevice(true);
    await expect(recordVatPayment(db, input, perms)).rejects.toThrow();
    await expect(cancelVatPayment(db, { id: paid.id, reason: "x", userId: biz.admin.id }, perms)).rejects.toThrow();
    setRelayDevice(false);
    expect(await db.select().from(schema.vatPayments)).toHaveLength(1);
  });

  it("figurent au dossier comptable, annulés compris, sans compter au total", async () => {
    const { db, biz, perms, input } = await setup("vat-export");
    const range = { from: today(), to: today() };
    const empty = await buildAccountantExport(db, range);
    const summaryLength = empty.sheets[0]!.rows.length;
    await recordVatPayment(db, input, perms);
    const wrong = await recordVatPayment(db, { ...input, amount: 55 }, perms);
    await cancelVatPayment(db, { id: wrong.id, reason: "double saisie", userId: biz.admin.id }, perms);

    const data = await buildAccountantExport(db, range);
    expect(data.sheets).toHaveLength(empty.sheets.length + 1);
    expect(data.sheets[0]!.rows).toHaveLength(summaryLength + 1);
    expect(Object.values(data.sheets[0]!.rows.at(-1)!)).toContain(100);
    const rows = data.sheets.at(-1)!.rows.map((r) => Object.values(r));
    expect(rows).toHaveLength(2);
    expect(rows[1]!.join(" ")).toContain("double saisie");

    // Autre période et autre boutique : rien.
    const other = await createStore(db, { name: "Deux" }, perms);
    expect((await buildAccountantExport(db, range, other.id)).sheets).toHaveLength(empty.sheets.length);
    expect((await buildAccountantExport(db, { from: "2020-01-01", to: "2020-01-31" })).sheets).toHaveLength(empty.sheets.length);
    expect((await getJournalTresorerie(db, WIDE, other.id)).filter((l) => l.piece.startsWith("TVA-"))).toHaveLength(0);
  });
});

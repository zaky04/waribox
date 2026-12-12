import { schema } from "@gestion-boutique/database";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { localDayEndUtc, localDayStartUtc } from "../domain/localDay";
import { byId, inChunks } from "../domain/periodReads";
import "../modules/gas/GasPaymentKinds";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../test/testDb";
import { getBalanceSheet, getIncomeStatement } from "./AccountingService";
import { createProduct } from "./ProductsService";
import { getCashFlow } from "./ReportsService";
import { ensureLocationsForStore } from "./StockService";
import { getBalanceGenerale, getJournalAchats, getJournalTresorerie, getJournalVentes } from "./SyscohadaService";

// Le journal SYSCOHADA, la trésorerie, le compte de résultat et le bilan ont été réécrits pour ne lire que la période
// demandée au lieu de relire des tables entières. Ce test compare leur sortie (ordre des lignes compris) à un
// instantané pris avec l'ANCIENNE implémentation :
//   CAPTURE_READS=1 pnpm --filter @gestion-boutique/core exec vitest run src/services/AccountingReads.test.ts
const SNAPSHOT = join(__dirname, "AccountingReads.snapshot.json");

// UTC+1 : les bornes d'un jour local diffèrent des bornes UTC, ce qui les rend visibles dans les tests de bornes.
// Les horodatages du jeu varié sont en milieu de journée : l'instantané ne dépend pas du fuseau.
process.env.TZ = "Africa/Lagos";

let device: TestDevice;
let bounds: TestDevice;
let biz: SeededBusiness;
let otherStore: number;

// Jeu varié, généré avec une graine fixe : l'ordre d'insertion (id) ne suit pas l'ordre des dates.
async function seedVaried(dev: TestDevice) {
  const db = dev.db!;
  // L'application n'applique pas les clés étrangères (node:sqlite, si) : nécessaire pour les lignes orphelines ci-dessous.
  await dev.backend("exec", { sql: "PRAGMA foreign_keys = OFF" });
  biz = await seedBusiness(db);
  otherStore = (await db.insert(schema.stores).values({ name: "Autre" }).returning().get()).id;
  const otherLocation = (await ensureLocationsForStore(db, otherStore)).surface_vente;

  let seed = 12345;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const int = (n: number) => Math.floor(rnd() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
  const DAYS = ["2025-11-14", "2026-02-27", "2026-03-01", "2026-03-02", "2026-03-02", "2026-03-02", "2026-03-15", "2026-03-31", "2026-04-02", "2026-05-20"];
  const at = () => `${pick(DAYS)} ${String(9 + int(8)).padStart(2, "0")}:${String(int(60)).padStart(2, "0")}:00`;
  const money = () => Math.round((10 + rnd() * 900) * 100) / 100; // décimales : l'ordre d'addition compte
  const store = () => (rnd() < 0.7 ? biz.storeId : otherStore);
  const method = () => pick(["cash", "card", "mobile_money", "bank_transfer", "other"]);

  const customers = await db
    .insert(schema.customers)
    .values([{ fullName: "Awa", syncId: "c1" }, { fullName: "Binta", syncId: "c2" }, { fullName: "Chidi", syncId: "c3" }])
    .returning();
  const customer = () => (rnd() < 0.5 ? null : pick(customers).id);
  const suppliers = await db.insert(schema.suppliers).values([{ name: "Grossiste" }, { name: "Brasserie" }]).returning();

  const products: Awaited<ReturnType<typeof createProduct>>[] = [];
  for (const [name, price] of [["P1", 400], ["P2", 250.5]] as const) {
    products.push(await createProduct(db, { name, purchasePrice: price, salePrice: price * 2, createdBy: biz.admin.id }, biz.admin.permissions));
  }

  const paymentRow = (referenceType: string, referenceId: number, amount: number, storeId: number | null) => ({
    referenceType,
    referenceId,
    method: method(),
    amount,
    storeId,
    createdAt: at(),
  });
  const payments: ReturnType<typeof paymentRow>[] = [];

  const saleIds: number[] = [];
  for (let n = 1; n <= 60; n++) {
    const subtotal = money();
    const discount = rnd() < 0.3 ? 5.25 : 0;
    const taxTotal = rnd() < 0.5 ? Math.round(subtotal * 18) / 100 : 0;
    const total = Math.round((subtotal - discount + taxTotal) * 100) / 100;
    const storeId = store();
    const sale = await db
      .insert(schema.sales)
      .values({ number: `VTE-A-${n}`, userId: biz.admin.id, storeId, customerId: customer(), saleMode: "pos", status: pick(["completed", "completed", "completed", "completed", "refunded", "cancelled", "draft"]), subtotal, discount, taxTotal, total, paymentStatus: "paid", createdAt: at() })
      .returning()
      .get();
    saleIds.push(sale.id);
    const variantId = pick(products).defaultVariant.id;
    await db.insert(schema.saleItems).values({ saleId: sale.id, variantId, quantity: 2, unitPrice: subtotal / 2, total: subtotal });
    const shape = int(4); // payé, partiel, à crédit, payé en deux fois
    if (shape === 0) payments.push(paymentRow("sale", sale.id, total, storeId));
    if (shape === 1) payments.push(paymentRow("sale", sale.id, Math.round(total * 40) / 100, storeId));
    if (shape === 3) {
      payments.push(paymentRow("sale", sale.id, Math.round(total * 30) / 100, storeId));
      payments.push(paymentRow("sale", sale.id, Math.round((total - Math.round(total * 30) / 100) * 100) / 100, storeId));
    }
  }

  // Remboursements (parfois plusieurs sur la même vente, et un dont la vente n'existe pas).
  const refundRows = [];
  for (let n = 0; n < 24; n++) {
    const subtotal = money();
    const taxTotal = rnd() < 0.5 ? 9.09 : 0;
    refundRows.push({ saleId: n % 3 === 0 ? saleIds[3]! : pick(saleIds), userId: biz.admin.id, reason: "r", method: method(), subtotal, taxTotal, total: Math.round((subtotal + taxTotal) * 100) / 100, createdAt: at() });
  }
  refundRows.push({ saleId: 9999, userId: biz.admin.id, reason: "orphelin", method: "cash", subtotal: 12, taxTotal: 0, total: 12, createdAt: "2026-03-02 10:00:00" });
  await db.insert(schema.refunds).values(refundRows);

  for (let n = 1; n <= 24; n++) {
    const subtotal = money();
    const taxTotal = rnd() < 0.5 ? 18.18 : 0;
    const total = Math.round((subtotal + taxTotal) * 100) / 100;
    const storeId = store();
    const createdAt = at();
    const order = await db
      .insert(schema.serviceOrders)
      .values({ number: `TCK-A-${n}`, userId: biz.admin.id, storeId, customerId: customer(), subtotal, discount: 0, taxTotal, total, paymentStatus: "paid", createdAt, cancelledAt: rnd() < 0.2 ? createdAt : null })
      .returning()
      .get();
    if (rnd() < 0.7) payments.push(paymentRow("service_order", order.id, rnd() < 0.5 ? total : 50.5, storeId));
    if (rnd() < 0.3) payments.push(paymentRow("service_order", order.id, 10.1, storeId));
  }

  const debtIds: number[] = [];
  for (let n = 1; n <= 24; n++) {
    const total = money();
    const storeId = store();
    const supplierId = pick(suppliers).id;
    const purchase = await db
      .insert(schema.purchases)
      .values({ number: `ACH-A-${n}`, supplierId, userId: biz.admin.id, storeId, status: pick(["received", "received", "received", "ordered", "cancelled"]), total, createdAt: at() })
      .returning()
      .get();
    const paid = rnd() < 0.5 ? total : Math.round(total * 25) / 100;
    if (rnd() < 0.8) payments.push(paymentRow("purchase", purchase.id, paid, storeId));
    if (rnd() < 0.5) {
      const debt = await db
        .insert(schema.supplierDebts)
        .values({ supplierId, purchaseId: purchase.id, storeId, originalAmount: Math.round((total - paid) * 100) / 100, remainingBalance: money(), status: pick(["open", "partial", "settled"]), createdAt: at() })
        .returning()
        .get();
      debtIds.push(debt.id);
    }
  }
  // Une dette sans achat (reprise d'un ancien solde).
  debtIds.push((await db.insert(schema.supplierDebts).values({ supplierId: suppliers[0]!.id, storeId: biz.storeId, originalAmount: 500, remainingBalance: 320.3, status: "open", createdAt: at() }).returning().get()).id);

  const creditIds: number[] = [];
  for (let n = 0; n < 12; n++) {
    const credit = await db
      .insert(schema.customerCredits)
      .values({ customerId: pick(customers).id, saleId: pick(saleIds), storeId: store(), originalAmount: money(), remainingBalance: money(), status: pick(["open", "partial", "settled"]), createdAt: at() })
      .returning()
      .get();
    creditIds.push(credit.id);
  }
  await db.insert(schema.creditRepayments).values([
    ...Array.from({ length: 30 }, () => ({ creditId: pick(creditIds), amount: money(), method: method(), paidAt: at() })),
    { creditId: 9999, amount: 7.7, method: "cash", paidAt: "2026-03-02 11:00:00" },
  ]);
  await db.insert(schema.supplierDebtPayments).values([
    ...Array.from({ length: 30 }, () => ({ debtId: pick(debtIds), amount: money(), paidAt: at() })),
    { debtId: 9999, amount: 8.8, paidAt: "2026-03-02 11:00:00" },
  ]);

  for (let n = 0; n < 30; n++) {
    const storeId = store();
    const expense = await db
      .insert(schema.expenses)
      .values({ category: pick(["Loyer", "Eau", "Atelier"]), amount: money(), expenseDate: pick(DAYS), note: rnd() < 0.5 ? "note" : null, paymentMethod: rnd() < 0.8 ? method() : null, userId: biz.admin.id, storeId })
      .returning()
      .get();
    payments.push(paymentRow("expense", expense.id, expense.amount, storeId));
  }
  await db.insert(schema.syscohadaExpenseAccounts).values({ category: "Atelier", accountCode: "622", accountLabel: "Locations" });

  for (const type of ["refund", "gas_deposit", "gas_deposit_refund", "gas_driver_settlement", "inconnu"]) {
    for (let n = 0; n < 5; n++) payments.push(paymentRow(type, 1 + n, money(), rnd() < 0.2 ? null : store()));
  }
  await db.insert(schema.payments).values(payments);

  await db.insert(schema.stockMovements).values(
    Array.from({ length: 20 }, () => ({
      variantId: pick(products).defaultVariant.id,
      locationId: rnd() < 0.6 ? biz.locations.surface : otherLocation,
      quantityDelta: int(20) - 4,
      movementType: "adjustment",
      referenceType: "manual",
      createdBy: biz.admin.id,
      createdAt: at(),
    })),
  );
}

// Jeu de bornes : pour le 2026-03 (jours locaux), une ligne juste avant, au début, à la fin et juste après.
function shift(sqlUtc: string, seconds: number): string {
  const d = new Date(sqlUtc.replace(" ", "T") + "Z");
  d.setUTCSeconds(d.getUTCSeconds() + seconds);
  return d.toISOString().replace("T", " ").slice(0, 19);
}

async function seedBounds(dev: TestDevice) {
  const db = dev.db!;
  const b = await seedBusiness(db);
  const start = localDayStartUtc("2026-03-01");
  const end = localDayEndUtc("2026-03-31");
  const at = [shift(start, -1), start, end, shift(end, 1)];
  const amounts = [1, 2, 4, 8]; // une somme de 6 = exactement les deux lignes de la période
  const supplier = await db.insert(schema.suppliers).values({ name: "F" }).returning().get();
  const customer = await db.insert(schema.customers).values({ fullName: "C", syncId: "b1" }).returning().get();
  const credit = await db.insert(schema.customerCredits).values({ customerId: customer.id, storeId: b.storeId, originalAmount: 100, remainingBalance: 100 }).returning().get();
  const debt = await db.insert(schema.supplierDebts).values({ supplierId: supplier.id, storeId: b.storeId, originalAmount: 100, remainingBalance: 100 }).returning().get();
  for (const [i, createdAt] of at.entries()) {
    const total = amounts[i]!;
    const common = { userId: b.admin.id, storeId: b.storeId, subtotal: total, discount: 0, taxTotal: 0, total, createdAt };
    const sale = await db.insert(schema.sales).values({ ...common, number: `VTE-B-${i}`, saleMode: "pos" }).returning().get();
    const order = await db.insert(schema.serviceOrders).values({ ...common, number: `TCK-B-${i}` }).returning().get();
    const purchase = await db.insert(schema.purchases).values({ number: `ACH-B-${i}`, supplierId: supplier.id, userId: b.admin.id, storeId: b.storeId, total, createdAt }).returning().get();
    for (const [referenceType, referenceId] of [["sale", sale.id], ["service_order", order.id], ["purchase", purchase.id]] as const) {
      await db.insert(schema.payments).values({ referenceType, referenceId, method: "cash", amount: total, storeId: b.storeId, createdAt });
    }
    await db.insert(schema.refunds).values({ saleId: sale.id, userId: b.admin.id, reason: "r", method: "cash", subtotal: total, taxTotal: 0, total, createdAt });
    await db.insert(schema.payments).values({ referenceType: "expense", referenceId: i + 1, method: "cash", amount: total, storeId: b.storeId, createdAt });
    await db.insert(schema.creditRepayments).values({ creditId: credit.id, amount: total, method: "cash", paidAt: createdAt });
    await db.insert(schema.supplierDebtPayments).values({ debtId: debt.id, amount: total, paidAt: createdAt });
    await db.insert(schema.expenses).values({ category: "X", amount: total, expenseDate: ["2026-02-28", "2026-03-01", "2026-03-31", "2026-04-01"][i]!, userId: b.admin.id, storeId: b.storeId });
  }
  return b;
}

let boundsStore: number;

beforeAll(async () => {
  device = await createDevice("accounting-reads");
  await seedVaried(device);
  bounds = await createDevice("accounting-bounds");
  boundsStore = (await seedBounds(bounds)).storeId;
});

afterAll(releaseDevices);

async function runAll() {
  const db = useDevice(device);
  const out: Record<string, unknown> = {};
  for (const [label, from, to] of [
    ["mars", "2026-03-01", "2026-03-31"],
    ["un jour", "2026-03-02", "2026-03-02"],
    ["tout", "1970-01-01", "2026-12-31"],
    ["vide", "2027-01-01", "2027-01-31"],
  ] as const) {
    for (const [shop, storeId] of [["toutes", undefined], ["principale", biz.storeId], ["autre", otherStore]] as const) {
      const range = { from, to };
      out[`ventes ${label} ${shop}`] = await getJournalVentes(db, range, storeId);
      out[`achats ${label} ${shop}`] = await getJournalAchats(db, range, storeId);
      out[`trésorerie ${label} ${shop}`] = await getJournalTresorerie(db, range, storeId);
      out[`balance ${label} ${shop}`] = await getBalanceGenerale(db, range, storeId);
      out[`flux ${label} ${shop}`] = await getCashFlow(db, range, storeId);
    }
    out[`résultat ${label}`] = await getIncomeStatement(db, { from, to });
  }
  out["bilan mars"] = await getBalanceSheet(db, "2026-03-31");
  out["bilan"] = await getBalanceSheet(db, "2026-12-31");
  return out;
}

describe("journal SYSCOHADA et rapports comptables = ancienne implémentation", () => {
  it("instantané (capture avec CAPTURE_READS=1 sur l'ancien code)", async () => {
    const got = JSON.parse(JSON.stringify(await runAll()));
    if (process.env.CAPTURE_READS) {
      writeFileSync(SNAPSHOT, JSON.stringify(got, null, 1));
      return;
    }
    expect(existsSync(SNAPSHOT)).toBe(true);
    expect(got).toEqual(JSON.parse(readFileSync(SNAPSHOT, "utf-8")));
  });

  it("le jeu de données couvre les cas visés", async () => {
    const out = JSON.parse(JSON.stringify(await runAll())) as Record<string, any>;
    for (const key of ["ventes mars toutes", "achats mars toutes", "trésorerie mars toutes", "ventes mars autre", "achats mars autre"]) {
      expect(out[key].length, key).toBeGreaterThan(5);
    }
    expect(out["résultat mars"].serviceRevenue).toBeGreaterThan(0);
    expect(out["bilan"].receivables).toBeGreaterThan(0);
    expect(out["bilan"].payables).toBeGreaterThan(0);
  });
});

describe("bornes de période en jours locaux (UTC+1)", () => {
  const march = { from: "2026-03-01", to: "2026-03-31" };
  const pieces = (lines: { piece: string }[]) => [...new Set(lines.map((l) => l.piece))].sort();

  it("journaux : la première et la dernière seconde locales sont comprises, pas leurs voisines", async () => {
    const db = useDevice(bounds);
    for (const storeId of [undefined, boundsStore]) {
      expect(pieces(await getJournalVentes(db, march, storeId))).toEqual(["AV-VTE-B-1", "AV-VTE-B-2", "TCK-B-1", "TCK-B-2", "VTE-B-1", "VTE-B-2"]);
      expect(pieces(await getJournalAchats(db, march, storeId))).toEqual(["ACH-B-1", "ACH-B-2"]);
      const treasury = await getJournalTresorerie(db, march, storeId);
      expect(treasury.filter((l) => l.piece.startsWith("REG-")).map((l) => l.debit + l.credit).sort()).toEqual([2, 2, 2, 2, 4, 4, 4, 4]);
      expect(treasury.filter((l) => l.piece.startsWith("DEP-") && l.debit > 0).map((l) => l.debit).sort()).toEqual([2, 4]);
    }
  });

  it("trésorerie : mêmes bornes", async () => {
    const db = useDevice(bounds);
    for (const storeId of [undefined, boundsStore]) {
      const flow = await getCashFlow(db, march, storeId);
      expect(flow.byMonth).toEqual([{ month: "2026-03", cashIn: 18, cashOut: 18, net: 0 }]);
    }
  });

  it("écritures datées du jour local : minuit UTC ne fait pas changer de jour", async () => {
    const db = useDevice(bounds);
    const dated = (lines: { piece: string; date: string }[]) => [...new Set(lines.map((l) => `${l.piece} ${l.date}`))].sort();
    expect(dated(await getJournalVentes(db, march))).toEqual([
      "AV-VTE-B-1 2026-03-01", "AV-VTE-B-2 2026-03-31",
      "TCK-B-1 2026-03-01", "TCK-B-2 2026-03-31",
      "VTE-B-1 2026-03-01", "VTE-B-2 2026-03-31",
    ]);
    expect(dated(await getJournalAchats(db, march))).toEqual(["ACH-B-1 2026-03-01", "ACH-B-2 2026-03-31"]);
    const repayments = (await getJournalTresorerie(db, march)).filter((l) => l.piece.startsWith("REG-"));
    expect(repayments.map((l) => `${l.piece.slice(0, 5)} ${l.date} ${l.debit + l.credit}`).sort()).toEqual(
      ["REG-C", "REG-F"].flatMap((p) => [`${p} 2026-03-01 2`, `${p} 2026-03-01 2`, `${p} 2026-03-31 4`, `${p} 2026-03-31 4`]),
    );
  });

  it("compte de résultat : les tickets de service suivent le jour local, comme les ventes", async () => {
    const db = useDevice(bounds);
    const revenue = async (from: string, to: string) => (await getIncomeStatement(db, { from, to })).serviceRevenue;
    expect(await revenue("2026-03-01", "2026-03-31")).toBe(2 + 4);
    expect(await revenue("2026-02-01", "2026-02-28")).toBe(1);
    expect(await revenue("2026-04-01", "2026-04-30")).toBe(8);
  });
});

describe("découpage des listes d'identifiants", () => {
  it("parcourt tous les paquets (au-delà de 500 valeurs) et remet les lignes dans l'ordre de saisie", async () => {
    const values = Array.from({ length: 1201 }, (_, i) => 1201 - i);
    const rows = await inChunks(values, async (chunk) => {
      expect(chunk.length).toBeLessThanOrEqual(500);
      return chunk.map((id) => ({ id }));
    });
    expect(byId(rows).map((r) => r.id)).toEqual(Array.from({ length: 1201 }, (_, i) => i + 1));
  });
});

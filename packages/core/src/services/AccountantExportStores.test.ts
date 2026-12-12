import { schema } from "@gestion-boutique/database";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../test/testDb";
import { buildAccountantExport } from "./AccountantExportService";

// Les feuilles « Remboursements », « Règlements clients » et « Créances ouvertes » ignoraient la boutique demandée.
// L'instantané (pris avec l'ANCIEN code) fige l'export global et, par boutique, les feuilles déjà filtrées :
//   CAPTURE_READS=1 pnpm --filter @gestion-boutique/core exec vitest run src/services/AccountantExportStores.test.ts
// À capturer en UTC ou dans le même fuseau : les horodatages sont choisis à midi pour ne pas changer de jour.
const SNAPSHOT = join(__dirname, "AccountantExportStores.snapshot.json");
const range = { from: "2024-03-01", to: "2024-03-31" };
const FILTERED = ["Remboursements", "Règlements clients", "Créances ouvertes"];
// Lignes du résumé calculées à partir des trois feuilles.
const FILTERED_SUMMARY = ["Remboursements", "Ventes nettes", "Règlements de créances reçus", "Créances clients restant dues (aujourd'hui)"];

let device: TestDevice;
let biz: SeededBusiness;
let otherStore: number;

beforeAll(async () => {
  device = await createDevice("accountant-stores");
  const db = device.db!;
  biz = await seedBusiness(db);
  otherStore = (await db.insert(schema.stores).values({ name: "Autre" }).returning().get()).id;

  for (const [i, storeId] of [biz.storeId, otherStore].entries()) {
    const n = i + 1;
    const customer = await db.insert(schema.customers).values({ fullName: `Client ${n}` }).returning().get();
    const sale = await db
      .insert(schema.sales)
      .values({ number: `VTE-${n}`, userId: biz.admin.id, storeId, saleMode: "pos", subtotal: 1000 * n, total: 1000 * n, createdAt: `2024-03-0${n} 12:00:00` })
      .returning()
      .get();
    // Vente de février remboursée en mars : la boutique vient de la vente, hors période comprise.
    const oldSale = await db
      .insert(schema.sales)
      .values({ number: `VTE-OLD-${n}`, userId: biz.admin.id, storeId, saleMode: "pos", subtotal: 500, total: 500, createdAt: "2024-02-15 12:00:00" })
      .returning()
      .get();
    await db.insert(schema.refunds).values([
      { saleId: sale.id, subtotal: 100 * n, total: 100 * n, method: "cash", userId: biz.admin.id, createdAt: `2024-03-1${n} 12:00:00` },
      { saleId: oldSale.id, subtotal: 50 * n, total: 50 * n, method: "cash", userId: biz.admin.id, createdAt: `2024-03-2${n} 12:00:00` },
      // Hors période : ne doit apparaître nulle part.
      { saleId: sale.id, subtotal: 9, total: 9, method: "cash", userId: biz.admin.id, createdAt: "2024-04-05 12:00:00" },
    ]);
    const credit = await db
      .insert(schema.customerCredits)
      .values({ customerId: customer.id, storeId, originalAmount: 3000 * n, remainingBalance: 2000 * n, status: "partial", createdAt: `2024-03-0${n} 13:00:00` })
      .returning()
      .get();
    // Un règlement avec sa boutique, un ancien sans (rattaché par la créance, comme dans la trésorerie).
    await db.insert(schema.creditRepayments).values([
      { creditId: credit.id, amount: 700 * n, method: "cash", storeId, paidAt: `2024-03-0${n + 3} 12:00:00` },
      { creditId: credit.id, amount: 300 * n, paidAt: `2024-03-0${n + 5} 12:00:00` },
      { creditId: credit.id, amount: 9, paidAt: "2024-04-06 12:00:00" },
    ]);
  }
});

afterAll(releaseDevices);

async function runAll() {
  return {
    global: await buildAccountantExport(device.db!, range),
    mine: await buildAccountantExport(device.db!, range, biz.storeId),
    other: await buildAccountantExport(device.db!, range, otherStore),
  };
}

type Export = Awaited<ReturnType<typeof buildAccountantExport>>;
const rows = (data: Export, name: string) => data.sheets.find((s) => s.name === name)!.rows;
const summary = (data: Export) => Object.fromEntries(rows(data, "Résumé").map((r) => [r["Libellé"], r["Montant"]]));
const unaffected = (data: Export) => ({
  sheets: data.sheets.filter((s) => !FILTERED.includes(s.name) && s.name !== "Résumé"),
  summary: Object.entries(summary(data)).filter(([label]) => !FILTERED_SUMMARY.includes(label)),
});

describe("export comptable par boutique", () => {
  it("l'export global et les feuilles déjà filtrées ne changent pas (instantané de l'ancien code)", async () => {
    const got = await runAll();
    const view = JSON.parse(JSON.stringify({ global: got.global, mine: unaffected(got.mine), other: unaffected(got.other) }));
    if (process.env.CAPTURE_READS) {
      writeFileSync(SNAPSHOT, JSON.stringify(view, null, 1));
      return;
    }
    expect(existsSync(SNAPSHOT)).toBe(true);
    expect(view).toEqual(JSON.parse(readFileSync(SNAPSHOT, "utf-8")));
  });

  it("remboursements, règlements et créances ouvertes suivent la boutique demandée", async () => {
    const got = await runAll();
    for (const [data, n] of [[got.mine, 1], [got.other, 2]] as const) {
      expect(rows(data, "Remboursements").map((r) => [r["Vente"], r["Total TTC"]])).toEqual([[`VTE-${n}`, 100 * n], [`VTE-OLD-${n}`, 50 * n]]);
      expect(rows(data, "Règlements clients").map((r) => [r["Client"], r["Montant"]])).toEqual([[`Client ${n}`, 700 * n], [`Client ${n}`, 300 * n]]);
      expect(rows(data, "Créances ouvertes").map((r) => [r["Client"], r["Reste dû"]])).toEqual([[`Client ${n}`, 2000 * n]]);
      expect(summary(data)).toMatchObject({
        "Remboursements": 150 * n,
        "Ventes nettes": 850 * n,
        "Règlements de créances reçus": 1000 * n,
        "Créances clients restant dues (aujourd'hui)": 2000 * n,
      });
    }
    // Les deux boutiques réunies redonnent l'export global : aucune ligne perdue ni comptée deux fois.
    for (const name of FILTERED) {
      const both = [...rows(got.mine, name), ...rows(got.other, name)].map((r) => JSON.stringify(r)).sort();
      expect(both).toEqual(rows(got.global, name).map((r) => JSON.stringify(r)).sort());
    }
  });
});

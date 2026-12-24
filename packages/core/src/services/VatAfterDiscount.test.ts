import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { apportionTax, saleTaxTotal } from "../domain/tax";
import { buildFneInvoicePayload } from "../fne/fnePayload";
import { applyRemoteSyncEvent } from "../sync/applyRemoteEvents";
import { onSyncEvent, type SaleCreatedEventPayload, type SyncEvent } from "../sync/syncEvents";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../test/testDb";
import { getIncomeStatement } from "./AccountingService";
import { createProduct } from "./ProductsService";
import { createRefund } from "./RefundsService";
import { getTaxCollected } from "./ReportsService";
import { createSale } from "./SalesService";
import { getBalanceGenerale, getJournalVentes } from "./SyscohadaService";

// La TVA d'une vente remisée sur la facture est extraite APRÈS la remise, répartie au prorata sur les lignes (taux
// différents compris) ; une vente antérieure garde sa TVA et ses remboursements restent cohérents avec elle.

const range = { from: "2000-01-01", to: "2100-01-01" };
const round = (n: number) => Math.round(n * 100) / 100;
const RATES = [18, 9, 0];

let device: TestDevice;
let other: TestDevice;
let biz: SeededBusiness;
let variants: number[];
const perms = () => biz.admin.permissions;

async function setup(dev: TestDevice) {
  const db = useDevice(dev);
  const seeded = await seedBusiness(db);
  const ids: number[] = [];
  for (const [i, rate] of RATES.entries()) {
    const p = await createProduct(db, { name: `P${i}`, purchasePrice: 10, salePrice: 100, taxRate: rate, createdBy: seeded.admin.id }, seeded.admin.permissions);
    ids.push(p.defaultVariant.id);
    // Stock sans lot : les mouvements de vente d'un appareil se rejouent tels quels sur l'autre.
    await db.insert(schema.stockMovements).values({ variantId: p.defaultVariant.id, locationId: seeded.locations.surface, quantityDelta: 1000, movementType: "adjustment", referenceType: "manual" });
  }
  return { seeded, ids };
}

beforeAll(async () => {
  other = await createDevice("vat-master");
  await setup(other);
  device = await createDevice("vat");
  const s = await setup(device);
  biz = s.seeded;
  variants = s.ids;
});
afterAll(releaseDevices);

const sell = (lines: { variant: number; quantity: number; unitPrice: number; discount?: number }[], discount = 0) =>
  createSale(
    useDevice(device),
    {
      userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", discount,
      items: lines.map((l) => ({ variantId: variants[l.variant]!, quantity: l.quantity, unitPrice: l.unitPrice, discount: l.discount, taxRate: RATES[l.variant]! })),
    },
    perms(),
  );
const itemsOf = async (saleId: number) =>
  (await device.db!.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId))).map((item) => ({ ...item, name: `Article ${item.variantId}` }));
const refund = (saleId: number, items: { saleItemId: number; quantity: number }[]) =>
  createRefund(useDevice(device), { saleId, items: items.map((i) => ({ ...i, restock: false })), reason: "retour", method: "cash", userId: biz.admin.id }, perms());

describe("calcul", () => {
  it("répartit la remise au prorata entre des taux différents, au centime", () => {
    const lines = [{ total: 200, taxRate: 18 }, { total: 90, taxRate: 9 }, { total: 100, taxRate: 0 }];
    // 40 de remise sur 390 : chaque ligne garde 350/390 de son montant.
    const factor = 350 / 390;
    expect(saleTaxTotal(lines, 40)).toBe(round((200 * factor * 18) / 118 + (90 * factor * 9) / 109));
    expect(saleTaxTotal(lines, 0)).toBe(round((200 * 18) / 118 + (90 * 9) / 109));
    expect(saleTaxTotal(lines, 390)).toBe(0);
  });

  it("la répartition d'une TVA enregistrée en redonne exactement la somme, quel que soit son montant", () => {
    const lines = [{ total: 200, taxRate: 18 }, { total: 90, taxRate: 9 }, { total: 100, taxRate: 0 }];
    for (const tax of [34.07, 37.94, 0]) {
      const shares = apportionTax(tax, lines);
      expect(shares.reduce((a, b) => a + b, 0)).toBeCloseTo(tax, 10);
      expect(shares[2]).toBe(0);
    }
    // Aucune ligne taxée mais une TVA enregistrée (donnée ancienne) : répartie selon les montants.
    expect(apportionTax(10, [{ total: 30, taxRate: 0 }, { total: 70, taxRate: 0 }])).toEqual([3, 7]);
  });
});

describe("vente, remboursement, journaux", () => {
  it("enregistre la TVA après la remise et les journaux s'équilibrent au centime", async () => {
    const sale = await sell([{ variant: 0, quantity: 2, unitPrice: 100 }, { variant: 1, quantity: 1, unitPrice: 100, discount: 10 }, { variant: 2, quantity: 1, unitPrice: 100 }], 40);
    expect(sale.total).toBe(350);
    const factor = 350 / 390;
    expect(sale.taxTotal).toBe(round((200 * factor * 18) / 118 + (90 * factor * 9) / 109));
    const journal = (await getJournalVentes(device.db!, range)).filter((l) => l.piece === sale.number);
    const byAccount = (prefix: string) => round(journal.filter((l) => l.compte.startsWith(prefix)).reduce((s, l) => s + l.credit - l.debit, 0));
    expect(byAccount("443")).toBe(sale.taxTotal);
    expect(byAccount("70")).toBe(round(sale.total - sale.taxTotal));

    // Remboursement en trois fois : la TVA rendue totalise exactement celle de la vente, jamais plus.
    const items = await itemsOf(sale.id);
    const r1 = await refund(sale.id, [{ saleItemId: items[0]!.id, quantity: 1 }]);
    expect(r1.taxTotal).toBeCloseTo(((100 * factor * 18) / 118), 2);
    const r2 = await refund(sale.id, [{ saleItemId: items[1]!.id, quantity: 1 }]);
    const r3 = await refund(sale.id, [{ saleItemId: items[0]!.id, quantity: 1 }, { saleItemId: items[2]!.id, quantity: 1 }]);
    expect(round(r1.total + r2.total + r3.total)).toBe(350);
    expect(round(r1.taxTotal + r2.taxTotal + r3.taxTotal)).toBe(sale.taxTotal);
    expect((await getTaxCollected(device.db!, range)).totalTaxCollected).toBeCloseTo(0, 8);
    const balance = await getBalanceGenerale(device.db!, range);
    expect(balance.filter((l) => l.compte.startsWith("443")).reduce((s, l) => s + l.solde, 0)).toBeCloseTo(0, 8);
    expect((await getIncomeStatement(device.db!, range)).salesRevenue).toBeCloseTo(0, 8);
  });

  it("une vente enregistrée avec l'ancien calcul garde sa TVA et ses remboursements la suivent", async () => {
    const sale = await sell([{ variant: 0, quantity: 2, unitPrice: 100 }, { variant: 2, quantity: 2, unitPrice: 100 }], 100);
    const legacyTax = (200 * 18) / 118; // avant la remise sur la facture
    await device.db!.update(schema.sales).set({ taxTotal: legacyTax }).where(eq(schema.sales.id, sale.id)).run();
    const items = await itemsOf(sale.id);
    const first = await refund(sale.id, [{ saleItemId: items[0]!.id, quantity: 1 }]);
    expect(first.taxTotal).toBeCloseTo((100 * 18) / 118, 2);
    const rest = await refund(sale.id, [{ saleItemId: items[0]!.id, quantity: 1 }, { saleItemId: items[1]!.id, quantity: 2 }]);
    expect(round(first.taxTotal + rest.taxTotal)).toBe(round(legacyTax));
    expect((await device.db!.select().from(schema.sales).where(eq(schema.sales.id, sale.id)).get())!.taxTotal).toBe(legacyTax);
  });
});

describe("appareil relié", () => {
  async function capture(run: () => Promise<unknown>): Promise<SyncEvent<SaleCreatedEventPayload>> {
    const events: SyncEvent[] = [];
    const off = onSyncEvent((e) => events.push(e));
    await run();
    off();
    return events.find((e) => e.type === "sale.created") as SyncEvent<SaleCreatedEventPayload>;
  }
  const lines = [{ variant: 0, quantity: 2, unitPrice: 100 }, { variant: 1, quantity: 1, unitPrice: 100 }];
  const taxAfter = () => saleTaxTotal([{ total: 200, taxRate: 18 }, { total: 100, taxRate: 9 }], 30);

  it("le Maître accepte la TVA après remise et, d'un appareil pas encore mis à jour, l'ancienne ; rien d'autre", async () => {
    const attempt = async (taxTotal: number) => {
      const event = await capture(() => sell(lines, 30));
      expect(event.payload.sale.taxTotal).toBe(taxAfter());
      event.payload.sale.taxTotal = taxTotal;
      return applyRemoteSyncEvent(useDevice(other), event);
    };
    await attempt(taxAfter());
    await attempt((200 * 18) / 118 + (100 * 9) / 109);
    await expect(attempt(taxAfter() + 2)).rejects.toThrow();
    await expect(attempt(0)).rejects.toThrow();
  });
});

describe("FNE", () => {
  it("la remise sur la facture est un pourcentage du total après remises de ligne", async () => {
    const sale = await sell([{ variant: 0, quantity: 2, unitPrice: 100, discount: 100 }], 10);
    const payload = buildFneInvoicePayload(sale, await itemsOf(sale.id), null, { phone: "0", email: "a@b.c", fneEstablishment: null, fnePointOfSale: null }, "cash");
    expect(payload.discount).toBeCloseTo(10, 8); // 10 sur les 100 restants après la remise de ligne
    expect(payload.items[0]!.discount).toBeCloseTo(50, 8);
  });

  it("envoie le prix hors taxe : la TVA ajoutée par la DGI redonne le montant encaissé", async () => {
    const sale = await sell([{ variant: 0, quantity: 2, unitPrice: 118 }, { variant: 1, quantity: 1, unitPrice: 109 }, { variant: 2, quantity: 1, unitPrice: 100 }]);
    const items = await itemsOf(sale.id);
    const settings = { phone: "0", email: "a@b.c", fneEstablishment: null, fnePointOfSale: null };
    const payload = buildFneInvoicePayload(sale, items, null, settings, "cash");
    expect(payload.items.map((i) => i.amount)).toEqual([100, 100, 100]);
    const rates = { TVA: 18, TVAB: 9, TVAC: 0, TVAD: 0 };
    const total = payload.items.reduce((s, i) => s + i.amount * i.quantity * (1 + rates[i.taxes[0]!] / 100), 0);
    expect(total).toBeCloseTo(sale.total, 4);
    // Un taux que la FNE ne connaît pas n'est pas envoyé sous un autre code.
    expect(() => buildFneInvoicePayload(sale, [{ ...items[0]!, taxRate: 7.5 }], null, settings, "cash")).toThrow();
  });
});

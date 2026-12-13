import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProduct } from "../services/ProductsService";
import { createRefund } from "../services/RefundsService";
import { createSale } from "../services/SalesService";
import { getSettings } from "../services/SettingsService";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../test/testDb";
import { listOpenFneCreditNotes, recordFneCreditNoteReference, retryFneCreditNote } from "./fneCreditNotes";
import { processFneQueue } from "./fneProcessor";
import { matchFneItemIds } from "./fneQueue";
import { FneApiError, type FneRefundBody, type FneSignResult, type FneTransport, type FneInvoicePayload } from "./fneTypes";

let device: TestDevice;
let biz: SeededBusiness;
let variants: number[];
const db = () => useDevice(device);
const perms = () => biz.admin.permissions;

beforeAll(async () => {
  device = await createDevice("fne");
  biz = await seedBusiness(db());
  variants = [];
  for (const name of ["Riz", "Huile"]) {
    const p = await createProduct(db(), { name, purchasePrice: 10, salePrice: 118, taxRate: 18, createdBy: biz.admin.id }, perms());
    variants.push(p.defaultVariant.id);
    await db().insert(schema.stockMovements).values({ variantId: p.defaultVariant.id, locationId: biz.locations.surface, quantityDelta: 1000, movementType: "adjustment", referenceType: "manual" });
  }
  await getSettings(db()); // crée la ligne de réglages
  await db().update(schema.businessSettings).set({ fneEnabled: true, fneApiKey: "k" }).run();
});
afterAll(releaseDevices);

const sell = () =>
  createSale(
    db(),
    {
      userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash",
      items: variants.map((variantId) => ({ variantId, quantity: 5, unitPrice: 118, taxRate: 18 })),
    },
    perms(),
  );
const itemsOf = (saleId: number) => db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
const refundOf = async (saleId: number, quantity = 2) => {
  const items = await itemsOf(saleId);
  return createRefund(db(), { saleId, items: [{ saleItemId: items[1]!.id, quantity, restock: false }], reason: "retour", method: "cash", userId: biz.admin.id }, perms());
};
const stored = async (refundId: number) => (await db().select().from(schema.refunds).where(eq(schema.refunds.id, refundId)).get())!;

/** Faux serveur DGI : répond comme le document officiel, garde la trace des appels. */
function fakeDgi(overrides: Partial<FneTransport> = {}) {
  const refunds: Array<{ invoiceId: string; body: FneRefundBody }> = [];
  let n = 0;
  const ok = { ncc: "N", token: "http://verif", warning: false, balanceSticker: 10 };
  const transport: FneTransport = {
    async sign(payload: FneInvoicePayload): Promise<FneSignResult> {
      const k = ++n;
      return {
        ...ok, reference: `F${k}`, invoiceId: `inv-${k}`,
        items: payload.items.map((i, index) => ({ id: `item-${k}-${index}`, quantity: i.quantity, amount: i.amount, description: i.description })),
      };
    },
    async refund(invoiceId, body) {
      refunds.push({ invoiceId, body });
      return { ...ok, reference: `A${refunds.length}` };
    },
    ...overrides,
  };
  return { transport, refunds };
}

describe("avoir FNE au remboursement", () => {
  it("certifie la vente, garde les identifiants, puis envoie l'avoir avec ceux de la DGI", async () => {
    const dgi = fakeDgi();
    const sale = await sell();
    const refund = await refundOf(sale.id);
    expect(refund.fneStatus).toBe("pending");
    await processFneQueue(db(), dgi.transport);

    const certified = (await db().select().from(schema.sales).where(eq(schema.sales.id, sale.id)).get())!;
    expect(certified.fneInvoiceId).toMatch(/^inv-/);
    const second = (await itemsOf(sale.id))[1]!;
    expect(dgi.refunds).toEqual([{ invoiceId: certified.fneInvoiceId, body: { items: [{ id: second.fneItemId, quantity: 2 }] } }]);
    expect(await stored(refund.id)).toMatchObject({ fneStatus: "certified", fneReference: "A1", fneError: null });

    // Déjà certifié : un nouveau passage ne renvoie rien.
    await processFneQueue(db(), dgi.transport);
    expect(dgi.refunds).toHaveLength(1);
  });

  it("attend la certification de la vente avant d'envoyer l'avoir", async () => {
    const sale = await sell();
    const refund = await refundOf(sale.id);
    const down = fakeDgi({ sign: async () => Promise.reject(new FneApiError("Invalid API Key", 401)) });
    await processFneQueue(db(), down.transport);
    expect(down.refunds).toHaveLength(0);
    expect((await stored(refund.id)).fneStatus).toBe("pending");
    const up = fakeDgi();
    await processFneQueue(db(), up.transport);
    expect((await stored(refund.id)).fneStatus).toBe("certified");
  });

  it("un refus de la DGI est réessayé, une réponse perdue ne l'est jamais toute seule", async () => {
    for (const [error, status] of [
      [new FneApiError("Invalid API Key", 401), "failed"],
      [new FneApiError("Internal Server Error", 500), "uncertain"],
      [new FneApiError("Request Timeout", 408), "uncertain"],
      [new FneApiError("Failed to fetch", null), "uncertain"],
    ] as const) {
      const sale = await sell();
      await processFneQueue(db(), fakeDgi().transport);
      const refund = await refundOf(sale.id);
      await processFneQueue(db(), fakeDgi({ refund: async () => Promise.reject(error) }).transport);
      expect(await stored(refund.id)).toMatchObject({ fneStatus: status, fneError: error.message });

      const next = fakeDgi();
      await processFneQueue(db(), next.transport);
      expect(next.refunds).toHaveLength(status === "failed" ? 1 : 0);
      if (status === "uncertain") {
        // Après vérification sur la plateforme : renvoi demandé par une personne.
        await retryFneCreditNote(db(), refund.id, biz.admin.id, perms());
        await processFneQueue(db(), next.transport);
        expect(next.refunds).toHaveLength(1);
      }
      expect((await stored(refund.id)).fneStatus).toBe("certified");
    }
  });

  it("une application fermée pendant l'envoi laisse l'avoir « incertain », sans renvoi", async () => {
    const sale = await sell();
    await processFneQueue(db(), fakeDgi().transport);
    const refund = await refundOf(sale.id);
    await db().update(schema.refunds).set({ fneStatus: "sending" }).where(eq(schema.refunds.id, refund.id)).run();
    const dgi = fakeDgi();
    await processFneQueue(db(), dgi.transport);
    expect(dgi.refunds).toHaveLength(0);
    expect((await stored(refund.id)).fneStatus).toBe("uncertain");
  });

  it("une facture certifiée sans identifiants donne un avoir à établir à la main", async () => {
    const sale = await sell();
    // Comme une vente certifiée avant cette version : statut certifié, aucun identifiant.
    await processFneQueue(db(), fakeDgi({ sign: async () => ({ ncc: "N", reference: "F-ancienne", token: "", warning: false, balanceSticker: 1, invoiceId: null, items: [] }) }).transport);
    const refund = await refundOf(sale.id);
    const dgi = fakeDgi();
    await processFneQueue(db(), dgi.transport);
    expect(dgi.refunds).toHaveLength(0);
    expect((await stored(refund.id)).fneStatus).toBe("manual");
    expect((await listOpenFneCreditNotes(db())).map((n) => n.refundId)).toContain(refund.id);

    await expect(recordFneCreditNoteReference(db(), refund.id, "  ", biz.admin.id, perms())).rejects.toThrow();
    await recordFneCreditNoteReference(db(), refund.id, " A999 ", biz.admin.id, perms());
    expect(await stored(refund.id)).toMatchObject({ fneStatus: "certified", fneReference: "A999" });
    await expect(retryFneCreditNote(db(), refund.id, biz.admin.id, perms())).rejects.toThrow();
  });

  it("une vente jamais soumise à la FNE ne crée aucun avoir", async () => {
    await db().update(schema.businessSettings).set({ fneEnabled: false }).run();
    const sale = await sell();
    const refund = await refundOf(sale.id);
    expect(refund.fneStatus).toBeNull();
    await db().update(schema.businessSettings).set({ fneEnabled: true }).run();
  });
});

describe("identifiants des lignes", () => {
  const sent = [
    { description: "Article #1", quantity: 2, amount: 100.4, taxes: ["TVA" as const] },
    { description: "Article #1", quantity: 1, amount: 90, taxes: ["TVA" as const] },
  ];
  it("retrouve chaque ligne quel que soit l'ordre, et renonce si une ligne manque", () => {
    const certified = [
      { id: "b", description: "Article #1", quantity: 1, amount: 90 },
      { id: "a", description: "Article #1", quantity: 2, amount: 100 },
    ];
    expect(matchFneItemIds(sent, certified)).toEqual(["a", "b"]);
    expect(matchFneItemIds(sent, certified.slice(1))).toBeNull();
  });
});

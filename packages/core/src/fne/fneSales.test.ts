import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCustomer } from "../services/CustomersService";
import { createProduct } from "../services/ProductsService";
import { createRefund } from "../services/RefundsService";
import { createSale, type CreateSaleInput } from "../services/SalesService";
import { getSettings } from "../services/SettingsService";
import { seedBusiness, type SeededBusiness } from "../test/seed";
import { createDevice, releaseDevices, useDevice, type TestDevice } from "../test/testDb";
import { createNetwork, type Network } from "../test/twoDevices";
import { fnePaymentMethod } from "./fnePayload";
import { processFneQueue } from "./fneProcessor";
import { listPendingFneCertifications } from "./fneQueue";
import { listOpenFneSales, recordFneSaleReference, retryFneCertification } from "./fneSales";
import { FneApiError, type FneInvoicePayload, type FneSignResult, type FneTransport } from "./fneTypes";

/** Faux serveur DGI : `fail` fait échouer les appels suivants, `sent` garde les factures reçues. */
function fakeDgi() {
  const sent: FneInvoicePayload[] = [];
  const dgi = {
    sent,
    fail: null as Error | null,
    transport: {
      async sign(payload: FneInvoicePayload): Promise<FneSignResult> {
        sent.push(payload);
        if (dgi.fail) throw dgi.fail;
        const k = sent.length;
        return {
          ncc: "N", token: "t", warning: false, balanceSticker: 1, reference: `F${k}`, invoiceId: `inv-${k}`,
          items: payload.items.map((i, index) => ({ id: `item-${k}-${index}`, quantity: i.quantity, amount: i.amount, description: i.description })),
        };
      },
      async refund() {
        return { ncc: "N", token: "t", warning: false, balanceSticker: 1, reference: "A1" };
      },
    } as FneTransport,
  };
  return dgi;
}

async function enableFne(db: Parameters<typeof getSettings>[0]) {
  await getSettings(db); // crée la ligne de réglages
  await db.update(schema.businessSettings).set({ fneEnabled: true, fneApiKey: "k" }).run();
}

describe("certification des ventes", () => {
  let device: TestDevice;
  let biz: SeededBusiness;
  let rice: number;
  let soap: number;
  const db = () => useDevice(device);
  const perms = () => biz.admin.permissions;

  beforeAll(async () => {
    device = await createDevice("fne-sales");
    biz = await seedBusiness(db());
    const create = async (name: string, taxRate: number) => {
      const p = await createProduct(db(), { name, purchasePrice: 10, salePrice: 1180, taxRate, createdBy: biz.admin.id }, perms());
      await db().insert(schema.stockMovements).values({ variantId: p.defaultVariant.id, locationId: biz.locations.surface, quantityDelta: 1000, movementType: "adjustment", referenceType: "manual" });
      return p.defaultVariant.id;
    };
    rice = await create("Riz", 18);
    soap = await create("Savon", 7);
    await enableFne(db());
  });
  beforeEach(async () => {
    await db().delete(schema.fneQueue).run();
    await db().update(schema.sales).set({ fneStatus: null }).run();
  });
  afterAll(releaseDevices);

  const sell = (extra: Partial<CreateSaleInput> = {}) =>
    createSale(
      db(),
      {
        userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash",
        items: [{ variantId: rice, quantity: 2, unitPrice: 1180, taxRate: 18 }],
        ...extra,
      },
      perms(),
    );
  const stored = async (id: number) => (await db().select().from(schema.sales).where(eq(schema.sales.id, id)).get())!;

  it("une réponse perdue n'est jamais renvoyée seule, et arrête le passage en cours", async () => {
    for (const error of [new FneApiError("Failed to fetch", null), new FneApiError("Internal Server Error", 500), new FneApiError("Timeout", 408)]) {
      const first = await sell();
      const second = await sell();
      const dgi = fakeDgi();
      dgi.fail = error;
      await processFneQueue(db(), dgi.transport);
      expect(await stored(first.id)).toMatchObject({ fneStatus: "uncertain", fneError: error.message });
      // Sans réponse du tout, la vente suivante n'est pas tentée.
      expect((await stored(second.id)).fneStatus).toBe(error.statusCode === null ? "pending" : "uncertain");

      dgi.fail = null;
      dgi.sent.length = 0;
      await processFneQueue(db(), dgi.transport);
      expect(dgi.sent).toHaveLength(error.statusCode === null ? 1 : 0);
      expect((await stored(first.id)).fneStatus).toBe("uncertain");

      // Après vérification sur la plateforme : une personne demande le renvoi.
      await retryFneCertification(db(), first.id, biz.admin.id, perms());
      await processFneQueue(db(), dgi.transport);
      expect((await stored(first.id)).fneStatus).toBe("certified");
      await db().update(schema.sales).set({ fneStatus: "certified" }).run();
    }
  });

  it("un refus de la DGI est réessayé", async () => {
    const sale = await sell();
    const dgi = fakeDgi();
    dgi.fail = new FneApiError("Point of sale is not valid", 400);
    await processFneQueue(db(), dgi.transport);
    expect((await stored(sale.id)).fneStatus).toBe("failed");
    dgi.fail = null;
    await processFneQueue(db(), dgi.transport);
    expect((await stored(sale.id)).fneStatus).toBe("certified");
  });

  it("une application fermée pendant l'envoi laisse la vente « incertaine »", async () => {
    const sale = await sell();
    await db().update(schema.sales).set({ fneStatus: "sending" }).where(eq(schema.sales.id, sale.id)).run();
    const dgi = fakeDgi();
    await processFneQueue(db(), dgi.transport);
    expect(dgi.sent).toHaveLength(0);
    expect((await stored(sale.id)).fneStatus).toBe("uncertain");
  });

  it("un taux inconnu de la FNE n'envoie rien", async () => {
    const sale = await sell({ items: [{ variantId: soap, quantity: 1, unitPrice: 1180, taxRate: 7 }] });
    const dgi = fakeDgi();
    await processFneQueue(db(), dgi.transport);
    expect(dgi.sent).toHaveLength(0);
    expect((await stored(sale.id)).fneStatus).toBe("failed");
  });

  it("un numéro saisi à la main clôt la vente, et un remboursement donne alors un avoir à la main", async () => {
    const sale = await sell();
    const dgi = fakeDgi();
    dgi.fail = new FneApiError("perdu", null);
    await processFneQueue(db(), dgi.transport);
    expect((await listOpenFneSales(db())).map((s) => s.saleId)).toContain(sale.id);
    await expect(recordFneSaleReference(db(), sale.id, "  ", biz.admin.id, perms())).rejects.toThrow();
    await expect(retryFneCertification(db(), sale.id, biz.admin.id, {})).rejects.toThrow();
    await recordFneSaleReference(db(), sale.id, " F999 ", biz.admin.id, perms());
    expect(await stored(sale.id)).toMatchObject({ fneStatus: "certified", fneReference: "F999" });
    expect((await listPendingFneCertifications(db())).map((e) => e.saleId)).not.toContain(sale.id);
    await expect(retryFneCertification(db(), sale.id, biz.admin.id, perms())).rejects.toThrow();

    const [item] = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    const refund = await createRefund(db(), { saleId: sale.id, items: [{ saleItemId: item!.id, quantity: 1, restock: false }], reason: "retour", method: "cash", userId: biz.admin.id }, perms());
    dgi.fail = null;
    await processFneQueue(db(), dgi.transport);
    expect((await db().select().from(schema.refunds).where(eq(schema.refunds.id, refund.id)).get())!.fneStatus).toBe("manual");
  });

  it("envoie le nom de l'article, le mode de paiement, le NCC et les frais de livraison", async () => {
    const company = await createCustomer(db(), { fullName: "KPMG", phone: "0709080765", email: "info@kpmg.ci", ncc: " 9502363N " }, perms());
    // 2 × 1180 TTC, 236 de remise sur la facture (10 %), 500 de livraison.
    await sell({ customerId: company.id, paymentMethod: "mobile_money", discount: 236, deliveryFee: 500, approval: undefined });
    await sell();
    const dgi = fakeDgi();
    await processFneQueue(db(), dgi.transport);
    const [b2b, walkIn] = dgi.sent;

    expect(b2b).toMatchObject({ template: "B2B", clientNcc: "9502363N", clientCompanyName: "KPMG", paymentMethod: "mobile-money" });
    expect(b2b!.discount).toBeUndefined();
    expect(b2b!.items.map((i) => [i.description, i.amount, i.taxes[0]])).toEqual([["Riz", 1000, "TVA"], ["Frais de livraison", 500, "TVAC"]]);
    // La remise de 10 % ne touche que la marchandise : total HT + TVA = total de la vente.
    const total = b2b!.items.reduce((sum, i) => sum + i.amount * i.quantity * (1 - (i.discount ?? 0) / 100) * (i.taxes[0] === "TVA" ? 1.18 : 1), 0);
    expect(total).toBeCloseTo(2360 - 236 + 500, 6);
    expect(walkIn).toMatchObject({ template: "B2C", paymentMethod: "cash" });
    expect(walkIn!.clientNcc).toBeUndefined();
    expect(walkIn!.items).toHaveLength(1);
  });

  it("une part à crédit donne une facture « à terme »", async () => {
    const client = await createCustomer(db(), { fullName: "Awa" }, perms());
    await sell({ customerId: client.id, amountPaid: 1000 });
    const dgi = fakeDgi();
    await processFneQueue(db(), dgi.transport);
    expect(dgi.sent[0]!.paymentMethod).toBe("deferred");
  });

  it("retient le mode du plus gros paiement", () => {
    expect(fnePaymentMethod([{ method: "cash", amount: 100 }, { method: "card", amount: 900 }], false)).toBe("card");
    expect(fnePaymentMethod([], false)).toBe("cash");
  });
});

describe("mode réseau : seul le Maître certifie", () => {
  let net: Network;
  let variantId: number;

  beforeAll(async () => {
    net = await createNetwork(async (db, biz) => {
      const p = await createProduct(db, { name: "Savon", purchasePrice: 400, salePrice: 1180, taxRate: 18, createdBy: biz.admin.id }, biz.admin.permissions);
      variantId = p.defaultVariant.id;
      await db.insert(schema.stockMovements).values({ variantId, locationId: biz.locations.surface, quantityDelta: 50, movementType: "adjustment", referenceType: "manual" });
      await enableFne(db);
    });
  });
  afterAll(() => net.dispose());

  it("une vente d'un appareil relié est certifiée une seule fois, par le Maître", async () => {
    const relay = await net.addRelay("tel");
    const { biz } = net;
    const sale = await net.on(relay, (db) =>
      createSale(
        db,
        { userId: biz.admin.id, saleMode: "pos", storeId: biz.storeId, surfaceLocationId: biz.locations.surface, paymentMethod: "cash", items: [{ variantId, quantity: 1, unitPrice: 1180, taxRate: 18 }] },
        biz.admin.permissions,
      ),
    );
    await net.read(relay, async (db) => {
      expect(await listPendingFneCertifications(db)).toHaveLength(0);
      expect((await db.select().from(schema.sales).where(eq(schema.sales.id, sale.id)).get())!.fneStatus).toBeNull();
    });

    const dgi = fakeDgi();
    await net.read(net.master, async (db) => {
      expect(await listPendingFneCertifications(db)).toHaveLength(1);
      await processFneQueue(db, dgi.transport);
      await processFneQueue(db, dgi.transport);
    });
    expect(dgi.sent).toHaveLength(1);
  });
});

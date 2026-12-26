import { schema } from "@gestion-boutique/database";
import { formatAmountPlain, t } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { setRelayDevice } from "../../domain/relayGuard";
import { getBalanceSheet } from "../../services/AccountingService";
import { ApprovalRequiredError } from "../../services/ApprovalService";
import { getAccountantSections } from "../../services/accountantExtensions";
import { getExpectedCashAmount, openSession } from "../../services/CashSessionService";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { createRefund, previewRefundSplit } from "../../services/RefundsService";
import { getPrepaidAmountForSale } from "../../services/saleExtensions";
import { createSale, type CreateSaleInput, type SaleItemInput } from "../../services/SalesService";
import { updateSettings } from "../../services/SettingsService";
import { getBalanceGenerale } from "../../services/SyscohadaService";
import { ADMIN_APPROVAL_PIN, seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { exchangeClothing, quoteClothingExchange } from "./HabillementExchange";
import { createClothingArticle, listClothingArticles } from "./HabillementService";
import { getVoucher, listOpenVouchers, listRefundVouchers } from "./HabillementVouchers";

let device: TestDevice;
let biz: SeededBusiness;
let m: number;
let l: number;
let coat: number;

const db = () => device.db!;

const sell = (items: SaleItemInput[], extra: Partial<CreateSaleInput> = {}) =>
  createSale(
    db(),
    { userId: biz.admin.id, saleMode: "pos", items, paymentMethod: "cash", surfaceLocationId: biz.locations.surface, storeId: biz.storeId, ...extra },
    biz.admin.permissions,
  );
const one = (variantId: number, unitPrice = 5000) => [{ variantId, quantity: 1, unitPrice }];
const saleItem = async (saleId: number) => (await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId)))[0]!;
const refund = async (saleId: number, extra: Partial<Parameters<typeof createRefund>[1]> = {}, permissions = biz.admin.permissions) =>
  createRefund(
    db(),
    {
      saleId,
      items: [{ saleItemId: (await saleItem(saleId)).id, quantity: 1, restock: true }],
      reason: "taille",
      method: "cash",
      userId: biz.admin.id,
      ...extra,
    },
    permissions,
  );
const asVoucher = { habillement: { asVoucher: true } };
/** Un retour rendu en avoir, prêt à servir. */
const issueVoucher = async (price = 5000) => {
  const sale = await sell(one(price === 5000 ? m : coat, price));
  const done = await refund(sale.id, { extensions: asVoucher });
  return (await listRefundVouchers(db(), done.id))[0]!;
};
const paidOut = async (refundId: number) =>
  (await db().select().from(schema.payments)).filter((p) => p.referenceType === "refund" && p.referenceId === refundId).reduce((s, p) => s + p.amount, 0);
const balance = () => getBalanceSheet(db(), todayISO());
const owed = async () => (await balance()).moduleLiabilities.find((x) => x.id === "habillement-avoirs")?.amount ?? 0;

beforeAll(async () => {
  device = await createDevice("avoirs");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "habillement" }, biz.admin.permissions);
  const make = async (name: string, salePrice: number, sizes: string[]) =>
    (await createClothingArticle(
      db(),
      { name, purchasePrice: 1000, salePrice, cells: sizes.map((size) => ({ size, quantity: 100 })), locationId: biz.locations.surface, userId: biz.admin.id },
      biz.admin.permissions,
    )).id;
  const shirt = await make("Polo", 5000, ["M", "L"]);
  const jacket = await make("Veste", 12000, ["M"]);
  const cells = await listClothingArticles(db(), biz.storeId);
  const cell = (productId: number, label: string) => cells.find((a) => a.productId === productId)!.cells.find((c) => c.label === label)!.variantId;
  [m, l, coat] = [cell(shirt, "M"), cell(shirt, "L"), cell(jacket, "M")];
  await openSession(db(), { userId: biz.admin.id, storeId: biz.storeId, openingAmount: 0 }, biz.admin.permissions);
});

afterAll(() => {
  setRelayDevice(false);
  releaseDevices();
});

describe("avoir", () => {
  it("rendu à la place de l'argent : rien ne sort de la caisse, dette au bilan, résultat inchangé par l'avoir", async () => {
    const session = (await db().select().from(schema.cashSessions))[0]!;
    const sale = await sell(one(m));
    const [before, cash, owedBefore] = [await balance(), await getExpectedCashAmount(db(), session), await owed()];
    const done = await refund(sale.id, { extensions: asVoucher });
    const [voucher] = await listRefundVouchers(db(), done.id);
    expect(voucher).toMatchObject({ amount: 5000, balance: 5000 });
    expect(voucher!.number).toMatch(/^BA-\d{4}-\d{6}$/);
    expect(await paidOut(done.id)).toBe(0);
    expect(await getExpectedCashAmount(db(), session)).toBe(cash);
    expect(await owed()).toBe(owedBefore + 5000);
    const after = await balance();
    expect(after.cash).toBe(before.cash);
    expect(after.equityGap).toBe(before.equityGap);
  });

  it("utilisé plus tard : la vente est la recette, sans paiement, la dette s'éteint", async () => {
    const voucher = await issueVoucher();
    const [before, owedBefore] = [await balance(), await owed()];
    const sale = await sell(one(coat, 12000), { extensions: { habillement: { voucher: voucher.number.toLowerCase() } } });
    const payments = (await db().select().from(schema.payments)).filter((p) => p.referenceType === "sale" && p.referenceId === sale.id);
    expect(payments.map((p) => p.amount)).toEqual([7000]);
    expect(sale.paymentStatus).toBe("paid");
    expect(await getPrepaidAmountForSale(db(), sale.id)).toBe(5000);
    expect((await getVoucher(db(), voucher.number))!.balance).toBe(0);
    expect(await owed()).toBe(owedBefore - 5000);
    const after = await balance();
    expect(after.cumulativeResult).toBeGreaterThan(before.cumulativeResult);
    expect(after.equityGap).toBe(before.equityGap);
    expect((await getReceiptExtras(db(), sale.id)).notes).toEqual([
      t("habillement.receipt.voucherUsed", { number: voucher.number, amount: formatAmountPlain(5000), balance: formatAmountPlain(0) }),
    ]);
  });

  it("en plusieurs fois ; épuisé ou inconnu : refusé ; jamais d'argent en trop", async () => {
    const voucher = await issueVoucher(12000);
    const use = { extensions: { habillement: { voucher: voucher.number } } };
    await sell(one(m), use);
    expect((await getVoucher(db(), voucher.number))!.balance).toBe(7000);
    await expect(sell(one(coat, 12000), { ...use, amountPaid: 12000 })).rejects.toThrow(t("habillement.errors.voucherOverpaid"));
    expect((await getVoucher(db(), voucher.number))!.balance).toBe(7000);
    await sell(one(coat, 12000), use);
    await expect(sell(one(m), use)).rejects.toThrow(t("habillement.errors.voucherEmpty", { number: voucher.number }));
    await expect(sell(one(m), { extensions: { habillement: { voucher: "BA-0" } } })).rejects.toThrow(t("habillement.errors.voucherNotFound", { number: "BA-0" }));
    expect((await listOpenVouchers(db())).some((v) => v.id === voucher.id)).toBe(false);
  });

  it("ce qui a été payé par avoir ne redevient jamais de l'argent", async () => {
    const voucher = await issueVoucher();
    const sale = await sell(one(coat, 12000), { extensions: { habillement: { voucher: voucher.number } } });
    const preview = await previewRefundSplit(db(), { saleId: sale.id, total: 12000, everythingReturned: true });
    expect(preview).toMatchObject({ thirdParty: 5000, cash: 7000 });
    const done = await refund(sale.id);
    expect(await paidOut(done.id)).toBe(7000);
    expect((await listRefundVouchers(db(), done.id))[0]).toMatchObject({ amount: 5000, fromVoucher: 5000 });
  });

  it("vente à crédit : la dette du client diminue d'abord, seul le reste passe en avoir", async () => {
    const sale = await sell(one(m), { newCustomerName: "Awa", amountPaid: 2000 });
    const done = await refund(sale.id, { extensions: asVoucher });
    expect((await listRefundVouchers(db(), done.id))[0]).toMatchObject({ amount: 2000, customerName: "Awa" });
    const [credit] = await db().select().from(schema.customerCredits).where(eq(schema.customerCredits.saleId, sale.id));
    expect(credit!.remainingBalance).toBe(0);
  });

  it("journal SYSCOHADA : compte des avoirs égal à ce qui est encore dû ; dossier comptable", async () => {
    const range = { from: todayISO(), to: todayISO() };
    const rows = await getBalanceGenerale(db(), range);
    const account = rows.find((r) => r.compte === "4198")!;
    expect(-account.solde).toBeCloseTo(await owed(), 2);
    expect(rows.reduce((s, r) => s + r.debit, 0)).toBeCloseTo(rows.reduce((s, r) => s + r.credit, 0), 2);
    const sections = await getAccountantSections({ db: db(), ...range, utcFrom: "1970-01-01 00:00:00", utcTo: "2999-01-01 00:00:00" });
    const section = sections.find((s) => s.sheets[0]?.name === t("habillement.export.sheet"))!;
    expect(section.summary[0]!.amount - section.summary[1]!.amount).toBeCloseTo(await owed(), 2);
  });

  it("appareil relié : ni émission, ni utilisation", async () => {
    const voucher = await issueVoucher();
    const sale = await sell(one(m));
    setRelayDevice(true);
    await expect(refund(sale.id, { extensions: asVoucher })).rejects.toThrow();
    await expect(sell(one(m), { extensions: { habillement: { voucher: voucher.number } } })).rejects.toThrow();
    setRelayDevice(false);
  });
});

describe("échange avec avoir", () => {
  const request = async (saleId: number, newVariantId: number) => ({
    saleId,
    returns: [{ saleItemId: (await saleItem(saleId)).id, quantity: 1, restock: true }],
    newItems: [{ variantId: newVariantId, quantity: 1 }],
    samePrice: false,
  });
  const run = async (saleId: number, newVariantId: number, asVoucherWanted: boolean) =>
    exchangeClothing(
      db(),
      {
        ...(await request(saleId, newVariantId)),
        asVoucher: asVoucherWanted,
        reason: "taille",
        method: "cash",
        userId: biz.admin.id,
        storeId: biz.storeId,
        surfaceLocationId: biz.locations.surface,
      },
      biz.admin.permissions,
    );

  it("moins cher : la différence reste en avoir au lieu de sortir de la caisse", async () => {
    const sale = await sell(one(coat, 12000));
    const quote = await quoteClothingExchange(db(), { ...(await request(sale.id, l)), asVoucher: true });
    expect(quote).toMatchObject({ cashRefund: 0, voucherUsed: 5000, voucherLeft: 7000, difference: 0 });
    const result = await run(sale.id, l, true);
    expect(result).toMatchObject({ cashRefunded: 0, difference: 0 });
    expect(result.voucher).toMatchObject({ amount: 12000, balance: 7000 });
  });

  it("article d'origine payé par avoir : l'échange le reprend sans rendre d'argent", async () => {
    const voucher = await issueVoucher();
    const sale = await sell(one(m), { extensions: { habillement: { voucher: voucher.number } } });
    expect(await quoteClothingExchange(db(), await request(sale.id, l))).toMatchObject({ cashRefund: 0, voucherUsed: 5000, difference: 0 });
    const result = await run(sale.id, l, false);
    expect(result).toMatchObject({ cashRefunded: 0, difference: 0 });
    expect((await getReceiptExtras(db(), result.sale.id)).notes).toContain(t("habillement.receipt.even"));
  });
});

describe("délai d'échange", () => {
  const oldSale = async (daysAgo: number) => {
    const sale = await sell(one(m));
    const at = new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
    await db().update(schema.sales).set({ createdAt: at }).where(eq(schema.sales.id, sale.id)).run();
    return sale;
  };
  // Aucun plafond de remboursement : seul le délai peut demander un responsable.
  beforeAll(() => updateSettings(db(), { approvalRefundThreshold: null }, biz.admin.permissions));
  // Une personne qui rembourse sans pouvoir approuver.
  const clerk = { manage_refunds: true, manage_sales: true };
  const asClerk = (saleId: number, extra: Partial<Parameters<typeof createRefund>[1]> = {}) =>
    refund(saleId, extra, clerk);

  it("sans délai réglé, ou dans le délai : aucun accord demandé", async () => {
    await asClerk((await oldSale(90)).id);
    await updateSettings(db(), { exchangeDelayDays: 7 }, biz.admin.permissions);
    await asClerk((await oldSale(6)).id);
  });

  it("au-delà : accord d'un responsable, pour un remboursement comme pour un échange", async () => {
    const sale = await oldSale(10);
    await expect(asClerk(sale.id)).rejects.toThrow(ApprovalRequiredError);
    const input = {
      saleId: sale.id,
      returns: [{ saleItemId: (await saleItem(sale.id)).id, quantity: 1, restock: true }],
      newItems: [{ variantId: l, quantity: 1 }],
      samePrice: true,
    };
    expect((await quoteClothingExchange(db(), input)).late).toEqual({ days: 10, delay: 7 });
    const exchange = { ...input, reason: "taille", method: "cash" as const, userId: biz.cashier.id, storeId: biz.storeId, surfaceLocationId: biz.locations.surface };
    const before = (await db().select().from(schema.sales)).length;
    await expect(exchangeClothing(db(), exchange, clerk)).rejects.toThrow(ApprovalRequiredError);
    expect((await db().select().from(schema.sales)).length).toBe(before);
    const approval = { approverId: biz.admin.id, pin: ADMIN_APPROVAL_PIN };
    const done = await exchangeClothing(db(), { ...exchange, approval }, clerk);
    expect(done.refund.approvedBy).toBe(biz.admin.id);
  });

  it("refuse un délai négatif ou fractionnaire", async () => {
    await expect(updateSettings(db(), { exchangeDelayDays: -1 }, biz.admin.permissions)).rejects.toThrow(t("habillement.errors.exchangeDelay"));
    await expect(updateSettings(db(), { exchangeDelayDays: 1.5 }, biz.admin.permissions)).rejects.toThrow(t("habillement.errors.exchangeDelay"));
  });
});

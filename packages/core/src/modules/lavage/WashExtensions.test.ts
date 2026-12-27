import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { PermissionError } from "../../domain/permissions";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { createProduct } from "../../services/ProductsService";
import { createRefund } from "../../services/RefundsService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels } from "../../services/StockService";
import { createSalonService, getCommissionStatement, listSalonServices, saveSalonStaff, setCommissionRule, setServiceProducts, updateSalonService } from "../salon";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import {
  checkoutWashTicket,
  getWashDayReport,
  listWashSizePrices,
  listWashTickets,
  removeWashSize,
  saveWashSize,
  saveWashTicket,
  setWashLoyalty,
  setWashSizePrice,
  setWashStatus,
  type SaveWashTicketInput,
} from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let complet: number; // 5 000
let simple: number; // 2 000
let ali: number; // 30 %
let bakary: number; // 20 %
let chaka: number; // 500 par lavage

const perms = () => biz.admin.permissions;
const sellerPerms = () => ({ manage_sales: true }) as ReturnType<typeof perms>;
const db = () => device.db!;
const day = todayISO();

const enter = (plate: string, extra: Partial<SaveWashTicketInput> = {}, p = perms()) =>
  saveWashTicket(db(), { storeId: biz.storeId, plate, staffId: ali, services: [{ variantId: complet, quantity: 1 }], userId: biz.admin.id, ...extra }, p);
const pay = (ticketId: number, p = perms()) => checkoutWashTicket(db(), { ticketId, userId: biz.admin.id, paymentMethod: "cash" }, p);
const ticket = async (id: number) => (await db().select().from(schema.washTickets).where(eq(schema.washTickets.id, id)).get())!;
const statement = (staffId: number) => getCommissionStatement(db(), { staffId, from: day, to: day }, perms());
const earned = async (staffId: number) => (await statement(staffId)).earned;
const items = (saleId: number) => db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, saleId));
const refundAll = async (saleId: number) =>
  createRefund(
    db(),
    { saleId, userId: biz.admin.id, items: (await items(saleId)).map((i) => ({ saleItemId: i.id, quantity: i.quantity, restock: false })), reason: "Mal lavé", method: "cash" },
    perms(),
  );
const staff = async (name: string, kind: "percent" | "amount", value: number) =>
  (await saveSalonStaff(db(), { storeId: biz.storeId, name, commissionKind: kind, commissionValue: value, userId: biz.admin.id }, perms())).id;

beforeAll(async () => {
  device = await createDevice("lavage-plus");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "lavage" }, perms());
  complet = (await createSalonService(db(), { name: "Lavage complet", price: 5000, durationMinutes: 45, createdBy: biz.admin.id }, perms())).variantId;
  simple = (await createSalonService(db(), { name: "Lavage simple", price: 2000, durationMinutes: 15, createdBy: biz.admin.id }, perms())).variantId;
  ali = await staff("Ali", "percent", 30);
  bakary = await staff("Bakary", "percent", 20);
  chaka = await staff("Chaka", "amount", 500);
});

afterAll(releaseDevices);

describe("lavage : plusieurs laveurs", () => {
  it("parts égales : chacun son taux sur sa part ; le remboursement reprend tout", async () => {
    const [a, b] = [await earned(ali), await earned(bakary)];
    const id = await enter("DUO-1", { washers: [{ staffId: ali }, { staffId: bakary }] });
    expect(await ticket(id)).toMatchObject({ staffId: ali });
    const sale = await pay(id);
    expect((await earned(ali)) - a).toBe(750);
    expect((await earned(bakary)) - b).toBe(500);
    await refundAll(sale.id);
    expect((await earned(ali)) - a).toBe(0);
    expect((await earned(bakary)) - b).toBe(0);
  });

  it("parts choisies, montant par lavage partagé, et le bilan du jour les répartit", async () => {
    const [a, c] = [await earned(ali), await earned(chaka)];
    const before = await getWashDayReport(db(), { storeId: biz.storeId, day }, perms());
    const of = (r: typeof before, id: number) => r.byWasher.find((w) => w.staffId === id) ?? { washed: 0, paidAmount: 0 };
    const id = await enter("DUO-2", { washers: [{ staffId: ali, share: 60 }, { staffId: chaka, share: 40 }] });
    await setWashStatus(db(), { ticketId: id, status: "washing", userId: biz.admin.id }, perms());
    await setWashStatus(db(), { ticketId: id, status: "done", userId: biz.admin.id }, perms());
    await pay(id);
    expect((await earned(ali)) - a).toBe(900);
    expect((await earned(chaka)) - c).toBe(200);
    const after = await getWashDayReport(db(), { storeId: biz.storeId, day }, perms());
    expect(of(after, ali).paidAmount - of(before, ali).paidAmount).toBe(3000);
    expect(of(after, chaka).paidAmount - of(before, chaka).paidAmount).toBe(2000);
    expect(of(after, chaka).washed - of(before, chaka).washed).toBe(1);
  });

  it("trois laveurs : les bases s'additionnent à la ligne et un remboursement partiel reprend le prorata", async () => {
    const id = await enter("TRIO", { washers: [{ staffId: ali }, { staffId: bakary }, { staffId: chaka }], services: [{ variantId: simple, quantity: 3 }] });
    const sale = await pay(id);
    const [line] = await items(sale.id);
    const entries = () => db().select().from(schema.salonCommissionEntries).where(eq(schema.salonCommissionEntries.saleId, sale.id));
    expect((await entries()).reduce((s, e) => s + e.baseAmount, 0)).toBe(6000);
    await createRefund(db(), { saleId: sale.id, userId: biz.admin.id, items: [{ saleItemId: line!.id, quantity: 1, restock: false }], reason: "Un raté", method: "cash" }, perms());
    const rows = await entries();
    expect(rows.reduce((s, e) => s + e.baseAmount, 0)).toBeCloseTo(4000, 1);
    expect(rows.reduce((s, e) => s + e.quantity, 0)).toBeCloseTo(2, 6);
    expect(rows.filter((e) => e.refundId != null)).toHaveLength(3);
  });

  it("refuse les parts incomplètes, un laveur en double, et fige les laveurs d'un véhicule payé", async () => {
    await expect(enter("BAD-1", { washers: [{ staffId: ali, share: 60 }, { staffId: bakary, share: 30 }] })).rejects.toThrow(/100/);
    await expect(enter("BAD-2", { washers: [{ staffId: ali, share: 100 }, { staffId: bakary }] })).rejects.toThrow(/100/);
    await expect(enter("BAD-3", { washers: [{ staffId: ali }, { staffId: ali }] })).rejects.toThrow();
    const id = await enter("LOCK-1", { washers: [{ staffId: ali }, { staffId: bakary }] });
    await pay(id);
    await expect(enter("LOCK-1", { id, washers: [{ staffId: ali }] })).rejects.toThrow();
  });
});

describe("lavage : tarif par gabarit", () => {
  let moto: number;
  let suv: number;

  beforeAll(async () => {
    moto = (await saveWashSize(db(), { name: "Moto", userId: biz.admin.id }, perms())).id;
    suv = (await saveWashSize(db(), { name: "4x4", userId: biz.admin.id }, perms())).id;
    await setWashSizePrice(db(), { serviceVariantId: complet, sizeId: moto, price: 2500, userId: biz.admin.id }, perms());
    await setWashSizePrice(db(), { serviceVariantId: complet, sizeId: suv, price: 7000, userId: biz.admin.id }, perms());
  });

  it("le service applique le tarif du gabarit ; sans tarif, le prix de la prestation", async () => {
    const id = await enter("GAB-1", { sizeId: moto, services: [{ variantId: complet, quantity: 1 }, { variantId: simple, quantity: 1 }] });
    const list = await listWashTickets(db(), biz.storeId);
    expect(list.queue.find((q) => q.id === id)).toMatchObject({ total: 4500, sizeId: moto });
    // Prix sous le catalogue de la prestation, mais c'est le tarif enregistré : aucune approbation.
    const sale = await pay(id, sellerPerms());
    expect(sale.total).toBe(4500);
    expect((await getReceiptExtras(db(), sale.id)).notes.join()).toContain("GAB-1");
    const big = await enter("GAB-2", { sizeId: suv });
    expect((await pay(big)).total).toBe(7000);
  });

  it("changer de gabarit change le tarif ; le baisser après le début demande un responsable", async () => {
    const id = await enter("GAB-3", { sizeId: suv });
    await enter("GAB-3", { id, sizeId: moto }, sellerPerms());
    await enter("GAB-3", { id, sizeId: suv }, sellerPerms());
    await setWashStatus(db(), { ticketId: id, status: "washing", userId: biz.admin.id }, perms());
    await expect(enter("GAB-3", { id, sizeId: moto }, sellerPerms())).rejects.toThrow();
    await enter("GAB-3", { id, sizeId: moto });
  });

  it("le tarif suit les taux de commission et la fiche de produits de la prestation", async () => {
    const savon = (await createProduct(db(), { name: "Savon", purchasePrice: 100, salePrice: 200, createdBy: biz.admin.id }, perms())).defaultVariant.id;
    await addManualStockEntry(db(), { variantId: savon, locationId: biz.locations.reserve, quantity: 10, note: "départ", userId: biz.admin.id }, perms());
    await setServiceProducts(db(), { serviceVariantId: complet, items: [{ variantId: savon, quantity: 1 }], userId: biz.admin.id }, perms());
    await setCommissionRule(db(), { staffId: ali, variantId: complet, rate: { kind: "percent", value: 50 }, userId: biz.admin.id }, perms());
    const before = await earned(ali);
    await pay(await enter("GAB-4", { sizeId: suv }));
    expect((await earned(ali)) - before).toBe(3500);
    const stock = (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === savon).reduce((s, l) => s + l.quantity, 0);
    expect(stock).toBe(9);
    await setCommissionRule(db(), { staffId: ali, variantId: complet, rate: null, userId: biz.admin.id }, perms());
    await setServiceProducts(db(), { serviceVariantId: complet, items: [], userId: biz.admin.id }, perms());
  });

  it("droits, tarif retiré, et la prestation de base reste seule modifiable comme prestation", async () => {
    await expect(setWashSizePrice(db(), { serviceVariantId: complet, sizeId: moto, price: 1, userId: biz.cashier.id }, sellerPerms())).rejects.toThrow(PermissionError);
    const variant = (await listWashSizePrices(db())).find((p) => p.sizeId === suv)!.variantId;
    await expect(updateSalonService(db(), { variantId: variant, name: "X", price: 1, durationMinutes: 5, userId: biz.admin.id }, perms())).rejects.toThrow();
    await expect(setWashSizePrice(db(), { serviceVariantId: variant, sizeId: moto, price: 1, userId: biz.admin.id }, perms())).rejects.toThrow();
    const open = await enter("GAB-5", { sizeId: suv });
    await removeWashSize(db(), { sizeId: suv, userId: biz.admin.id }, perms());
    expect((await listSalonServices(db())).map((s) => s.variantId)).not.toContain(variant);
    // Le ticket déjà saisi garde son tarif ; un nouveau ticket prend le prix de la prestation.
    expect((await listWashTickets(db(), biz.storeId)).queue.find((q) => q.id === open)!.total).toBe(7000);
    const fresh = await enter("GAB-6", { sizeId: suv });
    expect((await listWashTickets(db(), biz.storeId)).queue.find((q) => q.id === fresh)!.total).toBe(5000);
  });
});

describe("lavage : Nᵉ lavage offert", () => {
  const loyalty = async (id: number) => (await listWashTickets(db(), biz.storeId)).queue.find((q) => q.id === id)!.loyalty;
  const visit = async (plate: string, p = perms()) => {
    const id = await enter(plate, { staffId: ali });
    const sale = await pay(id, p);
    await setWashStatus(db(), { ticketId: id, status: "washing", userId: biz.admin.id }, perms());
    await setWashStatus(db(), { ticketId: id, status: "done", userId: biz.admin.id }, perms());
    return { id, sale };
  };

  it("réglage réservé, borné ; sans programme rien n'est offert", async () => {
    await expect(setWashLoyalty(db(), { every: 3, userId: biz.cashier.id }, sellerPerms())).rejects.toThrow(PermissionError);
    await expect(setWashLoyalty(db(), { every: 1, userId: biz.admin.id }, perms())).rejects.toThrow();
    await visit("OLD-1");
    await visit("OLD-1");
    expect(await loyalty(await enter("OLD-1"))).toBeNull();
    // Activé : les lavages d'avant ne comptent pas.
    await setWashLoyalty(db(), { every: 3, userId: biz.admin.id }, perms());
    expect((await listWashTickets(db(), biz.storeId)).queue.find((q) => q.plate === "OLD-1")!.loyalty).toMatchObject({ paid: 0, free: false });
  });

  it("le 3ᵉ lavage payé est offert sans approbation, le laveur garde sa commission, puis le compte repart", async () => {
    await visit("FID-1");
    await visit("fid 1");
    const before = await earned(ali);
    const id = await enter("FID1", { services: [{ variantId: simple, quantity: 1 }, { variantId: complet, quantity: 1 }] });
    expect(await loyalty(id)).toMatchObject({ every: 3, paid: 2, free: true });
    const sale = await pay(id, sellerPerms());
    expect(sale.total).toBe(2000); // la plus chère (5 000) est offerte
    expect((await ticket(id)).freeAmount).toBe(5000);
    expect((await earned(ali)) - before).toBe(2100);
    expect((await getReceiptExtras(db(), sale.id)).notes.join()).toMatch(/offert/i);
    const next = await enter("FID-1X");
    expect(await loyalty(next)).toMatchObject({ paid: 0, free: false });
  });

  it("un lavage remboursé ne compte pas, et la remise reste contrôlée hors du lavage offert", async () => {
    const first = await visit("REM-1");
    await visit("REM-1");
    await refundAll(first.sale.id);
    const id = await enter("REM-1");
    expect(await loyalty(id)).toMatchObject({ paid: 1, free: false });
    // Pas de droit : aucune remise ne passe sans approbation.
    await expect(checkoutWashTicket(db(), { ticketId: id, userId: biz.cashier.id, paymentMethod: "cash", discount: 5000 }, sellerPerms())).rejects.toThrow();
  });

  it("un lavage entièrement offert se vend à zéro ; remboursé, le droit revient", async () => {
    await visit("ZERO-1");
    await visit("ZERO-1");
    const before = await earned(ali);
    const { id, sale } = await visit("ZERO-1", sellerPerms());
    expect(sale.total).toBe(0);
    expect((await ticket(id)).freeAmount).toBe(5000);
    expect((await earned(ali)) - before).toBe(1500);
    await refundAll(sale.id);
    expect((await earned(ali)) - before).toBe(0);
    expect(await loyalty(await enter("ZERO-1"))).toMatchObject({ paid: 2, free: true });
  });
});

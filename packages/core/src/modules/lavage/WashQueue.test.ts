import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { todayISO } from "../../domain/expiry";
import { PermissionError } from "../../domain/permissions";
import { MasterOnlyError, setRelayDevice } from "../../domain/relayGuard";
import { getReceiptExtras } from "../../services/receiptExtensions";
import { createProduct } from "../../services/ProductsService";
import { createRefund } from "../../services/RefundsService";
import { updateSettings } from "../../services/SettingsService";
import { addManualStockEntry, getStockLevels } from "../../services/StockService";
import { getInitialModuleFlags, getOfferedModules } from "../activities";
import { createSalonService, getCommissionStatement, saveSalonStaff } from "../salon";
import { seedBusiness, type SeededBusiness } from "../../test/seed";
import { createDevice, releaseDevices, type TestDevice } from "../../test/testDb";
import { checkoutWashTicket, findKnownVehicle, getWashDayReport, listWashTickets, saveWashTicket, setWashStatus, type SaveWashTicketInput } from "./index";

let device: TestDevice;
let biz: SeededBusiness;
let simple: number; // 2 000
let complet: number; // 5 000
let freshener: number; // produit à 1 000, avec stock
let moussa: number; // 30 %

const perms = () => biz.admin.permissions;
const db = () => device.db!;
const day = todayISO();

const enter = (plate: string, extra: Partial<SaveWashTicketInput> = {}) =>
  saveWashTicket(db(), { storeId: biz.storeId, plate, services: [{ variantId: complet, quantity: 1 }], userId: biz.admin.id, ...extra }, perms());

const pay = (ticketId: number, extra: Partial<Parameters<typeof checkoutWashTicket>[1]> = {}) =>
  checkoutWashTicket(db(), { ticketId, userId: biz.admin.id, paymentMethod: "cash", ...extra }, perms());

const finish = async (id: number) => {
  await setWashStatus(db(), { ticketId: id, status: "washing", staffId: moussa, userId: biz.admin.id }, perms());
  await setWashStatus(db(), { ticketId: id, status: "done", userId: biz.admin.id }, perms());
};
const sellerPerms = () => ({ manage_sales: true }) as ReturnType<typeof perms>;

const ticket = async (id: number) => (await db().select().from(schema.washTickets).where(eq(schema.washTickets.id, id)).get())!;
const earned = async () => (await getCommissionStatement(db(), { staffId: moussa, from: day, to: day }, perms())).earned;

beforeAll(async () => {
  device = await createDevice("lavage");
  biz = await seedBusiness(db());
  await updateSettings(db(), { sectorType: "lavage" }, perms());
  simple = (await createSalonService(db(), { name: "Lavage simple", price: 2000, durationMinutes: 15, createdBy: biz.admin.id }, perms())).variantId;
  complet = (await createSalonService(db(), { name: "Lavage complet", price: 5000, durationMinutes: 45, createdBy: biz.admin.id }, perms())).variantId;
  const p = await createProduct(db(), { name: "Désodorisant", purchasePrice: 400, salePrice: 1000, createdBy: biz.admin.id }, perms());
  freshener = p.defaultVariant.id;
  await addManualStockEntry(db(), { variantId: freshener, locationId: biz.locations.surface, quantity: 5, note: "départ", userId: biz.admin.id }, perms());
  moussa = (await saveSalonStaff(db(), { storeId: biz.storeId, name: "Moussa", commissionKind: "percent", commissionValue: 30, userId: biz.admin.id }, perms())).id;
});

afterAll(releaseDevices);
afterEach(() => setRelayDevice(false));

describe("lavage auto : file des véhicules", () => {
  it("le stock est proposé et coché d'avance, sans être imposé", () => {
    expect(getOfferedModules("lavage")).toContain("stock");
    expect(getInitialModuleFlags("lavage").stock).toBe(true);
  });

  it("numérote les arrivées du jour et refuse un véhicule sans repère ou déjà dans la file", async () => {
    const a = await enter(" ab-123  cd ");
    const b = await enter("", { vehicle: "Moto rouge" });
    expect(await ticket(a)).toMatchObject({ plate: "AB-123 CD", number: 1, status: "waiting", day });
    expect((await ticket(b)).number).toBe(2);
    await expect(enter("AB123CD")).rejects.toThrow();
    await expect(enter("", { vehicle: "  " })).rejects.toThrow();
    await expect(enter("X-1", { services: [] })).rejects.toThrow();
    await expect(enter("X-2", { services: [{ variantId: freshener, quantity: 1 }] })).rejects.toThrow();
  });

  it("le lavage ne démarre et ne s'encaisse qu'avec un laveur", async () => {
    const id = await enter("LAV-1");
    await expect(setWashStatus(db(), { ticketId: id, status: "washing", userId: biz.admin.id }, perms())).rejects.toThrow();
    await expect(pay(id)).rejects.toThrow();
    await expect(setWashStatus(db(), { ticketId: id, status: "done", userId: biz.admin.id }, perms())).rejects.toThrow();
    await setWashStatus(db(), { ticketId: id, status: "washing", staffId: moussa, userId: biz.admin.id }, perms());
    expect(await ticket(id)).toMatchObject({ status: "washing", staffId: moussa });
    await expect(enter("LAV-1", { id, staffId: null })).rejects.toThrow();
  });

  it("encaisser clôt le ticket, donne la commission au laveur et pas sur le produit ajouté", async () => {
    const before = await earned();
    const id = await enter("PAY-1", { staffId: moussa, services: [{ variantId: complet, quantity: 1 }, { variantId: simple, quantity: 1 }] });
    await finish(id);
    const sale = await pay(id, { products: [{ variantId: freshener, quantity: 2 }] });
    expect(sale.total).toBe(9000);
    expect(await ticket(id)).toMatchObject({ status: "paid", saleId: sale.id });
    expect((await earned()) - before).toBe(2100);
    const stock = (await getStockLevels(db(), biz.storeId)).filter((l) => l.variantId === freshener).reduce((s, l) => s + l.quantity, 0);
    expect(stock).toBe(3);
    expect((await getReceiptExtras(db(), sale.id)).notes.join()).toContain("PAY-1");
    await expect(pay(id)).rejects.toThrow();
    await expect(enter("PAY-1", { id, staffId: moussa })).rejects.toThrow();

    const items = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    const line = items.find((i) => i.variantId === complet)!;
    await createRefund(db(), { saleId: sale.id, userId: biz.admin.id, items: [{ saleItemId: line.id, quantity: 1, restock: false }], reason: "Mal lavé", method: "cash" }, perms());
    expect((await earned()) - before).toBe(600);
  });

  it("un encaissement refusé laisse le véhicule dans la file, sans commission", async () => {
    const before = await earned();
    const id = await enter("ROLL-1", { staffId: moussa });
    await expect(pay(id, { products: [{ variantId: freshener, quantity: 99 }] })).rejects.toThrow();
    expect(await ticket(id)).toMatchObject({ status: "waiting", saleId: null });
    expect(await earned()).toBe(before);
  });

  it("retrouve un véhicule déjà venu et range la file", async () => {
    await enter("", { vehicle: "Camion" });
    const id = await enter("VIP 9", { staffId: moussa, vehicle: "Prado noir", clientName: "Koné", clientPhone: "0700" });
    await finish(id);
    await pay(id);
    expect(await findKnownVehicle(db(), biz.storeId, "vip-9")).toMatchObject({ vehicle: "Prado noir", clientName: "Koné", visits: 1 });
    expect(await findKnownVehicle(db(), biz.storeId, "ZZ 999")).toBeNull();
    const { queue, closedToday } = await listWashTickets(db(), biz.storeId);
    expect(queue.map((q) => q.number)).toEqual([...queue.map((q) => q.number)].sort((x, y) => x - y));
    expect(closedToday.map((c) => c.id)).toContain(id);
    expect(queue.map((q) => q.id)).not.toContain(id);
  });

  it("payé d'avance : reste dans la file, verrouillé, et se clôt quand il est prêt", async () => {
    const id = await enter("PRE-1", { staffId: moussa });
    const sale = await pay(id);
    expect(await ticket(id)).toMatchObject({ status: "waiting", saleId: sale.id, closedAt: null });
    await expect(pay(id)).rejects.toThrow();
    await expect(enter("PRE-1", { id, staffId: moussa, services: [{ variantId: simple, quantity: 1 }] })).rejects.toThrow();
    await expect(setWashStatus(db(), { ticketId: id, status: "cancelled", reason: "parti", userId: biz.admin.id }, perms())).rejects.toThrow();
    await finish(id);
    expect(await ticket(id)).toMatchObject({ status: "paid" });
    expect((await ticket(id)).doneAt).not.toBeNull();
  });

  it("un prépayé entièrement remboursé peut être annulé, sans se rouvrir", async () => {
    const id = await enter("PRE-2", { staffId: moussa });
    const sale = await pay(id);
    const [line] = await db().select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    await createRefund(db(), { saleId: sale.id, userId: biz.admin.id, items: [{ saleItemId: line!.id, quantity: 1, restock: false }], reason: "Parti", method: "cash" }, perms());
    await setWashStatus(db(), { ticketId: id, status: "cancelled", reason: "Client parti", userId: biz.admin.id }, perms());
    await expect(setWashStatus(db(), { ticketId: id, status: "waiting", userId: biz.admin.id }, perms())).rejects.toThrow();
  });

  it("annuler exige un motif, et un responsable dès que le lavage a commencé, même remis en attente", async () => {
    const fresh = await enter("ANN-1", { staffId: moussa });
    await expect(setWashStatus(db(), { ticketId: fresh, status: "cancelled", userId: biz.admin.id }, perms())).rejects.toThrow();
    await setWashStatus(db(), { ticketId: fresh, status: "cancelled", reason: "Erreur", userId: biz.cashier.id }, sellerPerms());
    const id = await enter("ANN-2", { staffId: moussa });
    await finish(id);
    await setWashStatus(db(), { ticketId: id, status: "washing", userId: biz.cashier.id }, sellerPerms());
    await setWashStatus(db(), { ticketId: id, status: "waiting", userId: biz.cashier.id }, sellerPerms());
    await expect(setWashStatus(db(), { ticketId: id, status: "cancelled", reason: "x", userId: biz.cashier.id }, sellerPerms())).rejects.toThrow(PermissionError);
  });

  it("après le début, retirer ou remplacer une prestation demande un responsable ; la correction est journalisée", async () => {
    const id = await enter("RED-1", { staffId: moussa });
    await setWashStatus(db(), { ticketId: id, status: "washing", userId: biz.admin.id }, perms());
    const save = (services: { variantId: number; quantity: number }[], p = sellerPerms()) =>
      saveWashTicket(db(), { id, storeId: biz.storeId, plate: "RED-1", staffId: moussa, services, userId: biz.cashier.id }, p);
    await expect(save([{ variantId: simple, quantity: 1 }])).rejects.toThrow();
    await save([{ variantId: complet, quantity: 1 }, { variantId: simple, quantity: 1 }]);
    await save([{ variantId: simple, quantity: 1 }], perms());
    const logs = await db().select().from(schema.auditLog).where(eq(schema.auditLog.action, "wash_ticket_update"));
    expect(logs.filter((l) => l.entityId === id)).toHaveLength(2);
  });

  it("bilan du jour : réservé au responsable, signale les lavés non encaissés", async () => {
    const before = await getWashDayReport(db(), { storeId: biz.storeId, day }, perms());
    const unpaid = await enter("BIL-1", { staffId: moussa });
    await finish(unpaid);
    const paid = await enter("BIL-2", { staffId: moussa });
    await finish(paid);
    await pay(paid);
    const after = await getWashDayReport(db(), { storeId: biz.storeId, day }, perms());
    expect(after.entered - before.entered).toBe(2);
    expect(after.washed - before.washed).toBe(2);
    expect(after.paidAmount - before.paidAmount).toBe(5000);
    expect(after.unpaid.map((v) => v.id)).toContain(unpaid);
    expect(after.unpaid.map((v) => v.id)).not.toContain(paid);
    expect(after.cancelled.length).toBeGreaterThan(0);
    expect(after.byWasher.find((w) => w.staffId === moussa)!.washed).toBe(after.washed);
    await expect(getWashDayReport(db(), { storeId: biz.storeId, day }, sellerPerms())).rejects.toThrow(PermissionError);
  });

  it("droits et appareil relié", async () => {
    await expect(
      saveWashTicket(db(), { storeId: biz.storeId, plate: "D-1", services: [{ variantId: simple, quantity: 1 }], userId: biz.cashier.id }, new Set()),
    ).rejects.toThrow(PermissionError);
    setRelayDevice(true);
    await expect(enter("R-1")).rejects.toThrow(MasterOnlyError);
  });
});

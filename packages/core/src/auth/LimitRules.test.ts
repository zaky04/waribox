import { schema } from "@gestion-boutique/database";
import { afterEach, describe, expect, it } from "vitest";
import { getSettings } from "../services/SettingsService";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { createUser, getUserById, updateUser } from "./AuthService";

// Qui gère les utilisateurs ne relève pas ses propres plafonds et n'en donne pas de plus larges que les siens.
afterEach(() => releaseDevices());

async function setup() {
  const db = (await createDevice("limit-rules")).db!;
  const s = await seedBusiness(db);
  // Un caissier chargé de gérer les comptes, avec un plafond de remise de 5 000.
  await updateUser(db, s.cashier.id, { permissionOverrides: { manage_users: true }, limitDiscount: 5000 }, s.admin.permissions, s.admin.id);
  const delegate = (await getUserById(db, s.cashier.id))!;
  return { db, s, delegate };
}

describe("plafonds personnels", () => {
  it("on ne change pas ses propres plafonds", async () => {
    const { db, delegate } = await setup();
    await expect(updateUser(db, delegate.id, { limitDiscount: 900000 }, delegate.permissions, delegate.id)).rejects.toThrow();
    await expect(updateUser(db, delegate.id, { limitDiscount: null }, delegate.permissions, delegate.id)).rejects.toThrow();
    expect((await getUserById(db, delegate.id))!.limitDiscount).toBe(5000);
  });

  it("on n'en donne pas de plus larges que les siens, mais on peut en donner de plus serrés", async () => {
    const { db, s, delegate } = await setup();
    const perms = delegate.permissions;
    await expect(updateUser(db, s.manager.id, { limitDiscount: 20000 }, perms, delegate.id)).rejects.toThrow();
    await updateUser(db, s.manager.id, { limitDiscount: 3000 }, perms, delegate.id);
    expect((await getUserById(db, s.manager.id))!.limitDiscount).toBe(3000);
    // Sans seuil général, retirer le plafond (= sans limite) est aussi plus large que 5 000.
    await getSettings(db);
    await db.update(schema.businessSettings).set({ approvalDiscountThreshold: null }).run();
    await expect(updateUser(db, s.manager.id, { limitDiscount: null }, perms, delegate.id)).rejects.toThrow();
    expect((await getUserById(db, s.manager.id))!.limitDiscount).toBe(3000);
  });

  it("donner un pouvoir d'approbation exige d'en avoir un ; l'écran renvoie les valeurs inchangées sans erreur", async () => {
    const { db, s, delegate } = await setup();
    await expect(updateUser(db, s.manager.id, { limitApprove: 1000 }, delegate.permissions, delegate.id)).rejects.toThrow();
    const same = (await getUserById(db, s.manager.id))!.limitDiscount;
    await updateUser(db, s.manager.id, { fullName: "Gérant 2", limitDiscount: same }, delegate.permissions, delegate.id);
  });

  it("la création d'un compte suit la même règle", async () => {
    const { db, s, delegate } = await setup();
    const base = { fullName: "Nouveau", password: "motdepasse-nouveau", roleId: s.cashier.roleId, createdBy: delegate.id };
    await expect(createUser(db, { ...base, username: "n1", limitDiscount: 50000 }, delegate.permissions)).rejects.toThrow();
    await createUser(db, { ...base, username: "n2", limitDiscount: 2000 }, delegate.permissions);
    await createUser(db, { ...base, username: "n3" }, delegate.permissions);
  });

  it("l'Admin garde la main, y compris sur ses propres plafonds", async () => {
    const { db, s, delegate } = await setup();
    await updateUser(db, delegate.id, { limitDiscount: 90000 }, s.admin.permissions, s.admin.id);
    await updateUser(db, s.admin.id, { limitApprove: 500000 }, s.admin.permissions, s.admin.id);
    expect((await getUserById(db, delegate.id))!.limitDiscount).toBe(90000);
  });
});

import { afterEach, describe, expect, it } from "vitest";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { getUserById, impersonateUser, setPin, setUserActive, updateUser, verifyPassword } from "./AuthService";

// Quelqu'un à qui on a confié la gestion des comptes ne doit pas pouvoir prendre celui de plus puissant que lui.
afterEach(() => releaseDevices());

async function setup() {
  const db = (await createDevice("account-protection")).db!;
  const s = await seedBusiness(db);
  await updateUser(db, s.manager.id, { permissionOverrides: { manage_users: true } }, s.admin.permissions, s.admin.id);
  const delegate = (await getUserById(db, s.manager.id))!;
  return { db, s, delegate };
}

describe("comptes plus puissants que soi", () => {
  it("ni mot de passe, ni codes, ni identifiant, ni désactivation, ni prise de session", async () => {
    const { db, s, delegate } = await setup();
    const perms = delegate.permissions;
    await expect(updateUser(db, s.admin.id, { newPassword: "pirate-123456" }, perms, delegate.id)).rejects.toThrow();
    await expect(updateUser(db, s.admin.id, { pin: "112233" }, perms, delegate.id)).rejects.toThrow();
    await expect(updateUser(db, s.admin.id, { approvalPin: "445566" }, perms, delegate.id)).rejects.toThrow();
    await expect(updateUser(db, s.admin.id, { username: "autre" }, perms, delegate.id)).rejects.toThrow();
    await expect(setPin(db, s.admin.id, "112233", perms)).rejects.toThrow();
    await expect(setUserActive(db, s.admin.id, false, perms, delegate.id)).rejects.toThrow();
    await expect(impersonateUser(db, s.admin.id, perms, delegate.id)).rejects.toThrow();
    expect((await verifyPassword(db, "admin", "motdepasse-admin"))?.id).toBe(s.admin.id);
  });

  it("garde la main sur les comptes ordinaires, et l'identifiant renvoyé inchangé ne bloque pas", async () => {
    const { db, s, delegate } = await setup();
    const perms = delegate.permissions;
    await updateUser(db, s.cashier.id, { newPassword: "nouveau-mdp-1" }, perms, delegate.id);
    await setUserActive(db, s.cashier.id, false, perms, delegate.id);
    await updateUser(db, s.admin.id, { fullName: "Le patron", username: "admin" }, perms, delegate.id);
    // L'administrateur garde la main sur tout le monde.
    await updateUser(db, delegate.id, { newPassword: "nouveau-mdp-2" }, s.admin.permissions, s.admin.id);
  });
});

import { schema } from "@gestion-boutique/database";
import { afterEach, describe, expect, it } from "vitest";
import { getSettings } from "../services/SettingsService";
import { seedBusiness } from "../test/seed";
import { createDevice, releaseDevices } from "../test/testDb";
import { buildCatalogSnapshot } from "./snapshot";

afterEach(() => releaseDevices());

describe("instantané envoyé aux appareils reliés", () => {
  it("ne contient ni la clé FNE ni l'adresse d'alerte", async () => {
    const db = (await createDevice("snapshot-secrets")).db!;
    await seedBusiness(db);
    await getSettings(db);
    await db.update(schema.businessSettings).set({ fneApiKey: "cle-fne-secrete", alertChannelUrl: "https://exemple.test/jeton-secret" }).run();
    const text = JSON.stringify(await buildCatalogSnapshot(db));
    expect(text).not.toContain("cle-fne-secrete");
    expect(text).not.toContain("jeton-secret");
  });
});

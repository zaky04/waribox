import { describe, expect, it } from "vitest";
import { buildDeliveryNote, deliveryNoteLines } from "./deliveryNote";

const data = {
  number: "BL-7",
  date: "26/12/2026 09:00",
  customerName: "Maquis Awa",
  customerAddress: "Yopougon, carrefour Siporex",
  customerPhone: "0700000000",
  driverName: "Koffi",
  lines: [
    { name: "Savon", quantity: 2, total: 4080, pack: { name: "Carton", factor: 24 } },
    { name: "Savon", quantity: 5, total: 450 },
  ],
  total: 4530,
};

describe("bon de livraison", () => {
  it("porte le client, son adresse, le livreur, les cartons, le total et une place pour signer", () => {
    const text = deliveryNoteLines(data).map((l) => l.text).join("\n");
    for (const part of ["BL-7", "Maquis Awa", "Yopougon", "0700000000", "Koffi", "2 x Carton (24) Savon", "5 x Savon", "signature"]) {
      expect(text).toContain(part);
    }
    expect(text).toMatch(/4\s?530/);
    expect(buildDeliveryNote(data).length).toBeGreaterThan(100);
  });
});

import { describe, expect, it } from "vitest";
import { buildGasCart } from "./GasCart";
import { oldestHeldSince } from "./GasClients";
import { gasUnitPrice } from "./gasPricing";

const model = { productId: 1, variantId: 11, salePrice: 5200, depositAmount: 8000, trocSurcharge: 0, wholesalePrice: 5000, wholesaleMinQty: 10 };

describe("prix d'un client du dépôt", () => {
  it("applique le prix négocié, sinon le gros, sinon le catalogue", () => {
    const negotiated = new Map([[1, 4900]]);
    expect(gasUnitPrice(model, 1)).toEqual({ price: 5200, tier: "retail" });
    expect(gasUnitPrice(model, 10)).toEqual({ price: 5000, tier: "wholesale" });
    expect(gasUnitPrice(model, 1, { professional: true })).toEqual({ price: 5000, tier: "wholesale" });
    expect(gasUnitPrice(model, 20, { professional: true, negotiated })).toEqual({ price: 4900, tier: "custom" });
    expect(gasUnitPrice({ ...model, wholesalePrice: 0 }, 50, { professional: true }).tier).toBe("retail");
    // Sans seuil, seul un client professionnel a le gros.
    expect(gasUnitPrice({ ...model, wholesaleMinQty: 0 }, 50).tier).toBe("retail");
  });

  it("chiffre le panier au prix du client, toutes façons de vendre confondues", () => {
    const sale = buildGasCart(
      [
        { productId: 1, mode: "exchange", quantity: 8 },
        { productId: 1, mode: "deposit", quantity: 2 },
      ],
      [model],
    );
    expect(sale.items).toEqual([{ variantId: 11, quantity: 10, unitPrice: 5000 }]);
    expect(sale.gasTotal).toBe(50000);
    expect(buildGasCart([{ productId: 1, mode: "exchange", quantity: 1 }], [model], { negotiated: new Map([[1, 4900]]) }).gasTotal).toBe(4900);
  });

  it("date la plus ancienne bouteille encore détenue en soldant d'abord les plus anciennes", () => {
    const moves = [
      { bottlesDelta: 2, createdAt: "2026-01-01 10:00:00" },
      { bottlesDelta: 1, createdAt: "2026-03-01 10:00:00" },
      { bottlesDelta: -2, createdAt: "2026-04-01 10:00:00" },
    ];
    expect(oldestHeldSince(moves)).toBe("2026-03-01 10:00:00");
    expect(oldestHeldSince([...moves, { bottlesDelta: -1, createdAt: "2026-05-01 10:00:00" }])).toBeNull();
    expect(oldestHeldSince(moves.slice(0, 2))).toBe("2026-01-01 10:00:00");
  });
});

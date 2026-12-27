import { describe, expect, it } from "vitest";
import { buildGasCart, type GasCartModel } from "./GasCart";

const models: GasCartModel[] = [
  { productId: 1, variantId: 11, salePrice: 5200, depositAmount: 8000, trocSurcharge: 0 },
  { productId: 2, variantId: 22, salePrice: 2000, depositAmount: 3000, trocSurcharge: 500 },
  { productId: 3, variantId: 33, salePrice: 5200, depositAmount: 7000, trocSurcharge: 250 },
];

describe("buildGasCart", () => {
  it("réunit les façons de vendre d'un même modèle en une entrée", () => {
    const sale = buildGasCart(
      [
        { productId: 1, mode: "exchange", quantity: 2 },
        { productId: 2, mode: "exchange", quantity: 1 },
        { productId: 1, mode: "deposit", quantity: 1 },
        { productId: 1, mode: "loan", quantity: 1 },
      ],
      models,
    );
    expect(sale.items).toEqual([
      { variantId: 11, quantity: 4, unitPrice: 5200 },
      { variantId: 22, quantity: 1, unitPrice: 2000 },
    ]);
    expect(sale.lines).toEqual([
      { variantId: 11, mode: "exchange", deposits: 1, loans: 1 },
      { variantId: 22, mode: "exchange", deposits: 0, loans: 0 },
    ]);
    expect(sale).toMatchObject({ gasTotal: 22800, depositTotal: 8000, needsCustomer: true });
  });

  it("ajoute au prix le supplément du modèle rendu au troc", () => {
    const sale = buildGasCart([{ productId: 1, mode: "troc", trocProductId: 3, quantity: 2 }], models);
    expect(sale.items).toEqual([{ variantId: 11, quantity: 2, unitPrice: 5450 }]);
    expect(sale.lines).toEqual([{ variantId: 11, mode: "troc", trocProductId: 3 }]);
    expect(sale).toMatchObject({ gasTotal: 10900, depositTotal: 0, needsCustomer: false });
  });

  it("refuse un troc mêlé à autre chose, et les quantités nulles", () => {
    const troc = { productId: 1, mode: "troc" as const, trocProductId: 3, quantity: 1 };
    expect(() => buildGasCart([troc, { productId: 1, mode: "exchange", quantity: 1 }], models)).toThrow();
    expect(() => buildGasCart([troc, { ...troc, trocProductId: 2 }], models)).toThrow();
    expect(() => buildGasCart([{ productId: 1, mode: "troc", quantity: 1 }], models)).toThrow();
    expect(() => buildGasCart([{ productId: 1, mode: "exchange", quantity: 0 }], models)).toThrow();
  });
});

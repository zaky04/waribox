import { describe, expect, it } from "vitest";
import { buildRentalContractPdf, rentalContractLines, rentalSlipLines, type RentalContractData } from "./rentalDocuments";

const data: RentalContractData = {
  number: "LOC-1",
  date: "26/12/2026",
  customerName: "Mariage Koné",
  idDocument: "CNI C0012345",
  start: "01/01/2027",
  end: "03/01/2027",
  days: 2,
  lines: [{ label: "Chaise", quantity: 20, dailyRate: 100, replacementPrice: 4000 }],
  deliveryFee: 5000,
  setupFee: 0,
  total: 9000,
  advance: 2000,
  caution: 10000,
  latePercent: 100,
};

const text = (lines: { text: string }[]) => lines.map((l) => l.text).join("\n");

describe("documents de location", () => {
  it("le contrat porte la pièce d'identité, le matériel et les frais", () => {
    const contract = text(rentalContractLines(data));
    expect(contract).toContain("CNI C0012345");
    expect(contract).toContain("LOC-1");
    expect(contract).toContain("Chaise");
    expect(contract).not.toContain("documents.");
    expect(buildRentalContractPdf(data).size).toBeGreaterThan(1000);
  });

  it("le bon de sortie liste le matériel à pointer, sans pièce d'identité ni prix", () => {
    const slip = text(rentalSlipLines({ ...data, idDocument: data.idDocument } as RentalContractData));
    expect(slip).toContain("[ ] 20 x Chaise");
    expect(slip).not.toContain("CNI");
    expect(slip).not.toContain("4000");
    expect(slip).not.toContain("documents.");
  });
});

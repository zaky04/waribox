import { describe, expect, it } from "vitest";
import { buildInsuranceStatementPdf } from "./pdf";

describe("bordereau d'assurance", () => {
  it("écrit le numéro de vente d'un seul tenant", async () => {
    const blob = buildInsuranceStatementPdf({
      insurerName: "Mutuelle Essai",
      date: "2026-12-13",
      rows: [{ date: "2026-12-13", sale: "VTE-2026-000001", patient: "Awa Traore", member: "MAT-001", rate: 70, share: 1400, due: 1400 }],
      total: 1400,
    });
    const raw = await blob.text();
    expect(raw).toContain("(VTE-2026-000001) Tj");
    expect(raw).toContain("(2026-12-13) Tj");
  });
});

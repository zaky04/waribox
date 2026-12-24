import { setLanguage } from "@gestion-boutique/i18n";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import en from "../../../i18n/src/locales/en.json";
import fr from "../../../i18n/src/locales/fr.json";
import { formatAuditDetails, type AuditRefResolver } from "./auditDetails";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

/** Toutes les clés que `logAction` peut écrire, lues dans les types des appels (variables et décompositions comprises). */
function writtenKeys(): string[] {
  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile).config, ts.sys, root);
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();
  const keys = new Set<string>();
  const collect = (type: ts.Type, depth: number) => {
    if (type.isUnion()) return type.types.forEach((t) => collect(t, depth));
    if (!(type.flags & ts.TypeFlags.Object) || checker.isArrayType(type) || checker.isTupleType(type)) return;
    for (const property of checker.getPropertiesOfType(type)) {
      keys.add(property.name);
      if (depth >= 2) continue;
      const value = checker.getNonNullableType(checker.getTypeOfSymbol(property));
      collect(checker.getIndexTypeOfType(value, ts.IndexKind.Number) ?? value, depth + 1);
    }
  };
  for (const file of program.getSourceFiles()) {
    if (file.fileName.includes("node_modules") || /\.test\.|\/test\//.test(file.fileName)) continue;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(file) === "logAction") {
        const input = node.arguments[1];
        if (input && ts.isObjectLiteralExpression(input)) {
          const metadata = input.properties.find((p) => p.name?.getText(file) === "metadata");
          if (metadata && ts.isShorthandPropertyAssignment(metadata)) {
            collect(checker.getNonNullableType(checker.getTypeOfSymbol(checker.getShorthandAssignmentValueSymbol(metadata)!)), 0);
          } else if (metadata && ts.isPropertyAssignment(metadata)) {
            collect(checker.getNonNullableType(checker.getTypeAtLocation(metadata.initializer)), 0);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return [...keys].sort();
}

const none: AuditRefResolver = () => undefined;

describe("détails du journal d'audit", () => {
  afterAll(() => setLanguage("fr"));

  it("chaque clé écrite au journal a un libellé FR et EN", () => {
    const keys = writtenKeys();
    expect(keys.length).toBeGreaterThan(150);
    for (const locale of [fr, en]) {
      const labels: Record<string, string> = locale.journals.detailKeys;
      expect(keys.filter((key) => !labels[key]?.trim())).toEqual([]);
    }
  }, 120_000);

  it("remplace les identifiants par des noms et omet les valeurs vides", () => {
    setLanguage("fr");
    const names: AuditRefResolver = (kind, id) => (kind === "variant" && id === 1 ? "Ciment" : kind === "location" ? "Réserve" : undefined);
    const lines = formatAuditDetails(
      JSON.stringify({ variantId: 1, locationId: 2, quantity: 300, before: 0, after: 300, note: "Stock de départ", approvedBy: null }),
      names,
    );
    expect(lines).toEqual([
      "Article : Ciment",
      "Emplacement : Réserve",
      "Quantité : 300",
      "Note : Stock de départ",
      "Avant → après : 0 → 300",
    ]);
    expect(lines.join()).not.toMatch(/variantId|approvedBy|null/);
  });

  it("traduit les codes, les booléens et les transferts, dans la langue courante", () => {
    setLanguage("en");
    expect(formatAuditDetails('{"status":"ready","awaitingReceipt":true,"userId":9}', none)).toEqual([
      "Status: Ready",
      "Awaiting receipt: Yes",
      "User: n° 9",
    ]);
    expect(formatAuditDetails('{"from":"waiting","to":"washing"}', none)).toEqual(["From: Waiting", "To: Washing"]);
  });

  it("montre seulement ce qui a changé", () => {
    setLanguage("fr");
    expect(formatAuditDetails('{"changes":{"name":{"from":"A","to":"B"}}}', none)).toEqual(["Nom : A → B"]);
    expect(formatAuditDetails('{"before":{"name":"A","yieldQuantity":2},"after":{"name":"A","yieldQuantity":3}}', none)).toEqual([
      "Rendement : 2 → 3",
    ]);
    expect(formatAuditDetails('{"name":"X","before":"{\\"manage_sales\\":true}","after":"{}"}', none)).toEqual([
      "Nom : X",
      `Droits retirés : ${fr.permissions.manage_sales}`,
    ]);
  });

  it("supporte l'absence de détails", () => {
    expect(formatAuditDetails(null, none)).toEqual([]);
    expect(formatAuditDetails("{}", none)).toEqual([]);
    expect(formatAuditDetails("pas du JSON", none)).toEqual(["pas du JSON"]);
  });
});

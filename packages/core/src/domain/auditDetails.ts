// Mise en forme lisible des métadonnées du journal d'audit (colonne « Détails »). Le stockage ne change pas
// (il est chaîné par hachage) : seuls les libellés, les identifiants et les codes sont traduits à l'affichage.
// Chaque clé écrite au journal a un libellé sous `journals.detailKeys` (voir auditDetails.test.ts).
import { formatAmount, t } from "@gestion-boutique/i18n";

export type AuditRefKind = "variant" | "product" | "location" | "user" | "customer" | "store" | "supplier" | "role" | "sale";

/** Nom de la ligne désignée, ou `undefined` si l'appelant ne la connaît pas (on affiche alors « n° X »). */
export type AuditRefResolver = (kind: AuditRefKind, id: number) => string | undefined;

const REF_KEYS: Record<string, AuditRefKind> = {
  variantId: "variant",
  dishVariantId: "variant",
  serverId: "user",
  parentVariantId: "variant",
  childVariantId: "variant",
  productId: "product",
  trocProductId: "product",
  locationId: "location",
  userId: "user",
  driverId: "user",
  approvedBy: "user",
  requestedBy: "user",
  discountApprovedBy: "user",
  priceApprovedBy: "user",
  customerId: "customer",
  storeId: "store",
  fromStoreId: "store",
  toStoreId: "store",
  supplierId: "supplier",
  roleId: "role",
  roleFrom: "role",
  saleId: "sale",
  originalSaleId: "sale",
};

const MONEY_KEYS = new Set([
  "advance", "amount", "cashDue", "cashRefund", "caution", "cautionPerUnit", "closingAmount", "compensation",
  "convertedToCredit", "cost", "coldPrice", "cratePrice", "creditLimit", "creditReduced", "dailyRate", "damages", "deliveryFee",
  "deposit", "depositAmount", "discount", "expectedAmount", "expectedCash", "expressSurcharge", "fee", "ingredientCost",
  "inputCost", "lossCost", "wholesalePrice", "officialPrice", "lowBalanceThreshold", "missingValue", "nightPrice", "openBalance", "openingAmount",
  "lowCashThreshold",
  "lateFee",
  "orderTotal", "passagePrice", "penalty", "perBottle", "previousUnitCost", "price", "priceBefore", "purchasePrice",
  "quote", "quoteBefore", "refundAmount", "refunded", "remainingBalance", "repairFee", "setupFee", "rentalTotal", "replacementPrice",
  "salePrice", "shortfallValue", "surplusValue", "total", "totalAfter", "totalBefore", "trocSurcharge", "unauthorizedDiscount", "unitCost",
  "touristTax",
  "unitPrice", "value", "writtenOffCost",
]);

/** Clés dont la valeur est un code : traduit s'il est connu (`journals.detailValues`), sinon affiché tel quel. */
const CODE_KEYS = new Set([
  "basis", "commissionKind", "content", "destination", "from", "kind", "level", "method", "mode", "operator", "outcome",
  "paymentMethod", "paymentStatus", "previousStatus", "reason", "status", "to", "type",
]);

const NUMBERED_KEYS = new Set([
  "countId", "creditId", "deliveries", "deliveryId", "itemId", "orders", "parent", "repId", "saleItemId",
  "settlementId", "staffId", "tailorId",
]);

/** Listes de couples `[variante, quantité]`. */
const PAIR_KEYS = new Set(["parts", "services"]);

type Json = unknown;
type Record_ = Record<string, Json>;

const isObject = (v: Json): v is Record_ => typeof v === "object" && v !== null && !Array.isArray(v);
const isEmpty = (v: Json) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

function label(key: string): string {
  const path = `journals.detailKeys.${key}`;
  const text = t(path);
  return text === path ? key : text;
}

const pair = (name: string, value: string) => t("journals.detailPair", { label: name, value });
const change = (from: string, to: string) => `${from} → ${to}`;

function parseObject(value: Json): Record_ | null {
  if (isObject(value)) return value;
  if (typeof value !== "string") return null;
  try {
    const parsed: Json = JSON.parse(value);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function permissionList(names: string[]): string {
  return names
    .map((p) => {
      const path = `permissions.${p}`;
      const text = t(path);
      return text === path ? p : text;
    })
    .join(", ");
}

/** Droits d'un rôle avant / après : ce qui a été ajouté et retiré. */
function permissionChanges(before: Record_, after: Record_): string[] {
  const added = Object.keys(after).filter((p) => after[p] && !before[p]);
  const removed = Object.keys(before).filter((p) => before[p] && !after[p]);
  return [
    ...(added.length ? [pair(label("permissionsAdded"), permissionList(added))] : []),
    ...(removed.length ? [pair(label("permissionsRemoved"), permissionList(removed))] : []),
  ];
}

function scalar(key: string, value: Json, resolve: AuditRefResolver): string {
  if (isEmpty(value)) return "—";
  if (typeof value === "boolean") return t(value ? "journals.detailValues.yes" : "journals.detailValues.no");
  const ref = REF_KEYS[key];
  if (typeof value === "number") {
    if (ref) return resolve(ref, value) ?? `n° ${value}`;
    // Un transfert de stock écrit les emplacements dans `from` / `to`.
    if (key === "from" || key === "to") return resolve("location", value) ?? `n° ${value}`;
    if (MONEY_KEYS.has(key)) return formatAmount(value);
    if (NUMBERED_KEYS.has(key)) return `n° ${value}`;
    return String(Math.round(value * 1000) / 1000);
  }
  if (typeof value === "string" && CODE_KEYS.has(key)) {
    const path = `journals.detailValues.${value}`;
    const text = t(path);
    return text === path ? value : text;
  }
  return String(value);
}

/** Valeur d'un champ quelconque, sur une seule ligne. */
function inline(key: string, value: Json, resolve: AuditRefResolver): string {
  if (Array.isArray(value)) {
    if (PAIR_KEYS.has(key) && value.every(Array.isArray)) {
      return (value as [number, number][])
        .map(([id, quantity]) => `${quantity} × ${scalar("variantId", id, resolve)}`)
        .join(", ");
    }
    return value.map((item) => (isObject(item) ? `(${entries(item, resolve).join(", ")})` : scalar(key, item, resolve))).join(", ");
  }
  if (isObject(value)) {
    if ("from" in value && "to" in value && Object.keys(value).length === 2) {
      return change(inline(key, value.from, resolve), inline(key, value.to, resolve));
    }
    return `(${entries(value, resolve, key).join(", ")})`;
  }
  return scalar(key, value, resolve);
}

function entries(data: Record_, resolve: AuditRefResolver, parent?: string): string[] {
  const out: string[] = [];
  const { before, after } = data;
  const hasBeforeAfter = "before" in data && "after" in data;
  for (const [key, value] of Object.entries(data)) {
    if (hasBeforeAfter && (key === "before" || key === "after")) continue;
    if (isEmpty(value)) continue;
    // Prix par taille (habillement) : les clés sont les tailles saisies.
    if (parent === "sizePrices") {
      out.push(pair(key, scalar("price", value, resolve)));
    } else if (key === "permissions") {
      const set = parseObject(value);
      out.push(pair(label(key), set ? permissionList(Object.keys(set).filter((p) => set[p])) : String(value)));
    } else if (key === "overrides" && isObject(value)) {
      const from = parseObject(value.from) ?? {};
      const to = parseObject(value.to) ?? {};
      for (const p of new Set([...Object.keys(from), ...Object.keys(to)])) {
        if (from[p] !== to[p]) out.push(pair(permissionList([p]), change(scalar(p, from[p], resolve), scalar(p, to[p], resolve))));
      }
    } else if (key === "changes" && isObject(value)) {
      for (const [field, diff] of Object.entries(value)) out.push(pair(label(field), inline(field, diff, resolve)));
    } else {
      out.push(pair(label(key), inline(key, value, resolve)));
    }
  }
  if (!hasBeforeAfter) return out;
  const roleBefore = typeof before === "string" ? parseObject(before) : null;
  const roleAfter = typeof after === "string" ? parseObject(after) : null;
  if (roleBefore && roleAfter) return [...out, ...permissionChanges(roleBefore, roleAfter)];
  if (isObject(before) && isObject(after)) {
    for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
      out.push(pair(label(field), change(inline(field, before[field], resolve), inline(field, after[field], resolve))));
    }
    return out;
  }
  return [...out, pair(label("beforeAfter"), change(inline("before", before, resolve), inline("after", after, resolve)))];
}

/** Une ligne « Libellé : valeur » par information ; liste vide s'il n'y a rien à dire. */
export function formatAuditDetails(metadata: string | null, resolve: AuditRefResolver): string[] {
  if (!metadata) return [];
  const data = parseObject(metadata);
  return data ? entries(data, resolve) : [metadata];
}

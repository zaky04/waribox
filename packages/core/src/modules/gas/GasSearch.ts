import { schema, type Database } from "@gestion-boutique/database";
import { and, desc, eq, inArray, like, or } from "drizzle-orm";
import { hasPermission, type PermissionSet } from "../../domain/permissions";

// Recherche d'un mot dans ce qu'un dépôt cherche : clients, ventes, livraisons, dépenses, bouteilles. Lecture seule ;
// chaque famille n'est rendue qu'avec le droit de son écran.

export type GasSearchKind = "customer" | "sale" | "delivery" | "expense" | "bottle";
export interface GasSearchHit {
  kind: GasSearchKind;
  id: number;
  title: string;
  detail: string;
  amount?: number;
  at?: string;
}

const LIMIT = 10;

export async function searchGas(db: Database, input: { storeId: number; query: string }, permissions: PermissionSet): Promise<GasSearchHit[]> {
  const q = input.query.trim();
  if (q.length < 2) return [];
  const pattern = `%${q}%`;
  const can = (p: Parameters<typeof hasPermission>[1]) => hasPermission(permissions, p);
  const hits: GasSearchHit[] = [];

  const people = await db
    .select({ id: schema.customers.id, name: schema.customers.fullName, phone: schema.customers.phone })
    .from(schema.customers)
    .where(or(like(schema.customers.fullName, pattern), like(schema.customers.phone, pattern)))
    .limit(LIMIT);
  if (can("manage_sales") || can("manage_customers")) {
    hits.push(...people.map((c) => ({ kind: "customer" as const, id: c.id, title: c.name, detail: c.phone ?? "" })));
  }
  if (can("manage_sales")) {
    const ids = people.map((c) => c.id);
    const sales = await db
      .select({ id: schema.sales.id, number: schema.sales.number, total: schema.sales.total, at: schema.sales.createdAt })
      .from(schema.sales)
      .where(and(eq(schema.sales.storeId, input.storeId), or(like(schema.sales.number, pattern), ids.length ? inArray(schema.sales.customerId, ids) : undefined)))
      .orderBy(desc(schema.sales.id))
      .limit(LIMIT);
    hits.push(...sales.map((s) => ({ kind: "sale" as const, id: s.id, title: s.number, detail: "", amount: s.total, at: s.at })));
    const deliveries = await db
      .select({ id: schema.gasDeliveries.id, status: schema.gasDeliveries.status, area: schema.gasDeliveries.area, address: schema.gasDeliveries.address, at: schema.gasDeliveries.createdAt, customerId: schema.gasDeliveries.customerId })
      .from(schema.gasDeliveries)
      .where(
        and(
          eq(schema.gasDeliveries.storeId, input.storeId),
          or(like(schema.gasDeliveries.area, pattern), like(schema.gasDeliveries.address, pattern), ids.length ? inArray(schema.gasDeliveries.customerId, ids) : undefined),
        ),
      )
      .orderBy(desc(schema.gasDeliveries.id))
      .limit(LIMIT);
    hits.push(...deliveries.map((d) => ({ kind: "delivery" as const, id: d.id, title: people.find((c) => c.id === d.customerId)?.name ?? `L-${d.id}`, detail: [d.area, d.address].filter(Boolean).join(" · "), at: d.at })));
  }
  if (can("manage_expenses")) {
    const expenses = await db
      .select({ id: schema.expenses.id, category: schema.expenses.category, note: schema.expenses.note, amount: schema.expenses.amount, at: schema.expenses.createdAt })
      .from(schema.expenses)
      .where(and(eq(schema.expenses.storeId, input.storeId), or(like(schema.expenses.note, pattern), like(schema.expenses.category, pattern))))
      .orderBy(desc(schema.expenses.id))
      .limit(LIMIT);
    hits.push(...expenses.map((e) => ({ kind: "expense" as const, id: e.id, title: e.category, detail: e.note ?? "", amount: e.amount, at: e.at })));
  }
  if (can("manage_stock") || can("manage_sales")) {
    const bottles = await db
      .select({ id: schema.gasProfiles.productId, brand: schema.gasProfiles.brand, sizeKg: schema.gasProfiles.sizeKg, name: schema.products.name })
      .from(schema.gasProfiles)
      .innerJoin(schema.products, eq(schema.products.id, schema.gasProfiles.productId))
      .where(or(like(schema.gasProfiles.brand, pattern), like(schema.products.name, pattern)))
      .limit(LIMIT);
    hits.push(...bottles.map((b) => ({ kind: "bottle" as const, id: b.id, title: `${b.brand || b.name} ${b.sizeKg} kg`, detail: b.name })));
  }
  return hits;
}

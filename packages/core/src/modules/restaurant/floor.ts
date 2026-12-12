// Plan de salle (logique pure) : l'état de chaque table d'après les commandes ouvertes.

/** « kitchen » : tout ce qui est commandé est parti en cuisine ; « occupied » : table ouverte, quelque chose à envoyer. */
export type TableState = "free" | "occupied" | "kitchen";

export const tableKey = (label: string) => label.trim().toLocaleLowerCase();

export function orderState(order: { lines: { sent: boolean }[] }): Exclude<TableState, "free"> {
  return order.lines.length > 0 && order.lines.every((l) => l.sent) ? "kitchen" : "occupied";
}

export interface FloorTile<O> {
  id: number;
  name: string;
  zone: string;
  state: TableState;
  order: O | null;
}

/** Les tables regroupées par zone (sans zone d'abord), et les commandes ouvertes hors plan (saisie libre). */
export function buildFloor<O extends { tableLabel: string; lines: { sent: boolean }[] }>(
  tables: { id: number; name: string; zone: string | null }[],
  orders: O[],
): { zones: { zone: string; tiles: FloorTile<O>[] }[]; others: O[] } {
  const byKey = new Map(orders.map((o) => [tableKey(o.tableLabel), o] as const));
  const known = new Set(tables.map((x) => tableKey(x.name)));
  const compare = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });
  const tiles = tables
    .map((x): FloorTile<O> => {
      const order = byKey.get(tableKey(x.name)) ?? null;
      return { id: x.id, name: x.name, zone: x.zone ?? "", state: order ? orderState(order) : "free", order };
    })
    .sort((a, b) => compare(a.zone, b.zone) || compare(a.name, b.name));
  const zones = [...new Set(tiles.map((x) => x.zone))].map((zone) => ({ zone, tiles: tiles.filter((x) => x.zone === zone) }));
  return { zones, others: orders.filter((o) => !known.has(tableKey(o.tableLabel))) };
}

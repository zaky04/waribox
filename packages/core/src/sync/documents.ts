import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, gte, inArray, isNull, ne } from "drizzle-orm";
import { inChunks } from "../domain/periodReads";
import { uniqueDocumentNumber, uniquePurchaseNumber, uniqueSaleNumber } from "../services/documentNumber";

// Documents que le Maître transmet aux appareils reliés (voir docs/REPLICATION.md). Le Maître fait foi : ce qu'il envoie
// remplace ce que l'appareil a pour le même `sync_id`. Les références entre lignes (vente d'une créance…) voyagent par
// `sync_id`, jamais par identifiant local ; les références au catalogue (utilisateur, variante, boutique) gardent
// l'identifiant, qui est celui du Maître sur tous les appareils.
//
// On n'envoie pas tout l'historique : seulement ce sur quoi un appareil relié peut avoir à agir (soldes ouverts) et ce
// qui a bougé récemment (pour qu'un document soldé chez le Maître ne reste pas « ouvert » ici).

/** Fenêtre des documents récents, en jours. */
export const DOCUMENT_WINDOW_DAYS = 60;

export type DocumentRow = Record<string, unknown> & { syncId: string | null };
export type Documents = Record<string, DocumentRow[]>;

interface DocumentSpec {
  key: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  table: any;
  /** Colonnes qui désignent une ligne d'une autre table : transmises par le `sync_id` de celle-ci. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  refs: Record<string, any>;
  /** Colonnes non transmises (et donc jamais écrasées chez l'appareil relié). */
  omit?: string[];
  /** La table porte un numéro unique : un numéro déjà pris ici reçoit un suffixe. */
  uniqueNumber?: (db: Database, number: string, syncId: string) => Promise<string>;
  /** Ligne locale déjà là sous un autre `sync_id` (même fait, saisi deux fois) : elle est reprise au lieu d'être doublée. */
  matchLocal?: (db: Database, row: Record<string, unknown>) => Promise<number | undefined>;
}

// Ordre = ordre d'application : une ligne référencée précède celles qui la désignent.
const SPECS: DocumentSpec[] = [
  { key: "sales", table: schema.sales, refs: { customerId: schema.customers }, uniqueNumber: uniqueSaleNumber },
  { key: "saleItems", table: schema.saleItems, refs: { saleId: schema.sales } },
  { key: "refunds", table: schema.refunds, refs: { saleId: schema.sales } },
  { key: "refundItems", table: schema.refundItems, refs: { refundId: schema.refunds, saleItemId: schema.saleItems } },
  { key: "serviceOrders", table: schema.serviceOrders, refs: { customerId: schema.customers }, uniqueNumber: (db, number, syncId) => uniqueDocumentNumber(db, schema.serviceOrders, number, syncId) },
  { key: "serviceOrderItems", table: schema.serviceOrderItems, refs: { serviceOrderId: schema.serviceOrders } },
  // Seulement les paiements de tickets : sans eux le solde à payer serait faux sur l'appareil relié.
  { key: "servicePayments", table: schema.payments, refs: { referenceId: schema.serviceOrders } },
  // Argent rendu au client (espèces, mobile…) : sans lui, le journal des ventes de l'appareil relié logerait l'avoir au compte
  // Clients. Un remboursement fait sur l'appareil relié y a déjà SA ligne (autre `sync_id` que celle du Maître) : reprise.
  {
    key: "refundPayments",
    table: schema.payments,
    refs: { referenceId: schema.refunds },
    matchLocal: async (db, row) =>
      (await db.select({ id: schema.payments.id }).from(schema.payments).where(and(eq(schema.payments.referenceType, "refund"), eq(schema.payments.referenceId, row.referenceId as number))).get())?.id,
  },
  { key: "customerCredits", table: schema.customerCredits, refs: { customerId: schema.customers, saleId: schema.sales, serviceOrderId: schema.serviceOrders } },
  { key: "creditRepayments", table: schema.creditRepayments, refs: { creditId: schema.customerCredits } },
  { key: "purchases", table: schema.purchases, refs: {}, uniqueNumber: uniquePurchaseNumber },
  { key: "purchaseItems", table: schema.purchaseItems, refs: { purchaseId: schema.purchases } },
  { key: "supplierDebts", table: schema.supplierDebts, refs: { purchaseId: schema.purchases } },
  { key: "supplierDebtPayments", table: schema.supplierDebtPayments, refs: { debtId: schema.supplierDebts } },
  { key: "cashSessions", table: schema.cashSessions, refs: {} },
];

const sqlTime = (date: Date) => date.toISOString().replace("T", " ").slice(0, 19);

const ids = (rows: Record<string, unknown>[], column: string): number[] => [...new Set(rows.map((r) => r[column]).filter((v): v is number => typeof v === "number"))];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function rowsWhere(db: Database, table: any, column: any, values: number[]): Promise<Record<string, unknown>[]> {
  if (values.length === 0) return [];
  return (await inChunks(values, (chunk) => db.select().from(table).where(inArray(column, chunk)))) as Record<string, unknown>[];
}

const byId = (rows: Record<string, unknown>[]) => {
  const unique = new Map(rows.map((r) => [r.id as number, r] as const));
  return [...unique.values()].sort((a, b) => (a.id as number) - (b.id as number));
};

async function selectRows(db: Database, options: { history: boolean; now: Date }): Promise<Record<string, Record<string, unknown>[]>> {
  const since = sqlTime(new Date(options.now.getTime() - DOCUMENT_WINDOW_DAYS * 86_400_000));

  const refunds = (await db.select().from(schema.refunds).where(gte(schema.refunds.createdAt, since))) as Record<string, unknown>[];
  const recentRepayments = await db.select({ creditId: schema.creditRepayments.creditId }).from(schema.creditRepayments).where(gte(schema.creditRepayments.paidAt, since));
  const credits = byId([
    ...((await db.select().from(schema.customerCredits).where(ne(schema.customerCredits.status, "settled"))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.customerCredits).where(gte(schema.customerCredits.createdAt, since))) as Record<string, unknown>[]),
    ...(await rowsWhere(db, schema.customerCredits, schema.customerCredits.id, ids(recentRepayments, "creditId"))),
    // Une créance ancienne effacée par un retour récent (soldée sans règlement).
    ...(await rowsWhere(db, schema.customerCredits, schema.customerCredits.saleId, ids(refunds, "saleId"))),
  ]);
  // Tickets en cours, récents, ou liés à une créance transmise.
  const serviceOrders = byId([
    ...((await db.select().from(schema.serviceOrders).where(and(isNull(schema.serviceOrders.closedAt), isNull(schema.serviceOrders.cancelledAt)))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.serviceOrders).where(gte(schema.serviceOrders.createdAt, since))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.serviceOrders).where(gte(schema.serviceOrders.closedAt, since))) as Record<string, unknown>[]),
    ...(await rowsWhere(db, schema.serviceOrders, schema.serviceOrders.id, ids(credits, "serviceOrderId"))),
  ]);
  const servicePayments = byId(await rowsWhere(db, schema.payments, schema.payments.referenceId, ids(serviceOrders, "id"))).filter((p) => p.referenceType === "service_order");
  const recentDebtPayments = await db.select({ debtId: schema.supplierDebtPayments.debtId }).from(schema.supplierDebtPayments).where(gte(schema.supplierDebtPayments.paidAt, since));
  const debts = byId([
    ...((await db.select().from(schema.supplierDebts).where(ne(schema.supplierDebts.status, "settled"))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.supplierDebts).where(gte(schema.supplierDebts.createdAt, since))) as Record<string, unknown>[]),
    ...(await rowsWhere(db, schema.supplierDebts, schema.supplierDebts.id, ids(recentDebtPayments, "debtId"))),
  ]);
  // Achats récents, commandes en attente de réception, et achats des dettes transmises.
  const purchases = byId([
    ...((await db.select().from(schema.purchases).where(eq(schema.purchases.status, "ordered"))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.purchases).where(gte(schema.purchases.createdAt, since))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.purchases).where(gte(schema.purchases.receivedAt, since))) as Record<string, unknown>[]),
    ...(await rowsWhere(db, schema.purchases, schema.purchases.id, ids(debts, "purchaseId"))),
  ]);
  const sales = byId([
    ...(options.history ? ((await db.select().from(schema.sales).where(gte(schema.sales.createdAt, since))) as Record<string, unknown>[]) : []),
    ...(await rowsWhere(db, schema.sales, schema.sales.id, [...ids(refunds, "saleId"), ...ids(credits, "saleId")])),
  ]);

  const cashSessions = byId([
    ...((await db.select().from(schema.cashSessions).where(isNull(schema.cashSessions.closedAt))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.cashSessions).where(gte(schema.cashSessions.openedAt, since))) as Record<string, unknown>[]),
    ...((await db.select().from(schema.cashSessions).where(gte(schema.cashSessions.closedAt, since))) as Record<string, unknown>[]),
  ]);

  return {
    cashSessions,
    serviceOrders,
    serviceOrderItems: byId(await rowsWhere(db, schema.serviceOrderItems, schema.serviceOrderItems.serviceOrderId, ids(serviceOrders, "id"))),
    servicePayments,
    purchases,
    purchaseItems: byId(await rowsWhere(db, schema.purchaseItems, schema.purchaseItems.purchaseId, ids(purchases, "id"))),
    sales,
    saleItems: byId(await rowsWhere(db, schema.saleItems, schema.saleItems.saleId, ids(sales, "id"))),
    refunds: byId(refunds),
    refundItems: byId(await rowsWhere(db, schema.refundItems, schema.refundItems.refundId, ids(refunds, "id"))),
    refundPayments: byId(await rowsWhere(db, schema.payments, schema.payments.referenceId, ids(refunds, "id"))).filter((p) => p.referenceType === "refund"),
    customerCredits: credits,
    creditRepayments: byId(await rowsWhere(db, schema.creditRepayments, schema.creditRepayments.creditId, ids(credits, "id"))),
    supplierDebts: debts,
    supplierDebtPayments: byId(await rowsWhere(db, schema.supplierDebtPayments, schema.supplierDebtPayments.debtId, ids(debts, "id"))),
  };
}

/** Construit les documents à transmettre (Maître). `history` : joindre aussi les ventes récentes (premier envoi). */
export async function buildDocuments(db: Database, options: { history?: boolean; now?: Date } = {}): Promise<Documents> {
  const selected = await selectRows(db, { history: options.history ?? false, now: options.now ?? new Date() });
  const result: Documents = {};
  for (const spec of SPECS) {
    const rows = (selected[spec.key] ?? []).map((row) => ({ ...row }));
    for (const [column, target] of Object.entries(spec.refs)) {
      const referenced = await rowsWhere(db, target, target.id, ids(rows, column));
      const syncById = new Map(referenced.map((r) => [r.id as number, r.syncId as string | null] as const));
      for (const row of rows) row[column] = row[column] == null ? null : (syncById.get(row[column] as number) ?? null);
    }
    result[spec.key] = rows.map(({ id: _id, ...row }) => {
      for (const column of spec.omit ?? []) delete (row as Record<string, unknown>)[column];
      return row as DocumentRow;
    });
  }
  return result;
}

/**
 * Fusionne les documents du Maître (appareil relié), dans une transaction ouverte par l'appelant. Les lignes que le
 * Maître n'envoie pas (opération locale refusée ou pas encore partie) restent en place.
 */
export async function applyDocuments(db: Database, documents: Documents): Promise<void> {
  for (const spec of SPECS) {
    const rows = documents[spec.key];
    if (!rows?.length) continue;
    const refMaps = new Map<string, Map<string, number>>();
    for (const [column, target] of Object.entries(spec.refs)) {
      const wanted = [...new Set(rows.map((r) => r[column]).filter((v): v is string => typeof v === "string"))];
      const found = (await inChunks(wanted, (chunk) => db.select({ id: target.id, syncId: target.syncId }).from(target).where(inArray(target.syncId, chunk)))) as {
        id: number;
        syncId: string;
      }[];
      refMaps.set(column, new Map(found.map((f) => [f.syncId, f.id] as const)));
    }

    for (const source of rows) {
      if (!source.syncId) continue;
      const row: Record<string, unknown> = { ...source };
      let complete = true;
      for (const [column, map] of refMaps) {
        if (row[column] == null) continue;
        const localId = map.get(row[column] as string);
        if (localId == null) complete = false;
        row[column] = localId ?? null;
      }
      if (!complete) continue; // ligne référencée inconnue ici : sera fusionnée au prochain tour

      const existing = await db.select({ id: spec.table.id }).from(spec.table).where(eq(spec.table.syncId, source.syncId)).get();
      if (existing) {
        const { syncId: _syncId, number: _number, ...changes } = row;
        await db.update(spec.table).set(changes).where(eq(spec.table.id, (existing as { id: number }).id)).run();
      } else {
        const local = await spec.matchLocal?.(db, row);
        if (local != null) {
          await db.update(spec.table).set(row).where(eq(spec.table.id, local)).run();
          continue;
        }
        if (spec.uniqueNumber) row.number = await spec.uniqueNumber(db, row.number as string, source.syncId);
        await db.insert(spec.table).values(row).run();
      }
    }
    if (spec.key === "cashSessions") await dropShadowSessions(db, rows);
  }
}

/**
 * Une seule caisse ouverte par personne et par boutique : celle du Maître. Une ouverture faite ici qu'il n'a pas gardée
 * (il y en avait déjà une) est retirée. Appelé seulement quand plus rien n'attend d'être envoyé.
 */
async function dropShadowSessions(db: Database, rows: DocumentRow[]): Promise<void> {
  const known = new Set(rows.map((r) => r.syncId));
  for (const open of rows.filter((r) => r.closedAt == null)) {
    const local = await db
      .select({ id: schema.cashSessions.id, syncId: schema.cashSessions.syncId })
      .from(schema.cashSessions)
      .where(and(eq(schema.cashSessions.userId, open.userId as number), eq(schema.cashSessions.storeId, open.storeId as number), isNull(schema.cashSessions.closedAt)));
    for (const session of local) {
      if (!known.has(session.syncId)) await db.delete(schema.cashSessions).where(eq(schema.cashSessions.id, session.id)).run();
    }
  }
}

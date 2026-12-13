import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, eq, inArray } from "drizzle-orm";
import type { FneCertifiedItem, FneInvoiceItem, FneSignResult } from "./fneTypes";

// Accès à la file d'attente de certification FNE (__fne_queue, voir
// packages/database/src/schema/fne.ts) — centralisé ici, même principe que
// packages/core/src/sync/syncStore.ts pour le mode réseau.

/** Met une vente en file d'attente de certification — appelé juste après un `createSale` réussi si la FNE est active. */
export async function enqueueFneCertification(db: Database, saleId: number): Promise<void> {
  await db.update(schema.sales).set({ fneStatus: "pending" }).where(eq(schema.sales.id, saleId)).run();
  await db.insert(schema.fneQueue).values({ saleId }).run();
}

export interface PendingFneCertification {
  queueId: number;
  saleId: number;
  attemptCount: number;
}

/**
 * Ce que la file peut envoyer seule : en attente, ou refusé explicitement par la DGI. Une certification « incertaine »
 * reste dans la file mais attend la décision d'une personne (voir fneSales.ts).
 */
export async function listPendingFneCertifications(db: Database): Promise<PendingFneCertification[]> {
  return db
    .select({ queueId: schema.fneQueue.id, saleId: schema.fneQueue.saleId, attemptCount: schema.fneQueue.attemptCount })
    .from(schema.fneQueue)
    .innerJoin(schema.sales, eq(schema.sales.id, schema.fneQueue.saleId))
    .where(inArray(schema.sales.fneStatus, ["pending", "failed"]))
    .orderBy(schema.fneQueue.id);
}

/** Réserve la vente juste avant l'appel : `false` si elle n'est plus à envoyer (traitée ou tranchée entre-temps). */
export async function claimFneCertification(db: Database, saleId: number): Promise<boolean> {
  const claimed = await db
    .update(schema.sales)
    .set({ fneStatus: "sending" })
    .where(and(eq(schema.sales.id, saleId), inArray(schema.sales.fneStatus, ["pending", "failed"])))
    .returning({ id: schema.sales.id });
  return claimed.length > 0;
}

/**
 * Retrouve l'identifiant DGI de chaque ligne envoyée : même désignation, quantité et prix (arrondi éventuel de la
 * DGI toléré), la ligne de même rang d'abord. Deux lignes identiques sont interchangeables. `null` si une ligne manque :
 * mieux vaut un avoir à la main qu'un avoir sur le mauvais article.
 */
export function matchFneItemIds(sent: FneInvoiceItem[], certified: FneCertifiedItem[]): string[] | null {
  const used = new Set<number>();
  const ids: string[] = [];
  for (const [index, line] of sent.entries()) {
    const matches = (c: FneCertifiedItem | undefined, i: number) =>
      !!c && !used.has(i) && !!c.id && c.description === line.description && Math.abs(c.quantity - line.quantity) < 1e-6 && Math.abs(c.amount - line.amount) < 1;
    const found = matches(certified[index], index) ? index : certified.findIndex((c, i) => matches(c, i));
    if (found < 0) return null;
    used.add(found);
    ids.push(certified[found]!.id);
  }
  return ids;
}

/** Certification réussie : écrit le résultat sur la vente et ses lignes, retire la ligne de la file. */
export async function markFneCertified(
  db: Database,
  queueId: number,
  saleId: number,
  result: FneSignResult,
  items: Array<{ id: number }>,
  sent: FneInvoiceItem[],
): Promise<void> {
  const itemIds = matchFneItemIds(sent, result.items);
  for (const [index, item] of items.entries()) {
    await db.update(schema.saleItems).set({ fneItemId: itemIds?.[index] ?? null }).where(eq(schema.saleItems.id, item.id)).run();
  }
  await db
    .update(schema.sales)
    .set({
      fneInvoiceId: result.invoiceId,
      fneStatus: "certified",
      fneReference: result.reference,
      fneNcc: result.ncc,
      fneQrToken: result.token,
      fneBalanceSticker: result.balanceSticker,
      fneError: null,
      fneCertifiedAt: new Date().toISOString(),
    })
    .where(eq(schema.sales.id, saleId))
    .run();
  await db.delete(schema.fneQueue).where(eq(schema.fneQueue.id, queueId)).run();
}

/**
 * Tentative échouée (jamais bloquant pour la vente). `failed` = rien n'a été créé chez la DGI, la file réessaiera ;
 * `uncertain` = la facture existe peut-être, plus aucun envoi automatique.
 */
export async function markFneAttemptFailed(
  db: Database,
  queueId: number,
  saleId: number,
  error: string,
  status: "failed" | "uncertain",
): Promise<void> {
  const row = await db.select().from(schema.fneQueue).where(eq(schema.fneQueue.id, queueId)).get();
  const attemptCount = (row?.attemptCount ?? 0) + 1;
  await db
    .update(schema.fneQueue)
    .set({ attemptCount, lastAttemptAt: new Date().toISOString(), lastError: error })
    .where(eq(schema.fneQueue.id, queueId))
    .run();
  await db.update(schema.sales).set({ fneStatus: status, fneError: error }).where(eq(schema.sales.id, saleId)).run();
}

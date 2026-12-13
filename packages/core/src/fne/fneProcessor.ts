import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { asc, eq, inArray } from "drizzle-orm";
import { buildFneInvoicePayload } from "./fnePayload";
import { listPendingFneCertifications, markFneAttemptFailed, markFneCertified } from "./fneQueue";
import { FneApiError, type FneTransport } from "./fneTypes";

// Traitement de la file FNE : les ventes d'abord, puis les avoirs (un avoir désigne la facture et les lignes par les
// identifiants que la DGI a renvoyés à la certification de la vente). Le transport HTTP est injecté.

let running = false;
let again = false;

/** Un seul traitement à la fois ; une demande reçue pendant un passage en relance un autre. */
export async function processFneQueue(db: Database, transport: FneTransport): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await certifyPendingSales(db, transport);
      await sendPendingCreditNotes(db, transport);
    } while (again);
  } finally {
    running = false;
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function certifyPendingSales(db: Database, transport: FneTransport): Promise<void> {
  const settings = await db.select().from(schema.businessSettings).where(eq(schema.businessSettings.id, 1)).get();
  if (!settings) return;
  for (const entry of await listPendingFneCertifications(db)) {
    const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, entry.saleId)).get();
    if (!sale) continue;
    const items = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id)).orderBy(asc(schema.saleItems.id));
    const customer =
      sale.customerId != null ? ((await db.select().from(schema.customers).where(eq(schema.customers.id, sale.customerId)).get()) ?? null) : null;
    try {
      const payload = buildFneInvoicePayload(sale, items, customer, settings);
      const result = await transport.sign(payload);
      await markFneCertified(db, entry.queueId, sale.id, result, items, payload.items);
    } catch (err) {
      await markFneAttemptFailed(db, entry.queueId, sale.id, messageOf(err));
    }
  }
}

/**
 * Un refus explicite (4xx) n'a rien créé chez la DGI : on peut réessayer. Sinon (pas de réponse, 5xx, réponse
 * illisible, délai dépassé) l'avoir a peut-être été créé, et l'API n'a aucune clé d'idempotence : jamais de renvoi
 * automatique, un second avoir serait un second document fiscal.
 */
export function isDefinitiveFneRejection(err: unknown): boolean {
  return err instanceof FneApiError && err.statusCode !== null && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 408;
}

async function setRefund(db: Database, refundId: number, values: Partial<typeof schema.refunds.$inferInsert>): Promise<void> {
  await db.update(schema.refunds).set(values).where(eq(schema.refunds.id, refundId)).run();
}

async function sendPendingCreditNotes(db: Database, transport: FneTransport): Promise<void> {
  // « sending » trouvé ici = application fermée pendant l'appel (aucun autre passage n'est en cours).
  await db.update(schema.refunds).set({ fneStatus: "uncertain", fneError: null }).where(eq(schema.refunds.fneStatus, "sending")).run();

  const refunds = await db
    .select()
    .from(schema.refunds)
    .where(inArray(schema.refunds.fneStatus, ["pending", "failed"]))
    .orderBy(asc(schema.refunds.id));
  for (const refund of refunds) {
    const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, refund.saleId)).get();
    // La facture d'origine n'est pas encore certifiée : l'avoir attend.
    if (!sale || sale.fneStatus !== "certified") continue;

    const lines = await db.select().from(schema.refundItems).where(eq(schema.refundItems.refundId, refund.id)).orderBy(asc(schema.refundItems.id));
    const saleItems = await db.select().from(schema.saleItems).where(eq(schema.saleItems.saleId, sale.id));
    const fneIds = new Map(saleItems.map((i) => [i.id, i.fneItemId]));
    const items = lines.map((l) => ({ id: fneIds.get(l.saleItemId) ?? "", quantity: l.quantity }));
    if (!sale.fneInvoiceId || items.length === 0 || items.some((i) => !i.id)) {
      await setRefund(db, refund.id, { fneStatus: "manual", fneError: null });
      continue;
    }

    await setRefund(db, refund.id, { fneStatus: "sending" });
    try {
      const result = await transport.refund(sale.fneInvoiceId, { items });
      await setRefund(db, refund.id, {
        fneStatus: "certified",
        fneReference: result.reference,
        fneQrToken: result.token,
        fneBalanceSticker: result.balanceSticker,
        fneError: null,
        fneCertifiedAt: new Date().toISOString(),
      });
    } catch (err) {
      await setRefund(db, refund.id, { fneStatus: isDefinitiveFneRejection(err) ? "failed" : "uncertain", fneError: messageOf(err) });
    }
  }
}

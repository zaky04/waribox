import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { and, asc, eq, inArray } from "drizzle-orm";
import { isRelayDevice } from "../domain/relayGuard";
import { variantDisplayName } from "../domain/variantGrid";
import { buildFneInvoicePayload, fnePaymentMethod } from "./fnePayload";
import { claimFneCertification, listPendingFneCertifications, markFneAttemptFailed, markFneCertified } from "./fneQueue";
import { FneApiError, type FneTransport } from "./fneTypes";

// Traitement de la file FNE : les ventes d'abord, puis les avoirs (un avoir désigne la facture et les lignes par les
// identifiants que la DGI a renvoyés à la certification de la vente). Le transport HTTP est injecté.

let running = false;
let again = false;

/**
 * Un seul traitement à la fois ; une demande reçue pendant un passage en relance un autre. En mode réseau, seul le
 * Maître certifie : un appareil relié n'envoie jamais rien, sinon une vente pourrait être certifiée deux fois.
 */
export async function processFneQueue(db: Database, transport: FneTransport): Promise<void> {
  if (isRelayDevice()) return;
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      // Sans aucune réponse de la DGI, on s'arrête là : chaque envoi suivant deviendrait lui aussi « incertain ».
      if (!(await certifyPendingSales(db, transport))) return;
      if (!(await sendPendingCreditNotes(db, transport))) return;
    } while (again);
  } finally {
    running = false;
    again = false;
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const noAnswer = (err: unknown) => err instanceof FneApiError && err.statusCode === null;

/** La facture telle qu'elle doit être envoyée, relue dans la base. */
async function invoiceOf(db: Database, sale: typeof schema.sales.$inferSelect, settings: typeof schema.businessSettings.$inferSelect) {
  const rows = await db
    .select({
      item: schema.saleItems,
      productName: schema.products.name,
      attributes: schema.productVariants.attributes,
      parentVariantId: schema.productVariants.parentVariantId,
    })
    .from(schema.saleItems)
    .innerJoin(schema.productVariants, eq(schema.productVariants.id, schema.saleItems.variantId))
    .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
    .where(eq(schema.saleItems.saleId, sale.id))
    .orderBy(asc(schema.saleItems.id));
  const items = rows.map((r) => ({ ...r.item, name: variantDisplayName(r, r.productName) }));
  const customer =
    sale.customerId != null ? ((await db.select().from(schema.customers).where(eq(schema.customers.id, sale.customerId)).get()) ?? null) : null;
  const payments = await db
    .select({ method: schema.payments.method, amount: schema.payments.amount })
    .from(schema.payments)
    .where(and(eq(schema.payments.referenceType, "sale"), eq(schema.payments.referenceId, sale.id)));
  // Une part réglée plus tard (crédit du client, ou part d'un organisme en pharmacie) : facture « à terme ».
  const credit = await db.select({ id: schema.customerCredits.id }).from(schema.customerCredits).where(eq(schema.customerCredits.saleId, sale.id)).get();
  const claim = await db.select({ id: schema.insuranceClaims.id }).from(schema.insuranceClaims).where(eq(schema.insuranceClaims.saleId, sale.id)).get();
  return { items, payload: buildFneInvoicePayload(sale, items, customer, settings, fnePaymentMethod(payments, !!credit || !!claim)) };
}

/** `false` : la DGI n'a pas répondu, inutile de continuer. */
async function certifyPendingSales(db: Database, transport: FneTransport): Promise<boolean> {
  // « sending » trouvé ici = application fermée pendant l'appel (aucun autre passage n'est en cours).
  await db.update(schema.sales).set({ fneStatus: "uncertain", fneError: null }).where(eq(schema.sales.fneStatus, "sending")).run();

  const settings = await db.select().from(schema.businessSettings).where(eq(schema.businessSettings.id, 1)).get();
  if (!settings) return true;
  for (const entry of await listPendingFneCertifications(db)) {
    const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, entry.saleId)).get();
    if (!sale) continue;
    let invoice: Awaited<ReturnType<typeof invoiceOf>>;
    try {
      invoice = await invoiceOf(db, sale, settings);
    } catch (err) {
      // Rien n'a été envoyé (ex. taux de TVA inconnu de la FNE).
      await markFneAttemptFailed(db, entry.queueId, sale.id, messageOf(err), "failed");
      continue;
    }
    if (!(await claimFneCertification(db, sale.id))) continue;
    try {
      const result = await transport.sign(invoice.payload);
      await markFneCertified(db, entry.queueId, sale.id, result, invoice.items, invoice.payload.items);
    } catch (err) {
      await markFneAttemptFailed(db, entry.queueId, sale.id, messageOf(err), isDefinitiveFneRejection(err) ? "failed" : "uncertain");
      if (noAnswer(err)) return false;
    }
  }
  return true;
}

/**
 * Un refus explicite (4xx) n'a rien créé chez la DGI : on peut réessayer. Sinon (pas de réponse, 5xx, réponse
 * illisible, délai dépassé) le document (facture ou avoir) a peut-être été créé, et l'API n'a aucune clé
 * d'idempotence : jamais de renvoi automatique, un doublon serait un second document fiscal.
 */
export function isDefinitiveFneRejection(err: unknown): boolean {
  return err instanceof FneApiError && err.statusCode !== null && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 408;
}

async function setRefund(db: Database, refundId: number, values: Partial<typeof schema.refunds.$inferInsert>): Promise<void> {
  await db.update(schema.refunds).set(values).where(eq(schema.refunds.id, refundId)).run();
}

async function sendPendingCreditNotes(db: Database, transport: FneTransport): Promise<boolean> {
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
      if (noAnswer(err)) return false;
    }
  }
  return true;
}

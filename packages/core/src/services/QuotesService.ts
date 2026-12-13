import { assertValidLines } from "../domain/validation";
import { packColumns, type PackInput } from "../domain/pack";
import { nextDocumentNumber } from "./documentNumber";
import type { ApprovalInput } from "./ApprovalService";
import { roundMoney } from "../domain/money";
import type { Database } from "@gestion-boutique/database";
import { schema, withTransaction } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { desc, eq, sql, and, ne } from "drizzle-orm";
import { logAction } from "./AuditService";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { createSale, type PaymentMethod } from "./SalesService";
import { findOrCreateCustomerByName } from "./CustomersService";
import { getAuthorizedUnitPrices } from "./saleExtensions";

const nextQuoteNumber = (db: Database) => nextDocumentNumber(db, schema.quotes, "DEV");

export interface QuoteItemInput {
  variantId: number;
  quantity: number;
  unitPrice: number;
  discount?: number;
  taxRate?: number;
  /** Ligne saisie en conditionnements (quantité et prix restent en unité de base). */
  pack?: PackInput;
}

// Prix TTC, comme SalesService.computeItemTotal — voir ce fichier pour le
// détail du modèle (le taux extrait la TVA, il ne l'ajoute pas).
function computeItemTotal(item: QuoteItemInput): number {
  return roundMoney(item.quantity * item.unitPrice - (item.discount ?? 0));
}

// Prix d'un devis : les mêmes que la vente. Un module (quincaillerie : prix de gros, client professionnel,
// conditionnement) fournit le plus bas prix autorisé pour chaque ligne (`getAuthorizedUnitPrices`, la même règle que
// `createSale`) ; le devis ne va jamais au-dessus du prix demandé. Sans règle (autres activités), prix inchangé.
// La vente qui convertit le devis rejoue la même règle sur les mêmes lignes : les prix gardés ne demandent pas de
// responsable tant que la règle les autorise.
export async function quoteUnitPrices(
  db: Database,
  items: { variantId: number; quantity: number; unitPrice: number }[],
  customerId: number | null,
): Promise<number[]> {
  const authorized = await getAuthorizedUnitPrices(db, items, { customerId });
  return items.map((item, index) => {
    const price = authorized[index];
    return price == null ? item.unitPrice : Math.min(item.unitPrice, price);
  });
}

export interface CreateQuoteInput {
  customerId?: number | null;
  newCustomerName?: string;
  items: QuoteItemInput[];
  validUntil?: string;
  createdBy?: number;
  storeId?: number;
}

async function createQuoteUnsafe(db: Database, input: CreateQuoteInput, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_quotes");
  if (input.items.length === 0) {
    throw new Error(t("coreErrors.quotes.itemRequired"));
  }
  assertValidLines(input.items);

  const trimmedName = input.newCustomerName?.trim();
  let customerId = input.customerId ?? null;
  if (!customerId && trimmedName) {
    const customer = await findOrCreateCustomerByName(db, trimmedName);
    customerId = customer.id;
  }

  const prices = await quoteUnitPrices(db, input.items, customerId);
  const items = input.items.map((item, index) => ({ ...item, unitPrice: prices[index]! }));
  const total = roundMoney(items.reduce((sum, item) => sum + computeItemTotal(item), 0));
  const number = await nextQuoteNumber(db);

  const quote = await db
    .insert(schema.quotes)
    .values({ number, customerId, total, validUntil: input.validUntil ?? null, storeId: input.storeId })
    .returning()
    .get();

  for (const item of items) {
    await db.insert(schema.quoteItems).values({
      quoteId: quote.id,
      variantId: item.variantId,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      discount: item.discount ?? 0,
      taxRate: item.taxRate ?? 0,
      total: computeItemTotal(item),
      ...packColumns(item.pack?.name, item.pack?.factor),
    });
  }

  if (input.createdBy) {
    await logAction(db, {
      userId: input.createdBy,
      action: "create_quote",
      entity: "quote",
      entityId: quote.id,
      metadata: { number: quote.number, total },
    });
  }

  return quote;
}

export async function listQuotes(db: Database, storeId?: number) {
  const query = db.select().from(schema.quotes).orderBy(desc(schema.quotes.id));
  return storeId ? query.where(eq(schema.quotes.storeId, storeId)) : query;
}

export async function listQuoteItems(db: Database, quoteId: number) {
  return db.select().from(schema.quoteItems).where(eq(schema.quoteItems.quoteId, quoteId));
}

export async function updateQuoteStatus(
  db: Database,
  quoteId: number,
  status: "pending" | "accepted" | "expired",
  userId: number,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "edit_quotes");
  const updated = await db
    .update(schema.quotes)
    .set({ status })
    .where(eq(schema.quotes.id, quoteId))
    .returning()
    .get();

  await logAction(db, {
    userId,
    action: "update_quote_status",
    entity: "quote",
    entityId: quoteId,
    metadata: { status },
  });

  return updated;
}

export interface ConvertQuoteToSaleInput {
  surfaceLocationId: number;
  paymentMethod: PaymentMethod;
  amountPaid?: number;
  userId: number;
  storeId: number;
  approval?: ApprovalInput;
}

export async function convertQuoteToSale(
  db: Database,
  quoteId: number,
  input: ConvertQuoteToSaleInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "manage_quotes");
  const quote = await db.select().from(schema.quotes).where(eq(schema.quotes.id, quoteId)).get();
  if (!quote) {
    throw new Error(t("coreErrors.quotes.notFound"));
  }
  if (quote.status === "converted") {
    throw new Error(t("coreErrors.quotes.alreadyConverted"));
  }

  const items = await listQuoteItems(db, quoteId);
  if (items.length === 0) {
    throw new Error(t("coreErrors.quotes.noItems"));
  }

  // Le devis est « réservé » par une seule instruction atomique AVANT de créer la
  // vente : un double clic ou deux postes lisaient tous deux « pas encore converti »
  // et créaient chacun une vente (stock décrémenté et argent encaissé deux fois).
  // Si la vente échoue, le statut d'origine est rétabli.
  const previousStatus = quote.status;
  const claimed = await db
    .update(schema.quotes)
    .set({ status: "converted" })
    .where(and(eq(schema.quotes.id, quoteId), ne(schema.quotes.status, "converted")))
    .returning({ id: schema.quotes.id })
    .get();
  if (!claimed) {
    throw new Error(t("coreErrors.quotes.alreadyConverted"));
  }

  let sale;
  try {
    sale = await createSale(
    db,
    {
      userId: input.userId,
      customerId: quote.customerId,
      saleMode: "form",
      items: items.map((item) => ({
        variantId: item.variantId,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discount: item.discount,
        taxRate: item.taxRate,
        pack: item.packName && item.packFactor ? { name: item.packName, factor: item.packFactor } : undefined,
      })),
      paymentMethod: input.paymentMethod,
      amountPaid: input.amountPaid,
      surfaceLocationId: input.surfaceLocationId,
      storeId: input.storeId,
      approval: input.approval,
    },
    actingPermissions,
  );
  } catch (err) {
    await db.update(schema.quotes).set({ status: previousStatus }).where(eq(schema.quotes.id, quoteId)).run();
    throw err;
  }

  await db
    .update(schema.quotes)
    .set({ status: "converted", convertedSaleId: sale.id })
    .where(eq(schema.quotes.id, quoteId))
    .run();

  return sale;
}

// Devis + lignes + trace d'audit : tout ou rien.
export function createQuote(db: Database, input: CreateQuoteInput, actingPermissions: PermissionSet) {
  return withTransaction(() => createQuoteUnsafe(db, input, actingPermissions));
}

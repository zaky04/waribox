import { getGasReceiptExtras, getSalePayment, getSettings, gasReceiptNotes, listSaleItems } from "@gestion-boutique/core";
import { schema, type Database } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { type ReceiptData } from "@gestion-boutique/printer";
import { eq, inArray } from "drizzle-orm";
import { formatDateTime } from "../../lib/dateTime";

// Ticket d'une vente de gaz (vente au comptoir ou livraison) : lignes de la vente, frais de livraison (recette, dans le
// total), vides reprises ou consigne imprimées à part (hors total). Tout est relu dans la base : réimprimer redonne
// le même ticket.
export async function buildGasReceiptData(db: Database, saleId: number): Promise<ReceiptData | null> {
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get();
  if (!sale) return null;
  const items = await listSaleItems(db, saleId);
  const [payment, extras, settings, cashier, customer, variants] = await Promise.all([
    getSalePayment(db, saleId),
    getGasReceiptExtras(db, saleId),
    getSettings(db),
    db.select({ name: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, sale.userId)).get(),
    sale.customerId == null ? Promise.resolve(undefined) : db.select({ name: schema.customers.fullName }).from(schema.customers).where(eq(schema.customers.id, sale.customerId)).get(),
    items.length === 0
      ? Promise.resolve([] as { id: number; name: string }[])
      : db
          .select({ id: schema.productVariants.id, name: schema.products.name })
          .from(schema.productVariants)
          .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
          .where(inArray(schema.productVariants.id, items.map((i) => i.variantId))),
  ]);
  const nameByVariant = new Map(variants.map((v) => [v.id, v.name] as const));
  const lines = items.map((item) => ({
    label: nameByVariant.get(item.variantId) ?? "—",
    quantity: item.quantity,
    unitPrice: item.unitPrice,
    total: item.total,
  }));
  // Les frais de livraison sont une ligne de la vente : ils entrent dans le sous-total du ticket comme dans le total.
  if (extras.deliveryFee > 0) {
    lines.push({ label: t("gas.receipt.deliveryFee"), quantity: 1, unitPrice: extras.deliveryFee, total: extras.deliveryFee });
  }
  return {
    businessName: settings?.businessName ?? undefined,
    businessAddress: settings?.address ?? undefined,
    businessPhone: settings?.phone ?? undefined,
    businessEmail: settings?.email ?? undefined,
    logoDataUrl: settings?.logoDataUrl ?? undefined,
    columns: settings?.receiptColumns,
    saleNumber: sale.number,
    date: formatDateTime(sale.createdAt),
    cashierName: cashier?.name ?? "",
    customerName: customer?.name ?? undefined,
    lines,
    subtotal: sale.subtotal + extras.deliveryFee,
    discount: sale.discount,
    tax: sale.taxTotal,
    total: sale.total,
    paymentMethod: payment?.method ?? "cash",
    amountPaid: payment?.amount ?? 0,
    notes: gasReceiptNotes(extras),
  };
}

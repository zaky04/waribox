import {
  getPrepaidAmountForSale,
  getReceiptExtras,
  getSaleInsurance,
  getSalePayment,
  getSettings,
  listSaleItems,
  listSaleSerials,
  packTrace,
} from "@gestion-boutique/core";
import { schema, type Database } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { type ReceiptData } from "@gestion-boutique/printer";
import { eq, inArray } from "drizzle-orm";
import { formatDateTime } from "../../lib/dateTime";
import { variantDisplayName } from "../../lib/variantLabel";
import { insuranceReceiptNotes } from "../pharmacie/insuranceReceipt";
import { serialReceiptNotes } from "../telephonie/serialNotes";

// Ticket d'une vente déjà enregistrée : historique, rendez-vous encaissé, échange… Tout est relu dans la base, avec ce
// que les modules y ajoutent (`registerReceiptExtras`) : réimprimer redonne le même ticket.
export async function buildSaleReceiptData(db: Database, saleId: number): Promise<ReceiptData | null> {
  const sale = await db.select().from(schema.sales).where(eq(schema.sales.id, saleId)).get();
  if (!sale) return null;
  const items = await listSaleItems(db, saleId);
  const [payment, prepaid, serials, extras, settings, cashier, customer, variants] = await Promise.all([
    getSalePayment(db, saleId),
    getPrepaidAmountForSale(db, saleId),
    listSaleSerials(db, saleId),
    getReceiptExtras(db, saleId),
    getSettings(db),
    db.select({ name: schema.users.fullName }).from(schema.users).where(eq(schema.users.id, sale.userId)).get(),
    sale.customerId == null
      ? Promise.resolve(undefined)
      : db.select({ name: schema.customers.fullName }).from(schema.customers).where(eq(schema.customers.id, sale.customerId)).get(),
    items.length === 0
      ? Promise.resolve([] as { id: number; name: string; attributes: string }[])
      : db
          .select({ id: schema.productVariants.id, name: schema.products.name, attributes: schema.productVariants.attributes })
          .from(schema.productVariants)
          .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
          .where(inArray(schema.productVariants.id, items.map((i) => i.variantId))),
  ]);
  const byVariant = new Map(variants.map((v) => [v.id, v] as const));
  const lines = items.map((item) => {
    const variant = byVariant.get(item.variantId);
    const name = variant ? variantDisplayName(variant, variant.name) : "—";
    // Ligne vendue en conditionnement : « 1 × carton », comme sur le ticket de caisse.
    const pack = packTrace(item, item.unitPrice);
    if (!pack) return { label: name, quantity: item.quantity, unitPrice: item.unitPrice, total: item.total };
    // Part d'un conditionnement (casier panaché) : en unités, avec le nom du conditionnement.
    if (!Number.isInteger(pack.count)) {
      return { label: t("sales.packLineLabel", { product: name, pack: pack.name }), quantity: item.quantity, unitPrice: item.unitPrice, total: item.total };
    }
    return { label: t("sales.packLineLabel", { product: name, pack: pack.name }), quantity: pack.count, unitPrice: pack.price, total: item.total };
  });
  // Tiers payant : le patient n'a payé que sa part (aucun paiement si la prise en charge est totale).
  const covered = await getSaleInsurance(db, saleId);
  const allNotes = [...serialReceiptNotes(t, serials), ...(covered ? insuranceReceiptNotes(t, covered, sale.total) : []), ...extras.notes];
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
    fneStatus: (sale.fneStatus as ReceiptData["fneStatus"]) ?? undefined,
    fneReference: sale.fneReference ?? undefined,
    prescriptionRef: sale.prescriptionRef ?? undefined,
    notes: allNotes.length > 0 ? allNotes : undefined,
    lines: [...lines, ...extras.lines],
    subtotal: sale.subtotal + extras.lines.reduce((sum, l) => sum + l.total, 0),
    discount: sale.discount,
    tax: sale.taxTotal,
    total: sale.total,
    paymentMethod: payment?.method ?? (sale.paymentStatus === "paid" ? "cash" : "credit"),
    // Acompte versé avant la vente : il fait partie de ce que le client a payé. Vente entièrement à crédit : rien.
    amountPaid: prepaid + (payment?.amount ?? (!covered && sale.paymentStatus === "paid" && prepaid === 0 ? sale.total : 0)),
  };
}

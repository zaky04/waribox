import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { eq, inArray, isNotNull, or } from "drizzle-orm";
import { utcToLocalDay } from "../../domain/localDay";
import { inChunks } from "../../domain/periodReads";
import { requirePermission, type PermissionSet } from "../../domain/permissions";

// Registre des produits que le pharmacien a lui-même inscrits comme stupéfiants. Rien n'est saisi ici et rien n'est
// stocké : c'est le grand livre des mouvements de stock de ces produits, avec le solde après chaque mouvement. Aucune
// liste ni règle légale n'est fournie par l'application.

export interface ControlledRegisterRow {
  id: number;
  at: string;
  /** Origine du mouvement (référence, à défaut type) : « sale », « purchase », « manual »… */
  kind: string;
  /** Entrée (positive) ou sortie (négative), en unités de la présentation. */
  quantity: number;
  /** Solde après ce mouvement. */
  balance: number;
  locationName: string;
  lotNumber: string | null;
  userName: string | null;
  note: string | null;
  /** N° de vente ou d'achat. */
  document: string | null;
  supplierName: string | null;
  patientName: string | null;
  prescriber: string | null;
  prescriptionDate: string | null;
  prescriptionRef: string | null;
}

export interface ControlledRegisterEntry {
  variantId: number;
  name: string;
  /** Décoché depuis : l'historique reste affiché. */
  stillControlled: boolean;
  openingBalance: number;
  closingBalance: number;
  rows: ControlledRegisterRow[];
}

export interface ControlledRegisterFilter {
  /** Jours locaux « AAAA-MM-JJ ». */
  from: string;
  to: string;
  storeId?: number;
}

function presentationName(attributes: string | null): string | null {
  try {
    return (JSON.parse(attributes ?? "{}") as { presentation?: string }).presentation ?? null;
  } catch {
    return null;
  }
}

const round = (value: number) => Math.round(value * 1e6) / 1e6;

export async function listControlledRegister(
  db: Database,
  filter: ControlledRegisterFilter,
  actingPermissions: PermissionSet,
): Promise<ControlledRegisterEntry[]> {
  requirePermission(actingPermissions, "manage_sales");
  const p = schema.products;
  const variants = await db
    .select({
      id: schema.productVariants.id,
      attributes: schema.productVariants.attributes,
      parentVariantId: schema.productVariants.parentVariantId,
      name: p.name,
      controlled: p.isControlled,
    })
    .from(schema.productVariants)
    .innerJoin(p, eq(p.id, schema.productVariants.productId))
    .where(or(eq(p.isControlled, true), isNotNull(p.controlledSince)));
  if (variants.length === 0) return [];

  const locations = await db.select().from(schema.stockLocations);
  const inScope = new Set(locations.filter((l) => !filter.storeId || l.storeId === filter.storeId).map((l) => l.id));
  const movements = (
    await inChunks(variants.map((v) => v.id), (ids) =>
      db.select().from(schema.stockMovements).where(inArray(schema.stockMovements.variantId, ids)),
    )
  )
    .filter((m) => inScope.has(m.locationId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);

  const inPeriod = movements.filter((m) => {
    const day = utcToLocalDay(m.createdAt);
    return day >= filter.from && day <= filter.to;
  });
  const refs = (kind: string) => [...new Set(inPeriod.flatMap((m) => (m.referenceType === kind && m.referenceId != null ? [m.referenceId] : [])))];
  const refunds = await inChunks(refs("refund"), (ids) => db.select().from(schema.refunds).where(inArray(schema.refunds.id, ids)));
  const saleIds = [...new Set([...refs("sale"), ...refunds.map((r) => r.saleId)])];
  const sales = await inChunks(saleIds, (ids) => db.select().from(schema.sales).where(inArray(schema.sales.id, ids)));
  const purchases = await inChunks(refs("purchase"), (ids) => db.select().from(schema.purchases).where(inArray(schema.purchases.id, ids)));
  const batchIds = [...new Set(inPeriod.flatMap((m) => (m.batchId != null ? [m.batchId] : [])))];
  const batches = await inChunks(batchIds, (ids) => db.select().from(schema.stockBatches).where(inArray(schema.stockBatches.id, ids)));
  const suppliers = await db.select().from(schema.suppliers);
  const users = await db.select({ id: schema.users.id, fullName: schema.users.fullName }).from(schema.users);

  const entries = variants.map((variant) => {
    const presentation = variant.parentVariantId == null ? null : presentationName(variant.attributes);
    let balance = 0;
    let openingBalance = 0;
    const rows: ControlledRegisterRow[] = [];
    for (const m of movements) {
      if (m.variantId !== variant.id) continue;
      const day = utcToLocalDay(m.createdAt);
      if (day > filter.to) continue;
      balance = round(balance + m.quantityDelta);
      if (day < filter.from) {
        openingBalance = balance;
        continue;
      }
      const saleId = m.referenceType === "refund" ? refunds.find((r) => r.id === m.referenceId)?.saleId : m.referenceType === "sale" ? m.referenceId : null;
      const sale = saleId == null ? undefined : sales.find((s) => s.id === saleId);
      const purchase = m.referenceType === "purchase" ? purchases.find((x) => x.id === m.referenceId) : undefined;
      rows.push({
        id: m.id,
        at: m.createdAt,
        kind: m.referenceType ?? m.movementType,
        quantity: m.quantityDelta,
        balance,
        locationName: locations.find((l) => l.id === m.locationId)?.name ?? `#${m.locationId}`,
        lotNumber: batches.find((b) => b.id === m.batchId)?.lotNumber ?? null,
        userName: users.find((u) => u.id === m.createdBy)?.fullName ?? null,
        note: m.note,
        document: sale?.number ?? purchase?.number ?? null,
        supplierName: purchase ? (suppliers.find((s) => s.id === purchase.supplierId)?.name ?? null) : null,
        patientName: sale?.patientName ?? null,
        prescriber: sale?.prescriber ?? null,
        prescriptionDate: sale?.prescriptionDate ?? null,
        prescriptionRef: sale?.prescriptionRef ?? null,
      });
    }
    return {
      variantId: variant.id,
      name: presentation ? `${variant.name} (${presentation})` : variant.name,
      stillControlled: variant.controlled,
      openingBalance,
      closingBalance: balance,
      rows,
    };
  });
  // Une présentation sans stock ni mouvement n'apporte rien.
  return entries.filter((e) => e.rows.length > 0 || e.openingBalance !== 0 || e.stillControlled).sort((a, b) => a.name.localeCompare(b.name));
}

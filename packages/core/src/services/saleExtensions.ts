import type { Database } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";

// Point d'extension de la vente pour les modules d'activité (gaz, pressing…). Le cœur ne connaît aucun métier :
// un module s'enregistre sous son identifiant, et `createSale` lui passe ses données (`input.extensions[id]`)
// DANS la transaction de la vente — si le module refuse, toute la vente est annulée.

export interface SaleExtensionContext {
  db: Database;
  saleId: number;
  customerId: number | null;
  storeId: number;
  userId: number;
  items: { variantId: number; quantity: number }[];
  paymentMethod: string;
  /** Données propres au module, telles que fournies par l'écran de vente. */
  data: unknown;
}

export type SaleExtensionHandler = (ctx: SaleExtensionContext) => Promise<void>;

const handlers = new Map<string, SaleExtensionHandler>();

export function registerSaleExtension(moduleId: string, handler: SaleExtensionHandler): void {
  handlers.set(moduleId, handler);
}

export async function runSaleExtensions(
  extensions: Record<string, unknown> | undefined,
  base: Omit<SaleExtensionContext, "data">,
): Promise<void> {
  if (!extensions) return;
  for (const [moduleId, data] of Object.entries(extensions)) {
    const handler = handlers.get(moduleId);
    if (!handler) throw new Error(t("coreErrors.sales.unknownExtension", { module: moduleId }));
    await handler({ ...base, data });
  }
}

// Même principe pour l'achat (réception fournisseur) : le module reçoit ses données dans la transaction de l'achat.
export interface PurchaseExtensionContext {
  db: Database;
  purchaseId: number;
  storeId: number;
  userId: number;
  items: { variantId: number; quantity: number }[];
  data: unknown;
}

const purchaseHandlers = new Map<string, (ctx: PurchaseExtensionContext) => Promise<void>>();

export function registerPurchaseExtension(moduleId: string, handler: (ctx: PurchaseExtensionContext) => Promise<void>): void {
  purchaseHandlers.set(moduleId, handler);
}

export async function runPurchaseExtensions(
  extensions: Record<string, unknown> | undefined,
  base: Omit<PurchaseExtensionContext, "data">,
): Promise<void> {
  if (!extensions) return;
  for (const [moduleId, data] of Object.entries(extensions)) {
    const handler = purchaseHandlers.get(moduleId);
    if (!handler) throw new Error(t("coreErrors.sales.unknownExtension", { module: moduleId }));
    await handler({ ...base, data });
  }
}

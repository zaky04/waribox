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
  items: { variantId: number; quantity: number; locationId?: number }[];
  paymentMethod: string;
  /** Montant encaissé à la vente (plafonné au total ; 0 si tout est à crédit). */
  amountPaid: number;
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
    if (!handler) {
      // Données destinées au seul crochet de vente du module (déjà exécuté).
      if (saleHooks.has(moduleId)) continue;
      throw new Error(t("coreErrors.sales.unknownExtension", { module: moduleId }));
    }
    await handler({ ...base, data });
  }
}

// Crochet appelé à CHAQUE vente, dans sa transaction, d'où qu'elle vienne (caisse, commande par table, devis, livraison) :
// ce qu'un module doit faire sans que l'écran ait à le demander (ex. restaurant : sortir les ingrédients des plats vendus).
// Le module décide seul s'il est concerné, et ne doit rien exiger d'une vente qui ne le concerne pas. `data` = ce que
// l'écran a fourni pour ce module (`input.extensions[id]`), absent quand la vente vient d'ailleurs : un module qui a besoin
// d'une saisie (ex. téléphonie : quels IMEI partent) refuse alors la vente.
export type SaleHook = (ctx: SaleExtensionContext) => Promise<void>;

const saleHooks = new Map<string, SaleHook>();

export function registerSaleHook(moduleId: string, hook: SaleHook): void {
  saleHooks.set(moduleId, hook);
}

export async function runSaleHooks(extensions: Record<string, unknown> | undefined, base: Omit<SaleExtensionContext, "data">): Promise<void> {
  for (const [moduleId, hook] of saleHooks) await hook({ ...base, data: extensions?.[moduleId] });
}

// Vente faite sur un appareil relié, appliquée par le Maître (dans la transaction d'application) : les crochets de vente
// n'y sont pas rejoués (les mouvements voyagent avec la vente). Un module qui sort un stock que seul le Maître connaît
// (produits consommés par une prestation) s'inscrit ici.
export type RelayedSaleHook = (db: Database, sale: { saleId: number; storeId: number; userId: number; items: { variantId: number; quantity: number }[] }) => Promise<void>;

const relayedSaleHooks = new Map<string, RelayedSaleHook>();

export function registerRelayedSaleHook(moduleId: string, hook: RelayedSaleHook): void {
  relayedSaleHooks.set(moduleId, hook);
}

export async function runRelayedSaleHooks(db: Database, sale: Parameters<RelayedSaleHook>[1]): Promise<void> {
  for (const hook of relayedSaleHooks.values()) await hook(db, sale);
}

// Coût de revient sorti autrement que par l'article vendu (ex. restaurant : les ingrédients d'un plat, qui n'a pas de
// stock). Les rapports de marge et le compte de résultat l'ajoutent au coût des sorties de stock de la vente.
export interface SaleCost {
  saleId: number;
  variantId: number; // l'article VENDU auquel le coût se rattache
  cost: number;
}

export type SaleCostSource = (db: Database, saleIds: number[]) => Promise<SaleCost[]>;

const saleCostSources = new Map<string, SaleCostSource>();

export function registerSaleCostSource(moduleId: string, source: SaleCostSource): void {
  saleCostSources.set(moduleId, source);
}

export async function getExtraSaleCosts(db: Database, saleIds: number[]): Promise<SaleCost[]> {
  const costs: SaleCost[] = [];
  if (saleIds.length === 0) return costs;
  for (const source of saleCostSources.values()) costs.push(...(await source(db, saleIds)));
  return costs;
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

// Et pour le remboursement d'une vente. Contrairement à la vente, TOUS les modules enregistrés sont appelés à chaque
// remboursement (le module décide seul s'il a quelque chose à faire pour cette vente : ex. la consigne gaz se retrouve
// depuis la vente d'origine), `data` n'étant que le complément éventuel fourni par l'écran (`extensions[id]`).
export interface RefundExtensionContext {
  db: Database;
  refundId: number;
  saleId: number;
  customerId: number | null;
  storeId: number;
  userId: number;
  /** Lignes remboursées (une entrée par ligne de vente), avec ce qui est remis en stock vendable. */
  lines: { saleItemId: number; variantId: number; quantity: number; restock: boolean }[];
  data: unknown;
}

const refundHandlers = new Map<string, (ctx: RefundExtensionContext) => Promise<void>>();
const masterOnlyRefundSectors = new Set<string>();

export function registerRefundExtension(
  moduleId: string,
  handler: (ctx: RefundExtensionContext) => Promise<void>,
  // Activité dont les ventes ont des registres que seul le Maître détient : remboursement chez lui.
  options: { masterOnlySector?: string } = {},
): void {
  refundHandlers.set(moduleId, handler);
  if (options.masterOnlySector) masterOnlyRefundSectors.add(options.masterOnlySector);
}

export function isRefundMasterOnly(sectorType: string | null | undefined): boolean {
  return !!sectorType && masterOnlyRefundSectors.has(sectorType);
}

export async function runRefundExtensions(
  extensions: Record<string, unknown> | undefined,
  base: Omit<RefundExtensionContext, "data">,
): Promise<void> {
  for (const moduleId of Object.keys(extensions ?? {})) {
    if (!refundHandlers.has(moduleId) && !refundPayers.has(moduleId)) throw new Error(t("coreErrors.sales.unknownExtension", { module: moduleId }));
  }
  for (const [moduleId, handler] of refundHandlers) {
    await handler({ ...base, data: extensions?.[moduleId] });
  }
}

// Matières premières : un module (fiches des plats, recettes) déclare quelles variantes entrent dans une préparation.
// La grille de vente écarte celles qui n'ont pas de prix de vente ; une matière première vendue telle quelle (avec un prix)
// y reste.
export type IngredientSource = (db: Database) => Promise<number[]>;

const ingredientSources = new Map<string, IngredientSource>();

export function registerIngredientSource(moduleId: string, source: IngredientSource): void {
  ingredientSources.set(moduleId, source);
}

export async function getIngredientVariants(db: Database): Promise<Set<number>> {
  const ids = new Set<number>();
  for (const source of ingredientSources.values()) {
    for (const id of await source(db)) ids.add(id);
  }
  return ids;
}

// Produits SANS stock propre : un module (ex. restaurant, où un plat se prépare à la commande) déclare quelles variantes
// ne se vendent pas depuis un stock. `createSale` ne contrôle ni ne décrémente alors leur stock ; c'est le crochet de
// vente du module (`registerSaleHook`) qui sort ce qui doit l'être (les ingrédients), dans la même transaction.
// `saleId` (remboursement, écran de remboursement) : répondre pour les variantes de CETTE vente — ce qui a alors été vendu
// sans sortir de son stock, même si la configuration du module a changé depuis.
export type StockExemption = (db: Database, variantIds: number[], saleId?: number) => Promise<number[]>;

const stockExemptions = new Map<string, StockExemption>();
// Modules qui savent rendre quelque chose quand on coche « Remettre en stock » (les ingrédients d'un plat). Les autres
// articles sans stock (prestations, main-d'œuvre) n'ont rien à remettre.
const exemptionsGivingBack = new Set<string>();

export function registerStockExemption(moduleId: string, resolver: StockExemption, options: { givesBack?: boolean } = {}): void {
  stockExemptions.set(moduleId, resolver);
  if (options.givesBack) exemptionsGivingBack.add(moduleId);
}

/** Articles d'une vente pour lesquels « Remettre en stock » ne ferait rien : l'écran de remboursement ne le propose pas. */
export async function getNothingToRestockVariants(db: Database, variantIds: number[], saleId: number): Promise<Set<number>> {
  const exempt = new Set<number>();
  if (variantIds.length === 0) return exempt;
  for (const [moduleId, resolver] of stockExemptions) {
    if (exemptionsGivingBack.has(moduleId)) continue;
    for (const id of await resolver(db, variantIds, saleId)) exempt.add(id);
  }
  return exempt;
}

export async function getStockExemptVariants(db: Database, variantIds: number[], saleId?: number): Promise<Set<number>> {
  const exempt = new Set<number>();
  if (variantIds.length === 0) return exempt;
  for (const resolver of stockExemptions.values()) {
    for (const id of await resolver(db, variantIds, saleId)) exempt.add(id);
  }
  return exempt;
}

// Prix autorisés propres à un module (prix de gros, conditionnement) : un module renvoie, pour chaque ligne, le plus petit
// prix unitaire permis sans approbation (ou null). `createSale` le compare au catalogue comme un prix normal. Le module
// reçoit toutes les lignes d'un coup : un seuil de quantité porte sur le total de la vente. `customerId` : le client
// de la vente (null = aucun), pour les prix réservés à certains clients.
export interface PriceContext {
  customerId: number | null;
}
/** Ligne jugée par une règle de prix ; `pack` : le conditionnement dont elle se réclame, s'il y en a un. */
export interface PriceLine {
  variantId: number;
  quantity: number;
  pack?: { name: string; factor: number };
}
export type PriceRule = (
  db: Database,
  lines: PriceLine[],
  context: PriceContext,
) => Promise<(number | null)[]>;

const priceRules = new Map<string, PriceRule>();

export function registerPriceRule(moduleId: string, rule: PriceRule): void {
  priceRules.set(moduleId, rule);
}

export async function getAuthorizedUnitPrices(
  db: Database,
  lines: PriceLine[],
  context: PriceContext,
): Promise<(number | null)[]> {
  const best: (number | null)[] = lines.map(() => null);
  for (const rule of priceRules.values()) {
    (await rule(db, lines, context)).forEach((price, i) => {
      if (price !== null && (best[i] == null || price < best[i]!)) best[i] = price;
    });
  }
  return best;
}

// Offres par quantité d'un module (« 3 pour 2 » au supermarché) : pour chaque variante demandée, le lot en cours. Le prix
// du lot est soit fixé (`groupPrice`), soit celui de `payQuantity` unités au prix du catalogue.
export interface QuantityOfferRule {
  variantId: number;
  groupQuantity: number;
  payQuantity: number | null;
  groupPrice: number | null;
}
export type QuantityOfferSource = (db: Database, variantIds: number[]) => Promise<QuantityOfferRule[]>;

const offerSources = new Map<string, QuantityOfferSource>();

export function registerQuantityOffers(moduleId: string, source: QuantityOfferSource): void {
  offerSources.set(moduleId, source);
}

export async function getQuantityOfferRules(db: Database, variantIds: number[]): Promise<QuantityOfferRule[]> {
  const rules: QuantityOfferRule[] = [];
  if (variantIds.length === 0) return rules;
  for (const source of offerSources.values()) rules.push(...(await source(db, variantIds)));
  return rules;
}

// Remise accordée par un programme d'un module (lavage offert…) : elle ne demande pas d'approbation. Appelé DANS la
// transaction de la vente avec les données de l'extension du même module, qui revérifie le droit ; renvoie, ligne par
// ligne, le montant accordé (jamais plus que la remise de la ligne).
export type GrantedDiscount = (db: Database, data: unknown, lines: { variantId: number; unitPrice: number; discount?: number }[]) => Promise<number[]>;

const grantedDiscounts = new Map<string, GrantedDiscount>();

export function registerGrantedDiscount(moduleId: string, grant: GrantedDiscount): void {
  grantedDiscounts.set(moduleId, grant);
}

export async function getGrantedDiscounts(db: Database, extensions: Record<string, unknown> | undefined, lines: Parameters<GrantedDiscount>[2]): Promise<number[]> {
  const granted = lines.map(() => 0);
  for (const [moduleId, data] of Object.entries(extensions ?? {})) {
    (await grantedDiscounts.get(moduleId)?.(db, data, lines))?.forEach((amount, i) => (granted[i]! += amount));
  }
  return granted;
}

// Argent encaissé AVANT la vente (acompte) : la vente ne l'encaisse pas une seconde fois. `collect` est appelé DANS la
// transaction de la vente avec les données de l'extension du même module ; il relit et vérifie ce qui a été encaissé
// (l'écran ne donne jamais le montant). `paidFor` sert à réimprimer le ticket d'une vente déjà enregistrée.
/** Ce que le payeur d'avance peut lire de la vente en cours (totaux de ligne TTC, remise sur la facture). */
export interface PrepaymentSale {
  lines: { variantId: number; total: number }[];
  discount: number;
}

export interface SalePrepayment {
  collect: (db: Database, data: unknown, sale: PrepaymentSale) => Promise<number>;
  paidFor: (db: Database, saleId: number) => Promise<number>;
}

const prepayments = new Map<string, SalePrepayment>();

export function registerSalePrepayment(moduleId: string, prepayment: SalePrepayment): void {
  prepayments.set(moduleId, prepayment);
}

export async function getSalePrepayment(db: Database, extensions: Record<string, unknown> | undefined, sale: PrepaymentSale): Promise<number> {
  let amount = 0;
  for (const [moduleId, data] of Object.entries(extensions ?? {})) {
    amount += (await prepayments.get(moduleId)?.collect(db, data, sale)) ?? 0;
  }
  return amount;
}

export async function getPrepaidAmountForSale(db: Database, saleId: number): Promise<number> {
  let amount = 0;
  for (const prepayment of prepayments.values()) amount += await prepayment.paidFor(db, saleId);
  return amount;
}

// Délai de retour propre à une activité (habillement) : au-delà, le remboursement exige l'accord d'un responsable,
// quel que soit son montant.
export interface LateRefund {
  days: number;
  delay: number;
}

export type RefundDeadline = (db: Database, sale: { createdAt: string }) => Promise<LateRefund | null>;

const refundDeadlines = new Map<string, RefundDeadline>();

export function registerRefundDeadline(moduleId: string, deadline: RefundDeadline): void {
  refundDeadlines.set(moduleId, deadline);
}

export async function getLateRefund(db: Database, sale: { createdAt: string }): Promise<LateRefund | null> {
  for (const deadline of refundDeadlines.values()) {
    const late = await deadline(db, sale);
    if (late) return late;
  }
  return null;
}

// Tiers qui a porté une partie de la vente (assurance) : au remboursement, sa part lui revient au lieu d'être rendue au
// client. Appelé dans la transaction du remboursement ; le module enregistre ce qu'il retire et renvoie ce montant.
export interface RefundPayerContext {
  db: Database;
  saleId: number;
  /** null = aperçu avant remboursement : le module calcule sa part sans rien enregistrer. */
  refundId: number | null;
  total: number;
  saleTotal: number;
  everythingReturned: boolean;
  /** Complément fourni par l'écran pour ce module (`extensions[id]`), comme pour une extension de remboursement. */
  data?: unknown;
}

const refundPayers = new Map<string, (ctx: RefundPayerContext) => Promise<number>>();

export function registerRefundPayer(
  moduleId: string,
  payer: (ctx: RefundPayerContext) => Promise<number>,
  options: { masterOnlySector?: string } = {},
): void {
  // Un appareil relié ne connaît pas la part du tiers : il rendrait trop d'argent au client. Remboursement chez le Maître.
  if (options.masterOnlySector) masterOnlyRefundSectors.add(options.masterOnlySector);
  refundPayers.set(moduleId, payer);
}

export async function getRefundThirdPartyShare(ctx: RefundPayerContext, extensions?: Record<string, unknown>): Promise<number> {
  let amount = 0;
  for (const [moduleId, payer] of refundPayers) amount += await payer({ ...ctx, data: extensions?.[moduleId] });
  return amount;
}

// Vente de lots périmés : la dérogation d'un responsable est permise par défaut. Un module peut l'interdire pour son
// activité (pharmacie) : `createSale` refuse alors, sans proposer de code.
const expiredSaleBans = new Map<string, (db: Database) => Promise<boolean>>();

export function registerExpiredSaleBan(moduleId: string, ban: (db: Database) => Promise<boolean>): void {
  expiredSaleBans.set(moduleId, ban);
}

export async function isExpiredSaleForbidden(db: Database): Promise<boolean> {
  for (const ban of expiredSaleBans.values()) {
    if (await ban(db)) return true;
  }
  return false;
}

// Variantes qu'un module soumet à une règle : date de péremption obligatoire à l'entrée en stock, ou « Remettre en
// stock » décoché par défaut au remboursement.
type VariantRule = (db: Database, variantIds: number[]) => Promise<number[]>;

const expiryRules = new Map<string, VariantRule>();
const restockOffRules = new Map<string, VariantRule>();

async function collectVariants(rules: Map<string, VariantRule>, db: Database, variantIds: number[]): Promise<Set<number>> {
  const found = new Set<number>();
  if (variantIds.length === 0) return found;
  for (const rule of rules.values()) {
    for (const id of await rule(db, variantIds)) found.add(id);
  }
  return found;
}

export function registerExpiryRequirement(moduleId: string, rule: VariantRule): void {
  expiryRules.set(moduleId, rule);
}

export const getModuleExpiryRequiredVariants = (db: Database, variantIds: number[]) => collectVariants(expiryRules, db, variantIds);

export function registerRestockOffByDefault(moduleId: string, rule: VariantRule): void {
  restockOffRules.set(moduleId, rule);
}

export const getRestockOffByDefaultVariants = (db: Database, variantIds: number[]) => collectVariants(restockOffRules, db, variantIds);

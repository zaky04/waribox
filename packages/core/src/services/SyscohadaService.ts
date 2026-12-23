import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { and, eq, gte, inArray, isNull, lte, notInArray, or } from "drizzle-orm";
import { requirePermission, type PermissionSet } from "../domain/permissions";
import { listExpenses } from "./ExpensesService";
import { getMiscEntries, getThirdPartyShares, getTreasuryEntries } from "./journalExtensions";
import { getAccruedCharges, getSettlingExpenses } from "./accruedChargeExtensions";
import { getStockLosses } from "./LossesService";
import type { DateRange } from "./ReportsService";
import { getSettings } from "./SettingsService";
import { localDayEndUtc, localDayStartUtc, utcToLocalDay } from "../domain/localDay";
import { byId, inChunks } from "../domain/periodReads";

// Export comptable au référentiel SYSCOHADA révisé (OHADA, zone UEMOA/CFA) —
// reclasse les mêmes données déjà utilisées par AccountingService (revenu,
// coût, charges, trésorerie) selon un plan de comptes et une logique
// débit/crédit, pour produire des journaux exploitables par un cabinet
// comptable local. Optionnel (business_settings.enableSyscohada) et non
// validé pour ce commerce précis tant qu'un comptable n'a pas revu le
// paramétrage (voir l'avertissement affiché dans AccountingPage).
//
// Les NUMÉROS de compte sont entièrement configurables (Paramètres → Export
// comptable SYSCOHADA) car le référentiel OHADA est révisé de temps à
// autre — seul le RÔLE comptable de chaque compte est fixe (ex: "le compte
// Clients", quel que soit son numéro actuel), d'où les libellés ci-dessous
// qui restent constants même quand le numéro change.
type AccountRole =
  | "clients"
  | "fournisseurs"
  | "tvaVentes"
  | "tvaServices"
  | "tvaAchats"
  | "banque"
  | "caisse"
  | "mobileMoney"
  | "achats"
  | "ventes"
  | "services"
  | "pertes"
  | "variationStocks"
  | "tvaDue"
  | "assureurs"
  | "pertesCreances";

export interface SyscohadaAccount {
  code: string;
  label: string;
}

export type SyscohadaAccountSettings = Record<AccountRole, SyscohadaAccount> & {
  defaultExpenseAccount: SyscohadaAccount;
};

async function loadAccountSettings(db: Database): Promise<SyscohadaAccountSettings> {
  const s = await getSettings(db);
  const account = (role: AccountRole, code: string): SyscohadaAccount => ({
    code,
    label: t(`syscohadaRoleLabels.${role}`),
  });
  return {
    clients: account("clients", s.syscohadaAccountClients),
    fournisseurs: account("fournisseurs", s.syscohadaAccountFournisseurs),
    tvaVentes: account("tvaVentes", s.syscohadaAccountTvaVentes),
    tvaServices: account("tvaServices", s.syscohadaAccountTvaServices),
    tvaAchats: account("tvaAchats", s.syscohadaAccountTvaAchats),
    banque: account("banque", s.syscohadaAccountBanque),
    caisse: account("caisse", s.syscohadaAccountCaisse),
    mobileMoney: account("mobileMoney", s.syscohadaAccountMobileMoney),
    achats: account("achats", s.syscohadaAccountAchats),
    ventes: account("ventes", s.syscohadaAccountVentes),
    services: account("services", s.syscohadaAccountServices),
    pertes: account("pertes", s.syscohadaAccountPertes),
    variationStocks: account("variationStocks", s.syscohadaAccountVariationStocks),
    tvaDue: account("tvaDue", s.syscohadaAccountTvaDue),
    assureurs: account("assureurs", s.syscohadaAccountAssureurs),
    pertesCreances: account("pertesCreances", s.syscohadaAccountPertesCreances),
    defaultExpenseAccount: { code: s.syscohadaDefaultExpenseAccountCode, label: s.syscohadaDefaultExpenseAccountLabel },
  };
}

export async function getSyscohadaAccountSettings(db: Database): Promise<SyscohadaAccountSettings> {
  return loadAccountSettings(db);
}

export interface UpdateSyscohadaAccountsInput {
  syscohadaAccountClients?: string;
  syscohadaAccountFournisseurs?: string;
  syscohadaAccountTvaVentes?: string;
  syscohadaAccountTvaServices?: string;
  syscohadaAccountTvaAchats?: string;
  syscohadaAccountBanque?: string;
  syscohadaAccountCaisse?: string;
  syscohadaAccountMobileMoney?: string;
  syscohadaAccountAchats?: string;
  syscohadaAccountVentes?: string;
  syscohadaAccountServices?: string;
  syscohadaAccountPertes?: string;
  syscohadaAccountVariationStocks?: string;
  syscohadaAccountTvaDue?: string;
  syscohadaAccountAssureurs?: string;
  syscohadaAccountPertesCreances?: string;
  syscohadaDefaultExpenseAccountCode?: string;
  syscohadaDefaultExpenseAccountLabel?: string;
}

// Enregistre les numéros de compte — passe par updateSettings (même table
// singleton business_settings) plutôt que par un service dédié, pour
// bénéficier de la même garde de permission sans la dupliquer.
export async function updateSyscohadaAccounts(
  db: Database,
  input: UpdateSyscohadaAccountsInput,
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "manage_settings");
  await getSettings(db);
  return db
    .update(schema.businessSettings)
    .set(input)
    .where(eq(schema.businessSettings.id, 1))
    .returning()
    .get();
}

export type SyscohadaExpenseAccountMapping = typeof schema.syscohadaExpenseAccounts.$inferSelect;

export async function listExpenseAccountMappings(db: Database): Promise<SyscohadaExpenseAccountMapping[]> {
  return db.select().from(schema.syscohadaExpenseAccounts).orderBy(schema.syscohadaExpenseAccounts.category);
}

// Insère ou met à jour la correspondance d'une catégorie de dépense (texte
// libre, voir expenses.ts) vers un compte de charge — une catégorie n'a
// jamais qu'un seul compte à la fois (category UNIQUE en base).
export async function upsertExpenseAccountMapping(
  db: Database,
  input: { category: string; accountCode: string; accountLabel: string },
  actingPermissions: PermissionSet,
) {
  requirePermission(actingPermissions, "manage_settings");
  const existing = await db
    .select()
    .from(schema.syscohadaExpenseAccounts)
    .where(eq(schema.syscohadaExpenseAccounts.category, input.category))
    .get();

  if (existing) {
    return db
      .update(schema.syscohadaExpenseAccounts)
      .set({ accountCode: input.accountCode, accountLabel: input.accountLabel })
      .where(eq(schema.syscohadaExpenseAccounts.id, existing.id))
      .returning()
      .get();
  }
  return db.insert(schema.syscohadaExpenseAccounts).values(input).returning().get();
}

export async function deleteExpenseAccountMapping(db: Database, id: number, actingPermissions: PermissionSet) {
  requirePermission(actingPermissions, "manage_settings");
  await db.delete(schema.syscohadaExpenseAccounts).where(eq(schema.syscohadaExpenseAccounts.id, id));
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function normalizeRange(range: DateRange): DateRange {
  const from = range.from.length === 10 ? localDayStartUtc(range.from) : range.from;
  const to = range.to.length === 10 ? localDayEndUtc(range.to) : range.to;
  return { from, to };
}

// Règlements des seules pièces de la période, quelle que soit leur date (un règlement peut tomber après la période),
// groupés par pièce, dans l'ordre de saisie.
async function paymentsOf(db: Database, referenceType: string, referenceIds: number[]) {
  const rows = byId(
    await inChunks(referenceIds, (ids) =>
      db
        .select()
        .from(schema.payments)
        .where(and(eq(schema.payments.referenceType, referenceType), inArray(schema.payments.referenceId, ids))),
    ),
  );
  const byReference = new Map<number, typeof rows>();
  for (const p of rows) {
    const arr = byReference.get(p.referenceId) ?? [];
    arr.push(p);
    byReference.set(p.referenceId, arr);
  }
  return byReference;
}

async function customersByIds(db: Database, customerIds: (number | null | undefined)[]) {
  const wanted = [...new Set(customerIds.filter((id): id is number => id != null))];
  const rows = await inChunks(wanted, (ids) => db.select().from(schema.customers).where(inArray(schema.customers.id, ids)));
  return new Map(rows.map((c) => [c.id, c] as const));
}

export interface SyscohadaJournalLine {
  date: string; // "YYYY-MM-DD"
  piece: string; // référence : n° de vente/achat/dépense...
  compte: string;
  intitule: string;
  libelle: string;
  debit: number;
  credit: number;
}

function line(date: string, piece: string, account: SyscohadaAccount, libelle: string, debit: number, credit: number): SyscohadaJournalLine {
  return {
    date,
    piece,
    compte: account.code,
    intitule: account.label,
    libelle,
    debit: round2(debit),
    credit: round2(credit),
  };
}

function sortLines(lines: SyscohadaJournalLine[]): SyscohadaJournalLine[] {
  return lines.sort((a, b) => a.date.localeCompare(b.date) || a.piece.localeCompare(b.piece));
}

// Les méthodes de paiement de l'appli ne distinguent pas nativement les
// comptes de trésorerie SYSCOHADA : carte et virement passent tous deux par
// une banque, le Mobile Money est isolé sur son propre compte configurable,
// et tout le reste (espèces, méthode inconnue/"other") retombe sur la caisse.
function treasuryAccount(accounts: SyscohadaAccountSettings, method: string | null | undefined): SyscohadaAccount {
  switch (method) {
    case "card":
    case "bank_transfer":
      return accounts.banque;
    case "mobile_money":
      return accounts.mobileMoney;
    default:
      return accounts.caisse;
  }
}

// Journal des ventes : une pièce par vente (compte "ventes") et par ticket de
// service (compte "services"), plus les avoirs (remboursements). Le
// règlement de chaque vente est ventilé pièce par pièce à partir des lignes
// `payments` réellement enregistrées ; la part non couverte par un paiement
// (vente à crédit ou partiellement réglée) est logée sur le compte Clients —
// de sorte que, pièce par pièce, le total débit égale toujours le total
// crédit.
export async function getJournalVentes(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<SyscohadaJournalLine[]> {
  const accounts = await loadAccountSettings(db);
  const normalized = normalizeRange(range);
  // Seules les pièces de la période sont lues (index sur la date), puis ce qu'elles référencent.
  const saleConditions = [
    gte(schema.sales.createdAt, normalized.from),
    lte(schema.sales.createdAt, normalized.to),
    notInArray(schema.sales.status, ["cancelled", "draft"]),
  ];
  if (storeId) saleConditions.push(eq(schema.sales.storeId, storeId));
  // Ticket annulé : ni produit ni encaissement.
  const orderConditions = [
    gte(schema.serviceOrders.createdAt, normalized.from),
    lte(schema.serviceOrders.createdAt, normalized.to),
    isNull(schema.serviceOrders.cancelledAt),
  ];
  if (storeId) orderConditions.push(eq(schema.serviceOrders.storeId, storeId));
  const [sales, serviceOrders, refunds] = await Promise.all([
    db.select().from(schema.sales).where(and(...saleConditions)).then(byId),
    db.select().from(schema.serviceOrders).where(and(...orderConditions)).then(byId),
    db
      .select()
      .from(schema.refunds)
      .where(and(gte(schema.refunds.createdAt, normalized.from), lte(schema.refunds.createdAt, normalized.to)))
      .then(byId),
  ]);

  // La vente remboursée peut être antérieure à la période.
  const refundedSales = await inChunks([...new Set(refunds.map((r) => r.saleId))], (ids) =>
    db.select().from(schema.sales).where(inArray(schema.sales.id, ids)),
  );
  const thirdParties = await getThirdPartyShares(db, sales.map((s) => s.id), refunds.map((r) => r.id));
  const [salePaymentsById, orderPaymentsById, customersById, refundPaymentsById] = await Promise.all([
    paymentsOf(db, "sale", sales.map((s) => s.id)),
    paymentsOf(db, "service_order", serviceOrders.map((so) => so.id)),
    customersByIds(db, [...sales.map((s) => s.customerId), ...serviceOrders.map((so) => so.customerId)]),
    paymentsOf(db, "refund", refunds.map((r) => r.id)),
  ]);

  const customerLabel = (customerId: number | null) =>
    customerId
      ? (customersById.get(customerId)?.fullName ?? t("syscohadaLabels.customerFallback"))
      : t("syscohadaLabels.walkInCustomer");

  const lines: SyscohadaJournalLine[] = [];

  for (const sale of sales) {
    const date = utcToLocalDay(sale.createdAt);
    const libelle = t("syscohadaLabels.sale", { number: sale.number, customer: customerLabel(sale.customerId) });
    // Prix TTC : la TVA est contenue dans le total. Le hors taxe est le total moins la TVA (jamais « sous-total − remise »,
    // qui créditait la TVA deux fois et oubliait les remises de ligne : écritures déséquilibrées).
    const tax = Math.min(round2(sale.taxTotal), sale.total);
    const ht = round2(sale.total - tax);

    const salePayments = salePaymentsById.get(sale.id) ?? [];
    const paidTotal = salePayments.reduce((sum, p) => sum + p.amount, 0);
    for (const p of salePayments) {
      lines.push(line(utcToLocalDay(p.createdAt), sale.number, treasuryAccount(accounts, p.method), libelle, p.amount, 0));
    }
    let creditPortion = round2(sale.total - paidTotal);
    for (const third of thirdParties) {
      const share = third.sales.get(sale.id) ?? 0;
      if (share <= 0) continue;
      lines.push(line(date, sale.number, third.account, libelle, share, 0));
      creditPortion = round2(creditPortion - share);
    }
    if (creditPortion > 0.01) lines.push(line(date, sale.number, accounts.clients, libelle, creditPortion, 0));

    if (ht > 0) lines.push(line(date, sale.number, accounts.ventes, libelle, 0, ht));
    if (tax > 0) lines.push(line(date, sale.number, accounts.tvaVentes, libelle, 0, tax));
  }

  for (const so of serviceOrders) {
    const date = utcToLocalDay(so.createdAt);
    const libelle = t("syscohadaLabels.serviceTicket", {
      number: so.number,
      customer: customerLabel(so.customerId),
    });
    const tax = Math.min(round2(so.taxTotal), so.total);
    const ht = round2(so.total - tax);

    const soPayments = orderPaymentsById.get(so.id) ?? [];
    const paidTotal = soPayments.reduce((sum, p) => sum + p.amount, 0);
    for (const p of soPayments) {
      lines.push(line(utcToLocalDay(p.createdAt), so.number, treasuryAccount(accounts, p.method), libelle, p.amount, 0));
    }
    const creditPortion = round2(so.total - paidTotal);
    if (creditPortion > 0.01) lines.push(line(date, so.number, accounts.clients, libelle, creditPortion, 0));

    if (ht > 0) lines.push(line(date, so.number, accounts.services, libelle, 0, ht));
    if (tax > 0) lines.push(line(date, so.number, accounts.tvaServices, libelle, 0, tax));
  }

  const salesById = new Map(refundedSales.map((s) => [s.id, s] as const));
  for (const refund of refunds) {
    const sale = salesById.get(refund.saleId);
    if (storeId && sale && sale.storeId !== storeId) continue;

    const date = utcToLocalDay(refund.createdAt);
    const piece = `AV-${sale?.number ?? refund.saleId}`;
    const libelle = t("syscohadaLabels.saleRefund", { number: sale?.number ?? refund.saleId });

    const tax = Math.min(round2(refund.taxTotal), refund.total);
    const ht = round2(refund.total - tax);
    if (ht > 0) lines.push(line(date, piece, accounts.ventes, libelle, ht, 0));
    if (tax > 0) lines.push(line(date, piece, accounts.tvaVentes, libelle, tax, 0));
    let returned = refund.total;
    for (const third of thirdParties) {
      const share = third.refunds.get(refund.id) ?? 0;
      if (share <= 0) continue;
      lines.push(line(date, piece, third.account, libelle, 0, share));
      returned = round2(returned - share);
    }
    // Seul l'argent réellement rendu sort de la trésorerie ; sur une vente à crédit, le reste annule la créance du client.
    for (const p of refundPaymentsById.get(refund.id) ?? []) {
      lines.push(line(date, piece, treasuryAccount(accounts, p.method), libelle, 0, p.amount));
      returned = round2(returned - p.amount);
    }
    if (returned > 0.005) lines.push(line(date, piece, accounts.clients, libelle, 0, returned));
  }

  return sortLines(lines);
}

// Journal des achats — seuls les achats réceptionnés (status "received")
// constatent une charge réelle ; une commande non encore livrée n'est pas
// encore une dette ni un stock. Aucune TVA déductible n'est calculée : le
// schéma actuel n'enregistre pas de taux de TVA sur les achats (contrairement
// aux ventes) — chaque montant est donc porté sur le compte "achats" pour son
// total intégral, à corriger manuellement si le fournisseur facture de la
// TVA récupérable.
export async function getJournalAchats(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<SyscohadaJournalLine[]> {
  const accounts = await loadAccountSettings(db);
  const normalized = normalizeRange(range);
  const purchaseConditions = [
    gte(schema.purchases.createdAt, normalized.from),
    lte(schema.purchases.createdAt, normalized.to),
    eq(schema.purchases.status, "received"),
  ];
  if (storeId) purchaseConditions.push(eq(schema.purchases.storeId, storeId));
  const [purchases, suppliers] = await Promise.all([
    db.select().from(schema.purchases).where(and(...purchaseConditions)).then(byId),
    db.select().from(schema.suppliers),
  ]);
  const purchaseIds = purchases.map((p) => p.id);
  const [paymentsByPurchase, debts] = await Promise.all([
    paymentsOf(db, "purchase", purchaseIds),
    inChunks(purchaseIds, (ids) => db.select().from(schema.supplierDebts).where(inArray(schema.supplierDebts.purchaseId, ids))).then(byId),
  ]);

  const suppliersById = new Map(suppliers.map((s) => [s.id, s] as const));
  const debtByPurchase = new Map(
    debts.filter((d) => d.purchaseId != null).map((d) => [d.purchaseId as number, d] as const),
  );

  const lines: SyscohadaJournalLine[] = [];

  for (const purchase of purchases) {
    const date = utcToLocalDay(purchase.createdAt);
    const supplierLabel = suppliersById.get(purchase.supplierId)?.name ?? t("syscohadaLabels.supplierFallback");
    const libelle = t("syscohadaLabels.purchase", { number: purchase.number, supplier: supplierLabel });

    lines.push(line(date, purchase.number, accounts.achats, libelle, purchase.total, 0));

    const purchasePayments = paymentsByPurchase.get(purchase.id) ?? [];
    const paidTotal = purchasePayments.reduce((sum, p) => sum + p.amount, 0);
    for (const p of purchasePayments) {
      lines.push(
        line(utcToLocalDay(p.createdAt), purchase.number, treasuryAccount(accounts, p.method), libelle, 0, p.amount),
      );
    }
    const debt = debtByPurchase.get(purchase.id);
    const creditPortion = debt ? debt.originalAmount : round2(Math.max(0, purchase.total - paidTotal));
    if (creditPortion > 0.01) lines.push(line(date, purchase.number, accounts.fournisseurs, libelle, 0, creditPortion));
  }

  return sortLines(lines);
}

// Journal de trésorerie — mouvements d'argent qui ne sont pas déjà
// représentés dans le journal des ventes/achats : dépenses, règlements
// différés de créances clients et de dettes fournisseurs, versements de TVA à l'État
// (et leur contrepassation en cas d'annulation), sur le compte de
// trésorerie de leur mode de paiement. Les règlements de dettes antérieurs à
// l'enregistrement du mode (NULL) restent sur la caisse, à ajuster si l'argent a
// en réalité transité par une banque.
export async function getJournalTresorerie(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<SyscohadaJournalLine[]> {
  const accounts = await loadAccountSettings(db);
  const normalized = normalizeRange(range);
  const from10 = range.from.slice(0, 10);
  const to10 = range.to.slice(0, 10);
  const vatConditions = [
    or(
      and(gte(schema.vatPayments.paymentDate, from10), lte(schema.vatPayments.paymentDate, to10)),
      and(gte(schema.vatPayments.cancelledAt, normalized.from), lte(schema.vatPayments.cancelledAt, normalized.to)),
    )!,
  ];
  if (storeId) vatConditions.push(eq(schema.vatPayments.storeId, storeId));
  const [expenseRows, expenseMappings, creditRepayments, debtPayments, suppliers, vatRows] = await Promise.all([
    listExpenses(db, { from: range.from.slice(0, 10), to: range.to.slice(0, 10), storeId }),
    db.select().from(schema.syscohadaExpenseAccounts),
    db
      .select()
      .from(schema.creditRepayments)
      .where(and(gte(schema.creditRepayments.paidAt, normalized.from), lte(schema.creditRepayments.paidAt, normalized.to)))
      .then(byId),
    db
      .select()
      .from(schema.supplierDebtPayments)
      .where(and(gte(schema.supplierDebtPayments.paidAt, normalized.from), lte(schema.supplierDebtPayments.paidAt, normalized.to)))
      .then(byId),
    db.select().from(schema.suppliers),
    db.select().from(schema.vatPayments).where(and(...vatConditions)).then(byId),
  ]);
  // Créances et dettes réglées dans la période (leur boutique et leur tiers), quelle que soit leur ancienneté.
  const [credits, debts] = await Promise.all([
    inChunks([...new Set(creditRepayments.map((r) => r.creditId))], (ids) =>
      db.select().from(schema.customerCredits).where(inArray(schema.customerCredits.id, ids)),
    ),
    inChunks([...new Set(debtPayments.map((d) => d.debtId))], (ids) =>
      db.select().from(schema.supplierDebts).where(inArray(schema.supplierDebts.id, ids)),
    ),
  ]);

  const expenseAccountByCategory = new Map(expenseMappings.map((m) => [m.category, m] as const));
  const creditsById = new Map(credits.map((c) => [c.id, c] as const));
  const debtsById = new Map(debts.map((d) => [d.id, d] as const));
  const customersById = await customersByIds(db, credits.map((c) => c.customerId));
  const suppliersById = new Map(suppliers.map((s) => [s.id, s] as const));

  const lines: SyscohadaJournalLine[] = [];
  // Une dépense qui règle une charge déjà comptée (commission) solde sa dette au lieu de passer en charge.
  const settlements = await getSettlingExpenses(db);

  for (const e of expenseRows) {
    const piece = `DEP-${e.id}`;
    const libelle = e.note ? `${e.category} — ${e.note}` : e.category;
    const mapping = expenseAccountByCategory.get(e.category);
    const account: SyscohadaAccount =
      settlements.get(e.id) ?? (mapping ? { code: mapping.accountCode, label: mapping.accountLabel } : accounts.defaultExpenseAccount);
    // Une contre-passation (montant négatif) inverse les deux comptes : un journal n'a pas de montants négatifs.
    const reversal = e.amount < 0;
    const amount = Math.abs(e.amount);
    const treasury = treasuryAccount(accounts, e.paymentMethod);
    lines.push(line(e.expenseDate, piece, reversal ? treasury : account, libelle, amount, 0));
    lines.push(line(e.expenseDate, piece, reversal ? account : treasury, libelle, 0, amount));
  }

  for (const r of creditRepayments) {
    const credit = creditsById.get(r.creditId);
    if (storeId && credit?.storeId !== storeId) continue;

    const date = utcToLocalDay(r.paidAt);
    const piece = `REG-C${r.creditId}`;
    const label = credit?.customerId
      ? (customersById.get(credit.customerId)?.fullName ?? t("syscohadaLabels.customerFallback"))
      : t("syscohadaLabels.customerFallback");
    const libelle = t("syscohadaLabels.creditRepayment", { label });
    lines.push(line(date, piece, treasuryAccount(accounts, r.method), libelle, r.amount, 0));
    lines.push(line(date, piece, accounts.clients, libelle, 0, r.amount));
  }

  for (const d of debtPayments) {
    const debt = debtsById.get(d.debtId);
    if (storeId && debt?.storeId !== storeId) continue;

    const date = utcToLocalDay(d.paidAt);
    const piece = `REG-F${d.debtId}`;
    const label = debt?.supplierId
      ? (suppliersById.get(debt.supplierId)?.name ?? t("syscohadaLabels.supplierFallback"))
      : t("syscohadaLabels.supplierFallback");
    const libelle = t("syscohadaLabels.debtRepayment", { label });
    lines.push(line(date, piece, accounts.fournisseurs, libelle, d.amount, 0));
    lines.push(line(date, piece, treasuryAccount(accounts, d.method), libelle, 0, d.amount));
  }

  // Versements de TVA : jamais une charge, la dette envers l'État diminue. La liquidation (443x → compte « TVA
  // due ») est laissée au comptable. Annuler ne supprime rien : l'écriture inverse est datée du jour d'annulation.
  for (const v of vatRows) {
    const piece = `TVA-${v.id}`;
    const values = { from: v.periodFrom, to: v.periodTo };
    const treasury = treasuryAccount(accounts, v.method);
    if (v.paymentDate >= from10 && v.paymentDate <= to10) {
      const libelle = t("syscohadaLabels.vatPayment", values);
      lines.push(line(v.paymentDate, piece, accounts.tvaDue, libelle, v.amount, 0));
      lines.push(line(v.paymentDate, piece, treasury, libelle, 0, v.amount));
    }
    if (v.cancelledAt && v.cancelledAt >= normalized.from && v.cancelledAt <= normalized.to) {
      const date = utcToLocalDay(v.cancelledAt);
      const libelle = t("syscohadaLabels.vatPaymentCancel", values);
      lines.push(line(date, piece, treasury, libelle, v.amount, 0));
      lines.push(line(date, piece, accounts.tvaDue, libelle, 0, v.amount));
    }
  }

  // Argent d'un module qui n'est ni une vente ni une charge (acompte de commande) : contrepartie au compte Clients, que
  // la vente finale débitera de la part déjà encaissée.
  for (const e of await getTreasuryEntries({ db, utcFrom: normalized.from, utcTo: normalized.to, storeId })) {
    const date = utcToLocalDay(e.at);
    const treasury = treasuryAccount(accounts, e.method);
    const other = typeof e.counterpart === "object" ? e.counterpart : accounts[e.counterpart ?? "clients"];
    const [debit, credit] = e.amount > 0 ? [treasury, other] : [other, treasury];
    lines.push(line(date, e.piece, debit, e.label, Math.abs(e.amount), 0));
    lines.push(line(date, e.piece, credit, e.label, 0, Math.abs(e.amount)));
  }

  return sortLines(lines);
}

// Journal des opérations diverses : les pertes de stock, sans mouvement d'argent. Les achats sont passés en charge à
// la réception (compte 601) et le stock n'est pas tenu en comptabilité : la marchandise perdue est donc DÉJÀ dans les
// charges. L'écriture la reclasse seulement (débit « pertes », crédit « variation de stocks ») — elle isole la perte
// sans la compter deux fois. Un surplus d'inventaire ou une perte refusée s'écrit à l'envers.
export async function getJournalOperationsDiverses(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<SyscohadaJournalLine[]> {
  const accounts = await loadAccountSettings(db);
  const losses = await getStockLosses(db, range, storeId);
  const variantIds = [...new Set(losses.entries.map((e) => e.variantId))];
  const names = await inChunks(variantIds, (ids) =>
    db
      .select({ id: schema.productVariants.id, name: schema.products.name })
      .from(schema.productVariants)
      .innerJoin(schema.products, eq(schema.products.id, schema.productVariants.productId))
      .where(inArray(schema.productVariants.id, ids)),
  );
  const nameOf = new Map(names.map((n) => [n.id, n.name] as const));

  // Une pièce par perte, une seule par inventaire.
  const pieces = new Map<string, { date: string; libelle: string; amount: number }>();
  for (const e of losses.entries) {
    const piece = e.countId != null ? `INV-${e.countId}` : `PRT-${e.movementId}`;
    const existing = pieces.get(piece);
    if (existing) {
      existing.amount += e.cost;
      continue;
    }
    const reason = t(`journals.lossReasons.${e.reason}`, { defaultValue: e.reason });
    const libelle =
      e.countId != null
        ? t("syscohadaLabels.inventoryGap", { id: e.countId })
        : t("syscohadaLabels.stockLoss", { reason, product: nameOf.get(e.variantId) ?? "" });
    pieces.set(piece, { date: utcToLocalDay(e.createdAt), libelle, amount: e.cost });
  }

  const lines: SyscohadaJournalLine[] = [];
  for (const [piece, { date, libelle, amount }] of pieces) {
    const value = round2(Math.abs(amount));
    if (value <= 0) continue;
    const [debit, credit] = amount > 0 ? [accounts.pertes, accounts.variationStocks] : [accounts.variationStocks, accounts.pertes];
    lines.push(line(date, piece, debit, libelle, value, 0));
    lines.push(line(date, piece, credit, libelle, 0, value));
  }

  // Charges gagnées mais pas forcément payées (commissions) : charge / dette envers le personnel.
  const normalized = normalizeRange(range);
  const accrued = await getAccruedCharges({ db, utcFrom: normalized.from, utcTo: normalized.to, storeId });
  const mappings = accrued.length > 0 ? await db.select().from(schema.syscohadaExpenseAccounts) : [];
  for (const c of accrued) {
    const value = round2(Math.abs(c.amount));
    if (value <= 0) continue;
    const mapping = mappings.find((m) => m.category === c.category);
    const charge = c.chargeAccount ?? (mapping ? { code: mapping.accountCode, label: mapping.accountLabel } : accounts.defaultExpenseAccount);
    const [debit, credit] = c.amount > 0 ? [charge, c.account] : [c.account, charge];
    lines.push(line(utcToLocalDay(c.at), c.piece, debit, c.label, value, 0));
    lines.push(line(utcToLocalDay(c.at), c.piece, credit, c.label, 0, value));
  }
  for (const m of await getMiscEntries({ db, utcFrom: normalized.from, utcTo: normalized.to, storeId })) {
    const value = round2(m.amount);
    if (value <= 0) continue;
    const account = (a: typeof m.debit) => (a === "mobileMoney" ? accounts.mobileMoney : a);
    lines.push(line(utcToLocalDay(m.at), m.piece, account(m.debit), m.label, value, 0));
    lines.push(line(utcToLocalDay(m.at), m.piece, account(m.credit), m.label, 0, value));
  }
  return sortLines(lines);
}

export interface SyscohadaBalanceRow {
  compte: string;
  intitule: string;
  debit: number;
  credit: number;
  solde: number; // débit - crédit (positif = solde débiteur)
}

// Balance générale : agrégation par compte des quatre journaux ci-dessus — le
// document de base qu'un cabinet comptable utilise pour reconstituer le bilan
// et le compte de résultat SYSCOHADA (classes 1-5 → bilan, classes 6-7 →
// compte de résultat), ou pour l'importer directement dans un logiciel
// comptable (Sage, Ciel...).
export async function getBalanceGenerale(
  db: Database,
  range: DateRange,
  storeId?: number,
): Promise<SyscohadaBalanceRow[]> {
  const [ventes, achats, tresorerie, diverses] = await Promise.all([
    getJournalVentes(db, range, storeId),
    getJournalAchats(db, range, storeId),
    getJournalTresorerie(db, range, storeId),
    getJournalOperationsDiverses(db, range, storeId),
  ]);

  const byAccount = new Map<string, { intitule: string; debit: number; credit: number }>();
  for (const l of [...ventes, ...achats, ...tresorerie, ...diverses]) {
    const existing = byAccount.get(l.compte) ?? { intitule: l.intitule, debit: 0, credit: 0 };
    existing.debit += l.debit;
    existing.credit += l.credit;
    byAccount.set(l.compte, existing);
  }

  return Array.from(byAccount.entries())
    .map(([compte, v]) => ({
      compte,
      intitule: v.intitule,
      debit: round2(v.debit),
      credit: round2(v.credit),
      solde: round2(v.debit - v.credit),
    }))
    .sort((a, b) => a.compte.localeCompare(b.compte));
}

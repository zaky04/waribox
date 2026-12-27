import { t } from "@gestion-boutique/i18n";
import { PermissionError, type Permission, type PermissionSet } from "../domain/permissions";

// Plafonds personnels (seuil au-delà duquel une action demande l'accord d'un responsable ; pour `limitApprove` : montant
// maximal qu'on peut approuver, vide = illimité). Qui gère les utilisateurs ne doit pas pouvoir relever ses propres
// plafonds, ni en donner à un autre de plus larges que les siens : ce serait se passer d'approbation par la bande.

export const LIMIT_KINDS = {
  limitRefund: { permission: "approve_refunds", global: "approvalRefundThreshold" },
  limitStock: { permission: "approve_stock", global: "approvalStockThreshold" },
  limitCredit: { permission: "approve_credit", global: "approvalCreditThreshold" },
  limitDiscount: { permission: "approve_discounts", global: "approvalDiscountThreshold" },
  limitExpense: { permission: "approve_expenses", global: "approvalExpenseThreshold" },
  limitPoints: { permission: "approve_points", global: "approvalPointsThreshold" },
  limitTicket: { permission: "approve_tickets", global: "approvalTicketThreshold" },
} as const satisfies Record<string, { permission: Permission; global: string }>;

export type LimitKey = keyof typeof LIMIT_KINDS | "limitApprove";
export type Limits = Partial<Record<LimitKey, number | null | undefined>>;

const APPROVE_PERMISSIONS: Permission[] = [
  "approve_actions",
  "approve_refunds",
  "approve_stock",
  "approve_credit",
  "approve_discounts",
  "approve_expenses",
  "approve_points",
  "approve_tickets",
  "approve_prices",
  "approve_payments",
];

const wide = (value: number | null | undefined) => value ?? Number.POSITIVE_INFINITY;

export interface LimitChange {
  actingPermissions: PermissionSet;
  actingUserId?: number;
  /** Plafonds de la personne qui modifie. */
  actingLimits: Limits;
  /** Compte modifié (absent à la création). */
  targetUserId?: number;
  before: Limits;
  after: Limits;
  /** Seuils généraux des réglages (`approvalRefundThreshold`…). */
  globals: Record<string, number | null | undefined>;
}

export function assertCanChangeLimits(change: LimitChange): void {
  const { actingPermissions, after, before } = change;
  const keys = ([...Object.keys(LIMIT_KINDS), "limitApprove"] as LimitKey[]).filter((key) => after[key] !== undefined && (after[key] ?? null) !== (before[key] ?? null));
  if (keys.length === 0) return;
  const deny = () => {
    throw new PermissionError(t("coreErrors.auth.limitDenied"));
  };
  const fullApprover = actingPermissions.approve_actions === true;
  if (change.actingUserId !== undefined && change.actingUserId === change.targetUserId && !fullApprover) deny();

  for (const key of keys) {
    const next = after[key] ?? null;
    if (key === "limitApprove") {
      // Donner un pouvoir d'approbation exige d'en avoir un, et on ne donne jamais plus large que le sien.
      if (!APPROVE_PERMISSIONS.some((p) => actingPermissions[p] === true)) deny();
      if (wide(next) > wide(change.actingLimits.limitApprove)) deny();
      continue;
    }
    const kind = LIMIT_KINDS[key];
    // Qui peut approuver ce domaine n'est pas arrêté par son propre seuil : il en dispose librement.
    if (fullApprover || actingPermissions[kind.permission] === true) continue;
    const global = change.globals[kind.global];
    if (wide(next ?? global) > wide(change.actingLimits[key] ?? global)) deny();
  }
}

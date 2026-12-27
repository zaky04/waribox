import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq } from "drizzle-orm";
import {
  PermissionError,
  SENSITIVE_PERMISSIONS,
  applyOverrides,
  assertCanChangePermissions,
  parseOverrides,
  requirePermission,
  type PermissionOverrides,
  type PermissionSet,
} from "../domain/permissions";
import { logAction } from "../services/AuditService";
import { hashSecret, verifySecret } from "./hash";
import {
  clearFailedApprovalAttempts,
  clearFailedAttempts,
  registerFailedApprovalAttempt,
  registerFailedAttempt,
  remainingLockSeconds,
} from "./lockout";
import { assertCanChangeLimits, type Limits } from "./limitRules";
import { assertValidPin, isRemotePinHash } from "./pin";
import { getRemotePinVerifier } from "./remotePin";
import { assertMasterOnly } from "../domain/relayGuard";
import { getSettings } from "../services/SettingsService";

export interface AuthenticatedUser {
  id: number;
  fullName: string;
  username: string | null;
  email: string | null;
  roleId: number;
  roleName: string;
  permissions: PermissionSet;
  isActive: boolean;
  // Boutique à laquelle ce compte est cantonné (voir schema/users.ts) — nul
  // pour Admin/Propriétaire ou en mono-boutique.
  storeId: number | null;
  // Plafonds personnels d'approbation (null = seuil global des paramètres).
  limitRefund: number | null;
  limitStock: number | null;
  limitCredit: number | null;
  limitDiscount: number | null;
  limitExpense: number | null;
  limitPoints: number | null;
  limitTicket: number | null;
  // Montant max que cette personne peut approuver (null = illimité).
  limitApprove: number | null;
  // Caisse verrouillée sur l'écran simplifié (employé « assisté »).
  simpleCashOnly: boolean;
  // Vrai si un code PIN de déverrouillage est défini (jamais le hash).
  hasPin: boolean;
  // Vrai si un PIN d'approbation est défini (secret distinct du précédent).
  hasApprovalPin: boolean;
  // Droits particuliers (par-dessus le rôle) ; `permissions` est déjà le résultat fusionné.
  permissionOverrides: PermissionOverrides;
}

async function toAuthenticatedUser(
  db: Database,
  user: typeof schema.users.$inferSelect,
): Promise<AuthenticatedUser> {
  const role = await db.select().from(schema.roles).where(eq(schema.roles.id, user.roleId)).get();
  return {
    id: user.id,
    fullName: user.fullName,
    username: user.username,
    email: user.email,
    roleId: user.roleId,
    roleName: role?.name ?? "",
    permissions: applyOverrides(role ? (JSON.parse(role.permissions) as PermissionSet) : {}, parseOverrides(user.permissionOverrides)),
    isActive: user.isActive,
    storeId: user.storeId,
    limitRefund: user.limitRefund,
    limitStock: user.limitStock,
    limitCredit: user.limitCredit,
    limitDiscount: user.limitDiscount,
    limitExpense: user.limitExpense,
    limitPoints: user.limitPoints,
    limitTicket: user.limitTicket,
    limitApprove: user.limitApprove,
    simpleCashOnly: user.simpleCashOnly,
    hasPin: !!user.pinHash,
    hasApprovalPin: !!user.approvalPinHash,
    permissionOverrides: parseOverrides(user.permissionOverrides),
  };
}

// Anti-brute-force : voir lockout.ts (verrouillage progressif, compteur partagé
// entre mot de passe et code PIN puisqu'ils protègent le même compte).

export async function hasAnyUser(db: Database): Promise<boolean> {
  const existing = await db.select({ id: schema.users.id }).from(schema.users).limit(1).get();
  return existing !== undefined;
}

export async function createUser(
  db: Database,
  input: {
    fullName: string;
    username: string;
    email?: string;
    password: string;
    pin?: string;
    // PIN d'approbation : un secret différent du PIN de déverrouillage.
    approvalPin?: string;
    roleId: number;
    storeId?: number | null;
    limitRefund?: number | null;
    limitStock?: number | null;
    limitCredit?: number | null;
    limitDiscount?: number | null;
    limitExpense?: number | null;
    limitPoints?: number | null;
    limitTicket?: number | null;
    limitApprove?: number | null;
    simpleCashOnly?: boolean;
    permissionOverrides?: PermissionOverrides;
    createdBy?: number;
  },
  actingPermissions: PermissionSet,
): Promise<AuthenticatedUser> {
  assertMasterOnly("catalog");
  // Aucune vérification si la base ne contient encore aucun compte — c'est
  // le tout premier compte (Admin) créé par SetupAdminScreen, avant qu'une
  // session ne puisse exister.
  const firstAccount = !(await hasAnyUser(db));
  if (!firstAccount) {
    requirePermission(actingPermissions, "manage_users");
    // Accorder un rôle ou des droits "de pouvoir" exige de les détenir soi-même.
    const role = await db.select().from(schema.roles).where(eq(schema.roles.id, input.roleId)).get();
    const rolePerms = role ? (JSON.parse(role.permissions) as PermissionSet) : {};
    assertCanChangePermissions(actingPermissions, {}, applyOverrides(rolePerms, input.permissionOverrides ?? {}));
    await assertLimitsAllowed(db, actingPermissions, input.createdBy, undefined, input);
  }

  // Normalisé (espaces + casse) pour que "Admin" et "admin" désignent le même
  // compte à la connexion — évite un motif de support récurrent.
  const username = input.username.trim().toLowerCase();

  // Pas de contrainte UNIQUE fiable en base pour username (voir le schéma) —
  // vérification côté application, uniforme pour toute installation.
  const existing = await db.select().from(schema.users).where(eq(schema.users.username, username)).get();
  if (existing) {
    throw new Error(t("coreErrors.auth.usernameTaken"));
  }

  if (input.pin) assertValidPin(input.pin);
  if (input.approvalPin) {
    assertValidPin(input.approvalPin);
    if (input.approvalPin === input.pin) throw new Error(t("coreErrors.auth.pinsMustDiffer"));
  }
  const passwordHash = await hashSecret(input.password);
  const pinHash = input.pin ? await hashSecret(input.pin) : null;
  const approvalPinHash = input.approvalPin ? await hashSecret(input.approvalPin) : null;

  const created = await db
    .insert(schema.users)
    .values({
      fullName: input.fullName,
      username,
      email: input.email,
      passwordHash,
      pinHash,
      approvalPinHash,
      roleId: input.roleId,
      storeId: input.storeId,
      limitRefund: input.limitRefund,
      limitStock: input.limitStock,
      limitCredit: input.limitCredit,
      limitDiscount: input.limitDiscount,
      limitExpense: input.limitExpense,
      limitPoints: input.limitPoints,
      limitTicket: input.limitTicket,
      limitApprove: input.limitApprove,
      simpleCashOnly: input.simpleCashOnly ?? false,
      permissionOverrides: input.permissionOverrides && Object.keys(input.permissionOverrides).length > 0 ? JSON.stringify(input.permissionOverrides) : null,
    })
    .returning()
    .get();

  if (input.createdBy) {
    await logAction(db, {
      userId: input.createdBy,
      action: "create_user",
      entity: "user",
      entityId: created.id,
      metadata: { fullName: created.fullName, roleId: created.roleId },
    });
  }

  return toAuthenticatedUser(db, created);
}

export async function listUsers(db: Database): Promise<AuthenticatedUser[]> {
  const users = await db.select().from(schema.users);
  return Promise.all(users.map((user) => toAuthenticatedUser(db, user)));
}

export async function listRoles(db: Database) {
  return db.select().from(schema.roles);
}

// `identifier` est le pseudo (nouveau, prioritaire) ou l'email (comptes créés
// avant l'ajout du pseudo, qui n'en ont pas encore) — cherche d'abord par
// pseudo, retombe sur l'email si aucun compte ne correspond.
export async function verifyPassword(
  db: Database,
  identifier: string,
  password: string,
): Promise<AuthenticatedUser | null> {
  const trimmed = identifier.trim();
  // Le pseudo est normalisé en minuscules à la création (voir createUser),
  // donc comparé ainsi ; l'email garde la casse exacte saisie par
  // l'utilisateur pour ne rien changer au comportement des comptes déjà
  // créés avant l'ajout du pseudo.
  const user =
    (await db.select().from(schema.users).where(eq(schema.users.username, trimmed.toLowerCase())).get()) ??
    (await db.select().from(schema.users).where(eq(schema.users.email, trimmed)).get());

  if (!user || !user.passwordHash || !user.isActive) return null;

  const lockedSeconds = remainingLockSeconds(user.lockedUntil);
  if (lockedSeconds > 0) {
    throw new Error(t("coreErrors.common.tooManyAttempts", { seconds: lockedSeconds }));
  }

  const valid = await verifySecret(password, user.passwordHash);
  if (!valid) {
    await registerFailedAttempt(db, user.id, user.failedAttempts);
    return null;
  }

  await clearFailedAttempts(db, user.id);
  return toAuthenticatedUser(db, user);
}

export async function verifyPin(db: Database, userId: number, pin: string): Promise<boolean> {
  const user = await db
    .select({
      pinHash: schema.users.pinHash,
      failedAttempts: schema.users.failedAttempts,
      lockedUntil: schema.users.lockedUntil,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();

  if (!user?.pinHash) return false;

  // PIN vérifiable seulement chez le Maître (voir pin.ts) : le défi/réponse, le
  // compteur d'essais et le verrouillage y sont gérés (verifyPinProof).
  if (isRemotePinHash(user.pinHash)) {
    const remote = getRemotePinVerifier();
    if (!remote) throw new Error(t("coreErrors.auth.pinRemoteOnly"));
    return remote(userId, pin, "unlock");
  }

  const lockedSeconds = remainingLockSeconds(user.lockedUntil);
  if (lockedSeconds > 0) {
    throw new Error(t("coreErrors.common.tooManyAttempts", { seconds: lockedSeconds }));
  }

  const valid = await verifySecret(pin, user.pinHash);
  if (!valid) {
    await registerFailedAttempt(db, userId, user.failedAttempts);
    return false;
  }

  await clearFailedAttempts(db, userId);
  return true;
}

// Changer les codes, l'identifiant ou l'état d'un compte, ou s'en servir, revient à prendre ses pouvoirs : il faut les
// détenir soi-même. `view_audit_logs` est ignoré pour que le Propriétaire garde la main sur le compte Admin.
async function assertCanManageAccount(db: Database, actingPermissions: PermissionSet, userId: number): Promise<void> {
  const target = await getUserById(db, userId);
  if (!target) return;
  for (const key of SENSITIVE_PERMISSIONS) {
    if (key !== "view_audit_logs" && target.permissions[key] === true && actingPermissions[key] !== true) {
      throw new PermissionError(t("coreErrors.roles.sensitiveDenied"));
    }
  }
}

export async function setPin(
  db: Database,
  userId: number,
  pin: string,
  actingPermissions: PermissionSet,
): Promise<void> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_users");
  await assertCanManageAccount(db, actingPermissions, userId);
  assertValidPin(pin);
  const pinHash = await hashSecret(pin);
  await db.update(schema.users).set({ pinHash }).where(eq(schema.users.id, userId)).run();
}

// PIN d'approbation : celui qu'un responsable saisit pour valider une action
// (remise, remboursement, dépense...). Distinct du PIN de déverrouillage, avec son
// propre compteur d'essais. Sur un appareil relié il se vérifie chez le Maître.
export async function verifyApprovalPin(db: Database, userId: number, pin: string): Promise<boolean> {
  const user = await db
    .select({
      approvalPinHash: schema.users.approvalPinHash,
      approvalFailedAttempts: schema.users.approvalFailedAttempts,
      approvalLockedUntil: schema.users.approvalLockedUntil,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .get();

  if (!user?.approvalPinHash) return false;

  if (isRemotePinHash(user.approvalPinHash)) {
    const remote = getRemotePinVerifier();
    if (!remote) throw new Error(t("coreErrors.auth.pinRemoteOnly"));
    return remote(userId, pin, "approval");
  }

  const lockedSeconds = remainingLockSeconds(user.approvalLockedUntil);
  if (lockedSeconds > 0) {
    throw new Error(t("coreErrors.common.tooManyAttempts", { seconds: lockedSeconds }));
  }

  const valid = await verifySecret(pin, user.approvalPinHash);
  if (!valid) {
    await registerFailedApprovalAttempt(db, userId, user.approvalFailedAttempts);
    return false;
  }

  await clearFailedApprovalAttempts(db, userId);
  return true;
}

// Désactiver un compte bloque immédiatement la connexion (verifyPassword
// refuse déjà tout utilisateur avec isActive=false) — pas de session active à
// invalider séparément puisque cette app ne gère pas de jetons persistants.
export async function setUserActive(
  db: Database,
  userId: number,
  isActive: boolean,
  actingPermissions: PermissionSet,
  updatedBy?: number,
): Promise<void> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_users");
  await assertCanManageAccount(db, actingPermissions, userId);
  await db.update(schema.users).set({ isActive }).where(eq(schema.users.id, userId)).run();

  if (updatedBy) {
    await logAction(db, {
      userId: updatedBy,
      action: isActive ? "activate_user" : "deactivate_user",
      entity: "user",
      entityId: userId,
    });
  }
}

export async function getUserById(db: Database, userId: number): Promise<AuthenticatedUser | null> {
  const user = await db.select().from(schema.users).where(eq(schema.users.id, userId)).get();
  if (!user) return null;
  return toAuthenticatedUser(db, user);
}

// Libre-service : n'importe quel utilisateur connecté change son propre mot
// de passe, à condition de connaître l'actuel — aucune permission
// particulière requise puisque ça ne touche que son propre compte.
export async function changeOwnPassword(
  db: Database,
  userId: number,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  assertMasterOnly("catalog");
  const user = await db.select().from(schema.users).where(eq(schema.users.id, userId)).get();
  if (!user?.passwordHash) {
    throw new Error(t("coreErrors.auth.accountNotFound"));
  }

  const lockedSeconds = remainingLockSeconds(user.lockedUntil);
  if (lockedSeconds > 0) {
    throw new Error(t("coreErrors.common.tooManyAttempts", { seconds: lockedSeconds }));
  }

  const valid = await verifySecret(currentPassword, user.passwordHash);
  if (!valid) {
    await registerFailedAttempt(db, userId, user.failedAttempts);
    throw new Error(t("coreErrors.auth.wrongCurrentPassword"));
  }
  await clearFailedAttempts(db, userId);

  const passwordHash = await hashSecret(newPassword);
  await db.update(schema.users).set({ passwordHash }).where(eq(schema.users.id, userId)).run();
}

// Refuse un plafond plus large que celui de la personne qui le donne (voir limitRules.ts).
async function assertLimitsAllowed(
  db: Database,
  actingPermissions: PermissionSet,
  actingUserId: number | undefined,
  targetUserId: number | undefined,
  after: Limits,
): Promise<void> {
  const acting = actingUserId !== undefined ? await getUserById(db, actingUserId) : null;
  const target = targetUserId !== undefined ? await getUserById(db, targetUserId) : null;
  assertCanChangeLimits({
    actingPermissions,
    actingUserId,
    actingLimits: acting ?? {},
    targetUserId,
    before: target ?? {},
    after,
    globals: (await getSettings(db)) as unknown as Record<string, number | null | undefined>,
  });
}

const LIMIT_KEYS = ["limitRefund", "limitStock", "limitCredit", "limitDiscount", "limitExpense", "limitPoints", "limitTicket", "limitApprove"] as const;

export interface UpdateUserInput {
  fullName?: string;
  username?: string;
  email?: string;
  roleId?: number;
  storeId?: number | null;
  limitRefund?: number | null;
  limitStock?: number | null;
  limitCredit?: number | null;
  limitDiscount?: number | null;
  limitExpense?: number | null;
  limitPoints?: number | null;
  limitTicket?: number | null;
  limitApprove?: number | null;
  simpleCashOnly?: boolean;
  // Nouveau code PIN (4 chiffres) — nécessaire pour qu'un responsable puisse
  // approuver des actions.
  pin?: string;
  // Nouveau PIN d'approbation (secret distinct du PIN de déverrouillage).
  approvalPin?: string;
  // Droits particuliers (remplace l'ensemble ; {} ou null = aucun).
  permissionOverrides?: PermissionOverrides | null;
  // Réinitialisation par l'Admin — contrairement à changeOwnPassword, ne
  // demande jamais l'ancien mot de passe (c'est justement l'intérêt : un
  // utilisateur qui l'a oublié).
  newPassword?: string;
}

// Édition par un Admin (permission manage_users) — distinct de
// changeOwnPassword qui n'exige aucune permission mais ne peut modifier que
// son propre compte, jamais celui d'un autre.
export async function updateUser(
  db: Database,
  userId: number,
  input: UpdateUserInput,
  actingPermissions: PermissionSet,
  updatedBy?: number,
): Promise<AuthenticatedUser> {
  assertMasterOnly("catalog");
  requirePermission(actingPermissions, "manage_users");
  // L'écran renvoie toujours l'identifiant : seul un changement compte.
  const current = await db.select({ username: schema.users.username }).from(schema.users).where(eq(schema.users.id, userId)).get();
  const renamed = input.username !== undefined && input.username.trim().toLowerCase() !== current?.username;
  if (input.newPassword || input.pin || input.approvalPin || renamed) {
    await assertCanManageAccount(db, actingPermissions, userId);
  }

  await assertLimitsAllowed(db, actingPermissions, updatedBy, userId, input);

  const updates: Partial<typeof schema.users.$inferInsert> = {};
  if (input.fullName !== undefined) updates.fullName = input.fullName;
  if (input.email !== undefined) updates.email = input.email;
  if (input.roleId !== undefined) updates.roleId = input.roleId;
  if (input.storeId !== undefined) updates.storeId = input.storeId;
  if (input.limitRefund !== undefined) updates.limitRefund = input.limitRefund;
  if (input.limitStock !== undefined) updates.limitStock = input.limitStock;
  if (input.limitCredit !== undefined) updates.limitCredit = input.limitCredit;
  if (input.limitDiscount !== undefined) updates.limitDiscount = input.limitDiscount;
  if (input.limitExpense !== undefined) updates.limitExpense = input.limitExpense;
  if (input.limitPoints !== undefined) updates.limitPoints = input.limitPoints;
  if (input.limitTicket !== undefined) updates.limitTicket = input.limitTicket;
  if (input.limitApprove !== undefined) updates.limitApprove = input.limitApprove;
  if (input.simpleCashOnly !== undefined) updates.simpleCashOnly = input.simpleCashOnly;
  const before = await db.select().from(schema.users).where(eq(schema.users.id, userId)).get();
  if (input.pin) {
    assertValidPin(input.pin);
    updates.pinHash = await hashSecret(input.pin);
  }
  if (input.approvalPin) {
    assertValidPin(input.approvalPin);
    updates.approvalPinHash = await hashSecret(input.approvalPin);
  }
  // Les deux PIN doivent rester différents, même quand un seul est modifié :
  // on compare au PIN saisi, ou au hash enregistré de l'autre.
  if (input.pin && input.approvalPin && input.pin === input.approvalPin) throw new Error(t("coreErrors.auth.pinsMustDiffer"));
  if (input.pin && !input.approvalPin && before?.approvalPinHash && !isRemotePinHash(before.approvalPinHash) && (await verifySecret(input.pin, before.approvalPinHash))) {
    throw new Error(t("coreErrors.auth.pinsMustDiffer"));
  }
  if (input.approvalPin && !input.pin && before?.pinHash && !isRemotePinHash(before.pinHash) && (await verifySecret(input.approvalPin, before.pinHash))) {
    throw new Error(t("coreErrors.auth.pinsMustDiffer"));
  }
  if (input.permissionOverrides !== undefined) {
    updates.permissionOverrides =
      input.permissionOverrides && Object.keys(input.permissionOverrides).length > 0 ? JSON.stringify(input.permissionOverrides) : null;
  }
  if (before && (input.permissionOverrides !== undefined || input.roleId !== undefined)) {
    const roleRows = await db.select().from(schema.roles);
    const permsOf = (roleId: number, overridesRaw: string | null | undefined) => {
      const r = roleRows.find((x) => x.id === roleId);
      return applyOverrides(r ? (JSON.parse(r.permissions) as PermissionSet) : {}, parseOverrides(overridesRaw));
    };
    const beforePerms = permsOf(before.roleId, before.permissionOverrides);
    const afterPerms = permsOf(input.roleId ?? before.roleId, updates.permissionOverrides !== undefined ? updates.permissionOverrides : before.permissionOverrides);
    assertCanChangePermissions(actingPermissions, beforePerms, afterPerms);
  }

  if (input.username !== undefined) {
    const username = input.username.trim().toLowerCase();
    const existing = await db.select().from(schema.users).where(eq(schema.users.username, username)).get();
    if (existing && existing.id !== userId) {
      throw new Error(t("coreErrors.auth.usernameTaken"));
    }
    updates.username = username;
  }

  if (input.newPassword) {
    updates.passwordHash = await hashSecret(input.newPassword);
  }

  const updated = await db.update(schema.users).set(updates).where(eq(schema.users.id, userId)).returning().get();
  if (!updated) {
    throw new Error(t("coreErrors.auth.userNotFound"));
  }

  if (updatedBy) {
    await logAction(db, {
      userId: updatedBy,
      action: "update_user",
      entity: "user",
      entityId: userId,
      metadata: {
        fullName: updated.fullName,
        roleId: updated.roleId,
        passwordReset: !!input.newPassword,
        pinChanged: !!input.pin,
        approvalPinChanged: !!input.approvalPin,
        overrides: input.permissionOverrides !== undefined ? { from: before?.permissionOverrides ?? null, to: updated.permissionOverrides ?? null } : undefined,
        // Changement de rôle ou de plafonds : ancienne et nouvelle valeur.
        roleFrom: before && before.roleId !== updated.roleId ? before.roleId : undefined,
        limits: before && LIMIT_KEYS.some((k) => before[k] !== updated[k])
          ? { from: LIMIT_KEYS.map((k) => before[k]), to: LIMIT_KEYS.map((k) => updated[k]) }
          : undefined,
      },
    });
  }

  return toAuthenticatedUser(db, updated);
}

// Permet à un Admin d'ouvrir une session en tant qu'un autre utilisateur
// sans connaître son mot de passe (dépannage, vérification d'un rôle...) —
// jamais l'inverse d'une connexion normale : aucun mot de passe n'est
// vérifié ici, seule la permission manage_users de l'Admin l'autorise.
// L'action est journalisée avec l'identité de l'Admin (userId) et celle du
// compte visé (entityId) pour rester traçable.
export async function impersonateUser(
  db: Database,
  targetUserId: number,
  actingPermissions: PermissionSet,
  actingUserId: number,
): Promise<AuthenticatedUser> {
  requirePermission(actingPermissions, "manage_users");
  await assertCanManageAccount(db, actingPermissions, targetUserId);

  const target = await getUserById(db, targetUserId);
  if (!target) {
    throw new Error(t("coreErrors.auth.userNotFound"));
  }
  if (!target.isActive) {
    throw new Error(t("coreErrors.auth.accountDisabled"));
  }

  await logAction(db, {
    userId: actingUserId,
    action: "impersonate_user",
    entity: "user",
    entityId: targetUserId,
    metadata: { targetFullName: target.fullName },
  });

  return target;
}

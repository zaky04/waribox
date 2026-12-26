import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { formatMoneyPlain, t } from "@gestion-boutique/i18n";
import { and, eq, gte, inArray, isNull, like } from "drizzle-orm";
import { isAlertSeverity, meetsSeverity, type AlertSeverity } from "../../domain/alertChannel";
import { enqueueAlert } from "../../services/AlertService";
import { getSettings } from "../../services/SettingsService";
import { getMobileMoneyCashStatus, listMobileMoneyOperators } from "./MobileMoneyService";

// Solde électronique (ou crédit) bas et caisse espèces basse : une alerte au propriétaire par PASSAGE sous le seuil
// (« ≤ seuil », seuil 0 = rien), même règle que le stock bas du gaz. `__alert_state` retient ce qui est déjà signalé ;
// remonté au-dessus, c'est oublié. Sur le Maître ou en mode Solo seulement.

const PREFIX = "mm:";

export async function collectMobileMoneyAlerts(db: Database, options: { minSeverity: AlertSeverity; businessName?: string | null; now?: Date }): Promise<number> {
  const severity: AlertSeverity = "warning";
  if (!isAlertSeverity(options.minSeverity) || !meetsSeverity(severity, options.minSeverity)) return 0;
  const settings = await getSettings(db);
  if (!settings.enableMobileMoney) return 0;

  const stores = await db.select().from(schema.stores);
  const storeName = new Map(stores.map((s) => [s.id, s.name] as const));
  const low = new Map<string, string>();

  for (const store of stores.filter((s) => s.isActive)) {
    for (const account of await listMobileMoneyOperators(db, store.id)) {
      if (!account.low) continue;
      low.set(
        `${PREFIX}float:${account.id}`,
        t("alerts.event.mobileMoneyLowFloat", {
          operator: account.name,
          balance: formatMoneyPlain(account.balance),
          threshold: formatMoneyPlain(account.lowBalanceThreshold),
          store: store.name,
        }),
      );
    }
  }

  if (settings.mobileMoneyLowCashThreshold > 0) {
    const sessions = await db.select().from(schema.cashSessions).where(isNull(schema.cashSessions.closedAt));
    const users = new Map((await db.select().from(schema.users)).map((u) => [u.id, u.fullName] as const));
    for (const session of sessions) {
      // Dans un commerce, la caisse d'un vendeur qui ne fait pas de Mobile Money n'a pas à alerter.
      if (settings.sectorType !== "mobile_money") {
        const table = schema.mobileMoneyOperations;
        const handled = await db
          .select({ id: table.id })
          .from(table)
          .where(and(eq(table.createdBy, session.userId), gte(table.createdAt, session.openedAt), inArray(table.type, ["deposit", "withdrawal", "airtime_sale"])))
          .get();
        if (!handled) continue;
      }
      const status = await getMobileMoneyCashStatus(db, session);
      if (!status.low) continue;
      low.set(
        `${PREFIX}cash:${session.id}`,
        t("alerts.event.mobileMoneyLowCash", {
          cash: formatMoneyPlain(status.cash),
          threshold: formatMoneyPlain(status.threshold),
          who: users.get(session.userId) ?? t("alerts.someone"),
          store: (session.storeId != null ? storeName.get(session.storeId) : undefined) ?? "",
        }),
      );
    }
  }

  const flagged = new Set(
    (await db.select({ key: schema.alertState.key }).from(schema.alertState).where(like(schema.alertState.key, `${PREFIX}%`))).map((r) => r.key),
  );
  for (const key of flagged) if (!low.has(key)) await db.delete(schema.alertState).where(eq(schema.alertState.key, key));

  const at = (options.now ?? new Date()).getTime();
  const name = options.businessName?.trim();
  let queued = 0;
  for (const [key, text] of low) {
    if (flagged.has(key)) continue;
    if (await enqueueAlert(db, { key: `${key}:${at}`, severity, text: name ? `[${name}] ${text}` : text })) queued++;
    await db.insert(schema.alertState).values({ key, value: String(at) }).onConflictDoNothing().run();
  }
  return queued;
}

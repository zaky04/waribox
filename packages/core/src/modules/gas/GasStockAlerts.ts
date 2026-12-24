import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { eq, like } from "drizzle-orm";
import { isAlertSeverity, meetsSeverity, type AlertSeverity } from "../../domain/alertChannel";
import { enqueueAlert } from "../../services/AlertService";
import { listGasStock } from "./GasService";

// Stock bas des bouteilles pleines : une alerte au propriétaire par PASSAGE sous le seuil (même règle « ≤ seuil » que les
// écrans ; seuil 0 = pas d'alerte). `__alert_state` retient les modèles déjà signalés ; remonté au-dessus du seuil, le
// modèle est oublié et une nouvelle baisse alerte de nouveau. Sur le Maître ou en mode Solo seulement.

const PREFIX = "gaslow:";

export async function collectGasLowStockAlerts(db: Database, options: { minSeverity: AlertSeverity; businessName?: string | null; now?: Date }): Promise<number> {
  const severity: AlertSeverity = "warning";
  // Gravité non voulue : on ne marque rien, l'alerte partira si le réglage change pendant que le stock est encore bas.
  if (!isAlertSeverity(options.minSeverity) || !meetsSeverity(severity, options.minSeverity)) return 0;
  const stores = await db.select({ id: schema.stores.id, name: schema.stores.name, active: schema.stores.isActive }).from(schema.stores);
  const flagged = new Set((await db.select({ key: schema.alertState.key }).from(schema.alertState).where(like(schema.alertState.key, `${PREFIX}%`))).map((r) => r.key));
  const at = (options.now ?? new Date()).getTime();
  const name = options.businessName?.trim();
  let queued = 0;
  for (const store of stores.filter((s) => s.active)) {
    for (const row of await listGasStock(db, store.id)) {
      const key = `${PREFIX}${store.id}:${row.productId}`;
      const low = row.lowStockThreshold > 0 && row.full <= row.lowStockThreshold;
      if (!low) {
        if (flagged.has(key)) await db.delete(schema.alertState).where(eq(schema.alertState.key, key));
        continue;
      }
      if (flagged.has(key)) continue;
      const text = t("alerts.event.gasLowStock", { product: row.name, count: row.full, threshold: row.lowStockThreshold, store: store.name });
      if (await enqueueAlert(db, { key: `${key}:${at}`, severity, text: name ? `[${name}] ${text}` : text })) queued++;
      await db.insert(schema.alertState).values({ key, value: String(at) }).onConflictDoNothing().run();
    }
  }
  return queued;
}

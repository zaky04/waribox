import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { roundMoney } from "../../domain/money";
import { isRelayDevice } from "../../domain/relayGuard";
import { logAction } from "../../services/AuditService";
import { registerCashCloseExtension } from "../../services/CashSessionService";
import { isReceived, listMobileMovements } from "./GasMobileAccounts";
import { MOBILE_OPERATORS, type MobileOperatorId } from "./GasTreasuryService";

// Clôture de caisse au dépôt de gaz : en plus des espèces, on saisit le total reçu par opérateur mobile sur le compte
// marchand depuis l'ouverture (comparé à tout l’argent reçu, sans bloquer) et, si on veut, le détail des billets.

export interface GasCashCloseData {
  mobile: Record<MobileOperatorId, number>;
  /** Valeur faciale → nombre ; son total doit être le montant compté. */
  denominations?: Record<string, number>;
}

export const CASH_DENOMINATIONS = [10000, 5000, 2000, 1000, 500, 250, 200, 100, 50, 25, 10, 5] as const;

export function denominationsTotal(denominations: Record<string, number>): number {
  return roundMoney(Object.entries(denominations).reduce((sum, [value, count]) => sum + Number(value) * count, 0));
}

registerCashCloseExtension("gaz", async ({ db, session, data }) => {
  const settings = await db.select({ sector: schema.businessSettings.sectorType }).from(schema.businessSettings).get();
  // Un appareil relié n'a pas les paiements mobiles du Maître : rien à comparer.
  if (settings?.sector !== "gaz" || isRelayDevice()) return [];
  const input = data as GasCashCloseData | undefined;
  if (!input?.mobile || MOBILE_OPERATORS.some((op) => !Number.isFinite(input.mobile[op]) || (input.mobile[op] ?? -1) < 0)) {
    throw new Error(t("gas.errors.mobileTotalsRequired"));
  }
  const denominations = input.denominations && Object.values(input.denominations).some((n) => n > 0) ? input.denominations : null;
  if (denominations) {
    const known = CASH_DENOMINATIONS.map(String);
    if (Object.entries(denominations).some(([value, n]) => !known.includes(value) || !Number.isInteger(n) || n < 0) || denominationsTotal(denominations) !== session.closingAmount) {
      throw new Error(t("gas.errors.denominationsMismatch"));
    }
  }

  const storeId = session.storeId ?? 1;
  // Tout ce qui est arrivé sur le compte marchand depuis l'ouverture : ventes, consignes, dettes de clients.
  const received = (await listMobileMovements(db, storeId)).filter((m) => isReceived(m) && m.createdAt >= session.openedAt && m.createdAt <= session.closedAt!);
  const expected = (op: MobileOperatorId) => roundMoney(received.filter((r) => r.operator === op).reduce((sum, r) => sum + r.amount, 0));
  const lines = MOBILE_OPERATORS.map((op) => ({ operator: op, expected: expected(op), counted: roundMoney(input.mobile[op]) }));
  const [wave, orange, mtn] = lines as [(typeof lines)[number], (typeof lines)[number], (typeof lines)[number]];

  await db.insert(schema.gasCashClosings).values({
    sessionId: session.id,
    storeId,
    denominations: denominations ? JSON.stringify(denominations) : null,
    waveCounted: wave.counted,
    waveExpected: wave.expected,
    orangeCounted: orange.counted,
    orangeExpected: orange.expected,
    mtnCounted: mtn.counted,
    mtnExpected: mtn.expected,
  });
  const gap = roundMoney(lines.reduce((sum, l) => sum + (l.counted - l.expected), 0));
  if (lines.some((l) => l.counted !== l.expected)) {
    await logAction(db, { userId: session.userId, action: "gas_mobile_gap", entity: "cash_session", entityId: session.id, metadata: { difference: gap } });
  }
  return lines.map((l) => ({ label: t(`gas.treasury.operator.${l.operator}`), expected: l.expected, counted: l.counted }));
});

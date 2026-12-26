import { getMobileAccounts, hasPermission, listStores, MOBILE_OPERATORS, type MobileOperatorId } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { amountStyle, cardStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

// Tableau de bord du dépôt de gaz : ce qu'il y a sur chaque compte mobile (toutes les boutiques, ou celle choisie).
export function GasAccountsCard({ storeId }: { storeId?: number }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [balances, setBalances] = useState<Record<MobileOperatorId, number> | null>(null);
  const [unassigned, setUnassigned] = useState(0);
  const allowed = hasPermission(user?.permissions ?? {}, "approve_actions");

  useEffect(() => {
    if (!allowed || !user) return;
    let cancelled = false;
    void (async () => {
      const ids = storeId !== undefined ? [storeId] : (await listStores(db)).map((s) => s.id);
      const totals = { wave: 0, orange: 0, mtn: 0 };
      let orphans = 0;
      for (const id of ids) {
        const { accounts, unassigned: list } = await getMobileAccounts(db, id, user.permissions);
        for (const a of accounts) totals[a.operator] += a.balance;
        orphans += list.length;
      }
      if (cancelled) return;
      setBalances(totals);
      setUnassigned(orphans);
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [db, storeId, user, allowed]);

  if (!allowed || !balances) return null;
  return (
    <section style={{ ...cardStyle, display: "flex", flexDirection: "column", alignItems: "stretch", gap: 8, marginTop: 16 }}>
      <strong>{t("gas.accounts.title")}</strong>
      <div style={{ display: "flex", gap: 24, flexWrap: "wrap" }}>
        {MOBILE_OPERATORS.map((op) => (
          <div key={op} style={{ display: "flex", flexDirection: "column" }}>
            <span style={{ fontSize: 13, color: "var(--color-text-muted)" }}>{t(`gas.treasury.operator.${op}`)}</span>
            <span style={{ ...amountStyle, fontSize: 24, fontWeight: 600, color: balances[op] < 0 ? "var(--color-danger)" : undefined }}>{formatMoney(balances[op])}</span>
          </div>
        ))}
      </div>
      {unassigned > 0 && <small style={{ color: "var(--color-danger)" }}>{t("gas.accounts.unassignedCount", { count: unassigned })}</small>}
    </section>
  );
}

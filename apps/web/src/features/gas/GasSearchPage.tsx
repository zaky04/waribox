import { searchGas, type GasSearchHit, type GasSearchKind } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import type { NavTab } from "../../app/Nav";
import { useNavigation } from "../../app/NavigationContext";
import { inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

const secondary = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
const SCREEN: Record<GasSearchKind, NavTab> = { customer: "module:gaz:clients", sale: "sales", delivery: "module:gaz:deliveries", expense: "expenses", bottle: "module:gaz:stock" };

// Un mot, et tout ce qui le porte : clients, ventes, livraisons, dépenses, bouteilles.
export function GasSearchPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const { goTo } = useNavigation();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<GasSearchHit[]>([]);

  useEffect(() => {
    if (currentStoreId == null) return;
    let current = true;
    void searchGas(db, { storeId: currentStoreId, query }, user?.permissions ?? {}).then((found) => { if (current) setHits(found); });
    return () => { current = false; };
  }, [db, currentStoreId, query, user]);

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("gas.search.title")}</h2>
      <input style={inputStyle} type="search" autoFocus placeholder={t("gas.search.placeholder")} aria-label={t("gas.search.placeholder")} value={query} onChange={(e) => setQuery(e.target.value)} />
      {query.trim().length >= 2 && hits.length === 0 && <p>{t("gas.search.nothing")}</p>}
      {hits.map((h) => (
        <div key={`${h.kind}-${h.id}`} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "8px 0", borderBottom: "1px solid var(--color-border)" }}>
          <span style={{ flex: 1, minWidth: 180 }}>
            <small style={{ display: "block", color: "var(--color-text-muted)" }}>{t(`gas.search.kind.${h.kind}`)}{h.at ? ` · ${formatDateTime(h.at)}` : ""}</small>
            <strong>{h.title}</strong>{h.detail ? ` — ${h.detail}` : ""}
          </span>
          {h.amount !== undefined && <strong>{formatMoney(h.amount)}</strong>}
          <button type="button" style={secondary} onClick={() => goTo(SCREEN[h.kind])}>{t("gas.search.open")}</button>
        </div>
      ))}
    </div>
  );
}

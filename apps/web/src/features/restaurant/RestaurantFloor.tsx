import { buildFloor, deleteRestaurantTable, orderState, saveRestaurantTable, type OrderView, type TableState } from "@gestion-boutique/core";
import type { schema } from "@gestion-boutique/database";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { secondaryButton } from "./styles";

type Table = typeof schema.restaurantTables.$inferSelect;

const STATE_BADGE: Record<TableState, "ok" | "warning" | "info"> = { free: "ok", occupied: "warning", kitchen: "info" };
const gridStyle = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))", gap: 8 } as const;

// Grille des tables par zone : une table libre s'ouvre d'un clic, une table prise se reprend.
export function FloorGrid({
  tables,
  orders,
  selected,
  busy,
  onOpen,
  onSelect,
}: {
  tables: Table[];
  orders: OrderView[];
  selected: number | null;
  busy: boolean;
  onOpen: (name: string) => void;
  onSelect: (orderId: number) => void;
}) {
  const { t } = useTranslation();
  const { zones, others } = buildFloor(tables, orders);

  const tile = (key: string, name: string, state: TableState, order: OrderView | null) => (
    <button
      key={key}
      type="button"
      disabled={busy && !order}
      onClick={() => (order ? onSelect(order.id) : onOpen(name))}
      style={{ ...cardStyle, alignItems: "flex-start", gap: 4, cursor: "pointer", color: "var(--color-text)", border: order && order.id === selected ? "2px solid var(--color-text)" : "1px solid var(--color-border)" }}
    >
      <strong>{name}</strong>
      <span style={badgeStyle(STATE_BADGE[state])}>{t(`restaurant.floor.state.${state}`)}</span>
      {order && <span>{formatMoney(order.total)}</span>}
      {order?.serverName && <small style={{ color: "var(--color-text-muted)" }}>{order.serverName}</small>}
    </button>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 12 }}>
      {tables.length === 0 && <small style={{ color: "var(--color-text-muted)" }}>{t("restaurant.floor.noTables")}</small>}
      {zones.map((z) => (
        <section key={z.zone}>
          {zones.length > 1 || z.zone ? <h3 style={{ margin: "0 0 4px", fontSize: 14 }}>{z.zone || t("restaurant.floor.noZone")}</h3> : null}
          <div style={gridStyle}>{z.tiles.map((x) => tile(`t${x.id}`, x.name, x.state, x.order))}</div>
        </section>
      ))}
      {others.length > 0 && (
        <section>
          <h3 style={{ margin: "0 0 4px", fontSize: 14 }}>{t("restaurant.floor.offPlan")}</h3>
          <div style={gridStyle}>
            {others.map((o) => tile(`o${o.id}`, o.tableLabel, orderState(o), o))}
          </div>
        </section>
      )}
    </div>
  );
}

// Définition des tables (nom, zone).
export function TableManager({ tables, storeId, onChange, onClose }: { tables: Table[]; storeId: number; onChange: () => Promise<void>; onClose: () => void }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const permissions = user?.permissions ?? {};
  const [editing, setEditing] = useState<number | undefined>(undefined);
  const [name, setName] = useState("");
  const [zone, setZone] = useState("");
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setEditing(undefined);
    setName("");
    setZone("");
  };
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      reset();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    await onChange();
  };

  return (
    <div style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginBottom: 12 }}>
      <strong>{t("restaurant.floor.manageTitle")}</strong>
      {error && <p role="alert" style={{ color: "var(--color-danger, #b00020)", margin: 0 }}>{error}</p>}
      <form
        style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
        onSubmit={(e) => {
          e.preventDefault();
          void run(() => saveRestaurantTable(db, { id: editing, storeId, name, zone, userId: user?.id }, permissions));
        }}
      >
        <input style={{ ...inputStyle, flex: "1 1 140px", marginTop: 0 }} placeholder={t("restaurant.floor.name")} aria-label={t("restaurant.floor.name")} value={name} onChange={(e) => setName(e.target.value)} maxLength={30} required />
        <input style={{ ...inputStyle, flex: "1 1 140px", marginTop: 0 }} placeholder={t("restaurant.floor.zone")} aria-label={t("restaurant.floor.zone")} value={zone} onChange={(e) => setZone(e.target.value)} maxLength={30} />
        <button type="submit" style={primaryButtonStyle}>{editing === undefined ? t("restaurant.floor.add") : t("restaurant.floor.update")}</button>
        {editing !== undefined && <button type="button" style={secondaryButton} onClick={reset}>{t("restaurant.common.cancel")}</button>}
      </form>
      {tables.map((x) => (
        <div key={x.id} style={{ display: "flex", gap: 8, justifyContent: "space-between", flexWrap: "wrap", alignItems: "center" }}>
          <span>{x.name}{x.zone ? ` — ${x.zone}` : ""}</span>
          <span style={{ display: "flex", gap: 8 }}>
            <button type="button" style={secondaryButton} onClick={() => { setEditing(x.id); setName(x.name); setZone(x.zone ?? ""); }}>{t("restaurant.floor.edit")}</button>
            <button type="button" style={secondaryButton} onClick={() => void run(() => deleteRestaurantTable(db, x.id, user?.id, permissions))}>{t("restaurant.floor.delete")}</button>
          </span>
        </div>
      ))}
      <div><button type="button" style={secondaryButton} onClick={onClose}>{t("restaurant.common.close")}</button></div>
    </div>
  );
}

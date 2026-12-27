import { getSettings, todayISO, type GasStockRow } from "@gestion-boutique/core";
import { buildEmptiesSheetPdf } from "@gestion-boutique/printer";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { saveGeneratedFile } from "../../lib/saveFile";

const secondary = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Bon des vides à rendre au fournisseur : un document à signer, aucun mouvement de stock (il se fait à la réception).
export function EmptiesSheetForm({ rows, onClose }: { rows: GasStockRow[]; onClose: () => void }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [supplier, setSupplier] = useState("");
  const [quantities, setQuantities] = useState<Record<number, string>>(() => Object.fromEntries(rows.map((r) => [r.productId, String(Math.max(0, r.empty))])));
  const lines = rows
    .map((r) => ({ model: `${r.brand || r.name} ${r.sizeKg} kg`, quantity: Number(quantities[r.productId]) || 0, productId: r.productId }))
    .filter((l) => l.quantity > 0);

  return (
    <form
      style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginBottom: 16 }}
      onSubmit={(e) => {
        e.preventDefault();
        void (async () => {
          const business = await getSettings(db);
          await saveGeneratedFile(buildEmptiesSheetPdf({ businessName: business.businessName ?? undefined, date: todayISO(), supplier: supplier.trim() || undefined, lines }), `bon-des-vides-${todayISO()}.pdf`);
        })();
      }}
    >
      <strong>{t("gas.empties.title")}</strong>
      <small>{t("gas.empties.hint")}</small>
      <input style={inputStyle} placeholder={t("gas.empties.supplier")} aria-label={t("gas.empties.supplier")} value={supplier} onChange={(e) => setSupplier(e.target.value)} />
      {rows.map((r) => (
        <label key={r.productId} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          {r.brand || r.name} {r.sizeKg} kg
          <input style={{ ...inputStyle, width: 100 }} type="number" min="0" step="1" value={quantities[r.productId] ?? "0"} onChange={(e) => setQuantities({ ...quantities, [r.productId]: e.target.value })} />
        </label>
      ))}
      <button type="submit" style={primaryButtonStyle} disabled={lines.length === 0}>{t("gas.empties.print")}</button>
      <button type="button" style={secondary} onClick={onClose}>{t("gas.common.close")}</button>
    </form>
  );
}

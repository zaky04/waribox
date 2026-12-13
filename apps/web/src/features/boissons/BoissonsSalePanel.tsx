import { listBoissons, type BoissonRow, type BoissonsSaleData } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import type { SalePanelProps } from "../../modules/salePanel";
import { count, fieldStyle, hintStyle } from "./common";

// Emballages sur l'écran Ventes : consignés par défaut (le client les emporte), sauf « bu sur place / rendu » coché.
export function BoissonsSalePanel({ storeId, lines, clientPicker, onChange }: SalePanelProps) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [rows, setRows] = useState<BoissonRow[]>([]);
  const [returned, setReturned] = useState<Set<number>>(new Set());
  const [crates, setCrates] = useState<Record<number, string>>({});

  useEffect(() => {
    void listBoissons(db, storeId).then(setRows);
  }, [db, storeId]);

  const drinks = rows.flatMap((row) => {
    if (!row.bottle && !row.crate) return [];
    const quantity = lines.filter((l) => l.variantId === row.variantId).reduce((n, l) => n + l.quantity, 0);
    if (quantity <= 0) return [];
    const room = row.profile.bottlesPerCrate > 0 ? Math.floor(quantity / row.profile.bottlesPerCrate) : 0;
    const crateCount = row.crate ? Math.min(count(crates[row.variantId] ?? "0"), room) : 0;
    const stays = returned.has(row.variantId);
    const deposit = stays ? 0 : (row.bottle?.depositAmount ?? 0) * quantity + (row.crate?.depositAmount ?? 0) * crateCount;
    return [{ row, quantity, room, crateCount, stays, deposit }];
  });

  const data: BoissonsSaleData = {
    lines: drinks.map((d) => ({
      variantId: d.row.variantId,
      crates: d.crateCount,
      bottlesReturned: d.stays && d.row.bottle ? d.quantity : 0,
      cratesReturned: d.stays ? d.crateCount : 0,
    })),
  };
  const key = JSON.stringify(data);
  useEffect(() => {
    // Liste pas encore chargée : rien à joindre, la vente consigne par défaut.
    onChange(rows.length > 0 ? data : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, rows.length]);

  if (drinks.length === 0) return null;
  const total = drinks.reduce((n, d) => n + d.deposit, 0);

  return (
    <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
      <legend>{t("boissons.panel.title")}</legend>
      {drinks.map((d) => (
        <div key={d.row.variantId} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ flex: "1 1 140px" }}>{`${d.row.name} × ${d.quantity}`}</span>
          {d.row.crate && d.room > 0 && (
            <label style={{ ...fieldStyle, flex: "0 1 130px" }}>
              {t("boissons.panel.crates")}
              <input
                style={inputStyle}
                type="number"
                min="0"
                max={d.room}
                step="1"
                value={crates[d.row.variantId] ?? "0"}
                onChange={(e) => setCrates({ ...crates, [d.row.variantId]: e.target.value })}
              />
            </label>
          )}
          <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={d.stays}
              onChange={(e) => {
                const next = new Set(returned);
                if (e.target.checked) next.add(d.row.variantId);
                else next.delete(d.row.variantId);
                setReturned(next);
              }}
            />
            {t("boissons.panel.returned")}
          </label>
          <span style={hintStyle}>{t("boissons.sale.depositLine", { amount: formatMoney(d.deposit) })}</span>
        </div>
      ))}
      {total > 0 && (
        <>
          <strong>{t("boissons.panel.toCollect", { amount: formatMoney(total) })}</strong>
          <small style={hintStyle}>{t("boissons.panel.customerNeeded")}</small>
          {clientPicker && (
            <select style={inputStyle} aria-label={t("boissons.sale.customerRequired")} value={clientPicker.value} onChange={(e) => clientPicker.onChange(e.target.value)}>
              <option value="">{t("boissons.sale.customerRequired")}</option>
              {clientPicker.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
        </>
      )}
    </fieldset>
  );
}

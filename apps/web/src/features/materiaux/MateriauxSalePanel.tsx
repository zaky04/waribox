import { isRelayDevice, listAllVariants, listProducts, type MateriauxSaleData } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle } from "../../components/sharedStyles";
import { variantFullName } from "../../lib/variantLabel";
import type { SalePanelProps } from "../../modules/salePanel";

// Écran Ventes : par défaut tout part avec le client ; « enlève plus tard » note ce qui reste sur le parc.
export function MateriauxSalePanel({ lines, clientPicker, onChange }: SalePanelProps) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [names, setNames] = useState<Map<number, string>>(new Map());
  const [enabled, setEnabled] = useState(false);
  const [later, setLater] = useState<Record<number, string>>({});

  useEffect(() => {
    void Promise.all([listProducts(db), listAllVariants(db)]).then(([products, variants]) => {
      const byId = new Map(products.map((p) => [p.id, p.name]));
      setNames(new Map(variants.map((v) => [v.id, variantFullName(v, byId.get(v.productId) ?? "")])));
    });
  }, [db]);

  const totals = new Map<number, number>();
  for (const line of lines) totals.set(line.variantId, (totals.get(line.variantId) ?? 0) + line.quantity);
  // Rien de saisi = tout reste à enlever ; la valeur est bornée à ce qui est vendu.
  const rows = [...totals].map(([variantId, quantity]) => {
    const value = later[variantId];
    return { variantId, quantity, later: value === undefined ? quantity : Math.min(Math.max(0, Number(value) || 0), quantity) };
  });

  const data: MateriauxSaleData | undefined = enabled ? { lines: rows.map((r) => ({ variantId: r.variantId, later: r.later })) } : undefined;
  const key = JSON.stringify(data ?? null);
  useEffect(() => {
    onChange(data);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Un appareil relié ne tient pas le reste à livrer.
  if (isRelayDevice() || lines.length === 0) return null;

  return (
    <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
      <legend>{t("materiaux.panel.title")}</legend>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {t("materiaux.panel.later")}
      </label>
      {enabled && (
        <>
          {rows.map((r) => (
            <label key={r.variantId} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <span style={{ flex: "1 1 160px" }}>{t("materiaux.panel.laterQty", { name: names.get(r.variantId) ?? "", quantity: r.quantity })}</span>
              <input
                style={{ ...inputStyle, width: 100 }}
                type="number"
                min={0}
                max={r.quantity}
                step="any"
                value={later[r.variantId] ?? String(r.quantity)}
                onChange={(e) => setLater({ ...later, [r.variantId]: e.target.value })}
              />
            </label>
          ))}
          <small style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("materiaux.panel.customerNeeded")}</small>
          {clientPicker && (
            <select style={inputStyle} aria-label={t("materiaux.panel.customer")} value={clientPicker.value} onChange={(e) => clientPicker.onChange(e.target.value)}>
              <option value="">{t("materiaux.panel.customer")}</option>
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

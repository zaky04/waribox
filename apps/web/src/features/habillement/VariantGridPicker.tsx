import { getStockLevels, readGridAttributes, sortSizes } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { modalBackdrop, secondaryButton, tdStyle, thStyle } from "./common";

type Variant = typeof schema.productVariants.$inferSelect;

// Choix d'une case taille × couleur : en colonnes les tailles, en lignes les couleurs, avec le stock de l'emplacement.
export function VariantGridPicker({
  productName,
  basePrice,
  variants,
  locationId,
  storeId,
  onPick,
  onClose,
}: {
  productName: string;
  /** Prix de l'article (les cases sans prix propre). */
  basePrice: number;
  variants: Variant[];
  /** Emplacement dont on montre le stock (surface de vente à la caisse). */
  locationId: number | null;
  storeId?: number;
  onPick: (variant: Variant) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [stock, setStock] = useState<Map<number, number> | null>(null);

  useEffect(() => {
    void getStockLevels(db, storeId).then((levels) =>
      setStock(new Map(levels.filter((l) => l.locationId === locationId).map((l) => [l.variantId, l.quantity]))),
    );
  }, [db, storeId, locationId]);

  const cells = variants.map((v) => ({ variant: v, ...readGridAttributes(v.attributes) })).filter((c) => c.taille || c.couleur);
  const sizes = sortSizes([...new Set(cells.map((c) => c.taille ?? ""))]);
  const colors = [...new Set(cells.map((c) => c.couleur ?? ""))];
  // Prix affiché sur les cases seulement quand une taille a le sien.
  const priced = cells.some((c) => c.variant.priceOverride != null);

  return (
    <div style={modalBackdrop} onClick={onClose}>
      <div
        role="dialog"
        aria-label={productName}
        style={{ ...cardStyle, width: "min(640px, 100%)", maxHeight: "85vh", overflow: "auto", marginTop: 0 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <h2 style={{ margin: 0 }}>{productName}</h2>
          <button type="button" style={secondaryButton} onClick={onClose}>{t("habillement.close")}</button>
        </div>
        <table style={{ borderCollapse: "collapse", width: "100%" }}>
          <thead>
            <tr>
              <th style={thStyle} />
              {sizes.map((s) => <th key={s} style={thStyle}>{s || "—"}</th>)}
            </tr>
          </thead>
          <tbody>
            {colors.map((color) => (
              <tr key={color}>
                <th style={{ ...thStyle, textAlign: "left" }}>{color || "—"}</th>
                {sizes.map((size) => {
                  const cell = cells.find((c) => (c.taille ?? "") === size && (c.couleur ?? "") === color);
                  const quantity = cell ? (stock?.get(cell.variant.id) ?? 0) : 0;
                  return (
                    <td key={size} style={tdStyle}>
                      {cell && (
                        <button
                          type="button"
                          style={{ ...secondaryButton, minWidth: 56, minHeight: 52, opacity: stock && quantity <= 0 ? 0.4 : 1 }}
                          disabled={!!stock && quantity <= 0}
                          aria-label={[size, color].filter(Boolean).join(" / ")}
                          onClick={() => onPick(cell.variant)}
                        >
                          {stock ? quantity : "…"}
                          {priced && <small style={{ display: "block" }}>{formatMoney(cell.variant.priceOverride ?? basePrice)}</small>}
                        </button>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <small style={{ color: "var(--color-text-muted)" }}>{t("habillement.pickerHint")}</small>
      </div>
    </div>
  );
}

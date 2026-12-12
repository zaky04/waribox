import type { MoleculeProduct } from "@gestion-boutique/core";
import { useTranslation } from "react-i18next";
import { primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";

interface Props {
  title: string;
  items: MoleculeProduct[];
  onAdd: (product: MoleculeProduct["product"], variantId: number) => void;
  /** Absent pour le résultat d'une recherche : vider la recherche le ferme. */
  onClose?: () => void;
}

// Produits d'une molécule avec leur stock. Rien n'est remplacé d'office : le pharmacien ajoute ce qu'il choisit.
export function MoleculeList({ title, items, onAdd, onClose }: Props) {
  const { t } = useTranslation();
  return (
    <div style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 8, margin: "6px 0", fontSize: 13 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
        <strong>{title}</strong>
        {onClose && (
          <button type="button" aria-label={t("common.close")} onClick={onClose} style={{ background: "transparent", border: "none", color: "var(--color-text-muted)", cursor: "pointer" }}>
            ✕
          </button>
        )}
      </div>
      {items.length === 0 ? (
        <p style={{ margin: "4px 0 0", color: "var(--color-text-muted)" }}>{t("pharmacy.noEquivalent")}</p>
      ) : (
        <>
          <p style={{ margin: "2px 0 4px", color: "var(--color-text-muted)" }}>{t("pharmacy.choiceHint")}</p>
          {items.flatMap(({ product, offers }) =>
            offers.map((offer) => (
              <div key={offer.variantId} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "3px 0" }}>
                <span style={{ flex: 1, minWidth: 140, overflowWrap: "anywhere" }}>
                  {offer.presentation ? `${product.name} (${offer.presentation})` : product.name}
                  <span style={{ color: "var(--color-text-muted)" }}>
                    {" — "}
                    {[product.dci, product.dosage, product.dosageForm, product.laboratory, formatMoney(offer.price)].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span style={{ color: offer.shelfStock > 0 ? "var(--color-success)" : offer.otherStock > 0 ? "var(--color-warning)" : "var(--color-danger)" }}>
                  {offer.shelfStock > 0
                    ? t("pharmacy.inStock", { count: offer.shelfStock })
                    : offer.otherStock > 0
                      ? t("pharmacy.inReserve", { count: offer.otherStock })
                      : t("pharmacy.outOfStock")}
                </span>
                <button
                  type="button"
                  disabled={offer.shelfStock <= 0}
                  onClick={() => onAdd(product, offer.variantId)}
                  style={{ ...primaryButtonStyle, padding: "2px 10px", fontSize: 12, opacity: offer.shelfStock <= 0 ? 0.5 : 1 }}
                >
                  {t("pharmacy.addEquivalent")}
                </button>
              </div>
            )),
          )}
        </>
      )}
    </div>
  );
}

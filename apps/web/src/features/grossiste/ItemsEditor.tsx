import type { SellableArticle } from "@gestion-boutique/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { inputStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";

export interface Line {
  variantId: number;
  quantity: number;
}

/** Liste d'articles et de quantités (commande, marchandises chargées en plus, vente en route). */
export function ItemsEditor({ articles, lines, onChange, label }: { articles: SellableArticle[]; lines: Line[]; onChange: (lines: Line[]) => void; label: string }) {
  const { t } = useTranslation();
  const [variantId, setVariantId] = useState("");
  const [quantity, setQuantity] = useState("1");
  const article = (id: number) => articles.find((a) => a.variantId === id);

  const add = () => {
    const id = Number(variantId);
    const qty = Number(quantity);
    if (!id || !(qty > 0)) return;
    const existing = lines.find((l) => l.variantId === id);
    onChange(existing ? lines.map((l) => (l === existing ? { ...l, quantity: l.quantity + qty } : l)) : [...lines, { variantId: id, quantity: qty }]);
    setVariantId("");
    setQuantity("1");
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <span style={{ fontSize: 13 }}>{label}</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <select style={{ ...inputStyle, flex: 1, minWidth: 160, marginTop: 0 }} aria-label={label} value={variantId} onChange={(e) => setVariantId(e.target.value)}>
          <option value="">{t("grossiste.common.pickArticle")}</option>
          {articles.map((a) => (
            <option key={a.variantId} value={a.variantId}>
              {a.name} — {formatMoney(a.price)} ({t("grossiste.common.available", { count: a.available })})
            </option>
          ))}
        </select>
        <input type="number" min="0" step="any" style={{ ...inputStyle, width: 90, marginTop: 0 }} aria-label={t("grossiste.common.quantity")} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        <button type="button" style={secondaryButtonStyle} onClick={add} disabled={!variantId}>
          {t("grossiste.common.add")}
        </button>
      </div>
      {lines.map((l) => (
        <div key={l.variantId} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
          <span>
            {l.quantity} × {article(l.variantId)?.name}
          </span>
          <button type="button" style={secondaryButtonStyle} onClick={() => onChange(lines.filter((x) => x.variantId !== l.variantId))}>
            {t("grossiste.common.remove")}
          </button>
        </div>
      ))}
    </div>
  );
}

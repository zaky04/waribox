import { orderLineKey, priceGrossisteLines, type Packaging, type SellableArticle, type Wholesale } from "@gestion-boutique/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { inputStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";

export interface Line {
  variantId: number;
  /** En unités de base, carton ou non. */
  quantity: number;
  packagingId?: number;
}

export interface Pricing {
  packagings: Packaging[];
  wholesale: Wholesale[];
}

/** « 2 × Carton (12) Huile » ou « 5 × Huile ». */
export function lineLabel(line: { quantity: number; pack?: { name: string; factor: number } }, name: string, t: (key: string, values: Record<string, unknown>) => string): string {
  if (!line.pack) return `${line.quantity} × ${name}`;
  const count = Math.round((line.quantity / line.pack.factor) * 1000) / 1000;
  return `${count} × ${t("grossiste.common.pack", { name: line.pack.name, factor: line.pack.factor })} ${name}`;
}

/** Total des lignes aux prix de la vente ; null si un conditionnement a disparu depuis la saisie. */
export function pricedLines(pricing: Pricing, articles: SellableArticle[], lines: Line[]) {
  try {
    return priceGrossisteLines(pricing, articles, lines);
  } catch {
    return null;
  }
}

export const linesTotal = (lines: { quantity: number; unitPrice: number }[]) => lines.reduce((sum, l) => sum + Math.round(l.quantity * l.unitPrice * 100) / 100, 0);

/** Liste d'articles et de quantités (commande, marchandises chargées en plus, vente en route). */
export function ItemsEditor({ articles, pricing, lines, onChange, label }: { articles: SellableArticle[]; pricing: Pricing; lines: Line[]; onChange: (lines: Line[]) => void; label: string }) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState("");
  const [quantity, setQuantity] = useState("1");
  const article = (id: number) => articles.find((a) => a.variantId === id);
  const pack = (id?: number) => pricing.packagings.find((p) => p.id === id);
  const priced = pricedLines(pricing, articles, lines);

  const add = () => {
    const [variantId, packagingId] = choice.split(":").map(Number);
    const factor = pack(packagingId)?.factor ?? 1;
    const qty = Number(quantity) * factor;
    if (!variantId || !(qty > 0)) return;
    const line: Line = { variantId, quantity: qty, ...(packagingId ? { packagingId } : {}) };
    const existing = lines.find((l) => orderLineKey(l) === orderLineKey(line));
    onChange(existing ? lines.map((l) => (l === existing ? { ...l, quantity: l.quantity + qty } : l)) : [...lines, line]);
    setChoice("");
    setQuantity("1");
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <span style={{ fontSize: 13 }}>{label}</span>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <select style={{ ...inputStyle, flex: 1, minWidth: 160, marginTop: 0 }} aria-label={label} value={choice} onChange={(e) => setChoice(e.target.value)}>
          <option value="">{t("grossiste.common.pickArticle")}</option>
          {articles.flatMap((a) => [
            <option key={a.variantId} value={a.variantId}>
              {a.name} — {formatMoney(a.price)} ({t("grossiste.common.available", { count: a.available })})
            </option>,
            ...pricing.packagings
              .filter((p) => p.variantId === a.variantId)
              .map((p) => (
                <option key={`${a.variantId}:${p.id}`} value={`${a.variantId}:${p.id}`}>
                  {a.name} — {t("grossiste.common.pack", { name: p.name, factor: p.factor })} — {formatMoney(p.price)}
                </option>
              )),
          ])}
        </select>
        <input type="number" min="0" step="any" style={{ ...inputStyle, width: 90, marginTop: 0 }} aria-label={t("grossiste.common.quantity")} value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        <button type="button" style={secondaryButtonStyle} onClick={add} disabled={!choice}>
          {t("grossiste.common.add")}
        </button>
      </div>
      {lines.map((l) => {
        const p = pack(l.packagingId);
        const price = priced?.find((x) => orderLineKey(x) === orderLineKey(l));
        const wholesale = !l.packagingId && price && price.unitPrice < (article(l.variantId)?.price ?? 0);
        return (
          <div key={orderLineKey(l)} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between" }}>
            <span>
              {lineLabel({ quantity: l.quantity, pack: p }, article(l.variantId)?.name ?? "", t)}
              {price ? ` — ${formatMoney(linesTotal([price]))}` : ""}
              {wholesale && <small style={{ color: "var(--color-success)" }}> {t("grossiste.common.wholesale")}</small>}
            </span>
            <button type="button" style={secondaryButtonStyle} onClick={() => onChange(lines.filter((x) => orderLineKey(x) !== orderLineKey(l)))}>
              {t("grossiste.common.remove")}
            </button>
          </div>
        );
      })}
    </div>
  );
}

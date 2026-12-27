import { breakdownChange } from "@gestion-boutique/core";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { getCurrency } from "@gestion-boutique/i18n";
import { formatAmount, formatMoney } from "../lib/format";
import { amountStyle } from "./sharedStyles";

// La monnaie à rendre, dessinée billet par billet et pièce par pièce (caisse simplifiée et vente de gaz).
export function ChangeIcons({ amount }: { amount: number }) {
  const { t } = useTranslation();
  const currency = getCurrency();
  const { parts, rest } = useMemo(() => breakdownChange(amount, currency.denominations), [amount, currency]);
  if (parts.length === 0 && rest === 0) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center", justifyContent: "center" }}>
      {parts.map((part, i) => {
        const isCoin = part.value <= currency.coinsUpTo;
        return (
          <span key={part.value} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span
              aria-hidden="true"
              style={{
                ...amountStyle,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: isCoin ? 52 : 96,
                height: isCoin ? 52 : 52,
                boxSizing: "border-box",
                borderRadius: isCoin ? "50%" : 8,
                border: "2px solid var(--color-rule-strong)",
                background: `var(--tint-${(i % 5) + 1})`,
                color: "var(--color-text)",
                fontSize: part.value >= 10000 ? 15 : 17,
                fontWeight: 700,
              }}
            >
              {formatAmount(part.value).replace(/[.,]00$/, "")}
            </span>
            {part.count > 1 && <span style={{ ...amountStyle, fontSize: 22, fontWeight: 700 }}>×{part.count}</span>}
          </span>
        );
      })}
      {rest > 0 && <span style={{ ...amountStyle, fontSize: 16, color: "var(--color-text-muted)" }}>{t("simpleCash.rest", { amount: formatMoney(rest) })}</span>}
    </div>
  );
}


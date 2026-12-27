import { isRelayDevice, listOpenVouchers, type VoucherSummary } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import { cardStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import type { SalePanelProps } from "../../modules/salePanel";

/** Écran Ventes : régler tout ou partie de la vente avec un avoir. N'apparaît que s'il en reste à utiliser. */
export function VoucherSalePanel({ onChange, onCovered }: SalePanelProps) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [vouchers, setVouchers] = useState<VoucherSummary[]>([]);
  const [number, setNumber] = useState("");

  useEffect(() => {
    // Le panier a pu être vidé puis rempli : l'écran Ventes ne doit pas garder un avoir qui n'est plus affiché.
    onChange(undefined);
    onCovered?.(0);
    if (isRelayDevice()) return;
    void listOpenVouchers(db).then(setVouchers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db]);

  const pick = (value: string) => {
    setNumber(value);
    onChange(value ? { voucher: value } : undefined);
    onCovered?.(vouchers.find((v) => v.number === value)?.balance ?? 0);
  };

  if (vouchers.length === 0) return null;
  return (
    <div style={{ ...cardStyle, alignItems: "stretch", gap: 6, marginTop: 0 }}>
      <strong>{t("habillement.vouchers.payTitle")}</strong>
      <SearchableSelect
        value={number}
        onChange={pick}
        options={vouchers.map((v) => ({
          value: v.number,
          label: [v.number, v.customerName, formatMoney(v.balance)].filter(Boolean).join(" · "),
        }))}
        emptyLabel={t("habillement.vouchers.none")}
        placeholder={t("habillement.vouchers.search")}
      />
    </div>
  );
}

import { looksLikeMistypedImei, parseSerialList, splitDualSerial } from "@gestion-boutique/core";
import { useTranslation } from "react-i18next";
import { inputStyle } from "../../components/sharedStyles";

/** Saisie (ou lecture au scanner, une par ligne) de numéros de série / IMEI, avec le compte attendu. */
export function SerialTextInput({
  value,
  onChange,
  expected,
  label,
}: {
  value: string;
  onChange: (next: string) => void;
  expected?: number;
  label: string;
}) {
  const { t } = useTranslation();
  const serials = parseSerialList(value);
  const mistyped = serials.flatMap(splitDualSerial).filter(looksLikeMistypedImei);
  return (
    <label style={{ display: "block", fontSize: 13 }}>
      {label}
      <textarea
        style={{ ...inputStyle, fontFamily: "var(--font-mono)", minWidth: 180 }}
        rows={Math.min(6, Math.max(2, serials.length + 1))}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={t("telephonie.serials.placeholder")}
      />
      <span style={{ color: "var(--color-text-muted)" }}>
        {expected === undefined
          ? t("telephonie.serials.count", { count: serials.length })
          : t("telephonie.serials.countOf", { entered: serials.length, expected })}
      </span>
      {mistyped.length > 0 && (
        <span style={{ display: "block", color: "var(--color-warning)" }}>{t("telephonie.serials.mistyped", { serials: mistyped.join(", ") })}</span>
      )}
    </label>
  );
}

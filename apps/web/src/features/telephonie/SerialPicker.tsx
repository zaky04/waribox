import { joinSerials, listUnitsInStock, normalizeSerial, type TelephonieUnit } from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle } from "../../components/sharedStyles";

export interface PickedSerial {
  variantId: number;
  serial: string;
}

export interface SerialLine {
  variantId: number;
  name: string;
  quantity: number;
}

/** Choix à la caisse des appareils qui partent : autant de numéros que la quantité de chaque ligne suivie. */
export function SerialPicker({
  lines,
  selected,
  onChange,
}: {
  lines: SerialLine[];
  selected: PickedSerial[];
  onChange: (next: PickedSerial[]) => void;
}) {
  const { t } = useTranslation();
  const db = useDatabase();
  const [units, setUnits] = useState<Record<number, TelephonieUnit[]>>({});
  const [filter, setFilter] = useState<Record<number, string>>({});
  const ids = lines.map((l) => l.variantId).join(",");

  useEffect(() => {
    let cancelled = false;
    void Promise.all(lines.map(async (l) => [l.variantId, await listUnitsInStock(db, l.variantId)] as const)).then((rows) => {
      if (!cancelled) setUnits(Object.fromEntries(rows));
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [db, ids]);

  const toggle = (variantId: number, serial: string) =>
    onChange(
      selected.some((s) => s.serial === serial) ? selected.filter((s) => s.serial !== serial) : [...selected, { variantId, serial }],
    );

  return (
    <div style={{ border: "1px solid var(--color-warning)", borderRadius: "var(--radius-md)", padding: 10, display: "grid", gap: 10 }}>
      <strong style={{ color: "var(--color-warning)", fontSize: 13 }}>{t("telephonie.picker.title")}</strong>
      {lines.map((line) => {
        const picked = selected.filter((s) => s.variantId === line.variantId);
        const term = normalizeSerial(filter[line.variantId] ?? "");
        const all = units[line.variantId] ?? [];
        // Les cochés restent visibles quel que soit le filtre ; les autres sont limités pour ne pas noyer l'écran.
        const others = all.filter((u) => !picked.some((s) => s.serial === u.serial) && (u.serial.includes(term) || (u.serial2 ?? "").includes(term))).slice(0, 8);
        const shown = [...all.filter((u) => picked.some((s) => s.serial === u.serial)), ...others];
        return (
          <div key={line.variantId} style={{ fontSize: 14 }}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span>{line.name}</span>
              <strong style={{ color: picked.length === line.quantity ? "var(--color-success)" : "var(--color-danger)" }}>
                {picked.length}/{line.quantity}
              </strong>
            </div>
            {all.length === 0 ? (
              <p style={{ margin: "4px 0", color: "var(--color-danger)", fontSize: 13 }}>{t("telephonie.picker.none")}</p>
            ) : (
              <>
                {all.length > 8 && (
                  <input
                    style={inputStyle}
                    value={filter[line.variantId] ?? ""}
                    onChange={(e) => setFilter((f) => ({ ...f, [line.variantId]: e.target.value }))}
                    placeholder={t("telephonie.picker.filter")}
                  />
                )}
                {shown.map((unit) => (
                  <label key={unit.id} style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0", fontFamily: "var(--font-mono)" }}>
                    <input type="checkbox" checked={picked.some((s) => s.serial === unit.serial)} onChange={() => toggle(line.variantId, unit.serial)} />
                    {joinSerials(unit.serial, unit.serial2)}
                  </label>
                ))}
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

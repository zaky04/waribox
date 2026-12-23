import { isRelayDevice, listCustomers, listMeasurements, saveMeasurements, type Measure, type MeasurementSheet } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";
import { control, fieldStyle, muted, rowStyle, secondaryButton } from "./styles";

export function CoutureMeasuresPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [sheets, setSheets] = useState<MeasurementSheet[]>([]);
  const [customers, setCustomers] = useState<Awaited<ReturnType<typeof listCustomers>>>([]);
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<{ customerId: string; person: string; values: Measure[]; notes: string; existing: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const relay = isRelayDevice();

  const refresh = useCallback(async () => {
    const [rows, people] = await Promise.all([listMeasurements(db), listCustomers(db)]);
    setSheets(rows);
    setCustomers(people);
  }, [db]);
  useEffect(() => { void refresh(); }, [refresh]);

  const nameOf = (id: number) => customers.find((c) => c.id === id)?.fullName ?? "";

  const edit = (sheet?: MeasurementSheet) => {
    setError(null);
    setEditing(
      sheet
        ? { customerId: String(sheet.customerId), person: sheet.person, values: [...sheet.values, { name: "", value: "" }], notes: sheet.notes ?? "", existing: true }
        : { customerId: "", person: "", values: t("couture.measures.defaults").split("|").map((name) => ({ name, value: "" })), notes: "", existing: false },
    );
  };

  const setValue = (index: number, patch: Partial<Measure>) =>
    setEditing((e) => e && { ...e, values: e.values.map((v, i) => (i === index ? { ...v, ...patch } : v)) });

  const shown = sheets.filter((s) => `${nameOf(s.customerId)} ${s.person}`.toLowerCase().includes(search.trim().toLowerCase()));

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("couture.measures.title")}</h2>
      <p style={muted}>{t(relay ? "couture.orders.relay" : "couture.measures.hint")}</p>
      {editing ? (
        <form
          style={{ ...cardStyle, alignItems: "stretch", gap: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            setError(null);
            saveMeasurements(db, { customerId: Number(editing.customerId), person: editing.person, values: editing.values, notes: editing.notes, userId: user.id }, user.permissions)
              .then(async () => {
                await refresh();
                setEditing(null);
              })
              .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)));
          }}
        >
          <div style={rowStyle}>
            <label style={fieldStyle}>
              {t("couture.measures.customer")}
              <select style={control} value={editing.customerId} disabled={editing.existing} required onChange={(e) => setEditing({ ...editing, customerId: e.target.value })}>
                <option value="">{t("couture.orders.choose")}</option>
                {customers.map((c) => <option key={c.id} value={c.id}>{c.fullName}{c.phone ? ` · ${c.phone}` : ""}</option>)}
              </select>
            </label>
            <label style={fieldStyle}>
              {t("couture.measures.person")}
              <input style={control} value={editing.person} disabled={editing.existing} onChange={(e) => setEditing({ ...editing, person: e.target.value })} />
            </label>
          </div>
          {editing.values.map((v, i) => (
            <div key={i} style={rowStyle}>
              <input style={{ ...control, width: 200 }} aria-label={t("couture.measures.name")} placeholder={t("couture.measures.name")} value={v.name} onChange={(e) => setValue(i, { name: e.target.value })} />
              <input style={{ ...control, width: 110 }} aria-label={`${t("couture.measures.value")} ${v.name}`} placeholder={t("couture.measures.value")} inputMode="decimal" value={v.value} onChange={(e) => setValue(i, { value: e.target.value })} />
            </div>
          ))}
          <div><button type="button" style={secondaryButton} onClick={() => setEditing({ ...editing, values: [...editing.values, { name: "", value: "" }] })}>{t("couture.measures.add")}</button></div>
          <label style={fieldStyle}>
            {t("couture.measures.notes")}
            <textarea style={control} rows={2} value={editing.notes} onChange={(e) => setEditing({ ...editing, notes: e.target.value })} />
          </label>
          {error && <p role="alert" style={{ color: "var(--color-danger)" }}>{error}</p>}
          <div style={rowStyle}>
            <button type="submit" style={primaryButtonStyle}>{t("couture.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setEditing(null)}>{t("couture.common.cancel")}</button>
          </div>
        </form>
      ) : (
        <>
          <div style={rowStyle}>
            {!relay && <button type="button" style={primaryButtonStyle} onClick={() => edit()}>{t("couture.measures.new")}</button>}
            <input style={{ ...control, width: 240 }} type="search" aria-label={t("couture.measures.search")} placeholder={t("couture.measures.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          {shown.length === 0 && <p>{t("couture.measures.empty")}</p>}
          {shown.map((s) => (
            <div key={s.id} style={{ ...cardStyle, alignItems: "stretch", gap: 4 }}>
              <strong>{nameOf(s.customerId)}{s.person ? ` — ${s.person}` : ""}</strong>
              <span>{s.values.map((v) => `${v.name} ${v.value}`).join(" · ")}</span>
              {s.notes && <span style={muted}>{s.notes}</span>}
              {!relay && <div><button type="button" style={secondaryButton} onClick={() => edit(s)}>{t("couture.measures.edit")}</button></div>}
            </div>
          ))}
        </>
      )}
    </div>
  );
}

import { cancelFlockCare, completeFlockCare, planFlockCare, reopenFlockCare, todayISO, type FlockView } from "@gestion-boutique/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";
import { secondaryButton } from "../supermarche/common";
import { careStatus, frDay } from "./careStatus";

const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" } as const;
const field = { flex: "1 1 160px" } as const;
const muted = { color: "var(--color-text-muted)", fontSize: 13 } as const;

const DAY_MS = 86_400_000;
/** Jour d'arrivée = jour 1. */
const dayOfAge = (arrivalDate: string, age: number) => new Date(Date.parse(arrivalDate) + (age - 1) * DAY_MS).toISOString().slice(0, 10);
const ageOfDay = (arrivalDate: string, day: string) => Math.floor((Date.parse(day) - Date.parse(arrivalDate)) / DAY_MS) + 1;

export function CareSection({ flock, saving, run }: { flock: FlockView; saving: boolean; run: (fn: () => Promise<unknown>, done: string) => Promise<boolean> }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const permissions = user?.permissions ?? {};
  const [name, setName] = useState("");
  const [age, setAge] = useState("");
  const [dueDay, setDueDay] = useState("");
  const [removing, setRemoving] = useState<number | null>(null);
  const open = !flock.closedAt;

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await run(() => planFlockCare(db, { flockId: flock.id, name, dueDay, userId: user?.id }, permissions), t("volaille.care.added"));
    if (ok) {
      setName("");
      setAge("");
      setDueDay("");
    }
  };

  return (
    <div style={{ ...cardStyle, marginTop: 12, display: "flex", flexDirection: "column", gap: 10 }}>
      <strong>{t("volaille.care.title")}</strong>
      <span style={muted}>{t("volaille.care.hint")}</span>
      {flock.care.length === 0 && <span>{t("volaille.care.empty")}</span>}
      {flock.care.map((c) => {
        const status = careStatus(c);
        return (
          <div key={c.id} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
            <div style={{ flex: "1 1 180px" }}>
              <strong>{c.name}</strong>
              <div style={muted}>{t("volaille.care.due", { date: frDay(c.dueDay), age: ageOfDay(flock.arrivalDate, c.dueDay) })}</div>
              <div style={status === "late" ? { color: "var(--color-danger)", fontWeight: 600 } : muted}>
                {c.doneDay ? t("volaille.care.doneOn", { date: frDay(c.doneDay) }) : t(`volaille.care.status.${status}`)}
              </div>
            </div>
            {open && (
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {c.doneDay ? (
                  <button type="button" style={secondaryButton} disabled={saving} onClick={() => void run(() => reopenFlockCare(db, { careId: c.id, userId: user?.id }, permissions), t("volaille.saved"))}>{t("volaille.care.reopen")}</button>
                ) : removing === c.id ? (
                  <>
                    <button type="button" style={primaryButtonStyle} disabled={saving} onClick={() => void run(() => cancelFlockCare(db, { careId: c.id, userId: user?.id }, permissions), t("volaille.saved"))}>{t("volaille.care.confirmRemove")}</button>
                    <button type="button" style={secondaryButton} onClick={() => setRemoving(null)}>{t("volaille.back2")}</button>
                  </>
                ) : (
                  <>
                    <button type="button" style={primaryButtonStyle} disabled={saving} onClick={() => void run(() => completeFlockCare(db, { careId: c.id, day: todayISO(), userId: user?.id }, permissions), t("volaille.care.done"))}>{t("volaille.care.markDone")}</button>
                    <button type="button" style={secondaryButton} onClick={() => setRemoving(c.id)}>{t("volaille.care.remove")}</button>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
      {open && (
        <form onSubmit={add} style={{ ...row, borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
          <label style={field}>
            {t("volaille.care.name")}
            <input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <label style={field}>
            {t("volaille.care.age")}
            <input
              style={inputStyle}
              type="number"
              min="1"
              step="1"
              inputMode="numeric"
              value={age}
              onChange={(e) => {
                setAge(e.target.value);
                const n = Number(e.target.value);
                setDueDay(Number.isInteger(n) && n > 0 && n < 2000 ? dayOfAge(flock.arrivalDate, n) : "");
              }}
            />
          </label>
          <label style={field}>
            {t("volaille.care.date")}
            <input
              style={inputStyle}
              type="date"
              min={flock.arrivalDate}
              value={dueDay}
              onChange={(e) => {
                setDueDay(e.target.value);
                setAge(e.target.value ? String(ageOfDay(flock.arrivalDate, e.target.value)) : "");
              }}
              required
            />
          </label>
          <button type="submit" style={primaryButtonStyle} disabled={saving}>{t("volaille.care.add")}</button>
        </form>
      )}
    </div>
  );
}

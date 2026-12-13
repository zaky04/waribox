import { listOpenFneCreditNotes, onFneQueued, recordFneCreditNoteReference, retryFneCreditNote, type FneCreditNote } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { formatDateTime } from "../../lib/dateTime";
import { formatAmount } from "../../lib/format";
import { useAuth } from "../auth/useAuth";

// Avoirs FNE pas encore certifiés (Paramètres → Facturation électronique).
export function FneCreditNotes() {
  const db = useDatabase();
  const { t } = useTranslation();
  const { user } = useAuth();
  const [notes, setNotes] = useState<FneCreditNote[]>([]);
  const [enteringId, setEnteringId] = useState<number | null>(null);
  const [reference, setReference] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => setNotes(await listOpenFneCreditNotes(db)), [db]);

  useEffect(() => {
    void refresh();
    // La file tourne en arrière-plan : on relit après qu'elle a eu le temps d'agir.
    const unsubscribe = onFneQueued(() => setTimeout(() => void refresh(), 3000));
    return unsubscribe;
  }, [refresh]);

  if (!user || notes.length === 0) return null;

  const run = async (action: () => Promise<void>) => {
    setError(null);
    try {
      await action();
      setEnteringId(null);
      setReference("");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("settings.fne.creditNotes.failure"));
    }
    await refresh();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <strong>{t("settings.fne.creditNotes.heading")}</strong>
      {notes.map((note) => (
        <div key={note.refundId} style={{ border: "1px solid var(--color-border)", borderRadius: 8, padding: 10, fontSize: 13 }}>
          <div>
            {note.saleNumber} · {formatAmount(note.total)} · {formatDateTime(note.createdAt)}
          </div>
          {note.invoiceReference && <div>{t("settings.fne.creditNotes.invoice", { reference: note.invoiceReference })}</div>}
          <div style={{ color: note.status === "pending" || note.status === "sending" ? "var(--color-text-muted)" : "var(--color-danger)" }}>
            {t(`settings.fne.creditNotes.status.${note.status}`)}
            {note.error ? ` (${note.error})` : ""}
          </div>
          {note.status !== "sending" && (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6, alignItems: "center" }}>
              {(note.status === "failed" || note.status === "uncertain") && (
                <button style={secondaryButtonStyle} onClick={() => run(() => retryFneCreditNote(db, note.refundId, user.id, user.permissions))}>
                  {note.status === "uncertain" ? t("settings.fne.creditNotes.resendChecked") : t("settings.fne.creditNotes.resend")}
                </button>
              )}
              {enteringId === note.refundId ? (
                <>
                  <input
                    style={{ ...inputStyle, maxWidth: 240 }}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    placeholder={t("settings.fne.creditNotes.referencePlaceholder")}
                  />
                  <button
                    style={secondaryButtonStyle}
                    onClick={() => run(() => recordFneCreditNoteReference(db, note.refundId, reference, user.id, user.permissions))}
                  >
                    {t("settings.fne.creditNotes.validate")}
                  </button>
                  <button style={secondaryButtonStyle} onClick={() => setEnteringId(null)}>
                    {t("settings.fne.creditNotes.cancel")}
                  </button>
                </>
              ) : (
                <button
                  style={secondaryButtonStyle}
                  onClick={() => {
                    setEnteringId(note.refundId);
                    setReference("");
                  }}
                >
                  {t("settings.fne.creditNotes.alreadyDone")}
                </button>
              )}
            </div>
          )}
        </div>
      ))}
      {error && <p style={{ color: "var(--color-danger)", fontSize: 13, margin: 0 }}>{error}</p>}
    </div>
  );
}

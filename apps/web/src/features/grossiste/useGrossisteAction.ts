import { useState } from "react";

// Une action à la fois : message de réussite ou d'erreur, puis rechargement.
export function useGrossisteAction(refresh: () => Promise<void>) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const act = async (action: () => Promise<unknown>, done?: string) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      if (done) setNotice(done);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      await refresh().catch((err) => setError(err instanceof Error ? err.message : String(err)));
      setSaving(false);
    }
  };
  return { act, error, notice, saving, setError };
}

import { createSalonService, hasPermission, listSalonServices, updateSalonService, type SalonServiceEntry } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

const EMPTY = { name: "", price: "", duration: "30" };

export function SalonServicesPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user } = useAuth();
  const [services, setServices] = useState<SalonServiceEntry[]>([]);
  // null = formulaire fermé ; "new" = création ; sinon la prestation corrigée.
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const canEdit = hasPermission(user?.permissions ?? {}, "manage_products");

  const refresh = useCallback(async () => setServices(await listSalonServices(db)), [db]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const open = (service: SalonServiceEntry | null) => {
    setEditing(service ? service.variantId : "new");
    setForm(service ? { name: service.name, price: String(service.price), duration: String(service.durationMinutes) } : EMPTY);
    setError(null);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSaving(true);
    setError(null);
    try {
      const values = { name: form.name, price: Number(form.price), durationMinutes: Number(form.duration) };
      if (editing === "new") await createSalonService(db, { ...values, createdBy: user.id }, user.permissions);
      else await approval.run((a) => updateSalonService(db, { ...values, variantId: editing!, userId: user.id, approval: a }, user.permissions));
      setEditing(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("salon.services.failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <main style={pageStyle}>
      <h2>{t("salon.services.title")}</h2>
      <p style={{ color: "var(--color-text-muted)" }}>{t("salon.services.hint")}</p>
      {canEdit && editing === null && (
        <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>
          {t("salon.services.new")}
        </button>
      )}
      {editing !== null && (
        <form style={cardStyle} onSubmit={submit}>
          <label>
            {t("salon.services.name")}
            <input style={inputStyle} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required autoFocus />
          </label>
          <label>
            {t("salon.services.price")}
            <input style={inputStyle} type="number" min="0" step="any" value={form.price} onChange={(e) => setForm({ ...form, price: e.target.value })} required />
          </label>
          <label>
            {t("salon.services.duration")}
            <input style={inputStyle} type="number" min="1" max="1440" step="1" value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.value })} required />
          </label>
          {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving}>
              {t("salon.common.save")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setEditing(null)}>
              {t("salon.common.cancel")}
            </button>
          </div>
        </form>
      )}
      {services.length === 0 ? (
        <p style={{ color: "var(--color-text-muted)" }}>{t("salon.services.empty")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("salon.services.name")}</th>
                <th style={thStyle}>{t("salon.services.price")}</th>
                <th style={thStyle}>{t("salon.services.duration")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {services.map((s) => (
                <tr key={s.variantId}>
                  <td style={tdStyle}>{s.name}</td>
                  <td style={tdStyle}>{formatMoney(s.price)}</td>
                  <td style={tdStyle}>{t("salon.services.minutes", { count: s.durationMinutes })}</td>
                  <td style={tdStyle}>
                    {canEdit && (
                      <button type="button" style={secondaryButtonStyle} onClick={() => open(s)}>
                        {t("salon.common.edit")}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}

import {
  getSettings,
  hasPermission,
  removeWashSize,
  saveWashSize,
  setWashLoyalty,
  setWashSizePrice,
  type SalonServiceEntry,
  type WashSize,
  type WashSizePrice,
} from "@gestion-boutique/core";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, primaryButtonStyle, secondaryButtonStyle } from "../../components/sharedStyles";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";

// Réglages propres au lavage sur la page Prestations : gabarits, tarifs par gabarit, lavage offert.

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

export function WashSizesCard({ sizes, canEdit, onChanged }: { sizes: WashSize[]; canEdit: boolean; onChanged: () => Promise<void> }) {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const act = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      await onChanged();
    } catch (err) {
      setError(errorText(err, t("salon.services.failed")));
    }
  };

  return (
    <div style={{ ...cardStyle, gap: 8 }}>
      <h3 style={{ margin: 0 }}>{t("lavage.sizes.title")}</h3>
      <small style={{ color: "var(--color-text-muted)" }}>{t("lavage.sizes.hint")}</small>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {sizes.map((s) => (
          <span key={s.id} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            {s.name}
            {canEdit && (
              <button
                type="button"
                style={secondaryButtonStyle}
                aria-label={t("lavage.sizes.remove", { name: s.name })}
                onClick={() => user && window.confirm(t("lavage.sizes.confirmRemove", { name: s.name })) && void act(() => removeWashSize(db, { sizeId: s.id, userId: user.id }, user.permissions))}
              >
                ×
              </button>
            )}
          </span>
        ))}
      </div>
      {canEdit && (
        <form
          style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            void act(async () => {
              await saveWashSize(db, { name, userId: user.id }, user.permissions);
              setName("");
            });
          }}
        >
          <label style={{ flex: 1, minWidth: 160 }}>
            {t("lavage.sizes.name")}
            <input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} required />
          </label>
          <button type="submit" style={secondaryButtonStyle}>
            {t("lavage.sizes.add")}
          </button>
        </form>
      )}
      {error && <p style={{ color: "var(--color-danger)", margin: 0 }}>{error}</p>}
    </div>
  );
}

export function WashSizePricesForm({
  service,
  sizes,
  prices,
  onClose,
  onSaved,
}: {
  service: SalonServiceEntry;
  sizes: WashSize[];
  prices: WashSizePrice[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user } = useAuth();
  const current = (sizeId: number) => prices.find((p) => p.serviceVariantId === service.variantId && p.sizeId === sizeId)?.price;
  const [values, setValues] = useState<Record<number, string>>(() => Object.fromEntries(sizes.map((s) => [s.id, String(current(s.id) ?? "")])));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSaving(true);
    setError(null);
    try {
      for (const size of sizes) {
        const price = values[size.id] ? Number(values[size.id]) : null;
        if (price === (current(size.id) ?? null)) continue;
        await approval.run((a) => setWashSizePrice(db, { serviceVariantId: service.variantId, sizeId: size.id, price, userId: user.id, approval: a }, user.permissions));
      }
      await onSaved();
    } catch (err) {
      setError(errorText(err, t("salon.services.failed")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form style={cardStyle} onSubmit={submit}>
      <h3 style={{ margin: 0 }}>{t("lavage.sizes.pricesOf", { name: service.name })}</h3>
      {sizes.map((s) => (
        <label key={s.id}>
          {t("lavage.sizes.priceFor", { name: s.name })}
          <input
            type="number"
            min="0"
            step="any"
            style={inputStyle}
            value={values[s.id] ?? ""}
            placeholder={`${t("lavage.sizes.samePrice")} : ${service.price}`}
            onChange={(e) => setValues({ ...values, [s.id]: e.target.value })}
          />
        </label>
      ))}
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="submit" style={primaryButtonStyle} disabled={saving}>
          {t("salon.common.save")}
        </button>
        <button type="button" style={secondaryButtonStyle} onClick={onClose}>
          {t("salon.common.cancel")}
        </button>
      </div>
    </form>
  );
}

export function WashLoyaltyCard() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user } = useAuth();
  const [every, setEvery] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const allowed = hasPermission(user?.permissions ?? {}, "manage_settings");

  useEffect(() => {
    void getSettings(db).then((s) => setEvery(String(s.washFreeEvery)));
  }, [db]);

  if (!allowed) return null;
  return (
    <form
      style={{ ...cardStyle, gap: 8 }}
      onSubmit={async (e) => {
        e.preventDefault();
        if (!user) return;
        setMessage(null);
        try {
          await setWashLoyalty(db, { every: Number(every) || 0, userId: user.id }, user.permissions);
          setMessage({ ok: true, text: t("lavage.loyalty.saved") });
        } catch (err) {
          setMessage({ ok: false, text: errorText(err, t("salon.services.failed")) });
        }
      }}
    >
      <h3 style={{ margin: 0 }}>{t("lavage.loyalty.title")}</h3>
      <small style={{ color: "var(--color-text-muted)" }}>{t("lavage.loyalty.hint")}</small>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
        <label style={{ flex: 1, minWidth: 160 }}>
          {t("lavage.loyalty.every")}
          <input type="number" min="0" max="100" step="1" style={inputStyle} value={every} onChange={(e) => setEvery(e.target.value)} />
        </label>
        <button type="submit" style={secondaryButtonStyle}>
          {t("salon.common.save")}
        </button>
      </div>
      {message && <p style={{ color: message.ok ? "var(--color-success)" : "var(--color-danger)", margin: 0 }}>{message.text}</p>}
    </form>
  );
}

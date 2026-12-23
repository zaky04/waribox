import { isGasManagerRestricted, restrictGasManager } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { secondaryButtonStyle } from "../../components/sharedStyles";
import { useAuth } from "../auth/useAuth";

export function GasManagerRightsBlock() {
  const db = useDatabase();
  const { t } = useTranslation();
  const { user } = useAuth();
  const [restricted, setRestricted] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => setRestricted(await isGasManagerRestricted(db)), [db]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!user?.permissions.manage_users || restricted === null) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "flex-start" }}>
      <strong>{t("gas.managerRights.title")}</strong>
      <span style={{ fontSize: 13, color: "var(--color-text-muted)" }}>{t("gas.managerRights.hint")}</span>
      {restricted ? (
        <span role="status">{t("gas.managerRights.done")}</span>
      ) : (
        <button
          type="button"
          style={secondaryButtonStyle}
          onClick={async () => {
            setError(null);
            try {
              await restrictGasManager(db, { userId: user.id }, user.permissions);
              await refresh();
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
            }
          }}
        >
          {t("gas.managerRights.apply")}
        </button>
      )}
      {error && <span role="alert" style={{ color: "var(--color-danger)" }}>{error}</span>}
    </div>
  );
}

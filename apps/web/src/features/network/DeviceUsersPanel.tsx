import { getRoleDisplayName, type DeviceUser } from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNetwork } from "./NetworkProvider";

const buttonStyle = {
  background: "transparent",
  border: "1px solid var(--color-border)",
  color: "var(--color-text)",
  borderRadius: 8,
  padding: "4px 10px",
  cursor: "pointer",
  fontSize: 12.5,
};

/** Sur le Maître : qui se sert d'un appareil relié (voir core/sync/deviceAccess.ts). */
export function DeviceUsersPanel({ device, onClose }: { device: { deviceId: string; name: string }; onClose: () => void }) {
  const { t } = useTranslation();
  const { deviceUsers, setDeviceUser, resetIdentity } = useNetwork().master;
  const [users, setUsers] = useState<DeviceUser[]>([]);
  const [resetDone, setResetDone] = useState(false);

  const refresh = useCallback(() => deviceUsers(device.deviceId).then(setUsers), [deviceUsers, device.deviceId]);
  useEffect(() => {
    setResetDone(false);
    void refresh();
  }, [refresh]);

  return (
    <div style={{ marginTop: 12, border: "1px solid var(--color-border)", borderRadius: 8, padding: 12, display: "grid", gap: 8 }}>
      <strong style={{ fontSize: 14 }}>{t("network.master.users.title", { name: device.name })}</strong>
      <p style={{ margin: 0, fontSize: 12.5, color: "var(--color-text-muted)" }}>{t("network.master.users.hint")}</p>
      {users.map((u) => (
        <label key={u.userId} style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 13 }}>
          <input
            type="checkbox"
            checked={u.allowed}
            onChange={(e) => void setDeviceUser(device.deviceId, u.userId, e.target.checked).then(refresh)}
          />
          <span>
            {u.fullName} — {getRoleDisplayName(u.roleName)}
            {u.sensitive && <span style={{ color: "var(--color-danger)" }}> ({t("network.master.users.sensitive")})</span>}
          </span>
        </label>
      ))}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button style={buttonStyle} onClick={onClose}>
          {t("network.master.users.close")}
        </button>
        <button
          style={buttonStyle}
          onClick={() => {
            if (window.confirm(t("network.master.users.resetConfirm"))) void resetIdentity(device.deviceId).then(() => setResetDone(true));
          }}
        >
          {t("network.master.users.reset")}
        </button>
      </div>
      {resetDone && (
        <p role="status" style={{ margin: 0, fontSize: 12.5 }}>
          {t("network.master.users.resetDone")}
        </p>
      )}
    </div>
  );
}

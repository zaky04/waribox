import { MasterPairingPayload } from "@gestion-boutique/network";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { inputStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { useDeviceIdentityStore } from "../../stores/deviceIdentity";
import { useDeviceRoleStore } from "../../stores/deviceRole";
import { BarcodeCameraScanner, isCameraScanSupported } from "../sales/BarcodeCameraScanner";
import { isDesktopTauriRuntime } from "../settings/tauriRuntime";
import { DeviceUsersPanel } from "./DeviceUsersPanel";
import { useNetwork } from "./NetworkProvider";
import { formatDateTime } from "../../lib/dateTime";
import { getPairedMasterId } from "@gestion-boutique/core";
import { confirmReplaceLocalData } from "./joinSafety";
import { identifyMaster } from "./lanScan";

const secondaryButtonStyle = {
  background: "transparent",
  border: "1px solid var(--color-border)",
  color: "var(--color-text)",
  borderRadius: 8,
  padding: "8px 14px",
  cursor: "pointer",
  fontSize: 14,
};

function RoleChoice() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { deviceName, setDeviceName } = useDeviceIdentityStore();
  const { setRole } = useDeviceRoleStore();
  const desktop = isDesktopTauriRuntime();

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("network.intro")}</p>
      <label>
        {t("network.deviceName")}
        <input
          style={inputStyle}
          value={deviceName}
          onChange={(e) => setDeviceName(e.target.value)}
          placeholder={t("network.deviceNamePlaceholder")}
        />
      </label>
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
        {desktop && (
          <button style={primaryButtonStyle} onClick={() => setRole("master")}>
            {t("network.becomeMaster")}
          </button>
        )}
        <button
          style={{
            ...primaryButtonStyle,
            background: "var(--color-bg)",
            color: "var(--color-text)",
            border: "1px solid var(--color-border)",
            boxShadow: "none",
          }}
          onClick={async () => {
            // Se relier remplace les données de l'appareil : prévenir et sauvegarder d'abord.
            if (await confirmReplaceLocalData(db, t, "network.joinConfirm")) setRole("worker");
          }}
        >
          {t("network.joinNetwork")}
        </button>
      </div>
      {!desktop && <p style={{ color: "var(--color-text-muted)", fontSize: 12, margin: 0 }}>{t("network.masterDesktopOnly")}</p>}
    </div>
  );
}

function MasterView() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { deviceId, deviceName } = useDeviceIdentityStore();
  const { setRole } = useDeviceRoleStore();
  const { running, starting, pairingPayload, workers, offline, revoked, error, renewed, start, stop, renewToken, revokeWorker, allowDeviceAgain } =
    useNetwork().master;
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [usersOf, setUsersOf] = useState<{ deviceId: string; name: string } | null>(null);
  const usersButton = (deviceId: string, name: string) => (
    <button style={{ ...secondaryButtonStyle, padding: "4px 10px", fontSize: 12.5 }} onClick={() => setUsersOf({ deviceId, name })}>
      {t("network.master.users.button")}
    </button>
  );

  const copyManualInfo = async () => {
    if (!pairingPayload) return;
    const text = [
      `${t("network.worker.host")}: ${pairingPayload.host}`,
      `${t("network.worker.port")}: ${pairingPayload.port}`,
      `${t("network.worker.token")}: ${pairingPayload.token}`,
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Presse-papier indisponible (contexte non sécurisé, permission refusée) : le texte
      // reste affiché à l'écran, on peut toujours le recopier à la main.
    }
  };

  useEffect(() => {
    if (!pairingPayload) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(pairingPayload.encode(), { margin: 1, width: 240 })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pairingPayload]);

  const handleLeaveRole = async () => {
    if (running) await stop();
    setRole(null);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
        {running ? (
          <button style={secondaryButtonStyle} onClick={stop}>
            {t("network.master.stop")}
          </button>
        ) : (
          <button style={primaryButtonStyle} onClick={start} disabled={starting}>
            {starting ? t("network.master.starting") : t("network.master.start")}
          </button>
        )}
        <button style={secondaryButtonStyle} onClick={handleLeaveRole}>
          {t("network.leaveRole")}
        </button>
      </div>

      {error && <p style={{ color: "var(--color-danger)", fontSize: 13 }}>{error}</p>}

      {running && pairingPayload && (
        <div style={{ display: "flex", gap: 24, flexWrap: "wrap", alignItems: "flex-start" }}>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
            {qrDataUrl && <img src={qrDataUrl} alt={t("network.master.qrAlt")} width={240} height={240} />}
            <span style={{ color: "var(--color-text-muted)", fontSize: 12 }}>
              {pairingPayload.host}:{pairingPayload.port}
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 240 }}>
            <strong style={{ fontSize: 14 }}>{t("network.master.manualHeading")}</strong>
            <p style={{ color: "var(--color-text-muted)", fontSize: 12.5, margin: 0 }}>{t("network.master.manualHint")}</p>
            <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", columnGap: 8, rowGap: 4, fontSize: 13 }}>
              <span style={{ color: "var(--color-text-muted)" }}>{t("network.worker.host")}</span>
              <code style={{ fontFamily: "var(--font-mono)", userSelect: "all" }}>{pairingPayload.host}</code>
              <span style={{ color: "var(--color-text-muted)" }}>{t("network.worker.port")}</span>
              <code style={{ fontFamily: "var(--font-mono)", userSelect: "all" }}>{pairingPayload.port}</code>
              <span style={{ color: "var(--color-text-muted)" }}>{t("network.worker.token")}</span>
              <code style={{ fontFamily: "var(--font-mono)", userSelect: "all", wordBreak: "break-all" }}>{pairingPayload.token}</code>
            </div>
            <button style={{ ...secondaryButtonStyle, alignSelf: "flex-start", padding: "6px 12px", fontSize: 13 }} onClick={copyManualInfo}>
              {copied ? t("network.master.copied") : t("network.master.copyManualInfo")}
            </button>
            <button
              style={{ ...secondaryButtonStyle, alignSelf: "flex-start", padding: "6px 12px", fontSize: 13 }}
              onClick={() => {
                if (window.confirm(t("network.master.renewTokenConfirm"))) void renewToken();
              }}
            >
              {t("network.master.renewToken")}
            </button>
            {renewed && (
              <p role="status" style={{ fontSize: 12.5, margin: 0 }}>
                {t("network.master.renewTokenDone")}
              </p>
            )}
          </div>
          <div style={{ flex: 1, minWidth: 240 }}>
            <strong style={{ fontSize: 14 }}>{t("network.master.connectedWorkers", { count: workers.length })}</strong>
            <div className="table-scroll">
              <table style={tableStyle}>
                <thead>
                  <tr>
                    <th style={thStyle}>{t("network.master.workerName")}</th>
                    <th style={thStyle}></th>
                  </tr>
                </thead>
                <tbody>
                  {workers.map((w) => (
                    <tr key={w.connectionId}>
                      <td style={tdStyle}>{w.deviceName}</td>
                      <td style={tdStyle}>
                        {usersButton(w.deviceId, w.deviceName)}{" "}
                        <button
                          style={{ ...secondaryButtonStyle, padding: "4px 10px", fontSize: 12.5, color: "var(--color-danger)" }}
                          onClick={() => {
                            if (window.confirm(t("network.master.revokeConfirm", { name: w.deviceName }))) void revokeWorker(w.deviceId);
                          }}
                        >
                          {t("network.master.revoke")}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {workers.length === 0 && (
                    <tr>
                      <td style={tdStyle} colSpan={2}>
                        {t("network.master.noWorkers")}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {offline.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <strong style={{ fontSize: 14 }}>{t("network.master.offlineTitle")}</strong>
                <ul style={{ margin: "4px 0 0", padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
                  {offline.map((d) => (
                    <li key={d.deviceId} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
                      <span>
                        {d.name} — {t("network.master.lastSeen", { date: formatDateTime(d.lastSeenAt) })}
                      </span>
                      {usersButton(d.deviceId, d.name)}
                      <button
                        style={{ ...secondaryButtonStyle, padding: "2px 8px", fontSize: 12, color: "var(--color-danger)" }}
                        onClick={() => {
                          if (window.confirm(t("network.master.revokeConfirm", { name: d.name }))) void revokeWorker(d.deviceId);
                        }}
                      >
                        {t("network.master.revoke")}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {usersOf && <DeviceUsersPanel device={usersOf} onClose={() => setUsersOf(null)} />}
            {revoked.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <strong style={{ fontSize: 14 }}>{t("network.master.revokedTitle")}</strong>
                <ul style={{ margin: "4px 0 0", padding: 0, listStyle: "none", display: "grid", gap: 6 }}>
                  {revoked.map((d) => (
                    <li key={d.deviceId} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 13 }}>
                      <span>
                        {d.name} — {t("network.master.revokedAt", { date: d.revokedAt })}
                      </span>
                      <button style={{ ...secondaryButtonStyle, padding: "2px 8px", fontSize: 12 }} onClick={() => void allowDeviceAgain(d.deviceId)}>
                        {t("network.master.allowAgain")}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ManualEntryForm({ onSubmit }: { onSubmit: (payload: MasterPairingPayload) => void }) {
  const { t } = useTranslation();
  const { deviceId, deviceName } = useDeviceIdentityStore();
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [token, setToken] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = async () => {
    const portNumber = Number(port);
    if (!host.trim() || !Number.isInteger(portNumber) || portNumber <= 0 || !token.trim()) {
      setFormError(t("network.worker.manualEntryError"));
      return;
    }
    setFormError(null);
    // On demande d'abord au Maître qui il est : son identité décide si cet appareil change de Maître.
    const identity = await identifyMaster(host.trim(), portNumber, token.trim(), deviceId, deviceName);
    if (!identity) {
      setFormError(t("network.worker.manualIdentifyError"));
      return;
    }
    onSubmit(
      new MasterPairingPayload({
        masterId: identity.masterId,
        masterName: identity.masterName || t("network.worker.manualMasterName"),
        host: host.trim(),
        port: portNumber,
        token: token.trim(),
      }),
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, maxWidth: 320 }}>
      <p style={{ color: "var(--color-text-muted)", fontSize: 12.5, margin: 0 }}>{t("network.worker.manualEntryHint")}</p>
      <label>
        {t("network.worker.host")}
        <input style={inputStyle} value={host} onChange={(e) => setHost(e.target.value)} placeholder="192.168.1.42" />
      </label>
      <label>
        {t("network.worker.port")}
        <input style={inputStyle} value={port} onChange={(e) => setPort(e.target.value)} placeholder="51823" />
      </label>
      <label>
        {t("network.worker.token")}
        <input style={inputStyle} value={token} onChange={(e) => setToken(e.target.value)} />
      </label>
      {formError && <p style={{ color: "var(--color-danger)", fontSize: 13, margin: 0 }}>{formError}</p>}
      <button style={primaryButtonStyle} onClick={handleSubmit}>
        {t("network.worker.connect")}
      </button>
    </div>
  );
}

function WorkerView() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { deviceId, deviceName } = useDeviceIdentityStore();
  const { setRole } = useDeviceRoleStore();
  const {
    status,
    masterName,
    error,
    lastPayload,
    searching,
    searchError,
    connect,
    reconnect,
    disconnect,
    searchForMaster,
    rejected,
    applyError,
    retryRejected,
    discardRejected,
  } = useNetwork().worker;
  const [scanning, setScanning] = useState(false);

  // Se relier à un AUTRE Maître que celui dont l'état est ici remplace les données de l'appareil : prévenir et
  // sauvegarder d'abord (même Maître : rien à confirmer).
  const requestConnect = async (payload: MasterPairingPayload) => {
    const paired = await getPairedMasterId(db);
    if (paired !== null && paired !== payload.masterId && !(await confirmReplaceLocalData(db, t, "network.switchMasterConfirm"))) return;
    connect(payload);
  };

  const handleDetected = (raw: string) => {
    const payload = MasterPairingPayload.tryDecode(raw);
    setScanning(false);
    if (payload) void requestConnect(payload);
  };

  const handleLeaveRole = () => {
    disconnect();
    setRole(null);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <p style={{ fontSize: 14 }}>
        {t("network.worker.status")}:{" "}
        <strong>{t(`network.worker.statusLabels.${status}`)}</strong>
        {status === "connected" && masterName ? ` (${masterName})` : ""}
      </p>

      {error && <p style={{ color: "var(--color-danger)", fontSize: 13 }}>{error}</p>}
      {searchError && <p style={{ color: "var(--color-danger)", fontSize: 13 }}>{searchError}</p>}
      {applyError && <p style={{ color: "var(--color-danger)", fontSize: 13 }}>{t("network.worker.applyError", { message: applyError })}</p>}

      {rejected.length > 0 && (
        <div style={{ border: "1px solid var(--color-danger)", borderRadius: 8, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={{ color: "var(--color-danger)" }}>
            {t("network.worker.rejectedTitle")} ({rejected.length})
          </strong>
          <p style={{ margin: 0, fontSize: 13, color: "var(--color-text-muted)" }}>{t("network.worker.rejectedHint")}</p>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13 }}>
            {rejected.map((entry) => (
              <li key={entry.id} style={{ marginBottom: 6 }}>
                <code>{entry.event.type}</code> — {formatDateTime(entry.event.createdAt)} — {entry.reason}{" "}
                <button style={secondaryButtonStyle} onClick={() => void retryRejected(entry.id)}>
                  {t("network.worker.retry")}
                </button>{" "}
                <button style={secondaryButtonStyle} onClick={() => void discardRejected(entry.id)}>
                  {t("network.worker.discard")}
                </button>
              </li>
            ))}
          </ul>
          {rejected.length > 1 && (
            <div>
              <button style={secondaryButtonStyle} onClick={() => void retryRejected()}>
                {t("network.worker.retryAll")}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Reste affiché pendant les tentatives automatiques : sinon la saisie d'un nouveau code s'effacerait. */}
      {status !== "connected" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
            {status === "disconnected" && (
              <button style={primaryButtonStyle} onClick={reconnect}>
                {t("network.worker.reconnect")}
              </button>
            )}
            {lastPayload && (
              <button style={secondaryButtonStyle} onClick={searchForMaster} disabled={searching}>
                {searching ? t("network.worker.searching") : t("network.worker.searchOnNetwork")}
              </button>
            )}
            {isCameraScanSupported() && (
              <button style={primaryButtonStyle} onClick={() => setScanning(true)}>
                {t("network.worker.scanQr")}
              </button>
            )}
          </div>
          <ManualEntryForm onSubmit={(payload) => void requestConnect(payload)} />
        </div>
      )}

      {status === "connecting" && <p style={{ fontSize: 13, color: "var(--color-text-muted)" }}>{t("network.worker.connecting")}</p>}

      <div>
        <button style={secondaryButtonStyle} onClick={handleLeaveRole}>
          {t("network.leaveRole")}
        </button>
      </div>

      {scanning && <BarcodeCameraScanner onDetected={handleDetected} onClose={() => setScanning(false)} />}
    </div>
  );
}

// Configuration du mode réseau (Solo/Master/Worker) — voir CLAUDE.md, section
// mode réseau. Aucune donnée métier ne transite encore ici : cette section ne
// couvre que le rôle d'appareil et le pairage Master↔Worker.
export function NetworkSection() {
  const { t } = useTranslation();
  const role = useDeviceRoleStore((s) => s.role);

  return (
    <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 12 }}>
      <strong style={{ fontSize: 14 }}>{t("network.heading")}</strong>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: "4px 0 12px" }}>{t("network.description")}</p>
      {role === null && <RoleChoice />}
      {role === "master" && <MasterView />}
      {role === "worker" && <WorkerView />}
    </div>
  );
}

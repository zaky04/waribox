import { matchDeliveryLines, type LineMatch } from "@gestion-boutique/core";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cardStyle, inputStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatAmount } from "../../lib/format";
import { describeAiError, scanDeliveryNote } from "./aiClient";
import { fileToJpegBase64 } from "./aiImage";
import { isAiReady, loadAiSettings } from "./aiSettings";

export interface ScannedPurchaseLine {
  productId: number;
  quantity: number;
  unitCost: number | null;
}

interface Row {
  match: LineMatch;
  productId: string; // "" = ignorer
  include: boolean;
}

const ghost = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

// Lecture d'un bon de livraison par photo (Achats) : l'IA propose des lignes, l'utilisateur CONFIRME chacune
// (produit rapproché modifiable, ligne décochable) avant qu'elles n'entrent dans le panier d'achat. Rien n'est écrit en
// stock ici : le panier passe ensuite par le flux d'achat habituel (approbations, réception contrôlée comprises).
export function DeliveryNoteScanner({ products, onAdd }: { products: Array<{ id: number; name: string }>; onAdd: (lines: ScannedPurchaseLine[]) => void }) {
  const { t } = useTranslation();
  const fileRef = useRef<HTMLInputElement>(null);
  const [settings] = useState(loadAiSettings);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);

  if (!isAiReady(settings)) return null;

  const close = () => {
    setOpen(false);
    setRows(null);
    setError(null);
  };

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setError(null);
    setRows(null);
    try {
      const lines = await scanDeliveryNote(settings, await fileToJpegBase64(file));
      const matches = matchDeliveryLines(lines, products);
      setRows(matches.map((m) => ({ match: m, productId: m.product ? String(m.product.id) : "", include: m.product !== null })));
      if (lines.length === 0) setError(t("ai.scan.noLines"));
    } catch (err) {
      setError(describeAiError(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmed = (rows ?? []).filter((r) => r.include && r.productId !== "");

  return (
    <div style={{ ...cardStyle, marginTop: 24 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <strong>{t("ai.scan.title")}</strong>
        {open ? (
          <button style={ghost} onClick={close}>
            {t("ai.scan.close")}
          </button>
        ) : (
          <button style={primaryButtonStyle} onClick={() => setOpen(true)}>
            {t("ai.scan.open")}
          </button>
        )}
      </div>
      {open && (
        <>
          <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("ai.scan.hint")}</p>
          <div>
            <button style={primaryButtonStyle} disabled={busy} onClick={() => fileRef.current?.click()}>
              {busy ? t("ai.scan.reading") : t("ai.scan.choose")}
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              capture="environment"
              style={{ display: "none" }}
              onChange={(e) => {
                void pick(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </div>
          {error && <p style={{ margin: 0, color: "var(--color-danger)" }}>{error}</p>}
          {rows && rows.length > 0 && (
            <>
              <div className="table-scroll">
                <table style={tableStyle}>
                  <thead>
                    <tr>
                      <th style={thStyle}></th>
                      <th style={thStyle}>{t("ai.scan.readAs")}</th>
                      <th style={thStyle}>{t("ai.scan.product")}</th>
                      <th style={thStyle}>{t("ai.scan.qty")}</th>
                      <th style={thStyle}>{t("ai.scan.cost")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, i) => (
                      <tr key={i}>
                        <td style={tdStyle}>
                          <input type="checkbox" checked={row.include && row.productId !== ""} disabled={row.productId === ""} onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, include: e.target.checked } : r)))} />
                        </td>
                        <td style={tdStyle}>{row.match.line.name}</td>
                        <td style={tdStyle}>
                          <select
                            style={{ ...inputStyle, marginTop: 0, minWidth: 160 }}
                            value={row.productId}
                            onChange={(e) => setRows(rows.map((r, j) => (j === i ? { ...r, productId: e.target.value, include: e.target.value !== "" } : r)))}
                          >
                            <option value="">{t("ai.scan.ignore")}</option>
                            {products.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td style={tdStyle}>{row.match.line.quantity}</td>
                        <td style={tdStyle}>{row.match.line.unitCost != null ? formatAmount(row.match.line.unitCost) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  style={primaryButtonStyle}
                  disabled={confirmed.length === 0}
                  onClick={() => {
                    onAdd(confirmed.map((r) => ({ productId: Number(r.productId), quantity: r.match.line.quantity, unitCost: r.match.line.unitCost })));
                    close();
                  }}
                >
                  {t("ai.scan.add", { count: confirmed.length })}
                </button>
                <button style={ghost} onClick={close}>
                  {t("ai.scan.cancel")}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

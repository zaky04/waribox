import {
  addClothingCells,
  createClothingArticle,
  ensureVariantBarcode,
  getLocationDisplayName,
  listCategories,
  listClothingArticles,
  listLocations,
  sortSizes,
  type ClothingArticle,
  type ClothingCellInput,
} from "@gestion-boutique/core";
import { buildLabelSheetPdf } from "@gestion-boutique/printer";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { saveGeneratedFile } from "../../lib/saveFile";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { errorStyle, secondaryButton, tdStyle, thStyle } from "./common";

type Category = typeof schema.categories.$inferSelect;
type Location = typeof schema.stockLocations.$inferSelect;

interface CellState {
  skip?: boolean;
  quantity?: string;
  barcode?: string;
}
interface Editor {
  article: ClothingArticle | null;
  name: string;
  categoryId: string;
  purchasePrice: string;
  salePrice: string;
  sizes: string;
  colors: string;
  cells: Record<string, CellState>;
  /** Saisie du prix par taille (clé en minuscules). */
  sizePrices: Record<string, string>;
}

const PRESETS = { clothes: "XS, S, M, L, XL, XXL", shoes: "36, 37, 38, 39, 40, 41, 42, 43, 44, 45" };
const splitList = (text: string) => [...new Set(text.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean))];
const keyOf = (size: string, color: string) => `${size.toLowerCase()}|${color.toLowerCase()}`;

export function ClothingArticlesPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const approval = useApproval();
  const { user, currentStoreId } = useAuth();
  const permissions = user?.permissions ?? {};
  const canEdit = !!permissions.manage_products;
  const [articles, setArticles] = useState<ClothingArticle[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [locationId, setLocationId] = useState("");
  const [generate, setGenerate] = useState(true);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const refresh = useCallback(async () => {
    const [a, c, l] = await Promise.all([
      listClothingArticles(db, currentStoreId ?? undefined),
      listCategories(db),
      listLocations(db, currentStoreId ?? undefined),
    ]);
    setArticles(a);
    setCategories(c);
    setLocations(l);
    setLocationId((id) => id || String(l.find((x) => x.type.startsWith("surface_vente"))?.id ?? l[0]?.id ?? ""));
  }, [db, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const open = (article: ClothingArticle | null) => {
    setError(null);
    setEditor({
      article,
      name: "",
      categoryId: "",
      purchasePrice: "",
      salePrice: "",
      sizes: article ? article.sizes.filter(Boolean).join(", ") : "",
      colors: article ? article.colors.filter(Boolean).join(", ") : "",
      cells: {},
      sizePrices: Object.fromEntries(Object.entries(article?.sizePrices ?? {}).map(([size, price]) => [size.toLowerCase(), String(price)])),
    });
  };

  const patch = (p: Partial<Editor>) => setEditor((e) => (e ? { ...e, ...p } : e));
  const patchCell = (key: string, p: CellState) =>
    setEditor((e) => (e ? { ...e, cells: { ...e.cells, [key]: { ...e.cells[key], ...p } } } : e));

  const sizes = editor ? sortSizes(splitList(editor.sizes)) : [];
  const colors = editor ? splitList(editor.colors) : [];
  const rowColors = colors.length ? colors : sizes.length ? [""] : [];
  const colSizes = sizes.length ? sizes : colors.length ? [""] : [];
  const existingCell = (size: string, color: string) => editor?.article?.cells.find((c) => keyOf(c.size, c.color) === keyOf(size, color));
  // Une case absente d'un article existant n'est pré-cochée que si sa taille ou sa couleur est nouvelle.
  const skipped = (size: string, color: string) => {
    const state = editor?.cells[keyOf(size, color)];
    const article = editor?.article;
    if (existingCell(size, color)) return false;
    if (state?.skip !== undefined) return state.skip;
    if (!article) return false;
    const known = (list: string[], value: string) => list.some((x) => x.toLowerCase() === value.toLowerCase());
    return known(article.sizes, size) && known(article.colors, color);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editor || !user || saving) return;
    setError(null);
    const cells: ClothingCellInput[] = [];
    for (const color of rowColors) {
      for (const size of colSizes) {
        if (skipped(size, color)) continue;
        const state = editor.cells[keyOf(size, color)];
        const quantity = Number(state?.quantity || 0);
        // Une case existante sans changement n'a rien à envoyer.
        if (existingCell(size, color) && !quantity && !state?.barcode?.trim()) continue;
        cells.push({ size, color, quantity, barcode: state?.barcode });
      }
    }
    // Prix par taille : on n'envoie que les champs modifiés (vide = retour au prix de l'article).
    const initial = Object.fromEntries(Object.entries(editor.article?.sizePrices ?? {}).map(([size, price]) => [size.toLowerCase(), String(price)]));
    const sizePrices: Record<string, number | null> = {};
    for (const size of colSizes.filter(Boolean)) {
      const value = (editor.sizePrices[size.toLowerCase()] ?? "").trim();
      if (value !== (initial[size.toLowerCase()] ?? "")) sizePrices[size] = value === "" ? null : Number(value);
    }
    setSaving(true);
    try {
      const common = { sizePrices, cells, locationId: locationId ? Number(locationId) : undefined, generateBarcodes: generate, userId: user.id };
      await approval.run(async (a) => {
        if (editor.article) {
          await addClothingCells(db, { ...common, productId: editor.article.productId, approval: a }, permissions);
          return;
        }
        await createClothingArticle(
          db,
          {
            ...common,
            name: editor.name,
            categoryId: editor.categoryId ? Number(editor.categoryId) : undefined,
            purchasePrice: Number(editor.purchasePrice || 0),
            salePrice: Number(editor.salePrice || 0),
            approval: a,
          },
          permissions,
        );
      });
      setEditor(null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  // Une étiquette par pièce en stock ; article sans stock : une par case.
  const printLabels = async (article: ClothingArticle) => {
    setError(null);
    try {
      const inStock = article.cells.filter((c) => c.quantity > 0);
      const labels = [];
      for (const cell of inStock.length ? inStock : article.cells) {
        const barcode = cell.barcode ?? (await ensureVariantBarcode(db, cell.variantId));
        labels.push({ name: `${article.name} (${cell.label})`, price: cell.price, barcode, copies: Math.max(1, Math.round(cell.quantity)) });
      }
      await saveGeneratedFile(buildLabelSheetPdf(labels), `etiquettes-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.pdf`);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const term = search.trim().toLowerCase();
  const shown = term ? articles.filter((a) => a.name.toLowerCase().includes(term)) : articles;
  const smallInput = { ...inputStyle, marginTop: 2, width: 96, textAlign: "center" } as const;

  return (
    <div style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0 }}>{t("habillement.articles.title")}</h2>
        {canEdit && !editor && (
          <button type="button" style={primaryButtonStyle} onClick={() => open(null)}>{t("habillement.articles.add")}</button>
        )}
      </div>
      <p style={{ color: "var(--color-text-muted)", fontSize: 13 }}>{t("habillement.articles.hint")}</p>
      {error && <p role="alert" style={errorStyle}>{error}</p>}

      {editor && (
        <form style={{ ...cardStyle, alignItems: "stretch", gap: 8, marginBottom: 12 }} onSubmit={save}>
          {editor.article ? (
            <strong>{editor.article.name}</strong>
          ) : (
            <>
              <label>
                {t("habillement.articles.name")}
                <input style={inputStyle} value={editor.name} onChange={(e) => patch({ name: e.target.value })} required />
              </label>
              <label>
                {t("habillement.articles.category")}
                <select style={inputStyle} value={editor.categoryId} onChange={(e) => patch({ categoryId: e.target.value })}>
                  <option value="">—</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              <label>
                {t("habillement.articles.purchasePrice")}
                <input style={inputStyle} type="number" min="0" step="any" value={editor.purchasePrice} onChange={(e) => patch({ purchasePrice: e.target.value })} />
              </label>
              <label>
                {t("habillement.articles.salePrice")}
                <input style={inputStyle} type="number" min="0" step="any" value={editor.salePrice} onChange={(e) => patch({ salePrice: e.target.value })} required />
              </label>
            </>
          )}
          <label>
            {t("habillement.articles.sizes")}
            <input style={inputStyle} value={editor.sizes} onChange={(e) => patch({ sizes: e.target.value })} placeholder="S, M, L" />
          </label>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" style={secondaryButton} onClick={() => patch({ sizes: PRESETS.clothes })}>{t("habillement.articles.presetClothes")}</button>
            <button type="button" style={secondaryButton} onClick={() => patch({ sizes: PRESETS.shoes })}>{t("habillement.articles.presetShoes")}</button>
          </div>
          <label>
            {t("habillement.articles.colors")}
            <input style={inputStyle} value={editor.colors} onChange={(e) => patch({ colors: e.target.value })} placeholder={t("habillement.articles.colorsExample")} />
          </label>

          {sizes.length > 0 && (
            <div>
              <div style={{ fontSize: 13 }}>{t("habillement.articles.sizePrices")}</div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {sizes.map((size) => (
                  <label key={size} style={{ fontSize: 13, display: "flex", flexDirection: "column", alignItems: "center" }}>
                    {size}
                    <input
                      style={smallInput}
                      type="number"
                      min="0"
                      step="any"
                      placeholder={String(editor.article?.salePrice ?? editor.salePrice)}
                      aria-label={t("habillement.articles.sizePriceOf", { size })}
                      value={editor.sizePrices[size.toLowerCase()] ?? ""}
                      onChange={(e) => patch({ sizePrices: { ...editor.sizePrices, [size.toLowerCase()]: e.target.value } })}
                    />
                  </label>
                ))}
              </div>
            </div>
          )}

          {colSizes.length > 0 && (
            <>
              <label>
                {t("habillement.articles.location")}
                <select style={inputStyle} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                  {locations.map((l) => <option key={l.id} value={l.id}>{getLocationDisplayName(l.name)}</option>)}
                </select>
              </label>
              <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="checkbox" checked={generate} onChange={(e) => setGenerate(e.target.checked)} />
                {t("habillement.articles.generateBarcodes")}
              </label>
              <div style={{ overflowX: "auto" }}>
                <table style={{ borderCollapse: "collapse" }}>
                  <thead>
                    <tr>
                      <th style={thStyle} />
                      {colSizes.map((s) => <th key={s} style={thStyle}>{s || "—"}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {rowColors.map((color) => (
                      <tr key={color}>
                        <th style={{ ...thStyle, textAlign: "left" }}>{color || "—"}</th>
                        {colSizes.map((size) => {
                          const key = keyOf(size, color);
                          const cell = existingCell(size, color);
                          const off = skipped(size, color);
                          const label = [size, color].filter(Boolean).join(" / ");
                          return (
                            <td key={size} style={tdStyle}>
                              {cell ? (
                                <small>{t("habillement.articles.inStock", { count: cell.quantity })}</small>
                              ) : (
                                <input
                                  type="checkbox"
                                  checked={!off}
                                  onChange={(e) => patchCell(key, { skip: !e.target.checked })}
                                  aria-label={t("habillement.articles.offerCell", { cell: label })}
                                />
                              )}
                              {!off && (
                                <span style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
                                  <input
                                    style={smallInput}
                                    type="number"
                                    min="0"
                                    step="1"
                                    placeholder={t(cell ? "habillement.articles.addQuantity" : "habillement.articles.quantity")}
                                    aria-label={`${t("habillement.articles.quantity")} ${label}`}
                                    value={editor.cells[key]?.quantity ?? ""}
                                    onChange={(e) => patchCell(key, { quantity: e.target.value })}
                                  />
                                  <input
                                    style={smallInput}
                                    inputMode="numeric"
                                    placeholder={cell?.barcode ?? t("habillement.articles.barcode")}
                                    aria-label={`${t("habillement.articles.barcode")} ${label}`}
                                    value={editor.cells[key]?.barcode ?? ""}
                                    onChange={(e) => patchCell(key, { barcode: e.target.value })}
                                    // Un lecteur de codes-barres termine par Entrée : ne pas valider le formulaire.
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") e.preventDefault();
                                    }}
                                  />
                                </span>
                              )}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving || colSizes.length === 0}>{t("habillement.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => { setEditor(null); setError(null); }}>{t("habillement.cancel")}</button>
          </div>
        </form>
      )}

      <input style={inputStyle} placeholder={t("habillement.articles.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
      {articles.length === 0 && <p>{t("habillement.articles.empty")}</p>}
      {shown.map((a) => (
        <div key={a.productId} style={{ ...cardStyle, marginTop: 12 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span>
              <strong>{a.name}</strong> · {formatMoney(a.salePrice)} · {t("habillement.articles.total", { count: a.totalQuantity })}
            </span>
            {canEdit && (
              <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" style={secondaryButton} onClick={() => open(a)}>{t("habillement.articles.complete")}</button>
                <button type="button" style={secondaryButton} onClick={() => void printLabels(a)}>{t("habillement.articles.labels")}</button>
              </span>
            )}
          </div>
          <div style={{ overflowX: "auto" }}>
            <table style={{ borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={thStyle} />
                  {a.sizes.map((s) => (
                    <th key={s} style={thStyle}>
                      {s || "—"}
                      {a.sizePrices[s] != null && <small style={{ display: "block", fontWeight: 400 }}>{formatMoney(a.sizePrices[s]!)}</small>}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {a.colors.map((color) => (
                  <tr key={color}>
                    <th style={{ ...thStyle, textAlign: "left" }}>{color || "—"}</th>
                    {a.sizes.map((size) => {
                      const cell = a.cells.find((c) => c.size === size && c.color === color);
                      return (
                        <td
                          key={size}
                          style={{ ...tdStyle, minWidth: 48, fontWeight: 600, color: cell && cell.quantity <= 0 ? "var(--color-danger, #b00020)" : undefined }}
                          title={cell?.barcode ?? undefined}
                        >
                          {cell ? cell.quantity : "—"}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </div>
  );
}

import { formatAmount } from "../../lib/format";
import {
  getStockExemptVariants,
  createCategory,
  createProduct,
  createVariant,
  ensureVariantBarcode,
  getSettings,
  getStockLevels,
  hasPermission,
  listAllVariants,
  listCategories,
  listProducts,
  updateProduct,
  updateVariantBarcode,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { buildLabelSheetPdf } from "@gestion-boutique/printer";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fileToThumbnail } from "../../lib/imageThumb";
import { CatalogImportPanel } from "./CatalogImportPanel";
import { useDatabase } from "../../app/DatabaseProvider";
import { SearchableSelect } from "../../components/SearchableSelect";
import {
  badgeStyle,
  cardStyle,
  inputStyle,
  pageStyle,
  primaryButtonStyle,
  tableStyle,
  tdStyle,
  thStyle,
} from "../../components/sharedStyles";
import { saveGeneratedFile } from "../../lib/saveFile";
import { variantPresentation } from "../../lib/variantLabel";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { unitFromInput, unitLabel } from "../../lib/unitLabel";

type Product = typeof schema.products.$inferSelect;
type Category = typeof schema.categories.$inferSelect;
type Variant = typeof schema.productVariants.$inferSelect;

function timestampForFilename(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
}

export function ProductsPage() {
  const db = useDatabase();
  const { user } = useAuth();
  const { t } = useTranslation();
  const canManage = hasPermission(user?.permissions ?? {}, "manage_products");
  const canViewMargins = hasPermission(user?.permissions ?? {}, "view_costs");
  const canEditPrices = hasPermission(user?.permissions ?? {}, "edit_product_prices");
  const approval = useApproval();

  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [stockByVariant, setStockByVariant] = useState<Map<number, number>>(new Map());
  // Articles sans stock propre (ex. plats du restaurant) : jamais « stock bas ».
  const [exempt, setExempt] = useState<Set<number>>(new Set());
  const [businessSettings, setBusinessSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(
    null,
  );

  const [showForm, setShowForm] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [editingProductId, setEditingProductId] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [categoryId, setCategoryId] = useState<string>("");
  const [newCategoryName, setNewCategoryName] = useState("");
  const [unit, setUnit] = useState("unite");
  const [purchasePrice, setPurchasePrice] = useState("0");
  const [salePrice, setSalePrice] = useState("0");
  const [lowStockThreshold, setLowStockThreshold] = useState("5");
  const [trackExpiry, setTrackExpiry] = useState(false);
  const [taxRate, setTaxRate] = useState("");
  const [barcode, setBarcode] = useState("");
  // Fiche médicament (pack Pharmacie).
  const [dci, setDci] = useState("");
  const [dosage, setDosage] = useState("");
  const [dosageForm, setDosageForm] = useState("");
  const [laboratory, setLaboratory] = useState("");
  const [requiresPrescription, setRequiresPrescription] = useState(false);
  const [notMedicine, setNotMedicine] = useState(false);
  const [isControlled, setIsControlled] = useState(false);
  // Vignette du produit ; `imageTouched` évite de renvoyer au service une photo qu'on n'a pas changée.
  const [imageDataUrl, setImageDataUrl] = useState<string | null>(null);
  const [imageTouched, setImageTouched] = useState(false);
  const photoInputRef = useRef<HTMLInputElement>(null);
  // Nouvelle présentation détaillée (ex. plaquette de 10) d'un produit en édition.
  const [presName, setPresName] = useState("");
  const [presUnits, setPresUnits] = useState("");
  const [presPrice, setPresPrice] = useState("");
  const [presError, setPresError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [labelQuantities, setLabelQuantities] = useState<Record<number, string>>({});
  const [labelsError, setLabelsError] = useState<string | null>(null);
  const [printingLabels, setPrintingLabels] = useState(false);

  const refresh = useCallback(async () => {
    const [productsRows, categoriesRows, variantsRows, levels, settings] = await Promise.all([
      listProducts(db),
      listCategories(db),
      listAllVariants(db),
      getStockLevels(db),
      getSettings(db),
    ]);
    setProducts(productsRows);
    setCategories(categoriesRows);
    setVariants(variantsRows);
    setExempt(await getStockExemptVariants(db, variantsRows.map((v) => v.id)));
    setBusinessSettings(settings);

    const byVariant = new Map<number, number>();
    for (const level of levels) {
      byVariant.set(level.variantId, (byVariant.get(level.variantId) ?? 0) + level.quantity);
    }
    setStockByVariant(byVariant);
  }, [db]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const productStock = (productId: number) =>
    variants
      .filter((v) => v.productId === productId)
      .reduce((sum, v) => sum + (stockByVariant.get(v.id) ?? 0), 0);

  const resetForm = () => {
    setEditingProductId(null);
    setName("");
    setCategoryId("");
    setNewCategoryName("");
    setUnit("unite");
    setPurchasePrice("0");
    setSalePrice("0");
    setLowStockThreshold("5");
    setTrackExpiry(false);
    setTaxRate("");
    setBarcode("");
    setDci("");
    setDosage("");
    setDosageForm("");
    setLaboratory("");
    setRequiresPrescription(false);
    setNotMedicine(false);
    setIsControlled(false);
    setImageDataUrl(null);
    setImageTouched(false);
    setError(null);
    setShowForm(false);
  };

  const isPharmacy = businessSettings?.sectorType === "pharmacie";

  const handleAddPresentation = async () => {
    setPresError(null);
    const base = variants.find((v) => v.productId === editingProductId && v.parentVariantId == null);
    if (!base || !presName.trim() || !(Number(presUnits) > 0) || presPrice.trim() === "") {
      setPresError(t("pharmacy.presentationInvalid"));
      return;
    }
    try {
      await createVariant(
        db,
        {
          productId: base.productId,
          attributes: { presentation: presName.trim() },
          priceOverride: Number(presPrice),
          parentVariantId: base.id,
          unitsPerParent: Number(presUnits),
        },
        user?.permissions ?? {},
      );
      setPresName("");
      setPresUnits("");
      setPresPrice("");
      await refresh();
    } catch (err) {
      setPresError(err instanceof Error ? err.message : t("products.errors.saveFailed"));
    }
  };

  // Un médicament est toujours suivi en péremption par défaut en pharmacie.
  const openNewForm = () => {
    setTrackExpiry(isPharmacy);
    setShowForm(true);
  };

  const startEdit = (product: Product) => {
    const variant = variants.find((v) => v.productId === product.id);
    setEditingProductId(product.id);
    setName(product.name);
    setCategoryId(product.categoryId ? String(product.categoryId) : "");
    setNewCategoryName("");
    setUnit(product.unit);
    setPurchasePrice(String(product.purchasePrice));
    setSalePrice(String(product.salePrice));
    setLowStockThreshold(String(product.lowStockThreshold));
    setTrackExpiry(product.trackExpiry);
    setTaxRate(product.taxRate === null ? "" : String(product.taxRate));
    setBarcode(variant?.barcode ?? "");
    setDci(product.dci ?? "");
    setDosage(product.dosage ?? "");
    setDosageForm(product.dosageForm ?? "");
    setLaboratory(product.laboratory ?? "");
    setRequiresPrescription(product.requiresPrescription);
    setNotMedicine(product.notMedicine);
    setIsControlled(product.isControlled);
    setImageDataUrl(product.imageDataUrl ?? null);
    setImageTouched(false);
    setError(null);
    setShowForm(true);
  };

  const handlePhotoChosen = async (file: File | undefined) => {
    if (!file) return;
    try {
      setImageDataUrl(await fileToThumbnail(file));
      setImageTouched(true);
      setError(null);
    } catch {
      setError(t("products.photoError"));
    }
  };

  const handleSubmit = async () => {
    setError(null);
    if (!name.trim()) {
      setError(t("products.errors.nameRequired"));
      return;
    }

    setSaving(true);
    try {
      const permissions = user?.permissions ?? {};
      let finalCategoryId = categoryId ? Number(categoryId) : null;
      if (!finalCategoryId && newCategoryName.trim()) {
        const created = await createCategory(db, { name: newCategoryName.trim(), createdBy: user?.id }, permissions);
        finalCategoryId = created.id;
      }

      if (editingProductId) {
        await approval.run((a) => updateProduct(db, editingProductId, {
          name: name.trim(),
          categoryId: finalCategoryId,
          unit,
          purchasePrice: Number(purchasePrice) || 0,
          salePrice: Number(salePrice) || 0,
          lowStockThreshold: Number(lowStockThreshold) || 0,
          trackExpiry,
          taxRate: taxRate.trim() === "" ? null : Number(taxRate),
          dci,
          dosage,
          dosageForm,
          laboratory,
          requiresPrescription,
          notMedicine,
          isControlled,
          imageDataUrl: imageTouched ? imageDataUrl : undefined,
          updatedBy: user?.id,
          approval: a,
        }, permissions));
        const variant = variants.find((v) => v.productId === editingProductId);
        if (variant) {
          await updateVariantBarcode(db, variant.id, barcode.trim() || null, permissions);
        }
      } else {
        await createProduct(db, {
          name: name.trim(),
          categoryId: finalCategoryId,
          unit,
          purchasePrice: Number(purchasePrice) || 0,
          salePrice: Number(salePrice) || 0,
          lowStockThreshold: Number(lowStockThreshold) || 0,
          trackExpiry,
          taxRate: taxRate.trim() === "" ? null : Number(taxRate),
          barcode: barcode.trim() || null,
          dci,
          dosage,
          dosageForm,
          laboratory,
          requiresPrescription,
          notMedicine,
          isControlled,
          imageDataUrl,
          createdBy: user?.id,
        }, permissions);
      }

      resetForm();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("products.errors.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handlePrintLabels = async () => {
    setLabelsError(null);
    const entries = Object.entries(labelQuantities)
      .map(([productId, qty]) => ({ productId: Number(productId), copies: Number(qty) }))
      .filter((e) => e.copies > 0);
    if (entries.length === 0) {
      setLabelsError(t("products.errors.labelsQuantityRequired"));
      return;
    }

    setPrintingLabels(true);
    try {
      const labels = [];
      for (const entry of entries) {
        const product = products.find((p) => p.id === entry.productId);
        const variant = variants.find((v) => v.productId === entry.productId);
        if (!product || !variant) continue;
        const barcode = await ensureVariantBarcode(db, variant.id);
        labels.push({ name: product.name, price: product.salePrice, barcode, copies: entry.copies });
      }
      const blob = buildLabelSheetPdf(labels);
      await saveGeneratedFile(blob, `etiquettes-${timestampForFilename()}.pdf`);
      setLabelQuantities({});
      await refresh();
    } catch (err) {
      setLabelsError(err instanceof Error ? err.message : t("products.errors.labelsFailed"));
    } finally {
      setPrintingLabels(false);
    }
  };

  return (
    <main style={pageStyle}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <h1>{t("products.title")}</h1>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button style={primaryButtonStyle} onClick={handlePrintLabels} disabled={printingLabels}>
            {printingLabels ? t("products.printingLabels") : t("products.printLabels")}
          </button>
          {canManage && (
            <button
              style={{ ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" }}
              onClick={() => setShowImport((v) => !v)}
            >
              {t("catalogImport.button")}
            </button>
          )}
          {canManage && (
            <button style={primaryButtonStyle} onClick={() => (showForm ? resetForm() : openNewForm())}>
              {showForm ? t("products.cancel") : t("products.new")}
            </button>
          )}
        </div>
      </div>
      {labelsError && <p style={{ color: "var(--color-danger)" }}>{labelsError}</p>}

      {showImport && canManage && <CatalogImportPanel onDone={() => void refresh()} onClose={() => setShowImport(false)} />}

      {showForm && (
        <div style={cardStyle}>
          <h2 style={{ margin: 0 }}>{editingProductId ? t("products.editTitle") : t("products.newTitle")}</h2>
          <label>
            {t("products.name")}
            <input style={inputStyle} value={name} onChange={(e) => setName(e.target.value)} />
          </label>

          <label>
            {t("products.existingCategory")}
            <SearchableSelect
              value={categoryId}
              onChange={setCategoryId}
              options={categories.map((c) => ({ value: String(c.id), label: c.name }))}
              emptyLabel={t("products.noCategoryOption")}
              placeholder={t("products.searchCategoryPlaceholder")}
            />
          </label>

          <label>
            {t("products.orNewCategory")}
            <input
              style={inputStyle}
              value={newCategoryName}
              onChange={(e) => setNewCategoryName(e.target.value)}
              placeholder={t("products.newCategoryPlaceholder")}
              disabled={!!categoryId}
            />
          </label>

          <label>
            {t("products.unit")}
            <input style={inputStyle} value={unitLabel(unit)} onChange={(e) => setUnit(unitFromInput(e.target.value))} />
          </label>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
            <label style={{ flex: 1 }}>
              {t("products.purchasePrice")}
              <input
                style={inputStyle}
                type="number" step="any"
                value={purchasePrice}
                disabled={!!editingProductId && !canEditPrices}
                onChange={(e) => setPurchasePrice(e.target.value)}
              />
            </label>
            <label style={{ flex: 1 }}>
              {t("products.salePrice")}
              <input
                style={inputStyle}
                type="number" step="any"
                value={salePrice}
                disabled={!!editingProductId && !canEditPrices}
                onChange={(e) => setSalePrice(e.target.value)}
              />
            </label>
          </div>

          <label>
            {t("products.lowStockThreshold")}
            <input
              style={inputStyle}
              type="number"
              value={lowStockThreshold}
              onChange={(e) => setLowStockThreshold(e.target.value)}
            />
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <input
              type="checkbox"
              checked={trackExpiry}
              onChange={(e) => setTrackExpiry(e.target.checked)}
            />
            {t("products.trackExpiry")}
          </label>

          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            {imageDataUrl ? (
              <img src={imageDataUrl} alt="" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: "var(--radius-md)", border: "1px solid var(--color-border)" }} />
            ) : (
              <span aria-hidden="true" style={{ width: 64, height: 64, borderRadius: "var(--radius-md)", border: "1px dashed var(--color-border)", display: "inline-block" }} />
            )}
            <div style={{ display: "grid", gap: 4 }}>
              <strong style={{ fontSize: 14 }}>{t("products.photo")}</strong>
              <span style={{ color: "var(--color-text-muted)", fontSize: 12.5 }}>{t("products.photoHint")}</span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" onClick={() => photoInputRef.current?.click()} style={{ ...primaryButtonStyle, padding: "6px 12px", fontSize: 13 }}>
                  {t("products.photoChoose")}
                </button>
                {imageDataUrl && (
                  <button
                    type="button"
                    onClick={() => {
                      setImageDataUrl(null);
                      setImageTouched(true);
                    }}
                    style={{ padding: "6px 12px", fontSize: 13, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)", borderRadius: "var(--radius-md)", cursor: "pointer" }}
                  >
                    {t("products.photoRemove")}
                  </button>
                )}
              </div>
            </div>
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              style={{ display: "none" }}
              onChange={(e) => {
                void handlePhotoChosen(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </div>

          {isPharmacy && (
            <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 12, display: "grid", gap: 12 }}>
              <legend style={{ padding: "0 6px", fontWeight: 600 }}>{t("pharmacy.drugSheet")}</legend>
              <label>
                {t("pharmacy.dci")}
                <input style={inputStyle} value={dci} onChange={(e) => setDci(e.target.value)} placeholder={t("pharmacy.dciPlaceholder")} />
              </label>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 16 }}>
                <label style={{ flex: 1, minWidth: 120 }}>
                  {t("pharmacy.dosage")}
                  <input style={inputStyle} value={dosage} onChange={(e) => setDosage(e.target.value)} placeholder="500 mg" />
                </label>
                <label style={{ flex: 1, minWidth: 120 }}>
                  {t("pharmacy.dosageForm")}
                  <input style={inputStyle} value={dosageForm} onChange={(e) => setDosageForm(e.target.value)} placeholder={t("pharmacy.dosageFormPlaceholder")} />
                </label>
              </div>
              <label>
                {t("pharmacy.laboratory")}
                <input style={inputStyle} value={laboratory} onChange={(e) => setLaboratory(e.target.value)} />
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={requiresPrescription} onChange={(e) => setRequiresPrescription(e.target.checked)} />
                {t("pharmacy.requiresPrescription")}
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input
                  type="checkbox"
                  checked={isControlled}
                  onChange={(e) => {
                    setIsControlled(e.target.checked);
                    // Proposition seulement : le pharmacien peut décocher « sur ordonnance ».
                    if (e.target.checked) setRequiresPrescription(true);
                  }}
                />
                {t("pharmacy.isControlled")}
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <input type="checkbox" checked={notMedicine} onChange={(e) => setNotMedicine(e.target.checked)} />
                {t("pharmacy.notMedicine")}
              </label>
            </fieldset>
          )}

          {isPharmacy && editingProductId && (
            <fieldset style={{ border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)", padding: 12, display: "grid", gap: 10 }}>
              <legend style={{ padding: "0 6px", fontWeight: 600 }}>{t("pharmacy.presentationsTitle")}</legend>
              <p style={{ color: "var(--color-text-muted)", fontSize: 13, margin: 0 }}>{t("pharmacy.presentationsHint")}</p>
              {variants.filter((v) => v.productId === editingProductId && v.parentVariantId != null).length === 0 ? (
                <p style={{ margin: 0, fontSize: 13 }}>{t("pharmacy.presentationNone")}</p>
              ) : (
                variants
                  .filter((v) => v.productId === editingProductId && v.parentVariantId != null)
                  .map((v) => (
                    <div key={v.id} style={{ fontSize: 13 }}>
                      {t("pharmacy.presentationLine", {
                        name: variantPresentation(v) || "—",
                        units: v.unitsPerParent ?? 0,
                        price: formatAmount(v.priceOverride ?? 0),
                      })}
                    </div>
                  ))
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "flex-end" }}>
                <label style={{ flex: 2, minWidth: 130 }}>
                  {t("pharmacy.presentationName")}
                  <input style={inputStyle} value={presName} onChange={(e) => setPresName(e.target.value)} />
                </label>
                <label style={{ flex: 1, minWidth: 100 }}>
                  {t("pharmacy.unitsPerBoxLabel")}
                  <input style={inputStyle} type="number" step="any" min={1} value={presUnits} onChange={(e) => setPresUnits(e.target.value)} />
                </label>
                <label style={{ flex: 1, minWidth: 110 }}>
                  {t("pharmacy.presentationPrice")}
                  <input style={inputStyle} type="number" step="any" min={0} value={presPrice} onChange={(e) => setPresPrice(e.target.value)} />
                </label>
                <button type="button" style={primaryButtonStyle} onClick={() => void handleAddPresentation()}>
                  {t("pharmacy.presentationAdd")}
                </button>
              </div>
              {presError && <p style={{ color: "var(--color-danger)", fontSize: 13, margin: 0 }}>{presError}</p>}
            </fieldset>
          )}

          {businessSettings?.taxEnabled && (
            <label>
              {t("products.taxRate", { rate: businessSettings.defaultTaxRate })}
              <input
                style={inputStyle}
                type="number" step="any"
                min={0}
                max={99}
                value={taxRate}
                onChange={(e) => setTaxRate(e.target.value)}
                placeholder={String(businessSettings.defaultTaxRate)}
              />
            </label>
          )}

          <label>
            {t("products.barcode")}
            <input
              style={inputStyle}
              value={barcode}
              onChange={(e) => setBarcode(e.target.value)}
              placeholder={t("products.barcodePlaceholder")}
            />
          </label>

          {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

          <button style={primaryButtonStyle} onClick={handleSubmit} disabled={saving}>
            {saving ? t("products.saving") : editingProductId ? t("products.saveChanges") : t("products.create")}
          </button>
        </div>
      )}

      <div className="table-scroll">
        <table style={tableStyle}>
          <thead>
            <tr>
              <th style={thStyle}>{t("products.name")}</th>
              <th style={thStyle}>{t("products.category")}</th>
              {canViewMargins && <th style={thStyle}>{t("products.purchase")}</th>}
              <th style={thStyle}>{t("products.sale")}</th>
              <th style={thStyle}>{t("products.stock")}</th>
              <th style={thStyle}>{t("products.labels")}</th>
              {canManage && <th style={thStyle}></th>}
            </tr>
          </thead>
          <tbody>
            {products.map((product) => {
              const stock = productStock(product.id);
              const own = variants.filter((v) => v.productId === product.id);
              const isLow = stock <= product.lowStockThreshold && !(own.length > 0 && own.every((v) => exempt.has(v.id)));
              const category = categories.find((c) => c.id === product.categoryId);
              return (
                <tr key={product.id}>
                  <td style={tdStyle}>
                    {product.imageDataUrl && (
                      <img src={product.imageDataUrl} alt="" style={{ width: 28, height: 28, objectFit: "cover", borderRadius: 4, verticalAlign: "middle", marginRight: 8 }} />
                    )}
                    {product.name}
                    {(product.dci || product.dosage) && (
                      <div style={{ color: "var(--color-text-muted)", fontSize: 12 }}>
                        {[product.dci, product.dosage, product.dosageForm].filter(Boolean).join(" · ")}
                      </div>
                    )}
                    {product.requiresPrescription && (
                      <span style={{ ...badgeStyle("warning"), marginTop: 2, display: "inline-block" }}>{t("pharmacy.prescriptionBadge")}</span>
                    )}
                  </td>
                  <td style={tdStyle}>{category?.name ?? "—"}</td>
                  {canViewMargins && <td style={tdStyle}>{formatAmount(product.purchasePrice)}</td>}
                  <td style={tdStyle}>{formatAmount(product.salePrice)}</td>
                  <td style={tdStyle}>
                    <span style={badgeStyle(isLow ? "warning" : "ok")}>{stock}</span>
                  </td>
                  <td style={tdStyle}>
                    <input
                      type="number"
                      min={0}
                      value={labelQuantities[product.id] ?? ""}
                      onChange={(e) =>
                        setLabelQuantities((prev) => ({ ...prev, [product.id]: e.target.value }))
                      }
                      placeholder="0"
                      style={{ ...inputStyle, width: 60, marginTop: 0 }}
                    />
                  </td>
                  {canManage && (
                    <td style={tdStyle}>
                      <button
                        style={{
                          background: "transparent",
                          border: "1px solid var(--color-border)",
                          color: "var(--color-text)",
                          borderRadius: 8,
                          padding: "6px 12px",
                          cursor: "pointer",
                        }}
                        onClick={() => startEdit(product)}
                      >
                        {t("products.edit")}
                      </button>
                    </td>
                  )}
                </tr>
              );
            })}
            {products.length === 0 && (
              <tr>
                <td style={tdStyle} colSpan={(canViewMargins ? 6 : 5) + (canManage ? 1 : 0)}>
                  {t("products.none")}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </main>
  );
}

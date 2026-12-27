import {
  adjustEmptyContainers,
  hasPermission,
  listEmptyStock,
  listProducts,
  listProfiles,
  removeContainer,
  removeProfile,
  returnContainersToSupplier,
  listSuppliers,
  saveContainer,
  saveProfile,
  type BoissonProfile,
  type Container,
  type ContainerKind,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { count, ErrorText, errorMessage, fieldStyle, hintStyle, secondaryButton } from "./common";

type Product = typeof schema.products.$inferSelect;
type Stocked = Container & { empty: number };

const emptyContainer = { id: undefined as number | undefined, name: "", kind: "bottle" as ContainerKind, deposit: "0" };
const emptyProfile = { productId: "", bottle: "", crate: "", perCrate: "0", cratePrice: "0", coldPrice: "0" };

// Types d'emballages consignés, vides en magasin, et la fiche emballages de chaque boisson.
export function BoissonsContainersPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const permissions = user?.permissions ?? {};
  const canSetUp = hasPermission(permissions, "manage_products");
  const canMove = hasPermission(permissions, "manage_stock");
  const [containers, setContainers] = useState<Stocked[]>([]);
  const [profiles, setProfiles] = useState<BoissonProfile[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [container, setContainer] = useState(emptyContainer);
  const [profile, setProfile] = useState(emptyProfile);
  const [suppliers, setSuppliers] = useState<Awaited<ReturnType<typeof listSuppliers>>>([]);
  const [supplierId, setSupplierId] = useState("");
  const [movement, setMovement] = useState<{ mode: "adjust" | "supplier"; target: Stocked } | null>(null);
  const [quantity, setQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [stock, own, all] = await Promise.all([listEmptyStock(db, currentStoreId), listProfiles(db), listProducts(db)]);
    setContainers(stock);
    setProfiles(own);
    setProducts(all);
  }, [db, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (action: () => Promise<unknown>, done?: () => void) => {
    setError(null);
    try {
      await action();
      done?.();
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const submitContainer = (e: React.FormEvent) => {
    e.preventDefault();
    void run(
      () => saveContainer(db, { id: container.id, name: container.name, kind: container.kind, depositAmount: Number(container.deposit), userId: user?.id }, permissions),
      () => setContainer(emptyContainer),
    );
  };

  const submitProfile = (e: React.FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        approval.run((a) =>
          saveProfile(
            db,
            {
              productId: Number(profile.productId),
              bottleContainerId: profile.bottle ? Number(profile.bottle) : null,
              crateContainerId: profile.crate ? Number(profile.crate) : null,
              bottlesPerCrate: count(profile.perCrate),
              cratePrice: Number(profile.cratePrice) || 0,
              coldPrice: Number(profile.coldPrice) || 0,
              userId: user?.id,
              approval: a,
            },
            permissions,
          ),
        ),
      () => setProfile(emptyProfile),
    );
  };

  const submitMovement = (e: React.FormEvent) => {
    e.preventDefault();
    if (!movement || currentStoreId == null) return;
    const base = { containerId: movement.target.id, storeId: currentStoreId, userId: user?.id };
    void run(
      () =>
        movement.mode === "adjust"
          ? adjustEmptyContainers(db, { ...base, delta: Number(quantity), reason }, permissions)
          : returnContainersToSupplier(db, { ...base, quantity: Number(quantity), supplierId: supplierId ? Number(supplierId) : undefined }, permissions),
      () => setMovement(null),
    );
  };

  const openMovement = (mode: "adjust" | "supplier", target: Stocked) => {
    setMovement({ mode, target });
    setSupplierId("");
    if (mode === "supplier") void listSuppliers(db).then(setSuppliers);
    setQuantity("");
    setReason("");
    setError(null);
  };

  const editProfile = (productId: string) => {
    const found = profiles.find((p) => p.productId === Number(productId));
    setProfile(
      found
        ? {
            productId,
            bottle: found.bottleContainerId ? String(found.bottleContainerId) : "",
            crate: found.crateContainerId ? String(found.crateContainerId) : "",
            perCrate: String(found.bottlesPerCrate),
            cratePrice: String(found.cratePrice),
            coldPrice: String(found.coldPrice),
          }
        : { ...emptyProfile, productId },
    );
  };

  const nameOf = (id: number | null) => containers.find((c) => c.id === id)?.name ?? t("boissons.common.none");
  const productName = (id: number) => products.find((p) => p.id === id)?.name ?? "";
  const containerOptions = (kind: ContainerKind) => [
    <option key="" value="">
      {t("boissons.common.none")}
    </option>,
    ...containers.filter((c) => c.kind === kind).map((c) => (
      <option key={c.id} value={c.id}>
        {c.name}
      </option>
    )),
  ];

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("boissons.containers.title")}</h2>
      <p style={hintStyle}>{t("boissons.containers.hint")}</p>
      <ErrorText>{error}</ErrorText>

      <h3>{t("boissons.containers.typesTitle")}</h3>
      {containers.length === 0 ? (
        <p>{t("boissons.containers.noTypes")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("boissons.deposits.container")}</th>
                <th style={thStyle}>{t("boissons.containers.kind")}</th>
                <th style={thStyle}>{t("boissons.containers.deposit")}</th>
                <th style={thStyle}>{t("boissons.containers.empties")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {containers.map((c) => (
                <tr key={c.id}>
                  <td style={tdStyle}>{c.name}</td>
                  <td style={tdStyle}>{t(c.kind === "crate" ? "boissons.containers.kindCrate" : "boissons.containers.kindBottle")}</td>
                  <td style={tdStyle}>{formatMoney(c.depositAmount)}</td>
                  <td style={tdStyle}>{c.empty}</td>
                  <td style={{ ...tdStyle, display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {canMove && (
                      <>
                        <button type="button" style={secondaryButton} onClick={() => openMovement("adjust", c)}>
                          {t("boissons.containers.adjust")}
                        </button>
                        <button type="button" style={secondaryButton} onClick={() => openMovement("supplier", c)}>
                          {t("boissons.containers.supplierReturn")}
                        </button>
                      </>
                    )}
                    {canSetUp && (
                      <>
                        <button type="button" style={secondaryButton} onClick={() => setContainer({ id: c.id, name: c.name, kind: c.kind as ContainerKind, deposit: String(c.depositAmount) })}>
                          {t("boissons.common.edit")}
                        </button>
                        <button type="button" style={secondaryButton} onClick={() => void run(() => removeContainer(db, c.id, permissions, user?.id))}>
                          {t("boissons.common.remove")}
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {movement && (
        <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 8, marginTop: 12 }} onSubmit={submitMovement}>
          <strong>
            {t(movement.mode === "adjust" ? "boissons.containers.adjustTitle" : "boissons.containers.supplierReturnTitle", { name: movement.target.name })}
          </strong>
          <label style={fieldStyle}>
            {t(movement.mode === "adjust" ? "boissons.containers.adjustDelta" : "boissons.containers.quantity")}
            <input style={inputStyle} type="number" step="1" min={movement.mode === "adjust" ? undefined : 1} value={quantity} onChange={(e) => setQuantity(e.target.value)} required />
          </label>
          {movement.mode === "supplier" && (
            <label style={fieldStyle}>
              {t("boissons.containers.supplierPick")}
              <select style={inputStyle} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                <option value="">{t("boissons.containers.noSupplier")}</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {movement.mode === "adjust" && (
            <label style={fieldStyle}>
              {t("boissons.containers.reason")}
              <input style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} required />
            </label>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle}>{t("boissons.common.save")}</button>
            <button type="button" style={secondaryButton} onClick={() => setMovement(null)}>{t("boissons.common.cancel")}</button>
          </div>
        </form>
      )}

      {canSetUp && (
        <form style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: 8, marginTop: 12 }} onSubmit={submitContainer}>
          <label style={fieldStyle}>
            {t("boissons.containers.name")}
            <input style={inputStyle} value={container.name} onChange={(e) => setContainer({ ...container, name: e.target.value })} required />
          </label>
          <label style={fieldStyle}>
            {t("boissons.containers.kind")}
            <select style={inputStyle} value={container.kind} disabled={container.id !== undefined} onChange={(e) => setContainer({ ...container, kind: e.target.value as ContainerKind })}>
              <option value="bottle">{t("boissons.containers.kindBottle")}</option>
              <option value="crate">{t("boissons.containers.kindCrate")}</option>
            </select>
          </label>
          <label style={fieldStyle}>
            {t("boissons.containers.deposit")}
            <input style={inputStyle} type="number" min="0" step="any" value={container.deposit} onChange={(e) => setContainer({ ...container, deposit: e.target.value })} required />
          </label>
          <button type="submit" style={primaryButtonStyle}>{container.id === undefined ? t("boissons.common.add") : t("boissons.common.save")}</button>
          {container.id !== undefined && (
            <button type="button" style={secondaryButton} onClick={() => setContainer(emptyContainer)}>{t("boissons.common.cancel")}</button>
          )}
        </form>
      )}

      <h3>{t("boissons.containers.drinksTitle")}</h3>
      {profiles.length === 0 ? (
        <p>{t("boissons.containers.noDrinks")}</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={tableStyle}>
            <thead>
              <tr>
                <th style={thStyle}>{t("boissons.containers.drink")}</th>
                <th style={thStyle}>{t("boissons.containers.bottleContainer")}</th>
                <th style={thStyle}>{t("boissons.containers.crateContainer")}</th>
                <th style={thStyle}>{t("boissons.containers.perCrate")}</th>
                <th style={thStyle}>{t("boissons.containers.cratePrice")}</th>
                <th style={thStyle} />
              </tr>
            </thead>
            <tbody>
              {profiles.map((p) => (
                <tr key={p.productId}>
                  <td style={tdStyle}>{productName(p.productId)}</td>
                  <td style={tdStyle}>{nameOf(p.bottleContainerId)}</td>
                  <td style={tdStyle}>{nameOf(p.crateContainerId)}</td>
                  <td style={tdStyle}>{p.bottlesPerCrate}</td>
                  <td style={tdStyle}>
                    {p.cratePrice > 0 ? formatMoney(p.cratePrice) : "—"}
                    {p.coldPrice > 0 && <div style={hintStyle}>{t("boissons.containers.coldColumn", { amount: formatMoney(p.coldPrice) })}</div>}
                  </td>
                  <td style={{ ...tdStyle, display: "flex", gap: 6 }}>
                    {canSetUp && (
                      <>
                        <button type="button" style={secondaryButton} onClick={() => editProfile(String(p.productId))}>
                          {t("boissons.common.edit")}
                        </button>
                        <button type="button" style={secondaryButton} onClick={() => void run(() => removeProfile(db, p.productId, permissions, user?.id))}>
                          {t("boissons.common.remove")}
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canSetUp && (
        <form style={{ ...cardStyle, flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: 8, marginTop: 12 }} onSubmit={submitProfile}>
          <label style={fieldStyle}>
            {t("boissons.containers.drink")}
            <select style={inputStyle} value={profile.productId} onChange={(e) => editProfile(e.target.value)} required>
              <option value="">{t("boissons.containers.pickDrink")}</option>
              {products.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label style={fieldStyle}>
            {t("boissons.containers.bottleContainer")}
            <select style={inputStyle} value={profile.bottle} onChange={(e) => setProfile({ ...profile, bottle: e.target.value })}>
              {containerOptions("bottle")}
            </select>
          </label>
          <label style={fieldStyle}>
            {t("boissons.containers.perCrate")}
            <input style={inputStyle} type="number" min="0" step="1" value={profile.perCrate} onChange={(e) => setProfile({ ...profile, perCrate: e.target.value })} />
          </label>
          <label style={fieldStyle}>
            {t("boissons.containers.crateContainer")}
            <select style={inputStyle} value={profile.crate} onChange={(e) => setProfile({ ...profile, crate: e.target.value })}>
              {containerOptions("crate")}
            </select>
          </label>
          <label style={fieldStyle}>
            {t("boissons.containers.cratePrice")}
            <input style={inputStyle} type="number" min="0" step="any" value={profile.cratePrice} onChange={(e) => setProfile({ ...profile, cratePrice: e.target.value })} />
          </label>
          <label style={fieldStyle}>
            {t("boissons.containers.coldPrice")}
            <input style={inputStyle} type="number" min="0" step="any" value={profile.coldPrice} onChange={(e) => setProfile({ ...profile, coldPrice: e.target.value })} />
          </label>
          <button type="submit" style={primaryButtonStyle}>{t("boissons.common.save")}</button>
          {profile.productId && (
            <button type="button" style={secondaryButton} onClick={() => setProfile(emptyProfile)}>{t("boissons.common.cancel")}</button>
          )}
        </form>
      )}
    </div>
  );
}

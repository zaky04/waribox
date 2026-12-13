import {
  createPurchase,
  listBoissons,
  listEmptyStock,
  listSuppliers,
  type BoissonRow,
  type BoissonsPurchaseData,
  type Container,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { count, ErrorText, errorMessage, fieldStyle, hintStyle, secondaryButton } from "./common";

type Supplier = typeof schema.suppliers.$inferSelect;

interface Line {
  variantId: number;
  crates: number;
  bottles: number;
  /** Prix d'un casier si la boisson se vend au casier, sinon d'une bouteille. */
  cost: number;
}

const emptyLine = { variantId: "", crates: "0", bottles: "0", cost: "" };

// Réception chez le fournisseur : casiers et bouteilles reçus (en réserve), vides rendues, payé comptant ou à crédit.
export function BoissonsReceivePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const [rows, setRows] = useState<BoissonRow[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [containers, setContainers] = useState<Array<Container & { empty: number }>>([]);
  const [supplierId, setSupplierId] = useState("");
  const [form, setForm] = useState(emptyLine);
  const [lines, setLines] = useState<Line[]>([]);
  const [returned, setReturned] = useState<Record<number, string>>({});
  // Consigne du fournisseur : saisie à la place du nombre proposé (emballages reçus pleins) et du montant unitaire.
  const [consigned, setConsigned] = useState<Record<number, string>>({});
  const [unitDeposits, setUnitDeposits] = useState<Record<number, string>>({});
  const [depositMethod, setDepositMethod] = useState<"cash" | "card" | "mobile_money">("cash");
  const [method, setMethod] = useState<"cash" | "card" | "mobile_money" | "credit">("cash");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [drinks, sup, empties] = await Promise.all([listBoissons(db, currentStoreId), listSuppliers(db), listEmptyStock(db, currentStoreId)]);
    setRows(drinks);
    setSuppliers(sup);
    setContainers(empties);
  }, [db, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rowOf = (variantId: number) => rows.find((r) => r.variantId === variantId);
  const row = rowOf(Number(form.variantId));
  const capacity = row?.profile.bottlesPerCrate ?? 0;
  const bottlesOf = (line: Line, drink: BoissonRow) => line.crates * drink.profile.bottlesPerCrate + line.bottles;
  const unitCostOf = (line: Line, drink: BoissonRow) => (drink.profile.bottlesPerCrate > 0 ? line.cost / drink.profile.bottlesPerCrate : line.cost);
  const known = lines.flatMap((line) => {
    const drink = rowOf(line.variantId);
    return drink ? [{ line, drink }] : [];
  });
  const total = known.reduce((n, l) => n + bottlesOf(l.line, l.drink) * unitCostOf(l.line, l.drink), 0);

  const receivedOf = (containerId: number) =>
    known.reduce(
      (n, l) =>
        n + (l.drink.profile.bottleContainerId === containerId ? bottlesOf(l.line, l.drink) : 0) + (l.drink.profile.crateContainerId === containerId ? l.line.crates : 0),
      0,
    );
  const deposits = containers.map((c) => {
    const quantity = consigned[c.id] === undefined ? receivedOf(c.id) : count(consigned[c.id]!);
    const unit = unitDeposits[c.id] === undefined ? c.depositAmount : Number(unitDeposits[c.id]);
    return { container: c, quantity, unit };
  });
  const depositTotal = deposits.reduce((n, d) => n + d.quantity * (d.unit || 0), 0);

  const addLine = (e: React.FormEvent) => {
    e.preventDefault();
    if (!row) return;
    const line: Line = { variantId: row.variantId, crates: capacity > 0 ? count(form.crates) : 0, bottles: count(form.bottles), cost: Number(form.cost) };
    setError(null);
    setNotice(null);
    if (bottlesOf(line, row) <= 0) return setError(t("boissons.errors.quantityPositive"));
    setLines((all) => [...all.filter((l) => l.variantId !== line.variantId), line]);
    setForm(emptyLine);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || currentStoreId == null || known.length === 0) return;
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      const data: BoissonsPurchaseData = {
        lines: deposits.map((d) => ({ containerId: d.container.id, emptiesReturned: count(returned[d.container.id] ?? ""), consigned: d.quantity, unitDeposit: d.unit || 0 })),
        depositMethod,
      };
      await createPurchase(
        db,
        {
          userId: user.id,
          supplierId: Number(supplierId),
          items: known.map(({ line, drink }) => ({
            variantId: line.variantId,
            quantity: bottlesOf(line, drink),
            unitCost: unitCostOf(line, drink),
            // Trace du casier pour l'historique, seulement quand la ligne ne contient que des casiers entiers.
            ...(line.crates > 0 && line.bottles === 0 ? { pack: { name: t("boissons.crate"), factor: drink.profile.bottlesPerCrate } } : {}),
          })),
          paymentMethod: method,
          amountPaid: method === "credit" ? 0 : undefined,
          storeId: currentStoreId,
          extensions: { boissons: data },
        },
        user.permissions,
      );
      setNotice(t("boissons.receive.done"));
      setLines([]);
      setReturned({});
      setConsigned({});
      setUnitDeposits({});
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("boissons.receive.title")}</h2>
      <p style={hintStyle}>{t("boissons.receive.hint")}</p>
      {rows.length === 0 ? (
        <p>{t("boissons.sale.noDrinks")}</p>
      ) : (
        <>
          <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10 }} onSubmit={addLine}>
            <select style={inputStyle} value={form.variantId} onChange={(e) => setForm({ ...emptyLine, variantId: e.target.value })} required>
              <option value="">{t("boissons.sale.pickDrink")}</option>
              {rows.map((r) => (
                <option key={r.variantId} value={r.variantId}>
                  {r.name}
                </option>
              ))}
            </select>
            {row && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {capacity > 0 && (
                  <label style={fieldStyle}>
                    {`${t("boissons.receive.crates")} (× ${capacity})`}
                    <input style={inputStyle} type="number" min="0" step="1" value={form.crates} onChange={(e) => setForm({ ...form, crates: e.target.value })} />
                  </label>
                )}
                <label style={fieldStyle}>
                  {t("boissons.receive.bottles")}
                  <input style={inputStyle} type="number" min="0" step="1" value={form.bottles} onChange={(e) => setForm({ ...form, bottles: e.target.value })} />
                </label>
                <label style={fieldStyle}>
                  {capacity > 0 ? t("boissons.receive.crateCost") : t("boissons.receive.unitCost")}
                  <input style={inputStyle} type="number" min="0" step="any" value={form.cost} onChange={(e) => setForm({ ...form, cost: e.target.value })} required />
                </label>
              </div>
            )}
            <button type="submit" style={secondaryButton} disabled={!row}>
              {t("boissons.receive.addLine")}
            </button>
          </form>

          <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10, marginTop: 12 }} onSubmit={(e) => void submit(e)}>
            {known.map(({ line, drink }) => (
              <div key={line.variantId} style={{ display: "flex", gap: 8, justifyContent: "space-between", alignItems: "center", flexWrap: "wrap" }}>
                <span>{`${drink.name} : ${t("boissons.sale.bottleSummary", { count: bottlesOf(line, drink) })} — ${formatMoney(bottlesOf(line, drink) * unitCostOf(line, drink))}`}</span>
                <button type="button" style={secondaryButton} onClick={() => setLines((all) => all.filter((l) => l.variantId !== line.variantId))}>
                  {t("boissons.common.remove")}
                </button>
              </div>
            ))}
            <select style={inputStyle} value={supplierId} onChange={(e) => setSupplierId(e.target.value)} required>
              <option value="">{t("boissons.receive.pickSupplier")}</option>
              {suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            {containers.length > 0 && (
              <fieldset style={{ border: "1px solid var(--color-border)", display: "flex", gap: 8, flexWrap: "wrap" }}>
                <legend>{t("boissons.receive.emptiesTitle")}</legend>
                {containers.map((c) => (
                  <label key={c.id} style={fieldStyle}>
                    {`${c.name} (${t("boissons.receive.emptiesHeld", { count: c.empty })})`}
                    <input style={inputStyle} type="number" min="0" max={c.empty} step="1" value={returned[c.id] ?? ""} onChange={(e) => setReturned({ ...returned, [c.id]: e.target.value })} />
                  </label>
                ))}
              </fieldset>
            )}
            {containers.length > 0 && known.length > 0 && (
              <fieldset style={{ border: "1px solid var(--color-border)", display: "flex", flexDirection: "column", gap: 8 }}>
                <legend>{t("boissons.receive.depositTitle")}</legend>
                <small style={hintStyle}>{t("boissons.receive.depositHint")}</small>
                {deposits.map((d) => (
                  <div key={d.container.id} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <label style={fieldStyle}>
                      {d.container.name}
                      <input style={inputStyle} type="number" min="0" step="1" value={consigned[d.container.id] ?? String(d.quantity)} onChange={(e) => setConsigned({ ...consigned, [d.container.id]: e.target.value })} />
                    </label>
                    <label style={fieldStyle}>
                      {t("boissons.receive.unitDeposit")}
                      <input style={inputStyle} type="number" min="0" step="any" value={unitDeposits[d.container.id] ?? String(d.container.depositAmount)} onChange={(e) => setUnitDeposits({ ...unitDeposits, [d.container.id]: e.target.value })} />
                    </label>
                  </div>
                ))}
                <select style={inputStyle} aria-label={t("boissons.receive.depositMethod")} value={depositMethod} onChange={(e) => setDepositMethod(e.target.value as typeof depositMethod)}>
                  <option value="cash">{t("boissons.common.cash")}</option>
                  <option value="mobile_money">{t("boissons.common.mobileMoney")}</option>
                  <option value="card">{t("boissons.common.card")}</option>
                </select>
                <strong>{t("boissons.receive.depositTotal", { amount: formatMoney(depositTotal) })}</strong>
              </fieldset>
            )}
            <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as typeof method)}>
              <option value="cash">{t("boissons.common.cash")}</option>
              <option value="mobile_money">{t("boissons.common.mobileMoney")}</option>
              <option value="card">{t("boissons.common.card")}</option>
              <option value="credit">{t("boissons.common.credit")}</option>
            </select>
            <strong>{t("boissons.receive.total", { amount: formatMoney(total) })}</strong>
            <ErrorText>{error}</ErrorText>
            {notice && <p style={{ margin: 0 }}>{notice}</p>}
            <button type="submit" style={primaryButtonStyle} disabled={busy || known.length === 0}>
              {t("boissons.receive.submit")}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

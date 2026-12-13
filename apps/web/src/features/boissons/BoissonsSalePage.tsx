import {
  cratePriceOf,
  createSale,
  ensureLocationsForStore,
  getSettings,
  listBoissons,
  listCustomers,
  type BoissonRow,
  type BoissonsSaleData,
  type CreateSaleInput,
} from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { SaleReceiptButtons } from "../../components/SaleReceiptButtons";
import { cardStyle, inputStyle, pageStyle, primaryButtonStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useApproval } from "../approval/ApprovalProvider";
import { useAuth } from "../auth/useAuth";
import { count, ErrorText, errorMessage, fieldStyle, hintStyle, secondaryButton } from "./common";

type Customer = typeof schema.customers.$inferSelect;
type Method = "cash" | "card" | "mobile_money" | "credit";

interface CartLine {
  variantId: number;
  crates: number;
  bottles: number;
  bottlesReturned: number;
  cratesReturned: number;
}

const emptyLine = { variantId: "", crates: "0", bottles: "0", bottlesReturned: "0", cratesReturned: "0" };

const bottlesOf = (line: CartLine, row: BoissonRow) => line.crates * row.profile.bottlesPerCrate + line.bottles;
const drinksOf = (line: CartLine, row: BoissonRow) =>
  line.crates * cratePriceOf(row.profile, row.unitPrice) + line.bottles * row.unitPrice;
const depositOf = (line: CartLine, row: BoissonRow) =>
  (bottlesOf(line, row) - line.bottlesReturned) * (row.bottle?.depositAmount ?? 0) +
  (line.crates - line.cratesReturned) * (row.crate?.depositAmount ?? 0);

// Vente d'un dépôt ou d'une buvette : casiers et bouteilles, emballages rendus (ou bus sur place), le reste consigné.
export function BoissonsSalePage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [rows, setRows] = useState<BoissonRow[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [settings, setSettings] = useState<Awaited<ReturnType<typeof getSettings>> | null>(null);
  const [products, setProducts] = useState<(typeof schema.products.$inferSelect)[]>([]);
  const [form, setForm] = useState(emptyLine);
  const [cart, setCart] = useState<CartLine[]>([]);
  const [customerId, setCustomerId] = useState("");
  const [method, setMethod] = useState<Method>("cash");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ticketSaleId, setTicketSaleId] = useState<number | null>(null);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [drinks, people, current, allProducts] = await Promise.all([
      listBoissons(db, currentStoreId),
      listCustomers(db),
      getSettings(db),
      db.select().from(schema.products),
    ]);
    setRows(drinks);
    setCustomers(people);
    setSettings(current);
    setProducts(allProducts);
  }, [db, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const rowOf = (variantId: number) => rows.find((r) => r.variantId === variantId);
  const row = rowOf(Number(form.variantId));
  const draft: CartLine = {
    variantId: Number(form.variantId),
    crates: row?.profile.bottlesPerCrate ? count(form.crates) : 0,
    bottles: count(form.bottles),
    bottlesReturned: row?.bottle ? count(form.bottlesReturned) : 0,
    cratesReturned: row?.crate ? count(form.cratesReturned) : 0,
  };

  const addLine = (e: React.FormEvent) => {
    e.preventDefault();
    if (!row) return;
    setNotice(null);
    setError(null);
    if (bottlesOf(draft, row) <= 0) return setError(t("boissons.errors.quantityPositive"));
    if (draft.bottlesReturned > bottlesOf(draft, row) || draft.cratesReturned > draft.crates) {
      return setError(t("boissons.errors.returnedExceedsSold"));
    }
    // Une seule ligne par boisson : les emballages se comptent ensemble.
    setCart((lines) => {
      const old = lines.find((l) => l.variantId === draft.variantId);
      if (!old) return [...lines, draft];
      return lines.map((l) =>
        l.variantId === draft.variantId
          ? {
              variantId: l.variantId,
              crates: l.crates + draft.crates,
              bottles: l.bottles + draft.bottles,
              bottlesReturned: l.bottlesReturned + draft.bottlesReturned,
              cratesReturned: l.cratesReturned + draft.cratesReturned,
            }
          : l,
      );
    });
    setForm(emptyLine);
  };

  const lines = cart.flatMap((line) => {
    const found = rowOf(line.variantId);
    return found ? [{ line, row: found }] : [];
  });
  const drinksTotal = lines.reduce((n, l) => n + drinksOf(l.line, l.row), 0);
  const depositTotal = lines.reduce((n, l) => n + depositOf(l.line, l.row), 0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || currentStoreId == null || lines.length === 0) return;
    setError(null);
    setNotice(null);
    setTicketSaleId(null);
    setBusy(true);
    try {
      const locations = await ensureLocationsForStore(db, currentStoreId);
      const taxRateOf = (productId: number) =>
        settings?.taxEnabled ? (products.find((p) => p.id === productId)?.taxRate ?? settings.defaultTaxRate ?? 0) : 0;
      const items: CreateSaleInput["items"] = lines.flatMap(({ line, row: drink }) => {
        const taxRate = taxRateOf(drink.productId);
        const factor = drink.profile.bottlesPerCrate;
        return [
          ...(line.crates > 0
            ? [
                {
                  variantId: line.variantId,
                  quantity: line.crates * factor,
                  unitPrice: cratePriceOf(drink.profile, drink.unitPrice) / factor,
                  taxRate,
                  pack: { name: t("boissons.crate"), factor },
                },
              ]
            : []),
          ...(line.bottles > 0 ? [{ variantId: line.variantId, quantity: line.bottles, unitPrice: drink.unitPrice, taxRate }] : []),
        ];
      });
      const data: BoissonsSaleData = {
        lines: lines.map(({ line }) => ({
          variantId: line.variantId,
          crates: line.crates,
          bottlesReturned: line.bottlesReturned,
          cratesReturned: line.cratesReturned,
        })),
      };
      const sale = await approval.run((a) =>
        createSale(
          db,
          {
            userId: user.id,
            saleMode: "pos",
            customerId: customerId ? Number(customerId) : null,
            items,
            paymentMethod: method,
            amountPaid: method === "credit" ? 0 : undefined,
            surfaceLocationId: locations.surface_vente,
            storeId: currentStoreId,
            extensions: { boissons: data },
            approval: a,
          },
          user.permissions,
        ),
      );
      if (sale === undefined) return;
      setTicketSaleId(sale.id);
      setNotice(t("boissons.sale.done", { drinks: formatMoney(drinksTotal), deposit: formatMoney(depositTotal) }));
      setCart([]);
      setCustomerId("");
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const summary = (line: CartLine) =>
    [
      line.crates > 0 ? t("boissons.sale.crateSummary", { count: line.crates }) : null,
      line.bottles > 0 ? t("boissons.sale.bottleSummary", { count: line.bottles }) : null,
    ]
      .filter(Boolean)
      .join(" + ");

  const numberField = (key: "crates" | "bottles" | "bottlesReturned" | "cratesReturned", label: string) => (
    <label style={fieldStyle}>
      {label}
      <input style={inputStyle} type="number" min="0" step="1" value={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.value })} />
    </label>
  );

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("boissons.sale.title")}</h2>
      <p style={hintStyle}>{t("boissons.sale.hint")}</p>
      {rows.length === 0 ? (
        <p>{t("boissons.sale.noDrinks")}</p>
      ) : (
        <>
          <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10 }} onSubmit={addLine}>
            <select style={inputStyle} value={form.variantId} onChange={(e) => setForm({ ...emptyLine, variantId: e.target.value })} required>
              <option value="">{t("boissons.sale.pickDrink")}</option>
              {rows.map((r) => (
                <option key={r.variantId} value={r.variantId}>
                  {`${r.name} — ${formatMoney(r.unitPrice)} (${t("boissons.sale.inStock", { count: r.surface })}${r.stock > r.surface ? `, ${t("boissons.sale.inReserve", { count: r.stock - r.surface })}` : ""})`}
                </option>
              ))}
            </select>
            {row && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {row.profile.bottlesPerCrate > 0 && numberField("crates", `${t("boissons.sale.crates")} (× ${row.profile.bottlesPerCrate})`)}
                {numberField("bottles", t("boissons.sale.bottles"))}
                {row.bottle && numberField("bottlesReturned", t("boissons.sale.bottlesReturned"))}
                {row.crate && numberField("cratesReturned", t("boissons.sale.cratesReturned"))}
              </div>
            )}
            <button type="submit" style={secondaryButton} disabled={!row}>
              {t("boissons.sale.addLine")}
            </button>
          </form>

          <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10, marginTop: 12 }} onSubmit={(e) => void submit(e)}>
            {lines.map(({ line, row: drink }) => (
              <div key={line.variantId} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                <span>{`${drink.name} : ${summary(line)} — ${formatMoney(drinksOf(line, drink))}`}</span>
                <span style={hintStyle}>{t("boissons.sale.depositLine", { amount: formatMoney(depositOf(line, drink)) })}</span>
                <button type="button" style={secondaryButton} onClick={() => setCart((c) => c.filter((l) => l.variantId !== line.variantId))}>
                  {t("boissons.common.remove")}
                </button>
              </div>
            ))}
            <select style={inputStyle} value={customerId} onChange={(e) => setCustomerId(e.target.value)} required={depositTotal > 0 || method === "credit"}>
              <option value="">{depositTotal > 0 || method === "credit" ? t("boissons.sale.customerRequired") : t("boissons.sale.customerOptional")}</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.fullName}
                </option>
              ))}
            </select>
            <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as Method)}>
              <option value="cash">{t("boissons.common.cash")}</option>
              <option value="mobile_money">{t("boissons.common.mobileMoney")}</option>
              <option value="card">{t("boissons.common.card")}</option>
              <option value="credit">{t("boissons.common.credit")}</option>
            </select>
            <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 8 }}>
              <div>{t("boissons.sale.drinksLine", { amount: formatMoney(drinksTotal) })}</div>
              <div>{t("boissons.sale.depositLine", { amount: formatMoney(depositTotal) })}</div>
              <strong>{t("boissons.sale.toCollect", { amount: formatMoney((method === "credit" ? 0 : drinksTotal) + depositTotal) })}</strong>
              {method === "credit" && <div style={hintStyle}>{t("boissons.sale.creditNote", { amount: formatMoney(drinksTotal) })}</div>}
            </div>
            <ErrorText>{error}</ErrorText>
            {notice && <p style={{ margin: 0 }}>{notice}</p>}
            {ticketSaleId != null && <SaleReceiptButtons saleId={ticketSaleId} />}
            <button type="submit" style={primaryButtonStyle} disabled={busy || lines.length === 0}>
              {t("boissons.sale.submit")}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

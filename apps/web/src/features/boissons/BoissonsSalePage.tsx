import {
  bottlePriceOf,
  cratePriceOf,
  createSale,
  ensureLocationsForStore,
  getSettings,
  listBoissons,
  listCustomers,
  mixKeyOf,
  roundMoney,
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
  cold: boolean;
  crates: number;
  bottles: number;
  bottlesReturned: number;
  cratesReturned: number;
}

const emptyLine = { variantId: "", cold: false, crates: "0", bottles: "0", bottlesReturned: "0", cratesReturned: "0" };

const bottlesOf = (line: CartLine, row: BoissonRow) => line.crates * row.profile.bottlesPerCrate + line.bottles;
// Au frais, les casiers se vendent au prix des bouteilles fraîches.
const crateOf = (row: BoissonRow, cold: boolean) =>
  cold && row.profile.coldPrice > 0
    ? bottlePriceOf(row.profile, row.unitPrice, true) * row.profile.bottlesPerCrate
    : cratePriceOf(row.profile, row.unitPrice);
const drinksOf = (line: CartLine, row: BoissonRow) =>
  line.crates * crateOf(row, line.cold) + line.bottles * bottlePriceOf(row.profile, row.unitPrice, line.cold);
const depositOf = (line: CartLine, row: BoissonRow) =>
  (bottlesOf(line, row) - line.bottlesReturned) * (row.bottle?.depositAmount ?? 0) +
  (line.crates - line.cratesReturned) * (row.crate?.depositAmount ?? 0);

/** Casiers panachés du panier : part de chaque boisson. */
interface MixedLine {
  crates: number;
  cratesReturned: number;
  parts: { variantId: number; bottles: number; returned: number }[];
}

const keyOf = (line: { variantId: number; cold: boolean }) => `${line.variantId}:${line.cold}`;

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
  const [mixedCart, setMixedCart] = useState<MixedLine[]>([]);
  const [mixedType, setMixedType] = useState("");
  const [mixedCrates, setMixedCrates] = useState("1");
  const [mixedReturned, setMixedReturned] = useState("0");
  const [mixedParts, setMixedParts] = useState<Record<number, { bottles: string; returned: string }>>({});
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
    cold: form.cold && (row?.profile.coldPrice ?? 0) > 0,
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
    // Une seule ligne par boisson et par température : les emballages se comptent ensemble.
    setCart((lines) => {
      const old = lines.find((l) => keyOf(l) === keyOf(draft));
      if (!old) return [...lines, draft];
      return lines.map((l) =>
        keyOf(l) === keyOf(draft)
          ? {
              ...l,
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

  // Types de casier partagés par au moins deux boissons : de quoi composer un panaché.
  const mixGroups = [...new Set(rows.map((r) => mixKeyOf(r.profile)))]
    .flatMap((key) => {
      const members = key == null ? [] : rows.filter((r) => mixKeyOf(r.profile) === key);
      return members.length > 1 ? [{ key: key!, members, capacity: members[0]!.profile.bottlesPerCrate, crate: members[0]!.crate }] : [];
    });
  const group = mixGroups.find((g) => g.key === mixedType) ?? mixGroups[0];
  const partOf = (variantId: number) => mixedParts[variantId] ?? { bottles: "0", returned: "0" };
  const mixedTotal = group?.members.reduce((n, m) => n + count(partOf(m.variantId).bottles), 0) ?? 0;

  const addMixed = (e: React.FormEvent) => {
    e.preventDefault();
    if (!group) return;
    setNotice(null);
    setError(null);
    const crates = count(mixedCrates);
    if (crates === 0 || mixedTotal !== crates * group.capacity) return setError(t("boissons.errors.mixedIncomplete", { capacity: group.capacity }));
    const parts = group.members
      .map((m) => ({ variantId: m.variantId, bottles: count(partOf(m.variantId).bottles), returned: count(partOf(m.variantId).returned) }))
      .filter((p) => p.bottles > 0);
    const cratesReturned = group.crate ? count(mixedReturned) : 0;
    if (cratesReturned > crates || parts.some((p) => p.returned > p.bottles)) return setError(t("boissons.errors.returnedExceedsSold"));
    setMixedCart((c) => [...c, { crates, cratesReturned, parts }]);
    setMixedParts({});
    setMixedCrates("1");
    setMixedReturned("0");
  };

  const lines = cart.flatMap((line) => {
    const found = rowOf(line.variantId);
    return found ? [{ line, row: found }] : [];
  });
  const mixedLines = mixedCart.flatMap((mix) => {
    const parts = mix.parts.flatMap((p) => {
      const found = rowOf(p.variantId);
      return found ? [{ ...p, row: found, unit: cratePriceOf(found.profile, found.unitPrice) / found.profile.bottlesPerCrate }] : [];
    });
    if (parts.length === 0) return [];
    const bottleDeposit = parts.reduce((n, p) => n + (p.bottles - (p.row.bottle ? p.returned : 0)) * (p.row.bottle?.depositAmount ?? 0), 0);
    return [
      {
        mix,
        parts,
        drinks: parts.reduce((n, p) => n + roundMoney(p.bottles * p.unit), 0),
        deposit: bottleDeposit + (mix.crates - mix.cratesReturned) * (parts[0]!.row.crate?.depositAmount ?? 0),
      },
    ];
  });
  const drinksTotal = lines.reduce((n, l) => n + drinksOf(l.line, l.row), 0) + mixedLines.reduce((n, m) => n + m.drinks, 0);
  const depositTotal = lines.reduce((n, l) => n + depositOf(l.line, l.row), 0) + mixedLines.reduce((n, m) => n + m.deposit, 0);
  const cartEmpty = lines.length === 0 && mixedLines.length === 0;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || currentStoreId == null || cartEmpty) return;
    setError(null);
    setNotice(null);
    setTicketSaleId(null);
    setBusy(true);
    try {
      const locations = await ensureLocationsForStore(db, currentStoreId);
      const taxRateOf = (productId: number) =>
        settings?.taxEnabled ? (products.find((p) => p.id === productId)?.taxRate ?? settings.defaultTaxRate ?? 0) : 0;
      const items: CreateSaleInput["items"] = [
        ...lines.flatMap(({ line, row: drink }) => {
          const taxRate = taxRateOf(drink.productId);
          const factor = drink.profile.bottlesPerCrate;
          const cold = line.cold;
          return [
            ...(line.crates > 0
              ? [
                  {
                    variantId: line.variantId,
                    quantity: line.crates * factor,
                    unitPrice: crateOf(drink, cold) / factor,
                    taxRate,
                    pack: { name: t(cold ? "boissons.coldCrate" : "boissons.crate"), factor },
                  },
                ]
              : []),
            ...(line.bottles > 0
              ? [
                  {
                    variantId: line.variantId,
                    quantity: line.bottles,
                    unitPrice: bottlePriceOf(drink.profile, drink.unitPrice, cold),
                    taxRate,
                    ...(cold ? { pack: { name: t("boissons.cold"), factor: 1 } } : {}),
                  },
                ]
              : []),
          ];
        }),
        ...mixedLines.flatMap(({ parts }) =>
          parts.map((p) => ({
            variantId: p.variantId,
            quantity: p.bottles,
            unitPrice: p.unit,
            taxRate: taxRateOf(p.row.productId),
            pack: { name: t("boissons.mixedCrate"), factor: p.row.profile.bottlesPerCrate },
          })),
        ),
      ];
      // Une entrée d'emballages par boisson, toutes températures et panachés confondus.
      const emballages = new Map<number, BoissonsSaleData["lines"][number]>();
      const entryOf = (variantId: number) => {
        const entry = emballages.get(variantId) ?? { variantId, crates: 0, bottlesReturned: 0, cratesReturned: 0 };
        emballages.set(variantId, entry);
        return entry;
      };
      for (const { line } of lines) {
        const entry = entryOf(line.variantId);
        entry.crates += line.crates;
        entry.bottlesReturned += line.bottlesReturned;
        entry.cratesReturned += line.cratesReturned;
      }
      for (const { parts } of mixedLines) {
        for (const p of parts) entryOf(p.variantId).bottlesReturned += p.row.bottle ? p.returned : 0;
      }
      const data: BoissonsSaleData = {
        lines: [...emballages.values()],
        mixed: mixedLines.map(({ mix, parts }) => ({
          crates: mix.crates,
          cratesReturned: mix.cratesReturned,
          parts: parts.map((p) => ({ variantId: p.variantId, bottles: p.bottles })),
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
      setMixedCart([]);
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
            {row && row.profile.coldPrice > 0 && (
              <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input type="checkbox" checked={form.cold} onChange={(e) => setForm({ ...form, cold: e.target.checked })} />
                {t("boissons.sale.cold", { amount: formatMoney(bottlePriceOf(row.profile, row.unitPrice, true)) })}
              </label>
            )}
            <button type="submit" style={secondaryButton} disabled={!row}>
              {t("boissons.sale.addLine")}
            </button>
          </form>

          {group && (
            <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10, marginTop: 12 }} onSubmit={addMixed}>
              <strong>{t("boissons.sale.mixedTitle")}</strong>
              <span style={hintStyle}>{t("boissons.sale.mixedHint", { capacity: group.capacity })}</span>
              {mixGroups.length > 1 && (
                <label style={{ ...fieldStyle, flex: "0 0 auto" }}>
                  {t("boissons.sale.mixedType")}
                  <select style={inputStyle} value={group.key} onChange={(e) => { setMixedType(e.target.value); setMixedParts({}); }}>
                    {mixGroups.map((g) => (
                      <option key={g.key} value={g.key}>
                        {`${g.crate?.name ?? ""} (× ${g.capacity})`}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {group.members.map((m) => (
                <div key={m.variantId} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
                  <span style={{ flex: "1 0 100%" }}>{`${m.name} (${t("boissons.sale.inStock", { count: m.surface })})`}</span>
                  {(["bottles", "returned"] as const).map((field) =>
                    field === "returned" && !m.bottle ? null : (
                      <label key={field} style={{ ...fieldStyle, flex: "0 1 110px" }}>
                        {t(field === "bottles" ? "boissons.sale.mixedBottles" : "boissons.sale.mixedReturned")}
                        <input
                          style={inputStyle}
                          type="number"
                          min="0"
                          step="1"
                          value={partOf(m.variantId)[field]}
                          onChange={(e) => setMixedParts({ ...mixedParts, [m.variantId]: { ...partOf(m.variantId), [field]: e.target.value } })}
                        />
                      </label>
                    ),
                  )}
                </div>
              ))}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <label style={fieldStyle}>
                  {t("boissons.sale.mixedCrates")}
                  <input style={inputStyle} type="number" min="1" step="1" value={mixedCrates} onChange={(e) => setMixedCrates(e.target.value)} />
                </label>
                {group.crate && (
                  <label style={fieldStyle}>
                    {t("boissons.sale.cratesReturned")}
                    <input style={inputStyle} type="number" min="0" step="1" value={mixedReturned} onChange={(e) => setMixedReturned(e.target.value)} />
                  </label>
                )}
              </div>
              <span style={hintStyle}>{t("boissons.sale.mixedCount", { count: mixedTotal, total: count(mixedCrates) * group.capacity })}</span>
              <button type="submit" style={secondaryButton}>
                {t("boissons.sale.mixedAdd")}
              </button>
            </form>
          )}

          <form style={{ ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10, marginTop: 12 }} onSubmit={(e) => void submit(e)}>
            {lines.map(({ line, row: drink }) => (
              <div key={keyOf(line)} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                <span>{`${drink.name}${line.cold ? ` (${t("boissons.sale.coldMark")})` : ""} : ${summary(line)} — ${formatMoney(drinksOf(line, drink))}`}</span>
                <span style={hintStyle}>{t("boissons.sale.depositLine", { amount: formatMoney(depositOf(line, drink)) })}</span>
                <button type="button" style={secondaryButton} onClick={() => setCart((c) => c.filter((l) => keyOf(l) !== keyOf(line)))}>
                  {t("boissons.common.remove")}
                </button>
              </div>
            ))}
            {mixedLines.map(({ mix, parts, drinks, deposit }, index) => (
              <div key={index} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
                <span>{`${t("boissons.sale.mixedSummary", { count: mix.crates, detail: parts.map((p) => `${p.bottles} × ${p.row.name}`).join(", ") })} — ${formatMoney(drinks)}`}</span>
                <span style={hintStyle}>{t("boissons.sale.depositLine", { amount: formatMoney(deposit) })}</span>
                <button type="button" style={secondaryButton} onClick={() => setMixedCart((c) => c.filter((x) => x !== mix))}>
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
            <button type="submit" style={primaryButtonStyle} disabled={busy || cartEmpty}>
              {t("boissons.sale.submit")}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

import {
  addTabLine,
  cancelTab,
  cancelTabLine,
  listBoissons,
  listCustomers,
  listOpenTabs,
  openTab,
  payTab,
  type BoissonRow,
  type TabKind,
  type TabLineView,
  type TabView,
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

const panel = { ...cardStyle, flexDirection: "column", alignItems: "stretch", gap: 10, padding: 14, marginTop: 12 } as const;
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;

// Additions d'une buvette : tables et ardoises. On sert au fil de l'eau, on encaisse à la fin ; toute annulation d'une
// boisson servie demande un motif et un responsable.
export function BoissonsTabsPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId } = useAuth();
  const approval = useApproval();
  const [tabs, setTabs] = useState<TabView[]>([]);
  const [drinks, setDrinks] = useState<BoissonRow[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [kind, setKind] = useState<TabKind>("table");
  const [label, setLabel] = useState("");
  const [tabCustomer, setTabCustomer] = useState("");
  const [drink, setDrink] = useState("");
  const [quantity, setQuantity] = useState("1");
  const [cold, setCold] = useState(false);
  // Annulation en cours : une ligne, ou toute l'addition (`line` absente).
  const [cancelling, setCancelling] = useState<{ line?: TabLineView } | null>(null);
  const [cancelQuantity, setCancelQuantity] = useState("");
  const [reason, setReason] = useState("");
  const [taken, setTaken] = useState<Record<number, string>>({});
  const [payer, setPayer] = useState("");
  const [method, setMethod] = useState<Method>("cash");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ticketSaleId, setTicketSaleId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (currentStoreId == null) return;
    const [open, rows, people] = await Promise.all([listOpenTabs(db, currentStoreId), listBoissons(db, currentStoreId), listCustomers(db)]);
    setTabs(open);
    setDrinks(rows);
    setCustomers(people);
  }, [db, currentStoreId]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const tab = tabs.find((x) => x.id === selected) ?? null;

  const select = (id: number | null) => {
    setSelected(id);
    setCancelling(null);
    setTaken({});
    setPayer("");
    setMethod("cash");
    setDrink("");
    setQuantity("1");
    setCold(false);
    setError(null);
    setNotice(null);
    setTicketSaleId(null);
  };

  const run = async (action: () => Promise<void>) => {
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const submitOpen = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || currentStoreId == null) return;
    void run(async () => {
      const created = await openTab(
        db,
        { storeId: currentStoreId, kind, label, customerId: kind === "ardoise" && tabCustomer ? Number(tabCustomer) : null, userId: user.id },
        user.permissions,
      );
      setLabel("");
      setTabCustomer("");
      select(created.id);
    });
  };

  const submitLine = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !tab) return;
    void run(async () => {
      await addTabLine(db, { tabId: tab.id, variantId: Number(drink), quantity: count(quantity), cold, userId: user.id }, user.permissions);
      setQuantity("1");
    });
  };

  const submitCancel = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !tab || !cancelling) return;
    void run(async () => {
      const line = cancelling.line;
      const done = await approval.run(async (a) => {
        if (line) await cancelTabLine(db, { lineId: line.id, quantity: count(cancelQuantity), reason, userId: user.id, approval: a }, user.permissions);
        else await cancelTab(db, { tabId: tab.id, reason, userId: user.id, approval: a }, user.permissions);
        return true;
      });
      if (!done) return;
      setCancelling(null);
      if (!line) setSelected(null);
    });
  };

  const startCancel = (line?: TabLineView) => {
    setCancelling({ line });
    setCancelQuantity(line ? String(line.quantity) : "");
    setReason("");
    setError(null);
  };

  // Bouteilles servies par boisson, pour les consignées seulement.
  const consigned = (tab?.lines ?? []).reduce((map, line) => {
    const found = drinks.find((d) => d.variantId === line.variantId);
    if (!found?.bottle) return map;
    const old = map.get(line.variantId);
    return map.set(line.variantId, { name: line.name, deposit: found.bottle.depositAmount, quantity: (old?.quantity ?? 0) + line.quantity });
  }, new Map<number, { name: string; deposit: number; quantity: number }>());
  const takenOf = (variantId: number, served: number) => Math.min(count(taken[variantId] ?? "0"), served);
  const deposit = [...consigned].reduce((n, [id, c]) => n + takenOf(id, c.quantity) * c.deposit, 0);
  const needsCustomer = tab != null && tab.customerId == null && (deposit > 0 || method === "credit");

  const submitPay = (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !tab) return;
    void run(async () => {
      const sale = await approval.run((a) =>
        payTab(
          db,
          {
            tabId: tab.id,
            userId: user.id,
            paymentMethod: method,
            customerId: payer ? Number(payer) : null,
            taken: [...consigned].map(([variantId, c]) => ({ variantId, bottles: takenOf(variantId, c.quantity) })),
            approval: a,
          },
          user.permissions,
        ),
      );
      if (sale === undefined) return;
      select(null);
      setTicketSaleId(sale.id);
      setNotice(t("boissons.tabs.paid", { amount: formatMoney((method === "credit" ? 0 : sale.total) + deposit) }));
    });
  };

  const customerOptions = customers.map((c) => (
    <option key={c.id} value={c.id}>
      {c.fullName}
    </option>
  ));

  return (
    <div style={pageStyle}>
      <h2 style={{ margin: 0 }}>{t("boissons.tabs.title")}</h2>
      <p style={hintStyle}>{t("boissons.tabs.hint")}</p>
      <ErrorText>{error}</ErrorText>
      {notice && <p style={{ margin: 0 }}>{notice}</p>}
      {ticketSaleId != null && <SaleReceiptButtons saleId={ticketSaleId} />}

      {!tab ? (
        <>
          <form style={panel} onSubmit={submitOpen}>
            <div style={row}>
              {(["table", "ardoise"] as const).map((value) => (
                <label key={value} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input type="radio" name="tab-kind" checked={kind === value} onChange={() => setKind(value)} />
                  {t(value === "table" ? "boissons.tabs.table" : "boissons.tabs.ardoise")}
                </label>
              ))}
            </div>
            {kind === "table" ? (
              <label style={{ ...fieldStyle, flex: "0 0 auto" }}>
                {t("boissons.tabs.tableName")}
                <input style={inputStyle} value={label} maxLength={30} onChange={(e) => setLabel(e.target.value)} required />
              </label>
            ) : (
              <label style={{ ...fieldStyle, flex: "0 0 auto" }}>
                {t("boissons.tabs.customer")}
                <select style={inputStyle} value={tabCustomer} onChange={(e) => setTabCustomer(e.target.value)} required>
                  <option value="">{t("boissons.tabs.pickCustomer")}</option>
                  {customerOptions}
                </select>
              </label>
            )}
            <button type="submit" style={primaryButtonStyle} disabled={busy}>
              {t("boissons.tabs.open")}
            </button>
          </form>
          {tabs.length === 0 ? (
            <p>{t("boissons.tabs.none")}</p>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 8, marginTop: 12 }}>
              {tabs.map((x) => (
                <button key={x.id} type="button" style={{ ...secondaryButton, textAlign: "left" }} onClick={() => select(x.id)}>
                  <strong>{x.label}</strong>
                  <br />
                  <span style={hintStyle}>{t(x.kind === "table" ? "boissons.tabs.table" : "boissons.tabs.ardoise")}</span>
                  <br />
                  {formatMoney(x.total)}
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <>
          <div style={{ ...row, justifyContent: "space-between", marginTop: 12 }}>
            <h3 style={{ margin: 0 }}>{`${t(tab.kind === "table" ? "boissons.tabs.table" : "boissons.tabs.ardoise")} : ${tab.label}`}</h3>
            <button type="button" style={secondaryButton} onClick={() => select(null)}>
              {t("boissons.tabs.back")}
            </button>
          </div>

          <form style={panel} onSubmit={submitLine}>
            <select style={inputStyle} aria-label={t("boissons.sale.pickDrink")} value={drink} onChange={(e) => setDrink(e.target.value)} required>
              <option value="">{t("boissons.sale.pickDrink")}</option>
              {drinks.map((d) => (
                <option key={d.variantId} value={d.variantId}>
                  {`${d.name} — ${formatMoney(d.unitPrice)} (${t("boissons.sale.inStock", { count: d.surface })})`}
                </option>
              ))}
            </select>
            <div style={row}>
              <label style={{ ...fieldStyle, flex: "0 1 110px" }}>
                {t("boissons.tabs.quantity")}
                <input style={inputStyle} type="number" min="1" step="1" value={quantity} onChange={(e) => setQuantity(e.target.value)} required />
              </label>
              {(drinks.find((d) => String(d.variantId) === drink)?.profile.coldPrice ?? 0) > 0 && (
                <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input type="checkbox" checked={cold} onChange={(e) => setCold(e.target.checked)} />
                  {t("boissons.tabs.coldOption")}
                </label>
              )}
              <button type="submit" style={primaryButtonStyle} disabled={busy}>
                {t("boissons.tabs.add")}
              </button>
            </div>
          </form>

          <div style={panel}>
            {tab.lines.length === 0 && <span>{t("boissons.tabs.empty")}</span>}
            {tab.lines.map((line) => (
              <div key={line.id} style={{ ...row, justifyContent: "space-between" }}>
                <span>{`${line.quantity} × ${line.name}${line.cold ? ` (${t("boissons.sale.coldMark")})` : ""} — ${formatMoney(line.total)}`}</span>
                <button type="button" style={secondaryButton} onClick={() => startCancel(line)}>
                  {t("boissons.tabs.cancelLine")}
                </button>
              </div>
            ))}
            <strong>{t("boissons.tabs.total", { amount: formatMoney(tab.total) })}</strong>
            {tab.lines.length === 0 ? (
              <button type="button" style={secondaryButton} disabled={busy} onClick={() => user && void run(async () => {
                await cancelTab(db, { tabId: tab.id, reason: "", userId: user.id }, user.permissions);
                setSelected(null);
              })}>
                {t("boissons.tabs.cancelTab")}
              </button>
            ) : (
              <button type="button" style={secondaryButton} onClick={() => startCancel()}>
                {t("boissons.tabs.cancelTab")}
              </button>
            )}
          </div>

          {cancelling && (
            <form style={panel} onSubmit={submitCancel}>
              <strong>
                {cancelling.line ? t("boissons.tabs.cancelTitle", { name: cancelling.line.name }) : t("boissons.tabs.cancelTabTitle", { label: tab.label })}
              </strong>
              <span style={hintStyle}>{t("boissons.tabs.cancelHint")}</span>
              {cancelling.line && (
                <label style={{ ...fieldStyle, flex: "0 0 auto" }}>
                  {t("boissons.tabs.cancelQuantity")}
                  <input style={inputStyle} type="number" min="1" max={cancelling.line.quantity} step="1" value={cancelQuantity} onChange={(e) => setCancelQuantity(e.target.value)} required />
                </label>
              )}
              <label style={{ ...fieldStyle, flex: "0 0 auto" }}>
                {t("boissons.tabs.reason")}
                <input style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} required />
              </label>
              <div style={row}>
                <button type="submit" style={primaryButtonStyle} disabled={busy}>
                  {t("boissons.tabs.confirmCancel")}
                </button>
                <button type="button" style={secondaryButton} onClick={() => setCancelling(null)}>
                  {t("boissons.common.cancel")}
                </button>
              </div>
            </form>
          )}

          {tab.lines.length > 0 && !cancelling && (
            <form style={panel} onSubmit={submitPay}>
              <strong>{t("boissons.tabs.pay")}</strong>
              {consigned.size > 0 && <span style={hintStyle}>{t("boissons.tabs.takenHint")}</span>}
              {[...consigned].map(([variantId, c]) => (
                <label key={variantId} style={{ ...fieldStyle, flex: "0 0 auto" }}>
                  {t("boissons.tabs.taken", { name: c.name })}
                  <input style={inputStyle} type="number" min="0" max={c.quantity} step="1" value={taken[variantId] ?? "0"} onChange={(e) => setTaken({ ...taken, [variantId]: e.target.value })} />
                </label>
              ))}
              {tab.customerId == null && (
                <select style={inputStyle} aria-label={t("boissons.tabs.optionalCustomer")} value={payer} onChange={(e) => setPayer(e.target.value)} required={needsCustomer}>
                  <option value="">{t(needsCustomer ? "boissons.tabs.tableCustomer" : "boissons.tabs.optionalCustomer")}</option>
                  {customerOptions}
                </select>
              )}
              <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as Method)}>
                <option value="cash">{t("boissons.common.cash")}</option>
                <option value="mobile_money">{t("boissons.common.mobileMoney")}</option>
                <option value="card">{t("boissons.common.card")}</option>
                <option value="credit">{t("boissons.common.credit")}</option>
              </select>
              <div>{t("boissons.tabs.deposit", { amount: formatMoney(deposit) })}</div>
              <strong>{t("boissons.tabs.toCollect", { amount: formatMoney((method === "credit" ? 0 : tab.total) + deposit) })}</strong>
              <button type="submit" style={primaryButtonStyle} disabled={busy}>
                {t("boissons.tabs.pay")}
              </button>
            </form>
          )}
        </>
      )}
    </div>
  );
}

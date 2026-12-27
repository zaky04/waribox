import { useApproval } from "../approval/ApprovalProvider";
import { formatAmount } from "../../lib/format";
import { getStockExemptVariants, getNothingToRestockVariants, getRestockOffByDefaultVariants, createRefund, getRefundedQuantities, invoiceDiscountFactor, listRefundsForSale, listSaleItems, planRefundAmounts, returnedLineValue, previewRefundSplit, listSaleSerials, getLateReturn, getSettings, isRelayDevice, listRefundVouchers, type VoucherSummary, joinSerials, getSalePending, type RefundMethod, type SaleSerial } from "@gestion-boutique/core";
import { schema } from "@gestion-boutique/database";
import { getCurrency } from "@gestion-boutique/i18n";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { MobileAccountField, NO_MOBILE_CHANNEL, toMobileChannel } from "../../components/MobileAccountField";
import { useDatabase } from "../../app/DatabaseProvider";
import { useAuth } from "../auth/useAuth";
import { VoucherSlipButtons } from "../habillement/VoucherSlipButtons";
import { cardStyle, inputStyle, primaryButtonStyle } from "../../components/sharedStyles";

type Sale = typeof schema.sales.$inferSelect;
type SaleItem = typeof schema.saleItems.$inferSelect;

interface RefundLineState {
  quantity: string;
  restock: boolean;
}

export function RefundModal({
  sale,
  variantLabel,
  onClose,
  onDone,
}: {
  sale: Sale;
  variantLabel: (variantId: number) => string;
  onClose: () => void;
  onDone: () => void;
}) {
  const db = useDatabase();
  const { user } = useAuth();
  const { t } = useTranslation();
  const approval = useApproval();

  const METHOD_LABELS: Record<RefundMethod, string> = {
    cash: t("journals.refundMethods.cash"),
    card: t("journals.refundMethods.card"),
    mobile_money: t("journals.refundMethods.mobile_money"),
  };

  const [items, setItems] = useState<SaleItem[]>([]);
  const [refunded, setRefunded] = useState<Record<number, number>>({});
  const [refundedTotal, setRefundedTotal] = useState(0);
  const [lines, setLines] = useState<Record<number, RefundLineState>>({});
  const [reason, setReason] = useState("");
  const [method, setMethod] = useState<RefundMethod>("cash");
  const [mobileChannel, setMobileChannel] = useState(NO_MOBILE_CHANNEL);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  // Lignes vendues sans sortie de leur propre stock (ex. plats) : remise en stock décochée par défaut.
  const [madeToOrder, setMadeToOrder] = useState<Set<number>>(new Set());
  // Parmi elles, celles où il n'y a rien à remettre (prestations, main-d'œuvre) : pas de case à cocher.
  const [nothingToRestock, setNothingToRestock] = useState<Set<number>>(new Set());
  // Pharmacie : un médicament rendu ne revient pas en rayon sans que le pharmacien le coche.
  const [restockOff, setRestockOff] = useState<Set<number>>(new Set());
  // Téléphonie : appareils de la vente encore chez le client, et ceux cochés comme rendus.
  const [soldSerials, setSoldSerials] = useState<SaleSerial[]>([]);
  const [returned, setReturned] = useState<string[]>([]);
  // Matériaux : ce qui n'a pas encore été enlevé, et la part que le client rapporte.
  const [pending, setPending] = useState<Map<number, number>>(new Map());
  const [broughtBack, setBroughtBack] = useState<Record<number, string>>({});
  // Habillement : rendre en avoir, et délai de retour dépassé.
  const [clothing, setClothing] = useState(false);
  const [late, setLate] = useState<{ days: number; delay: number } | null>(null);
  const [asVoucher, setAsVoucher] = useState(false);
  const [issued, setIssued] = useState<VoucherSummary | null>(null);

  useEffect(() => {
    (async () => {
      const [saleItems, refundedQty] = await Promise.all([listSaleItems(db, sale.id), getRefundedQuantities(db, sale.id)]);
      const exempt = await getStockExemptVariants(db, saleItems.map((i) => i.variantId), sale.id);
      setMadeToOrder(exempt);
      setNothingToRestock(await getNothingToRestockVariants(db, saleItems.map((i) => i.variantId), sale.id));
      setPending(await getSalePending(db, sale.id));
      const off = await getRestockOffByDefaultVariants(db, saleItems.map((i) => i.variantId));
      setRestockOff(off);
      setClothing((await getSettings(db)).sectorType === "habillement" && !isRelayDevice());
      setLate(await getLateReturn(db, sale));
      setSoldSerials((await listSaleSerials(db, sale.id)).filter((s) => !s.refunded));
      setItems(saleItems);
      setRefunded(refundedQty);
      setRefundedTotal((await listRefundsForSale(db, sale.id)).reduce((sum, r) => sum + r.total, 0));
      const initialLines: Record<number, RefundLineState> = {};
      for (const item of saleItems) {
        initialLines[item.id] = { quantity: "", restock: !exempt.has(item.variantId) && !off.has(item.variantId) };
      }
      setLines(initialLines);
      setLoading(false);
    })();
  }, [db, sale.id]);

  const remaining = (item: SaleItem) => item.quantity - (refunded[item.id] ?? 0);

  // Une remise sur la facture est répartie sur les lignes (même règle que le service).
  const paidFactor = invoiceDiscountFactor(sale.discount, items.reduce((sum, item) => sum + item.total, 0));
  // Même calcul que le service (arrondi compris) : le montant affiché est celui qui sera rendu.
  const picked = items.map((item) => ({ item, qty: Math.max(0, Number(lines[item.id]?.quantity ?? 0) || 0) }));
  const everythingReturned = picked.every((p) => (refunded[p.item.id] ?? 0) + p.qty >= p.item.quantity);
  const previewTotal = planRefundAmounts({
    lines: picked
      .filter((p) => p.qty > 0)
      .map((p) => {
        const before = refunded[p.item.id] ?? 0;
        return (returnedLineValue(p.item, before + p.qty) - returnedLineValue(p.item, before)) * paidFactor;
      }),
    priorExact: items.reduce((sum, item) => sum + returnedLineValue(item, refunded[item.id] ?? 0) * paidFactor, 0),
    decimals: getCurrency().decimals,
    saleTotal: sale.total,
    refundedTotal,
    everythingReturned,
  }).total;

  // Vente assurée ou à crédit : le client ne reçoit pas tout le montant remboursé, le caissier doit voir ce qu'il rend.
  const [split, setSplit] = useState<{ total: number; thirdParty: number; creditReduced: number; cash: number } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void previewRefundSplit(db, {
      saleId: sale.id,
      total: previewTotal,
      everythingReturned,
      extensions: asVoucher ? { habillement: { asVoucher: true } } : undefined,
    }).then((result) => {
      if (!cancelled) setSplit({ total: previewTotal, ...result });
    });
    return () => {
      cancelled = true;
    };
  }, [db, sale.id, previewTotal, everythingReturned, asVoucher]);
  const reduced = split && split.total === previewTotal && (split.thirdParty > 0 || split.creditReduced > 0) ? split : null;

  const handleSubmit = async () => {
    if (!user) return;
    setError(null);

    const selected = items
      .map((item) => {
        const qty = Number(lines[item.id]?.quantity ?? 0);
        return { saleItemId: item.id, quantity: qty, restock: lines[item.id]?.restock ?? (!madeToOrder.has(item.variantId) && !restockOff.has(item.variantId)) };
      })
      .filter((line) => line.quantity > 0);

    if (selected.length === 0) {
      setError(t("journals.refundModal.errorQuantityRequired"));
      return;
    }

    if (!reason.trim()) {
      setError(t("journals.refundModal.errorReasonRequired"));
      return;
    }

    // Seuls les numéros des articles effectivement remboursés sont transmis.
    const refundedVariants = new Set(items.filter((i) => selected.some((l) => l.saleItemId === i.id)).map((i) => i.variantId));
    const serials = soldSerials.filter((s) => refundedVariants.has(s.variantId) && returned.includes(s.serial)).map((s) => s.serial);

    const materiaux = selected
      .filter((l) => pending.has(l.saleItemId))
      .map((l) => ({ saleItemId: l.saleItemId, returned: Number(broughtBack[l.saleItemId] ?? 0) || 0 }));
    const extensions = {
      ...(serials.length > 0 ? { telephonie: { serials } } : {}),
      ...(materiaux.length > 0 ? { materiaux: { lines: materiaux } } : {}),
      ...(asVoucher ? { habillement: { asVoucher: true } } : {}),
    };

    setSaving(true);
    try {
      const done = await approval.run((a) =>
        createRefund(
          db,
          {
            saleId: sale.id,
            items: selected,
            reason: reason.trim(),
            method,
            mobile: toMobileChannel(method, mobileChannel),
            userId: user.id,
            approval: a,
            ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
          },
          user.permissions,
        ),
      );
      onDone();
      // Un avoir a été créé : son numéro doit être remis au client avant de fermer.
      const [voucher] = clothing ? await listRefundVouchers(db, done.id) : [];
      if (voucher) setIssued(voucher);
      else onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("journals.refundModal.errorGeneric"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0, 0, 0, 0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1000,
        padding: 16,
      }}
      onClick={onClose}
    >
      <div
        style={{ ...cardStyle, width: "min(560px, 100%)", maxHeight: "85vh", overflowY: "auto", marginTop: 0 }}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 style={{ margin: 0 }}>{t("journals.refundModal.title", { number: sale.number })}</h2>

        {issued ? (
          <div role="status" style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 12 }}>
            <strong>{t("habillement.vouchers.created", { number: issued.number, amount: formatAmount(issued.amount) })}</strong>
            <VoucherSlipButtons voucher={issued} />
            <button type="button" style={primaryButtonStyle} onClick={onClose}>
              {t("habillement.close")}
            </button>
          </div>
        ) : loading ? (
          <p>{t("journals.refundModal.loading")}</p>
        ) : (
          <>
            <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 12 }}>
              <thead>
                <tr>
                  <th style={{ textAlign: "left", padding: 6 }}>{t("journals.refundModal.item")}</th>
                  <th style={{ textAlign: "right", padding: 6 }}>{t("journals.refundModal.remaining")}</th>
                  <th style={{ textAlign: "right", padding: 6 }}>{t("journals.refundModal.quantityToRefund")}</th>
                  <th style={{ textAlign: "center", padding: 6 }}>{t("journals.refundModal.restock")}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const max = remaining(item);
                  return (
                    <tr key={item.id}>
                      <td style={{ padding: 6 }}>{variantLabel(item.variantId)}</td>
                      <td style={{ padding: 6, textAlign: "right" }}>{max}</td>
                      <td style={{ padding: 6, textAlign: "right" }}>
                        <input
                          style={{ ...inputStyle, width: 80, textAlign: "right" }}
                          type="number"
                          min={0}
                          max={max}
                          disabled={max <= 0}
                          value={lines[item.id]?.quantity ?? ""}
                          onChange={(e) =>
                            setLines((prev) => ({
                              ...prev,
                              [item.id]: { quantity: e.target.value, restock: prev[item.id]?.restock ?? (!madeToOrder.has(item.variantId) && !restockOff.has(item.variantId)) },
                            }))
                          }
                        />
                      </td>
                      <td style={{ padding: 6, textAlign: "center" }}>
                        {nothingToRestock.has(item.variantId) ? "—" : <input
                          type="checkbox"
                          disabled={max <= 0}
                          checked={lines[item.id]?.restock ?? true}
                          onChange={(e) =>
                            setLines((prev) => ({
                              ...prev,
                              [item.id]: { quantity: prev[item.id]?.quantity ?? "", restock: e.target.checked },
                            }))
                          }
                        />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {items.some((i) => madeToOrder.has(i.variantId) && !nothingToRestock.has(i.variantId)) && (
              <p style={{ marginTop: 8, fontSize: 13, color: "var(--color-text-muted)" }}>{t("journals.refundModal.madeToOrderHint")}</p>
            )}

            {items.some((i) => restockOff.has(i.variantId) && !madeToOrder.has(i.variantId)) && (
              <p style={{ marginTop: 8, fontSize: 13, color: "var(--color-text-muted)" }}>{t("pharmacy.restockHint")}</p>
            )}

            {pending.size > 0 && (
              <fieldset style={{ marginTop: 12, border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}>
                <legend>{t("materiaux.panel.title")}</legend>
                {items
                  .filter((i) => pending.has(i.id))
                  .map((i) => (
                    <label key={i.id} style={{ display: "flex", gap: 8, padding: "4px 0", alignItems: "center", flexWrap: "wrap" }}>
                      <span style={{ flex: "1 1 160px" }}>{`${variantLabel(i.variantId)} : ${t("materiaux.refund.pending", { quantity: pending.get(i.id) })}`}</span>
                      <span>{t("materiaux.refund.returned")}</span>
                      <input
                        style={{ ...inputStyle, width: 80 }}
                        type="number"
                        min={0}
                        step="any"
                        value={broughtBack[i.id] ?? "0"}
                        onChange={(e) => setBroughtBack((prev) => ({ ...prev, [i.id]: e.target.value }))}
                      />
                    </label>
                  ))}
                <p style={{ margin: "4px 0", fontSize: 13, color: "var(--color-text-muted)" }}>{t("materiaux.refund.hint")}</p>
              </fieldset>
            )}

            {soldSerials.length > 0 && (
              <fieldset style={{ marginTop: 12, border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}>
                <legend>{t("telephonie.refund.title")}</legend>
                {soldSerials.map((s) => (
                  <label key={s.serial} style={{ display: "flex", gap: 8, padding: "4px 0" }}>
                    <input
                      type="checkbox"
                      checked={returned.includes(s.serial)}
                      onChange={(e) => setReturned((prev) => (e.target.checked ? [...prev, s.serial] : prev.filter((x) => x !== s.serial)))}
                    />
                    <span style={{ fontFamily: "var(--font-mono)" }}>{joinSerials(s.serial, s.serial2)}</span>
                    <span>{variantLabel(s.variantId)}</span>
                  </label>
                ))}
                <p style={{ margin: "4px 0", fontSize: 13, color: "var(--color-text-muted)" }}>{t("telephonie.refund.hint")}</p>
              </fieldset>
            )}

            <label style={{ display: "block", marginTop: 12 }}>
              {t("journals.refundModal.reason")}
              <input style={inputStyle} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>

            {clothing && (
              <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 12 }}>
                <input type="checkbox" checked={asVoucher} onChange={(e) => setAsVoucher(e.target.checked)} />
                {t("habillement.vouchers.refundAsVoucher")}
              </label>
            )}
            {late && (
              <p role="alert" style={{ color: "var(--color-danger)", marginBottom: 0 }}>
                {t("habillement.late", late)}
              </p>
            )}

            <label style={{ display: "block", marginTop: 12 }}>
              {t("journals.refundModal.method")}
              <select style={inputStyle} value={method} onChange={(e) => setMethod(e.target.value as RefundMethod)}>
                {Object.entries(METHOD_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <MobileAccountField method={method} value={mobileChannel} onChange={setMobileChannel} />
            </label>

            <p style={{ marginTop: 12, fontWeight: 600 }}>
              {t("journals.refundModal.totalToRefund")} {formatAmount(previewTotal)}
            </p>
            {reduced && (
              <div role="status" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {reduced.thirdParty > 0 && (
                  <span>{t(clothing ? "habillement.vouchers.share" : "journals.refundModal.thirdPartyShare", { amount: formatAmount(reduced.thirdParty) })}</span>
                )}
                {reduced.creditReduced > 0 && <span>{t("journals.refundModal.creditReduced", { amount: formatAmount(reduced.creditReduced) })}</span>}
                <strong>{t("journals.refundModal.cashToGive", { amount: formatAmount(reduced.cash) })}</strong>
              </div>
            )}

            {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

            <div style={{ display: "flex", gap: 12, marginTop: 8, flexWrap: "wrap" }}>
              <button style={primaryButtonStyle} onClick={handleSubmit} disabled={saving}>
                {saving ? t("journals.refundModal.saving") : t("journals.refundModal.submit")}
              </button>
              <button
                onClick={onClose}
                style={{
                  background: "transparent",
                  border: "1px solid var(--color-border)",
                  color: "var(--color-text)",
                  borderRadius: "var(--radius-md)",
                  padding: "12px 18px",
                  cursor: "pointer",
                }}
              >
                {t("journals.refundModal.cancel")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

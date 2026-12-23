import {
  getGrossisteSettings,
  hasPermission,
  listClientAccounts,
  listReps,
  saveClientTerms,
  saveGrossisteSettings,
  type ClientAccount,
  type CommissionBasis,
  type GrossisteRep,
} from "@gestion-boutique/core";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useDatabase } from "../../app/DatabaseProvider";
import { badgeStyle, cardStyle, inputStyle, pageStyle, primaryButtonStyle, secondaryButtonStyle, tableStyle, tdStyle, thStyle } from "../../components/sharedStyles";
import { formatMoney } from "../../lib/format";
import { useAuth } from "../auth/useAuth";
import { useGrossisteAction } from "./useGrossisteAction";

type Filter = "credit" | "late" | "all";

// Encours clients : plafond, disponible, retard, commercial et délai de paiement.
export function CreditPage() {
  const { t } = useTranslation();
  const db = useDatabase();
  const { user, currentStoreId: storeId } = useAuth();
  const permissions = user?.permissions ?? {};
  const [accounts, setAccounts] = useState<ClientAccount[]>([]);
  const [reps, setReps] = useState<GrossisteRep[]>([]);
  const [filter, setFilter] = useState<Filter>("credit");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<{ customerId: number; repId: string; term: string } | null>(null);
  const [rules, setRules] = useState<{ term: string; basis: CommissionBasis } | null>(null);
  const [defaultTerm, setDefaultTerm] = useState(30);

  const refresh = useCallback(async () => {
    if (!storeId) return;
    const [list, repList, settings] = await Promise.all([listClientAccounts(db), listReps(db, storeId), getGrossisteSettings(db)]);
    setAccounts(list);
    setReps(repList);
    setDefaultTerm(settings.paymentTermDays);
  }, [db, storeId]);
  const { act, error, notice, saving, setError } = useGrossisteAction(refresh);
  useEffect(() => {
    refresh().catch((err) => setError(String(err)));
  }, [refresh, setError]);

  const needle = search.trim().toLowerCase();
  const shown = accounts
    .filter((a) => (filter === "all" ? true : filter === "late" ? a.overdue > 0 : a.outstanding > 0))
    .filter((a) => !needle || a.name.toLowerCase().includes(needle))
    .sort((a, b) => b.daysLate - a.daysLate || b.outstanding - a.outstanding);
  const total = accounts.reduce((sum, a) => sum + a.outstanding, 0);
  const late = accounts.reduce((sum, a) => sum + a.overdue, 0);
  const current = editing ? accounts.find((a) => a.customerId === editing.customerId) : undefined;

  return (
    <main style={pageStyle}>
      <h2>{t("grossiste.credit.title")}</h2>
      <p>
        {t("grossiste.credit.totals", { total: formatMoney(total), late: formatMoney(late) })}
      </p>
      {notice && <p style={{ color: "var(--color-success)" }}>{notice}</p>}
      {error && <p style={{ color: "var(--color-danger)" }}>{error}</p>}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {(["credit", "late", "all"] as const).map((f) => (
          <button key={f} type="button" style={filter === f ? primaryButtonStyle : secondaryButtonStyle} aria-pressed={filter === f} onClick={() => setFilter(f)}>
            {t(`grossiste.credit.filter.${f}`)}
          </button>
        ))}
        <input style={{ ...inputStyle, width: 220, marginTop: 0 }} placeholder={t("grossiste.credit.search")} value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {editing && current && (
        <form
          style={cardStyle}
          onSubmit={(e) => {
            e.preventDefault();
            if (!user) return;
            void act(async () => {
              await saveClientTerms(
                db,
                { customerId: editing.customerId, repId: editing.repId ? Number(editing.repId) : null, paymentTermDays: editing.term.trim() === "" ? null : Number(editing.term), userId: user.id },
                permissions,
              );
              setEditing(null);
            }, t("grossiste.common.saved"));
          }}
        >
          <strong>{current.name}</strong>
          <label>
            {t("grossiste.credit.rep")}
            <select style={inputStyle} value={editing.repId} onChange={(e) => setEditing({ ...editing, repId: e.target.value })}>
              <option value="">{t("grossiste.credit.noRep")}</option>
              {reps.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t("grossiste.credit.term")}
            <input type="number" min="0" max="365" step="1" style={inputStyle} placeholder={String(defaultTerm)} value={editing.term} onChange={(e) => setEditing({ ...editing, term: e.target.value })} />
          </label>
          <small style={{ color: "var(--color-text-muted)" }}>{t("grossiste.credit.limitHint")}</small>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="submit" style={primaryButtonStyle} disabled={saving}>
              {t("grossiste.common.save")}
            </button>
            <button type="button" style={secondaryButtonStyle} onClick={() => setEditing(null)}>
              {t("grossiste.common.cancel")}
            </button>
          </div>
        </form>
      )}

      <div style={cardStyle}>
        {shown.length === 0 ? (
          <p style={{ margin: 0, color: "var(--color-text-muted)" }}>{t("grossiste.credit.empty")}</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table style={tableStyle}>
              <thead>
                <tr>
                  <th style={thStyle}>{t("grossiste.common.customer")}</th>
                  <th style={thStyle}>{t("grossiste.credit.outstanding")}</th>
                  <th style={thStyle}>{t("grossiste.credit.limit")}</th>
                  <th style={thStyle}>{t("grossiste.credit.available")}</th>
                  <th style={thStyle}>{t("grossiste.credit.overdue")}</th>
                  <th style={thStyle}>{t("grossiste.credit.rep")}</th>
                  <th style={thStyle} />
                </tr>
              </thead>
              <tbody>
                {shown.map((a) => (
                  <tr key={a.customerId}>
                    <td style={tdStyle}>{a.name}</td>
                    <td style={tdStyle}>{formatMoney(a.outstanding)}</td>
                    <td style={tdStyle}>{a.creditLimit == null ? t("grossiste.credit.unlimited") : formatMoney(a.creditLimit)}</td>
                    <td style={tdStyle}>{a.available == null ? "—" : formatMoney(a.available)}</td>
                    <td style={tdStyle}>
                      {a.overdue > 0 ? <span style={badgeStyle("danger")}>{t("grossiste.credit.lateBadge", { amount: formatMoney(a.overdue), count: a.daysLate })}</span> : "—"}
                    </td>
                    <td style={tdStyle}>{reps.find((r) => r.id === a.repId)?.name ?? "—"}</td>
                    <td style={tdStyle}>
                      {hasPermission(permissions, "approve_actions") && (
                        <button type="button" style={secondaryButtonStyle} onClick={() => setEditing({ customerId: a.customerId, repId: a.repId ? String(a.repId) : "", term: a.paymentTermDays == null ? "" : String(a.paymentTermDays) })}>
                          {t("grossiste.common.edit")}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {hasPermission(permissions, "manage_settings") &&
        (rules === null ? (
          <button
            type="button"
            style={secondaryButtonStyle}
            onClick={() => void getGrossisteSettings(db).then((s) => setRules({ term: String(s.paymentTermDays), basis: s.commissionBasis }))}
          >
            {t("grossiste.rules.open")}
          </button>
        ) : (
          <form
            style={cardStyle}
            onSubmit={(e) => {
              e.preventDefault();
              if (!user) return;
              void act(async () => {
                await saveGrossisteSettings(db, { paymentTermDays: Number(rules.term), commissionBasis: rules.basis, userId: user.id }, permissions);
                setRules(null);
              }, t("grossiste.common.saved"));
            }}
          >
            <label>
              {t("grossiste.rules.defaultTerm")}
              <input type="number" min="0" max="365" step="1" required style={inputStyle} value={rules.term} onChange={(e) => setRules({ ...rules, term: e.target.value })} />
            </label>
            <label>
              {t("grossiste.rules.basis")}
              <select style={inputStyle} value={rules.basis} onChange={(e) => setRules({ ...rules, basis: e.target.value as CommissionBasis })}>
                <option value="collected">{t("grossiste.rules.collected")}</option>
                <option value="sale">{t("grossiste.rules.sale")}</option>
              </select>
            </label>
            <small style={{ color: "var(--color-text-muted)" }}>{t("grossiste.rules.hint")}</small>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="submit" style={primaryButtonStyle} disabled={saving}>
                {t("grossiste.common.save")}
              </button>
              <button type="button" style={secondaryButtonStyle} onClick={() => setRules(null)}>
                {t("grossiste.common.close")}
              </button>
            </div>
          </form>
        ))}
    </main>
  );
}

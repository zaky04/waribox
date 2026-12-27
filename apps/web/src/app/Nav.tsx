import { hasPermission, type Permission } from "@gestion-boutique/core";
import { Fragment, useEffect, useRef, useState, type ComponentType, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../features/auth/useAuth";
import {
  IconBag,
  IconBarChart,
  IconBox,
  IconCalculator,
  IconCart,
  IconClock,
  IconCoins,
  IconCreditCard,
  IconDashboard,
  IconFileText,
  IconIdCard,
  IconLayers,
  IconList,
  IconMenu,
  IconPercent,
  IconSettings,
  IconClipboard,
  IconEye,
  IconShield,
  IconPalette,
  IconTicket,
  IconTruck,
  IconUsers,
  IconWallet,
  type IconProps,
} from "../components/icons";
import { getActivityModule, getModuleTabs } from "../modules/registry";

export type CoreNavTab =
  | "dashboard"
  | "sales"
  | "sales_history"
  | "quotes"
  | "service_orders"
  | "promotions"
  | "mobile_money"
  | "products"
  | "stock"
  | "inventory"
  | "customers"
  | "suppliers"
  | "purchases"
  | "credits"
  | "debts"
  | "reports"
  | "controls"
  | "approvals"
  | "expenses"
  | "accounting"
  | "settings"
  | "appearance"
  | "advanced"
  | "users"
  | "journals";

// Les onglets d'un module d'activité (voir modules/registry.ts) ont une clé `module:<id>:<page>`.
export type NavTab = CoreNavTab | `module:${string}`;

// Regroupement purement visuel (menu déroulant mobile, voir plus bas) — ne
// touche à aucune logique de permission/module, seulement à la présentation.
type NavGroup = "daily" | "sales" | "relations" | "finance" | "system";

// permission: null — onglet toujours visible, indépendant du rôle (comme un
// écran d'accueil universel). moduleKey — rattache l'onglet au module d'un
// autre onglet quand il n'a pas son propre interrupteur dans Paramètres
// (Inventaire partage le module Stock).
// label vient de la traduction (clé `nav.<key>`, voir packages/i18n) — pas
// stocké ici pour ne jamais désynchroniser les deux. "dashboard"/"reports"
// restent hors groupe (accueil isolé, rapports rattachés au bloc Finances
// ci-dessous plutôt qu'un groupe à eux seuls).
type TabDef = { key: NavTab; permission: Permission | null; moduleKey?: ModuleTab; icon: ComponentType<IconProps>; group?: NavGroup; labelKey?: string };
const TABS: TabDef[] = [
  { key: "dashboard", permission: null, icon: IconDashboard },
  { key: "sales", permission: "manage_sales", icon: IconCart, group: "sales" },
  { key: "sales_history", permission: "view_reports", moduleKey: "sales", icon: IconClock, group: "sales" },
  { key: "mobile_money", permission: "manage_mobile_money", icon: IconCoins, group: "sales" },
  { key: "quotes", permission: "manage_quotes", icon: IconFileText, group: "sales" },
  { key: "service_orders", permission: "manage_service_orders", icon: IconTicket, group: "sales" },
  { key: "promotions", permission: "manage_promotions", icon: IconPercent, group: "sales" },
  { key: "products", permission: "manage_products", icon: IconBox, group: "sales" },
  { key: "stock", permission: "manage_stock", icon: IconLayers, group: "sales" },
  { key: "inventory", permission: "manage_inventory", moduleKey: "stock", icon: IconClipboard, group: "sales" },
  { key: "customers", permission: "manage_customers", icon: IconUsers, group: "relations" },
  { key: "suppliers", permission: "manage_suppliers", icon: IconTruck, group: "relations" },
  { key: "purchases", permission: "manage_purchases", icon: IconBag, group: "relations" },
  { key: "credits", permission: "manage_credits", icon: IconCoins, group: "finance" },
  { key: "debts", permission: "manage_debts", icon: IconCreditCard, group: "finance" },
  { key: "expenses", permission: "manage_expenses", icon: IconWallet, group: "finance" },
  { key: "accounting", permission: "view_accounting", icon: IconCalculator, group: "finance" },
  { key: "reports", permission: "view_reports", icon: IconBarChart, group: "finance" },
  { key: "controls", permission: "view_controls", icon: IconEye, group: "finance" },
  // Visible de tous : un responsable y tranche, les autres y suivent leurs demandes.
  { key: "approvals", permission: null, icon: IconClipboard, group: "finance" },
  { key: "settings", permission: "manage_settings", icon: IconSettings, group: "system" },
  { key: "advanced", permission: "manage_settings", icon: IconShield, group: "system" },
  { key: "appearance", permission: "manage_settings", icon: IconPalette, group: "system" },
  { key: "users", permission: "manage_users", icon: IconIdCard, group: "system" },
  { key: "journals", permission: "view_audit_logs", icon: IconList, group: "system" },
];

// Onglets rattachés à un module optionnel choisi à l'installation (voir
// ModuleSetupScreen) — Créances/Dettes/Rapports/Paramètres/
// Utilisateurs/Journaux restent toujours actifs, hors de ce système.
export type ModuleTab =
  | "sales"
  | "products"
  | "stock"
  | "suppliers"
  | "purchases"
  | "service_orders"
  | "promotions"
  | "customers"
  | "quotes"
  | "expenses"
  | "controls"
  | "mobile_money";
const MODULE_TABS: ModuleTab[] = [
  "sales",
  "products",
  "stock",
  "suppliers",
  "purchases",
  "service_orders",
  "promotions",
  "customers",
  "quotes",
  "expenses",
  "controls",
  "mobile_money",
];

// Deux initiales pour la tuile du commerce quand aucun logo n'est chargé.
function brandInitials(name: string | null): string {
  const words = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "WB";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}

interface NavProps {
  active: NavTab;
  onChange: (tab: NavTab) => void;
  enabledModules: Record<ModuleTab, boolean>;
  sectorType: string | null;
  // Bloc du commerce en haut de la colonne (placement "sidebar" seulement).
  businessName?: string | null;
  logoDataUrl?: string | null;
  // "header" : bouton menu (téléphone et tablette, sous 1024px), dans
  // l'en-tête sticky. "sidebar" : colonne verticale à gauche, affichée
  // uniquement à partir de 1024px (voir index.css) — même liste d'onglets,
  // mêmes permissions, monté séparément par App.tsx à côté du contenu.
  placement?: "header" | "sidebar";
}

export function Nav({
  active,
  onChange,
  enabledModules,
  sectorType,
  businessName = null,
  logoDataUrl = null,
  placement = "header",
}: NavProps) {
  const { user } = useAuth();
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  // Menu ouvert : Échap ou un appui à côté le referme ; un changement d'écran
  // (y compris par le bouton Retour) aussi.
  useEffect(() => setMenuOpen(false), [active]);
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setMenuOpen(false);
      toggleRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  if (!user) return null;

  // Les onglets du module d'activité choisi s'insèrent à la suite du bloc Vente (après l'inventaire).
  // Chaque onglet de module se range à la suite de son groupe : le quotidien sous le tableau de bord, le reste après
  // l'inventaire (vente) ou en tête des finances.
  const moduleTabs: TabDef[] = getModuleTabs(sectorType).map((m) => ({ key: m.key, permission: m.permission, icon: m.icon, group: m.group ?? "sales", labelKey: m.labelKey }));
  const of = (group: NavGroup) => moduleTabs.filter((tab) => tab.group === group);
  const insertAt = TABS.findIndex((tab) => tab.key === "inventory") + 1;
  const financeAt = TABS.findIndex((tab) => tab.group === "finance");
  const allTabs = [...TABS.slice(0, 1), ...of("daily"), ...TABS.slice(1, insertAt), ...of("sales"), ...TABS.slice(insertAt, financeAt), ...of("finance"), ...TABS.slice(financeAt)];

  const visibleTabs = allTabs.filter((tab) => {
    if (tab.permission && !hasPermission(user.permissions, tab.permission)) return false;
    const moduleKey = tab.moduleKey ?? (tab.key as ModuleTab);
    if ((MODULE_TABS as readonly string[]).includes(moduleKey)) {
      return enabledModules[moduleKey];
    }
    return true;
  });
  if (visibleTabs.length === 0) return null;

  // L'onglet "Produits" adapte son icône et son libellé au métier (voir `productsTab` dans modules/registry.ts).
  const productsOverride = getActivityModule(sectorType)?.productsTab;

  const resolveIcon = (tab: (typeof visibleTabs)[number]): ComponentType<IconProps> =>
    tab.key === "products" && productsOverride ? productsOverride.icon : tab.icon;

  const resolveLabel = (tab: (typeof visibleTabs)[number]): string =>
    tab.labelKey ? t(tab.labelKey) : tab.key === "products" && productsOverride ? t(productsOverride.labelKey) : t(`nav.${tab.key}`);

  const tabButtonStyle = (tab: (typeof visibleTabs)[number]): CSSProperties => ({
    flex: "none",
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "8px 16px",
    borderRadius: "var(--radius-md)",
    border: "none",
    background: active === tab.key ? "var(--color-text)" : "transparent",
    color: active === tab.key ? "var(--color-bg)" : "var(--color-text)",
    fontWeight: active === tab.key ? 600 : 500,
    cursor: "pointer",
    whiteSpace: "nowrap",
    textAlign: "left",
  });

  if (placement === "sidebar") {
    let lastSideGroup: NavGroup | undefined;
    return (
      <aside className="nav-sidebar">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 12,
            padding: "12px 8px 16px",
            marginBottom: 6,
            borderBottom: "1px dashed var(--color-rule-strong)",
          }}
        >
          {logoDataUrl ? (
            <img
              src={logoDataUrl}
              alt=""
              style={{ width: 40, height: 40, objectFit: "contain", background: "#fff", borderRadius: 4, flexShrink: 0 }}
            />
          ) : (
            <div
              aria-hidden="true"
              style={{
                width: 40,
                height: 40,
                flexShrink: 0,
                boxSizing: "border-box",
                border: "2px solid var(--color-text)",
                borderRadius: 4,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 700,
                fontSize: 16,
                transform: "rotate(-4deg)",
              }}
            >
              {brandInitials(businessName)}
            </div>
          )}
          <span style={{ fontSize: 16, fontWeight: 700, lineHeight: 1.2, minWidth: 0, overflowWrap: "anywhere" }}>
            {businessName || "WariBox"}
          </span>
        </div>
        {visibleTabs.map((tab) => {
          const showGroupLabel = tab.group && tab.group !== lastSideGroup;
          lastSideGroup = tab.group;
          const Icon = resolveIcon(tab);
          return (
            <div key={tab.key}>
              {showGroupLabel && (
                <div
                  style={{
                    fontSize: 12,
                    color: "var(--color-text-muted)",
                    margin: "14px 12px 6px",
                  }}
                >
                  {t(`nav.groups.${tab.group}`)}
                </div>
              )}
              <button
                onClick={() => onChange(tab.key)}
                style={{ ...tabButtonStyle(tab), width: "100%" }}
              >
                <Icon size={16} />
                {resolveLabel(tab)}
              </button>
            </div>
          );
        })}
      </aside>
    );
  }

  const activeTab = visibleTabs.find((tab) => tab.key === active) ?? visibleTabs[0]!;
  const ActiveIcon = resolveIcon(activeTab);

  // Regroupe les onglets visibles par `group` (voir TABS) pour insérer un
  // intitulé de section dans le menu déroulant mobile — uniquement là (voir
  // index.css/.nav-full pour pourquoi la barre du haut n'en a pas). Un
  // onglet masqué (permission/module) ne casse pas un groupe : la
  // comparaison porte sur le groupe du dernier onglet réellement affiché.
  let lastGroup: NavGroup | undefined;

  return (
    // Téléphone et tablette : une ligne d'onglets prend jusqu'à un tiers de la
    // hauteur (30 onglets au gaz), un bouton ouvrant la liste la remplace.
    <div
      ref={menuRef}
      className="nav-compact"
      style={{ position: "relative", padding: "8px 16px", borderBottom: "1px solid var(--color-bg-elevated)" }}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) setMenuOpen(false);
      }}
    >
        <button
          ref={toggleRef}
          type="button"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            width: "100%",
            minHeight: 44,
            padding: "8px 16px",
            borderRadius: 8,
            border: "1px solid var(--color-border)",
            background: "var(--color-bg-elevated)",
            color: "var(--color-text)",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          <IconMenu size={16} />
          <ActiveIcon size={16} />
          <span>{resolveLabel(activeTab)}</span>
        </button>
      {menuOpen && (
        <div
          className="nav-menu"
          style={{
            position: "absolute",
            top: "100%",
            left: 16,
            right: 16,
            marginTop: 4,
            display: "grid",
            // Une colonne au téléphone, plusieurs sur tablette.
            gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
            gap: 2,
            overflowY: "auto",
            overscrollBehavior: "contain",
            background: "var(--color-bg-elevated)",
            border: "1px solid var(--color-border)",
            borderRadius: 8,
            boxShadow: "var(--shadow-card-strong)",
            padding: 6,
            zIndex: 20,
          }}
        >
          {visibleTabs.map((tab) => {
            const showGroupLabel = tab.group && tab.group !== lastGroup;
            lastGroup = tab.group;
            const Icon = resolveIcon(tab);
            return (
              <Fragment key={tab.key}>
                {showGroupLabel && (
                  <div style={{ gridColumn: "1 / -1", fontSize: 12, color: "var(--color-text-muted)", margin: "10px 12px 4px" }}>
                    {t(`nav.groups.${tab.group}`)}
                  </div>
                )}
                <button
                  type="button"
                  aria-current={active === tab.key ? "page" : undefined}
                  onClick={() => {
                    onChange(tab.key);
                    setMenuOpen(false);
                  }}
                  style={{ ...tabButtonStyle(tab), minHeight: 44, whiteSpace: "normal" }}
                >
                  <Icon size={16} />
                  {resolveLabel(tab)}
                </button>
              </Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
}

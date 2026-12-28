# WariBox — notes de suivi du projet

Application de gestion de commerce (POS) **offline-first** pour petits commerces.
Ce fichier est le point d'entrée pour tout dev ou toute IA qui reprend le projet :
il documente l'architecture réelle (vérifiée, pas supposée) et les conventions
métier importantes ; le journal daté des décisions/travaux (pour garder le fil
d'une session à l'autre) est dans [docs/JOURNAL.md](docs/JOURNAL.md). À tenir à jour à chaque changement structurant —
ne pas laisser dériver.

## Objectif de l'application

Gestion de commerce pour commerçants (souvent non-techniques), utilisable
**sans connexion internet** : ventes au comptoir, stock, clients/fournisseurs,
comptabilité simplifiée (référentiel SYSCOHADA, Afrique de l'Ouest). Tout tourne
en local sur l'appareil du commerçant — aucune donnée n'est envoyée à un
serveur (sauf sauvegarde optionnelle vers Google Drive ou un dossier local).

## Stack technique

- **Monorepo** : pnpm workspaces + Turborepo, TypeScript de bout en bout
- **Frontend** : React 18 + Vite 6 + Zustand — [apps/web](apps/web)
- **Desktop** : Tauri 2 (Rust), embarque le frontend web — [apps/desktop](apps/desktop)
- **Base de données** : SQLite en local, exécutée dans un **Web Worker** avec le
  VFS OPFS SAH-pool ([packages/database/src/sahpool-worker.js](packages/database/src/sahpool-worker.js)),
  pilotée via **Drizzle ORM** (`drizzle-orm/sqlite-proxy`). Pas de backend/API
  distante — le "serveur" c'est le worker du navigateur.
- Impression tickets ESC/POS + PDF ([packages/printer](packages/printer)), exports
  Excel/PDF ([packages/reports](packages/reports)), scan code-barres caméra (`@zxing/browser`)

## Structure du monorepo

```
apps/web            → SPA React/Vite (PWA), le cœur applicatif
apps/desktop         → wrapper Tauri autour de apps/web
packages/database    → schéma Drizzle (packages/database/src/schema/*.ts) + bootstrap SQL + client worker
packages/core        → toute la logique métier, 1 fichier services/*Service.ts par domaine ;
                       sync/ = mode réseau (protocole du Maître, suivi par l'appareil relié, instantané) ;
                       auth/ = mots de passe, PIN, preuves de PIN à distance ; backup/ = chiffrement
packages/i18n        → instance i18next partagée (FR/EN), devises, pays
packages/network     → messages WebSocket et contenu du QR de pairage (sans dépendance)
packages/printer      → tickets ESC/POS, étiquettes PDF
packages/reports      → export PDF et Excel (écrivain .xlsx maison, sans dépendance)
packages/sync         → sauvegarde (Google Drive, dossier local)
packages/maintenance-cli → CLI de maintenance
```

`apps/web/src/features/` : un dossier par module métier (ventes, stock, clients,
promotions, etc.), miroir des services de `packages/core`.

## Conventions métier importantes (à connaître avant de toucher au code)

- **Prix TTC partout** : les prix saisis/affichés incluent déjà la taxe. Le taux
  ne sert qu'à *extraire* la TVA contenue (`gross * taux/(100+taux)`), jamais à
  l'ajouter par-dessus. Voir [tax.ts](packages/core/src/domain/tax.ts).
- **TVA après la remise sur la facture** : `saleTaxTotal` répartit la remise au prorata des lignes avant d'extraire la TVA
  (écran, ticket, vente). **La TVA enregistrée sur la vente (`sales.tax_total`) fait foi** : remboursements, marges et
  journaux la répartissent (`apportionTax`), ne la recalculent jamais. Les ventes d'avant gardent leur TVA (calculée avant
  remise) sans marqueur ni migration ; la synchro accepte encore ce calcul d'un appareil pas à jour.
- **FEFO, pas FIFO** : malgré le nom des commits ("FIFO lot tracking"), la
  consommation de stock ([StockService.consumeStockFefo](packages/core/src/services/StockService.ts:261))
  suit l'ordre de **péremption la plus proche d'abord** (FEFO), pas l'ordre
  d'entrée en stock.
- **Reste d'un lot** : `recordStockLoss` consomme les lots en FEFO (un mouvement par lot ; les suivants portent en
  `reference_id` l'id du premier : ne compter « une perte » que sur `referenceId == null`). Les pertes plus anciennes,
  les ajustements d'inventaire et d'autres sorties n'ont pas de lot. Tout ce qui AFFICHE ou rebute un
  reste de lot passe par `getEffectiveBatchRemaining` (ou `listExpiringBatches().remaining`), qui retire l'excédent en FEFO
  (`deductUntrackedExits`), jamais par la somme brute de `getBatchRemainingMap`.
- **Comptabilité** : les journaux écrivent HT = total TTC payé - TVA ; le compte de résultat est hors taxe ; une remise sur la
  facture se répartit sur les lignes (`invoiceDiscountFactor`) pour les marges et les remboursements. Les **marges** (écran
  Rapports et exports) sont hors taxe et le disent ; « Produits les plus vendus » reste en TTC.
- **Pertes de stock** ([LossesService.ts](packages/core/src/services/LossesService.ts)) : pertes déclarées + écarts
  d'inventaire (surplus déduits), au coût du lot (repli : prix d'achat, puis coût moyen des lots), en charge au compte de
  résultat, à part du coût des ventes. Le **seuil d'approbation** d'une perte déclarée (dont les invendus) se calcule au même
  coût, celui des lots qu'elle va sortir. Au journal « Opérations diverses » : débit 658 / crédit 6031 (comptes modifiables,
  migration 37). Ce n'est pas un décaissement : les achats sont déjà passés en charge au 601.
- **Bilan** : la TVA collectée est une dette (« TVA due », cumulée depuis l'origine, moins les versements à l'État).
  `equityGap` = capitaux propres − résultat cumulé ; l'écran explique d'où il vient. Créances = ventes et tickets à
  crédit **plus les tickets non encaissés** (`getServiceOrdersDueTotal`) ; stock au **coût réel des lots restants**
  ([StockValuationService.ts](packages/core/src/services/StockValuationService.ts), repli prix d'achat) ; dettes propres
  à un métier (consignes de gaz) par `registerBalanceLiability`
  ([balanceExtensions.ts](packages/core/src/services/balanceExtensions.ts)). Une commande fournisseur **pas encore
  reçue** : l'argent versé (à la commande et sur sa dette, à la date du bilan) est à l'actif (`supplierAdvances`) et sa
  dette reste hors du passif jusqu'à la réception (l'écran Dettes la liste toujours). Sans saisie à la main, l'écart est
  nul (`BalanceComplete.test.ts`).
- **Versements de TVA** ([VatPaymentsService.ts](packages/core/src/services/VatPaymentsService.ts), Comptabilité →
  Versements de TVA, droit `manage_vat_payments`, Maître seulement, migration 38) : jamais une charge. Ligne miroir dans
  `payments` datée du versement (types `vat_payment` / `vat_payment_cancel`, voir `vatPaymentKinds.ts`) ; le tiroir les
  compte depuis `vat_payments` à l'heure de SAISIE (espèces seulement), comme les dépenses. Journal de trésorerie :
  débit 4441 (modifiable) / crédit trésorerie ; la liquidation 443x → 4441 est laissée au comptable. **Annuler ne
  supprime rien** : motif obligatoire, ligne et écriture inverses datées du jour d'annulation ; le tiroir ignore le
  versement annulé (erreur de saisie : l'argent n'est pas sorti).
- **Retraits du propriétaire** ([OwnerWithdrawalsService.ts](packages/core/src/services/OwnerWithdrawalsService.ts), Comptabilité →
  Retraits du propriétaire, tous les métiers, droit `manage_owner_withdrawals` : Admin et Propriétaire, Maître seulement,
  migration 83) : **jamais une charge**. Paiements miroir `owner_withdrawal` / `_cancel` (trésorerie) ; le tiroir les compte
  depuis `owner_withdrawals` (espèces, non annulés, par celui qui saisit) ; au bilan `ownerWithdrawals` explique l'écart de
  capitaux propres ; au journal, compte 104 (**non validé par un comptable**). Annuler = motif, rien n'est supprimé. Absents
  du dossier comptable Excel.
- **Journal d’audit** : toute action écrite par `logAction` figure dans `AUDIT_ACTIONS`
  ([auditActions.ts](packages/core/src/domain/auditActions.ts), le type refuse les autres) et a son libellé FR et EN sous
  `journals.actionLabels` (testé) ; l’écran Journaux construit sa table depuis cette liste.
- **Journée verrouillée** ([dayLocks.ts](packages/core/src/services/dayLocks.ts), neutre) : un module déclare `registerDayLock` ;
  les dépenses (ajout, correction, suppression, y compris celles des versements de commission et de paie) appellent
  `assertDayOpen`. Tout nouveau `delete` ou contre-passation sur `expenses` doit le faire aussi.
- **Annulation d'une dépense (dépôt de gaz, migration 87)** : `deleteExpense` refuse ; `cancelExpense` (droit
  `delete_expenses`, motif, même plafond d'approbation) marque la ligne (`cancelled_at`, motif, auteur) et ajoute une
  **contre-passation** : dépense et paiement `expense` de montant **négatif**, datés du jour (`reverses_expense_id`). Les
  lecteurs qui additionnent se compensent seuls ; le journal SYSCOHADA inverse débit / crédit. Les espèces reviennent au
  tiroir de la personne qui avait **saisi** la dépense. Ni l'une ni l'autre ligne ne se modifie. Les annulations de
  versement (commission de livreur, avance, fiche de paie) passent par `reverseExpenseInTransaction` ;
  `getSettlingExpenses` range la contre-passation d'un règlement avec le règlement. Exige la journée d'origine ET celle
  du jour ouvertes. Les autres activités gardent la suppression.
- **Solde de stock jamais stocké** : toujours recalculé depuis le grand livre
  `stock_movements` (`SUM(quantity_delta)`), comme en comptabilité. Idem pour
  le solde par lot (`stock_batches`).
- **Fidélité à paliers (Bronze/Argent/Or)** : basés sur le cumul de points **à
  vie** (`lifetime_loyalty_points`), jamais décrémenté par un rachat de points
  — sinon un client perdrait son palier en dépensant ses points. Voir
  [LoyaltyService.ts](packages/core/src/services/LoyaltyService.ts).
- **Permissions** : liste centralisée dans
  [permissions.ts](packages/core/src/domain/permissions.ts), vérifiée à la fois
  côté UI (affichage) et côté service (`requirePermission`, défense en
  profondeur). `mergeMissingPermissions` rattrape automatiquement les nouvelles
  permissions sur une base déjà déployée, sans jamais en retirer.
- **Multi-boutique** : togglable (`business_settings.multiStoreEnabled`), une
  boutique par défaut existe toujours même désactivé. Gérant/Vendeur/Caissier
  restent cantonnés à leur boutique assignée ; Admin/Propriétaire voient tout.
- **Transactions maison** : `drizzle-orm/sqlite-proxy` n'a pas de support de
  transaction natif. `withTransaction()` dans
  [client.ts](packages/database/src/client.ts) envoie directement
  `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK` au worker (connexion SQLite unique,
  exécution séquentielle — voir sahpool-worker.js) + un verrou pour sérialiser
  les transactions entre elles. **Toute opération métier qui lit-valide-écrit
  en plusieurs étapes doit être enveloppée dedans** (voir `createSale`,
  `createRefund` et `createPurchase` pour le modèle à suivre). Ne pas oublier
  d'envelopper toute la séquence, pas seulement les écritures — sinon la
  validation peut être contournée par une opération concurrente.
- **Coût par lot suit le lot, y compris à travers un transfert** :
  `stock_batches.unitCost` est renseigné à l'achat
  (`PurchasesService.createPurchase`, qui crée un lot par ligne achetée) et
  utilisé par `ReportsService.getMarginsSummary`/`getProductMarginsBreakdown`
  pour calculer la marge réelle (repli sur `products.purchasePrice` si lot
  inconnu). **`StockService.transferStock` doit impérativement recréer un lot
  "miroir" (même coût, même péremption) à l'emplacement de destination** —
  sans ça, le flux normal Achat → Réserve → Transfert → Surface de vente →
  Vente perd la traçabilité du coût dès le transfert, et la marge retombe
  silencieusement sur `products.purchasePrice`. Tout nouveau code qui déplace
  du stock entre emplacements doit suivre le même principe.
- **`isTauri()` ne distingue pas desktop d'Android** : les deux sont des
  runtimes Tauri, donc `@tauri-apps/api/core`'s `isTauri()` (utilisé par
  [isTauriRuntime()](apps/web/src/features/settings/tauriRuntime.ts))
  renvoie `true` dans les deux cas. **Tout code réservé au desktop
  (installeur `.exe`/`.msi`, chemins de fichiers Windows, etc.) doit utiliser
  [isDesktopTauriRuntime()](apps/web/src/features/settings/tauriRuntime.ts)**
  (détection par `navigator.userAgent` contenant `"Android"`, faute de
  `@tauri-apps/plugin-os` installé dans ce projet), pas `isTauriRuntime()`
  seul — sinon la fonctionnalité s'affiche aussi sur Android sans pouvoir y
  faire quoi que ce soit d'utile (vu en pratique sur le bloc "Installer une
  mise à jour" de Paramètres, voir journal du 2026-08-14).
- **Permission Tauri ≠ scope Tauri** : accorder une permission
  (`opener:allow-open-path`, `fs:allow-*`, etc.) dans
  [capabilities/default.json](apps/desktop/src-tauri/capabilities/default.json)
  autorise seulement l'*appel* de la commande — si cette commande manipule
  des chemins/URLs, elle vérifie *en plus* un **scope** séparé (liste de
  motifs autorisés), qui est **vide par défaut** si non précisé. Toute
  nouvelle permission de ce type doit donc être ajoutée sous sa forme objet
  avec un `"allow": [{ "path": "..." }]` (ou `"url"`) explicite, jamais comme
  simple chaîne, sous peine d'un échec silencieux type "Not allowed to open
  path ..." malgré la permission accordée (voir journal du 2026-08-14).

- **Contrôles obligatoires dans la transaction** : `withTransaction` n'est PAS réentrante (verrou en file :
  une transaction imbriquée se bloque). Tout contrôle d'état (statut, solde, « déjà fait ») se relit **à
  l'intérieur** de la transaction qui écrit ; une vérification de PIN reste **hors** transaction (un échec doit
  laisser son compteur d'essais). Ne jamais appeler une fonction qui ouvre sa propre transaction depuis
  l'intérieur d'une autre.
- **Encaissé ≤ total** : `createSale` et les tickets de service plafonnent `amountPaid` au total (la monnaie rendue
  n'entre pas en caisse) ; un achat trop payé est refusé. Un contrôle de solde de stock se fait dans la transaction.
- **Comptes** : modifier le mot de passe, les PIN, l'identifiant ou l'état d'un compte, ou ouvrir sa session, exige de
  détenir ses droits sensibles (`assertCanManageAccount`, `view_audit_logs` excepté). Les **plafonds personnels** suivent `auth/limitRules.ts` : jamais les siens, jamais plus larges que les siens. Audit : [docs/AUDIT.md](docs/AUDIT.md).
- **Règlements de dettes fournisseurs** : mode obligatoire côté service (espèces par défaut, mêmes modes que les dépenses,
  `supplier_debt_payments.method`). Seules les espèces sortent du tiroir (du payeur, boutique de la dette). `method` NULL =
  règlement antérieur : jamais compté dans le tiroir, reste sur la caisse au journal. Ils ne créent PAS de ligne `payments`
  (`getCashFlow` les lit déjà dans leur table : en ajouter une les compterait deux fois).
- **Jours locaux, horodatages UTC** : `created_at` & co. sont en UTC ; « aujourd'hui » et les périodes de
  rapport sont des jours LOCAUX. Toute borne de période passe par `localDayStartUtc/EndUtc`, tout
  regroupement par jour par `utcToLocalDay` ([localDay.ts](packages/core/src/domain/localDay.ts)), tout
  affichage par `formatDateTime` ([dateTime.ts](apps/web/src/lib/dateTime.ts)).
- **Appareil relié = lecture seule sur le catalogue** : toute fonction qui écrit des données de catalogue (ou une
  opération non répliquée) commence par `assertMasterOnly(...)` ([relayGuard.ts](packages/core/src/domain/relayGuard.ts)).
  Toute nouvelle table « du Maître » doit être ajoutée à l'instantané ([snapshot.ts](packages/core/src/sync/snapshot.ts)) ;
  toute nouvelle opération qui touche au stock doit être répliquée (événement) OU gardée par `assertMasterOnly`,
  sinon l'alignement du stock l'annulerait.
  Les **promotions** (et les démarques du supermarché) sont dans l'instantané : la caisse reliée les applique, le Maître juge
  la remise avec SES promotions du jour — une vente faite hors ligne pendant une promotion terminée ou suspendue avant la
  synchro est refusée si elle exige une approbation. Une table de l'instantané qui pointe vers une autre va dans
  `REWRITTEN_TABLES` (vidée avant d'aligner les autres), sinon une suppression sur le Maître bloque le rafraîchissement.
- **Réécrire une lecture pour la rendre plus rapide ?** Prendre d'abord un instantané de sa sortie avec
  l'ANCIEN code sur un jeu de données varié, puis comparer (voir `MarginsReports.test.ts`,
  `ControlsReport.test.ts`, `TaxAndDailyReads.test.ts`, `AccountingReads.test.ts`), et vérifier par mutation que le test
  échoue si on casse un filtre. **Lectures bornées** ([periodReads.ts](packages/core/src/domain/periodReads.ts)) : filtrer
  par la date en SQL, puis lire ce que les lignes référencent avec `inChunks` ; une lecture filtrée par un index ne
  revient pas dans l'ordre de saisie, la remettre avec `byId` quand l'ordre compte.

- **FNE (Côte d'Ivoire)** ([core/fne](packages/core/src/fne)) : contrat = « Procédure d'interfaçage des entreprises par API »
  (DGI, mai 2025 ; lue sur la copie jointe au SDK tiers PRODESTIC/fne-sdk-php, le site de la DGI étant injoignable).
  Jamais testé avec une vraie clé DGI. **L'API n'a ni clé d'idempotence ni recherche de facture** : ventes et avoirs
  suivent la même règle — seul un refus explicite (4xx hors 408) est réessayé ; réponse perdue, 5xx ou application fermée
  pendant l'envoi = « incertain », jamais renvoyé seul (une personne vérifie sur la FNE, puis renvoie ou saisit le numéro ;
  Paramètres → FNE). Sans aucune réponse, le passage s'arrête (pas d'avalanche d'« incertains »). **Seul le Maître certifie** :
  la clé FNE ne part pas dans l'instantané ; « Tester la connexion » certifie une facture factice, donc en environnement de test seulement ; `processFneQueue` ne fait rien sur un appareil relié, `createSale` n'y met rien en file, le Maître met en file la vente
  relayée quand il l'applique. **Facture** : `amount` = prix unitaire HORS TAXE (la DGI ajoute la TVA du code), taux hors
  18 / 9 / 0 % refusé ; désignation = `variantDisplayName` ; `paymentMethod` du plus gros paiement, `deferred` si crédit ou
  part d'assureur ; `template` B2B avec `clientNcc` si le client a un NCC (`customers.ncc`), sinon B2C (B2F/B2G non gérés) ;
  frais de livraison = ligne à part en TVAC (la remise globale est alors reportée sur les lignes). **Avoir** au
  remboursement : `POST /external/invoices/{invoice.id}/refund` avec les identifiants de la réponse de certification
  (`sales.fne_invoice_id`, `sale_items.fne_item_id`) ; sans eux (numéro saisi à la main, ancienne vente), avoir « à la main ».

- **Journal des actions, colonne « Détails »** ([auditDetails.ts](packages/core/src/domain/auditDetails.ts)) : mise en forme à
  l'affichage seulement (les métadonnées stockées sont chaînées par hachage, ne pas les réécrire). Toute nouvelle clé de
  `metadata` exige un libellé FR et EN sous `journals.detailKeys` (`auditDetails.test.ts` les relève dans les types) ;
  un nouveau code va dans `journals.detailValues`, un nouvel identifiant dans `REF_KEYS`, un montant dans `MONEY_KEYS`.

- **Images choisies par l'utilisateur** : toujours les charger par [loadImageFile](apps/web/src/lib/loadImage.ts) (adresse
  `data:`), jamais par `URL.createObjectURL` : la CSP de l'application installée (`img-src 'self' data:`) refuse `blob:`, et
  le serveur de développement, sans CSP, ne le montre pas.
- **Pas d'écran sans sortie** : tout écran, étape, panneau ou modale doit offrir un retour visible (Annuler / Fermer /
  « Retour à l'accueil »). Pour un écran qui bloque la page (ouverture de caisse, porte du code avancé), utiliser
  [BackToHomeButton](apps/web/src/components/BackToHomeButton.tsx) (via `NavigationContext`) ; pour un panneau ou
  un éditeur, un bouton Annuler/Fermer dans le panneau. À vérifier dans le navigateur à chaque nouvel écran.

## Mises à jour de l'application installée

- **Tout installeur livré a un nouveau numéro de version** (les trois `package.json`, `tauri.conf.json`, `Cargo.toml`,
  `Cargo.lock`). Sous le même numéro, le `.msi` peut « réussir » sans remplacer l'exécutable.
- **Pas de service worker dans l'application installée** : un build Tauri (`TAURI_ENV_PLATFORM`) sort dans
  `apps/web/dist-tauri` avec un service worker qui se retire (`selfDestroying`), et `UpdateBanner` n'est pas monté. La PWA
  (`dist/`) garde sa bannière.
- Rester sur le même type d'installeur qu'à la première installation (`.msi` ou `.exe`) : l'un n'écrase pas l'autre.

## Thèmes d'apparence

Paramètres → Apparence propose douze thèmes ([themes.ts](apps/web/src/lib/themes.ts) ; « Ticket » = défaut d'index.css).
Aucune colonne propre : un thème remplit `appearance_accent_color` / `_shape` / `_background` (clé du thème) / `_font`,
modifiables ensuite un par un. La nuit, la couleur du thème est remplacée par sa version claire (`applyAppearance`).
Tout nouveau thème a ses deux palettes, texte et couleur à 4,5:1 au moins sur ses quatre fonds.

## Navigation

Sous 1024 px, un bouton menu ([Nav.tsx](apps/web/src/app/Nav.tsx)) ; au-delà, la colonne de gauche. Sous 768 px, les actions
du compte se replient derrière « Compte ». Changer d'écran passe par [useTabHistory](apps/web/src/app/useTabHistory.ts)
(historique du navigateur, retour en haut de page) : ne pas appeler un `setTab` à part. Sur Android, `MainActivity.kt`
doit garder `handleBackNavigation = true` (Tauri le désactive).

## Base de données / migrations

Le schéma vit dans [packages/database/src/schema/*.ts](packages/database/src/schema).
Deux mécanismes coexistent dans [client.ts](packages/database/src/client.ts),
volontairement séparés :

- **`MIGRATION_SQL` (legacy, Phase 0, gelé)** : liste brute d'`ALTER TABLE`
  rejouée en entier à chaque démarrage, erreur avalée si la colonne existe
  déjà. Conservé tel quel pour ne rien casser sur les bases existantes —
  **plus aucune nouvelle entrée ne doit y être ajoutée**.
- **`MIGRATIONS` (Phase 1, actuel)** : liste de migrations numérotées
  (`{ id, statements }`), chacune exécutée **une seule fois** (suivie dans la
  table `__migrations`), dans sa propre transaction, sans avaler d'erreur —
  une vraie faute de frappe SQL bloque désormais le démarrage au lieu d'être
  silencieusement ignorée. **Toute nouvelle évolution de schéma doit être
  ajoutée ici**, avec un `id` incrémental, jamais dans `MIGRATION_SQL`.

Le **bootstrap SQL idempotent** ([bootstrap-sql.ts](packages/database/src/bootstrap-sql.ts),
`CREATE TABLE IF NOT EXISTS`) reste la base sur laquelle ces deux listes de
migrations s'appliquent ensuite, dans cet ordre : bootstrap → `MIGRATION_SQL` →
`MIGRATIONS`.

## Internationalisation (i18n) — FR/EN

**Chantier en cours, démarré le 2026-08-15** — voir le journal de cette date
pour le détail du premier lot de pages traduites. Périmètre visé à terme :
interface **et** documents (tickets imprimés, rapports PDF/Excel), déployé
progressivement page par page plutôt qu'en un seul passage sur tout le code.

- **[packages/i18n](packages/i18n/src/index.ts)** : nouveau package —
  instance `i18next` **partagée** (pas `react-i18next` seul), avec les
  dictionnaires `src/locales/fr.json`/`en.json`. Partagée signifie : le même
  `i18next` sert à la fois à `apps/web` (via `react-i18next`,
  `useTranslation()`) **et** aux packages sans React (`core`, `printer`,
  `reports`) qui peuvent appeler `t()` directement, importé depuis
  `@gestion-boutique/i18n` — un seul `setLanguage()` met à jour tout le monde
  puisque tout tourne dans le même runtime JS (navigateur/webview Tauri).
  Pas besoin de faire transiter une langue ou une fonction `t` à travers
  chaque signature de fonction/service.
- **Langue = préférence locale à l'appareil**, pas une donnée métier :
  stockée dans `localStorage` (`waribox-language`) via
  [stores/language.ts](apps/web/src/stores/language.ts), exactement la même
  convention que [stores/theme.ts](apps/web/src/stores/theme.ts) pour le
  thème sombre/clair (voir son commentaire). Sélecteur dans
  [TopBar.tsx](apps/web/src/features/auth/TopBar.tsx), à côté du bouton de
  thème.
- **Convention de clés** : `nav.<NavTab>` pour les entrées de menu (les clés
  correspondent exactement aux valeurs de l'union `NavTab` dans
  [Nav.tsx](apps/web/src/app/Nav.tsx) — `TABS` ne stocke donc plus de
  `label` en dur, seulement `key`, pour ne jamais désynchroniser les deux).
  Sinon, une clé par page (`dashboard.*`, `topbar.*`...) — pas de
  regroupement plus fin pour l'instant vu le nombre de pages restant à
  convertir.
- **Périmètre couvert** : toutes les pages, l'écran de connexion, les messages d'erreur des services
  (`coreErrors.*`, `syncChecks.*`), les messages WhatsApp (`whatsapp.*`), le contenu des documents imprimés et
  exportés (`documents.*`), les noms de rôles et d'emplacements par défaut. **Pièges récurrents** : un objet ou
  un tableau d'options qui appelle `t()` doit vivre DANS le composant ou être une fonction (sinon il ne suit pas un
  changement de langue) ; les données saisies par l'utilisateur ou seedées en base (noms de rôles, d'emplacements,
  catégories de dépense, comptes SYSCOHADA modifiables) ne se traduisent pas dans le stockage — seul leur
  affichage passe par une table de correspondance (`getRoleDisplayName`, `getLocationDisplayName`).
  Un test vérifie que FR et EN ont exactement les mêmes clés et que chaque `t("…")` littéral existe.
  Détail historique du chantier : [docs/JOURNAL.md](docs/JOURNAL.md) (entrées des 2026-08-15 à 2026-08-17).

## Modules d'activité (gaz, puis pressing, supermarché…)

Un métier = un **module** ; le cœur reste neutre. Activé par `business_settings.sectorType` (ex. `"gaz"`).
- **Core** : `packages/core/src/modules/<id>/` (services + tests), tables dans `packages/database/src/schema/` + migration.
- **Web** : entrée du métier dans [registry.ts](apps/web/src/modules/registry.ts) (nom, onglets `module:<id>:<page>`,
  libellé/icône de Produits, pack de départ) ; `Nav`/`App`/liste des activités (`sectorTypes.ts`, dérivée du registre)
  ne connaissent aucun métier.
- **Profil de modules génériques** : [activities.ts](packages/core/src/modules/activities.ts) déclare, par activité, les
  modules du cœur `required` (verrouillés), `suggested` (cochés d'avance) ou `optional` ; tout autre module n'est PAS
  proposé. L'installation (`ModuleSetupScreen`) demande l'activité puis ne montre que ces modules ; Paramètres
  (`getVisibleModules`) masque les modules hors activité SAUF ceux déjà activés (un client existant ne perd jamais un
  interrupteur) ou si « Afficher aussi les modules hors activité » est coché. Activité inconnue/vide = tout proposé.
  Nouveau métier = une entrée dans `ACTIVITY_PROFILES` + une dans le registre web. Modules pilotés : ventes, produits, stock,
  fournisseurs, achats, bons de service, promotions, multi-boutique, **Clients, Devis, Dépenses, Contrôles** (migration 29,
  actifs par défaut : une base existante ne perd rien ; ces quatre-là ne masquent que l'onglet du menu, les données et
  les ventes à crédit restent). Créances/Dettes/Comptabilité restent toujours visibles.
- **Types de paiement d'un module** : un module qui encaisse/décaisse sans faire de chiffre d'affaires (consigne, acompte…)
  déclare ses `referenceType` via `registerPaymentKind` ([paymentKinds.ts](packages/core/src/domain/paymentKinds.ts) : effet
  sur le tiroir et sur la trésorerie) ; `CashSessionService` et `ReportsService.getCashFlow` ne connaissent plus « gaz ».
  L'enregistrement est un effet de bord d'import (`modules/gas/GasPaymentKinds.ts`, importé par les services gaz).
- **Pressing** (bons de service, pas de dossier `modules/pressing/` : la logique vit dans `ServiceOrdersService`) :
  chaque pièce a un **code** (`<n° de ticket>-<rang>`, `service_order_items.tag_code`) et un **état à la réception**
  (`condition_notes`) imprimés sur le ticket ; `findServiceOrderByCode` retrouve une pièce ou un ticket. **Express** :
  `business_settings.express_surcharge_percent` (0 = non proposé), figé par ticket dans `service_orders.express_percent` ;
  le total = lignes + majoration, recalculée à chaque correction de ligne (`updateServiceOrderItem`). **Tarif au kilo** :
  `service_tariffs.unit` ('piece' | 'kg', la quantité est alors décimale). **Relances** : `service_order_items.ready_at`
  (posé au passage à « prêt ») + `listServiceOrderReminders` (prêt depuis ≥ `service_reminder_days`, ou date promise dépassée
  avec une pièce pas prête) — distinct de `staleTicketDays` (30 j, rapport Contrôles). **Pièces perdues / abîmées** :
  `service_order_incidents` (migration 43), déclarées par `ServiceIncidentsService` (droit `manage_service_incidents`, Admin/Propriétaire/Gérant,
  Maître seulement). Une pièce **perdue** sort des relances et ne peut plus changer de statut ; une pièce **abîmée** suit son cours.
  Dédommagement facultatif = paiement `service_order_compensation` (sortie : espèces = tiroir, trésorerie = sortie, enregistré via
  `registerPaymentKind`) ; il entre en **charge** dans `getIncomeStatement` (`netIncome`), jamais en baisse de chiffre d'affaires. **Étiquettes** : une par pièce
  ([garmentLabels.ts](packages/printer/src/garmentLabels.ts)), code-barres CODE128 du `tag_code` — ESC/POS (une étiquette
  coupée par pièce, `EscPosBuilder.barcode128`) ou planche A4 PDF 3×8 ; à l'enregistrement du ticket et en réimpression
  depuis Suivi. Les anciennes pièces sans code n'ont pas d'étiquette.
  **Points de fidélité** : un ticket les écrit avec la raison `service_order` (`service_order_cancel` à l'annulation),
  `reference_id` = id du ticket ; `purchase` / `refund_reversal` désignent une VENTE (les numéros se recouvrent). Migration 89
  (reclasse les anciennes lignes, rend les points repris à tort, reprend ceux des tickets déjà annulés).
  **TVA** : `getTaxCollected` ajoute les tickets non annulés, à leur date de dépôt (`serviceTaxTotal`, comme le bilan) ; le
  compte de résultat ne retire des ventes que `salesTaxTotal - refundsTaxTotal` (celle des tickets est déjà hors
  `serviceRevenue`). **Prix saisi à la main** : une ligne libre au nom d'un tarif actif (accents, casse et espaces ignorés)
  est tenue à ce tarif (`findNamedTariffPrice`) ; les autres restent libres à la saisie. Baisser ensuite un prix, encaissé
  ou non, demande l'approbation « remise ». **FNE : les tickets ne sont jamais certifiés** (écrit dans Paramètres → FNE) :
  le contrat certifie une facture définitive, sans clé d'idempotence ni correction de prix (avoir par quantité seulement),
  or un ticket se corrige et s'annule ; le moment de certification reste à décider. Limites : corriger le prix d'une ligne
  ne recalcule pas les points ; une ligne libre sous un autre nom n'a pas de prix de référence.
- **Boulangerie** ([BakeryService.ts](packages/core/src/modules/bakery/BakeryService.ts), onglets Commandes spéciales / Recettes /
  Revendeurs / Production / Fin de journée) : une **recette** = un produit fini (variante) + ingrédients PAR FOURNÉE + pièces par fournée + jours de vente.
  `completeProduction` (transaction propre, non réentrante) vérifie TOUS les ingrédients en réserve avant de toucher au stock
  (tout ou rien), les sort **lots frais d'abord** en FEFO, puis entre le produit fini en surface de vente dans un lot au **coût de revient réel**
  (coût des lots sortis ÷ pièces obtenues) avec sa date limite (`shelf_life_days`, 0 = jour même) — la marge des rapports en
  profite. Modifier une recette ne change pas le coût des fournées passées. **Fin de journée** : produit / vendu (net des
  retours) / reste, et `recordUnsold` sort les invendus en perte (motif `unsold`). Stock verrouillé « toujours actif » pour
  cette activité. Écritures réservées au Maître. **Plan suggéré** (`getSuggestedPlan`, panneau en tête de Production) : ventes
  attendues = moyenne des mêmes jours de semaine des 4 dernières semaines (repli : tous les jours ; rien avant la première
  vente/fournée du produit), moins stock et déjà planifié, arrondi au demi-fournée supérieur, avec alerte d'ingrédient
  manquant ; une aide, rien n'est planifié sans clic. **Sous-recettes** : une recette marquée « intermédiaire » (pâte, crème…, `bakery_recipes.is_intermediate`) entre en RÉSERVE et
  se consomme comme un ingrédient ; si une fournée en manque, `completeInTx` fabrique d'abord l'intermédiaire (par demi-fournée,
  récursif, même transaction, ligne d'historique rattachée par `parent_production_id`), et son coût de revient se cumule dans
  le produit fini ; boucles refusées à la saisie ; intermédiaires exclus de la fin de journée et du plan suggéré (dont les
  manques sont calculés en matières premières, `explodeRawNeeds`). **Tailles** (migration 54, `bakery_recipe_sizes`) : la même
  pâte, un rendement par taille, une fournée fabrique une taille. Le plan corrige des fêtes (`seasonality.ts`, désactivable),
  descend d'une demi-fournée quand les invendus habituels couvrent le manque et ignore le stock périmé. Limites : ni météo
  ni jours fériés civils, invendus non répliqués.
  **Périmés** : si le frais ne suffit pas, `completeProduction` lève `ExpiredIngredientsError` ; `useExpired` demande un
  responsable (approbation stock, seuil forcé à 0). Un intermédiaire périmé est refait ; la réserve du plan suggéré exclut
  le périmé. Seul ce chemin change : les autres appelants de `consumeStockFefo` non. **Annuler une fournée faite**
  (`cancelDoneProduction`, migration 95) : motif, refus dès que le produit a bougé, mouvements inverses
  `bakery_production_cancel`, sous-fournées intactes annulées avec ; « Corriger » replanifie la même.
- **Revendeurs / dépôts de pain** ([BakeryResellersService.ts](packages/core/src/modules/bakery/BakeryResellersService.ts),
  migration 97) : rien de parallèle au cœur. Revendeur = client + commission (% sur le prix public) ou prix convenu par
  produit (droit `edit_product_prices`), autorisé à la vente par `registerPriceRule` pour lui seul. **Livraison** =
  `createSale` (à crédit par défaut, plafond et droits habituels) ; **invendus repris** = `createRefund` avec remise en stock
  (la dette baisse d'abord ; le pain repassera par la fin de journée) ; **encaissement** = règlements de créance, les plus
  anciennes d'abord. Maître seulement (tables hors instantané). Limites : pas de bon de livraison propre (ticket de vente),
  points de fidélité comme tout client, « vendu » du jour diminué des invendus repris ce jour-là.
- **Supermarché** ([SupermarcheService.ts](packages/core/src/modules/supermarche/SupermarcheService.ts), onglets Balance / Réassort /
  Démarque) : trois outils sur le stock du cœur. **Balance** : PLU par variante (`supermarket_plu`) + lecture de l'étiquette EAN-13
  « 2 PPPPP VVVVVV C » (poids en g ou montant) ; `SalesPage` ne tente `resolveScaleBarcode` qu'en activité supermarché et après la
  recherche d'un code-barres produit exact. PLU et seuils de rayon sont dans l'instantané (réécrits en bloc) : une caisse
  reliée lit les étiquettes et vend au poids, en supermarché comme en boucherie. **Offres par quantité** (onglet « Offres
  par quantité », `OffersService.ts`, `supermarket_offers`, migration 104) : « N pour le prix de M » (suit le catalogue) ou
  « N pour un prix », dates facultatives, une par variante, droit `manage_promotions`. Calcul pur dans
  [quantityOffer.ts](packages/core/src/domain/quantityOffer.ts), partagé écran / contrôle / remboursement ; point d'extension
  neutre `registerQuantityOffers`. La remise est celle de la ligne (au prix catalogue), sans cumul avec une promotion ou le
  prix de gros : le moins cher l'emporte. La vente garde `sale_items.offer_quantity` / `offer_price` (posés par le service,
  jamais par l'écran). **Remboursement** : payé moins le prix, à l'offre, de ce que le client garde (le premier article d'un
  « 3 pour 2 » ne rend rien). Limites : pas d'offre mélangeant plusieurs articles, ni sur les devis, les cartons ou les
  étiquettes de rayon ; l'avoir FNE ne transmet que des quantités (la DGI peut calculer un autre montant). **Réassort** : seuils `supermarket_shelf_rules`, `replenish` = suite de `transferStock`
  (une transaction par ligne, pas de tout-ou-rien). **Démarque** : paliers 50/30/15 % à 1/3/7 jours, `applyMarkdown` crée une
  promotion de produit jusqu'à la péremption et refuse s'il reste des lots frais du même produit. Écritures de réglage réservées
  au Maître ; **Étiquettes de rayon** (onglet
  Étiquettes) : planche A4 3 × 8 via `buildShelfLabelsPdf` ([shelfLabels.ts](packages/printer/src/shelfLabels.ts)), données
  par `listShelfLabelCandidates` ([ShelfLabelsService.ts](packages/core/src/modules/supermarche/ShelfLabelsService.ts)) :
  lecture seule, prix TTC de la variante, code-barres seulement s'il existe (jamais créé ici), prix barré + prix démarqué si
  une démarque (`supermarket_markdowns`, promotion en cours) est active. « Prix changé depuis une date » lit le journal
  d'audit (`update_product` avec un changement de `salePrice`) : un changement de `priceOverride` n'y figure pas.
- **Commandes spéciales** (boulangerie, [BakeryOrdersService.ts](packages/core/src/modules/bakery/BakeryOrdersService.ts),
  table `bakery_orders`) : l'acompte est un paiement `bakery_order_deposit` (pas du chiffre d'affaires, dette au bilan, journal
  de trésorerie) ; la **remise** crée la vente du prix entier par `createSale` sous un article interne sans stock
  (`business_settings.bakery_order_variant_id`) et n'encaisse que le solde. Annuler avec acompte exige de choisir : le rendre
  (droit et plafond de remboursement) ou le conserver (vente sans TVA ni client). Déclarations au cœur dans
  `BakeryOrderExtensions.ts`. Instantané réseau ; écritures réservées au Maître. **Ingrédients** (`bakery_order_items`,
  migration 96, reprise d'une recette possible) : sortis à la remise, lots frais, réserve puis surface, jamais bloquants ; leur
  coût entre dans les marges (`registerSaleCostSource`). `addBakeryOrderDeposit` ajoute un acompte (dette au bilan lue dans les
  paiements datés). Baisser le prix exige un responsable (approbation prix, seuil forcé à 0) ; annuler exige un motif. Limite :
  annulée après fabrication, aucun ingrédient ne sort (à déclarer en perte à la main).
- **Argent encaissé avant la vente** : `registerSalePrepayment` (saleExtensions.ts) — `createSale` relit le montant dans sa
  transaction et n'encaisse que le reste ; une réimpression ajoute `getPrepaidAmountForSale`. Écritures de trésorerie d'un
  module : `registerTreasuryEntries` ([journalExtensions.ts](packages/core/src/services/journalExtensions.ts)).
- **Restaurant** ([RestaurantService.ts](packages/core/src/modules/restaurant/RestaurantService.ts), onglets Commandes / Fiches
  techniques) : un **plat** = un produit du catalogue + une fiche (`restaurant_dish_items`, ingrédients PAR PORTION, coût via
  `computeRecipeCost` de la boulangerie). Un plat avec fiche n'a **pas de stock** : il est déclaré par `registerStockExemption`
  ([saleExtensions.ts](packages/core/src/services/saleExtensions.ts)), `createSale` ne le contrôle ni ne le décrémente. **Toute vente
  d'un plat** (table ou écran Ventes) sort ses ingrédients par `registerSaleHook` (neutre, appelé à chaque vente dans sa
  transaction) ; un appareil relié n'a pas les fiches et ne peut pas vendre un plat. **Commandes
  par table** (`restaurant_orders`, une ouverte par table) → `sendToKitchen` (ticket cuisine, lignes nouvelles seulement) →
  `payOrder` = `createSale` + extension `restaurant` qui, dans la transaction de la vente, relit que la commande est ouverte
  et la clôt. La sortie des ingrédients (crochet de vente, `ingredientStock.ts`) : **lots frais d'abord** (réserve puis surface,
  FEFO), **périmés seulement à défaut** (journal `restaurant_expired_ingredient` + alerte), puis solde négatif : jamais bloquante.
  `consumeStockFefo` est inchangé pour les autres. Le ticket cuisine signale ce qui manque ou est périmé
  (`checkIngredients`), la liste des plats marque « stock insuffisant ».
  **Ce qui est parti en cuisine** : `cancelOrder` exige un **motif** (toujours) et, après envoi, `approve_actions` (la personne,
  ou un responsable qui saisit son code : `ManagerRequiredError`) ; `correctSentLine` (diminuer / retirer une ligne) a les
  mêmes contrôles. Les ingrédients de ce qui est abandonné sortent en **perte** `restaurant_cancel` (journal, alerte
  propriétaire). Une ligne non envoyée se retire librement. Un nouveau chemin qui retire ou réduit une ligne envoyée doit
  passer par ces contrôles.
  **Indisponible** (`restaurant_unavailable`, par boutique, tout vendeur) : plus ajoutable à une commande (l'écran Ventes
  ne le bloque pas). **Serveur** : `restaurant_orders.server_id` (qui ouvre, changeable par tout vendeur), sur le plan et
  le ticket cuisine. **Menus** (`restaurant_menus`) : une fiche qui peut contenir des plats et des boissons, à prix fixe.
  **Accompagnements** (`restaurant_dish_options`) : articles du catalogue proposés avec un plat, vendus à **leur** prix
  (0 = offert), ajoutés comme lignes « avec … » indépendantes (retirer le plat ne les retire pas). Migrations 92 à 94. Boissons/produits
  sans fiche : vente normale depuis le stock de la surface. **Remboursement** : servi = consommé, rien ne revient sauf si la
  ligne demande la remise en stock (`restock`, décochée par défaut pour un plat dans `RefundModal`) ; l'extension de
  remboursement rend alors les ingrédients dans les lots sortis (note de mouvement `dish:<variante>`), au prorata des
  portions, dans la transaction ; le plat ne reçoit jamais de stock (vente encaissée avant l'étiquetage : remise refusée).
  Seul le restaurant se déclare `givesBack` : pour les autres articles sans stock (prestations, main-d'œuvre,
  réparation), `RefundModal` ne propose pas « Remettre en stock » (`getNothingToRestockVariants`). **Stock bas** : un article sans stock propre n'est jamais « bas » (`getLowStockProducts`, pages Stock et Produits, via
  `getStockExemptVariants` ; avec un `saleId`, ce résolveur répond pour ce qui a été vendu sans sortie de stock). Dans les rapports, le coût d'un plat vendu = ses
  mouvements d'ingrédients au coût des lots sortis (`registerSaleCostSource`, saleExtensions.ts). Limites : le coût affiché
  sur la fiche reste une estimation au prix d'achat des ingrédients, écritures réservées au Maître ; pas de menu « au
  choix » (seulement composition fixe et accompagnements).
  **Sous-fiches** (migration 53, `restaurant_preparations`) : une préparation a un rendement, entre dans d'autres fiches, n'a
  pas de stock ; coût et sorties se développent jusqu'aux matières premières.
  **Plan de salle** (migration 47, `restaurant_tables` : nom + zone par boutique ; `RestaurantFloorService`, `floor.ts`) :
  grille par zone (libre / occupée / en cuisine = tout est parti), la saisie libre reste (commandes « hors plan »), le nom
  d'une table définie l'emporte sans tenir compte de la casse ; une table occupée ne se renomme ni ne se supprime.
  `transferOrder` (vers une table libre) et `mergeOrders` (lignes déplacées telles quelles, source `merged`).
  **Addition partagée** (`payOrder(..., split)`, calcul pur `planPayment` dans `payment.ts`, relu dans la transaction de la
  vente) : **une vente par encaissement** ; par plats choisis, ou en parts égales (`shares_left`). Une part égale est
  remplie ligne après ligne au montant exact (arrondi à la devise), la dernière ligne touchée étant vendue en fraction
  (9 décimales) : les parts s'additionnent au total et chaque ingrédient sort une seule fois. La partie payée passe dans
  une commande `paid` distincte (aucune ligne perdue). Exige que ce qui est encaissé partiellement soit parti en cuisine
  (parts égales : toute la commande) ; pas de remise sur une partie. `createSale` tolère 1e-9 sur le contrôle de stock.
- **Matières premières** : un module dont des produits entrent dans une préparation les déclare par
  `registerIngredientSource` (saleExtensions.ts) ; la page Ventes ne propose pas celles qui n'ont pas de prix de vente.
- **Conditionnements en boutique, supermarché et grossiste** : tout ce qui suit sur les conditionnements et le prix de gros
  vaut aussi pour ces activités (`sellsPacks`, `pricing.ts`). Restent propres à la quincaillerie : client professionnel, saisie
  directe des quantités, préremplissage des bons de service. Un produit ne peut pas reprendre le code-barres d'un carton
  (`registerBarcodeCheck`, `barcodeExtensions.ts`). Avec un prix autorisé (gros), la promotion reste mesurée sur le prix
  demandé s'il est plus haut (`computeUnauthorizedDiscountForItems`).
- **Quincaillerie** ([modules/quincaillerie](packages/core/src/modules/quincaillerie), onglet « Cartons et gros ») : le stock
  reste unique, en **unité de base** (pièce, mètre, kg). Un **conditionnement** (`quincaillerie_packagings` : carton,
  rouleau… `factor` unités pour `price`, code-barres propre) se vend comme une ligne de `factor` unités à `price / factor`
  (tuile, scan, mode formulaire ; le ticket imprime « 1 × prix du carton »). Le **prix de gros**
  (`quincaillerie_wholesale`) s'applique dès que le total du produit dans la vente atteint le seuil, ou **sans minimum
  pour un client professionnel** (`customers.is_professional`, migration 39 ; le prix d'un carton ne change pas). La
  marque est portée par le cœur, sans effet propre : la poser exige `manage_products` + `edit_product_prices`
  (`CustomersService`), la fiche ne la propose que si l'activité déclare `professionalCustomers` (registre web), et la
  règle de prix reçoit le client de la vente (`PriceContext` de `registerPriceRule`), aussi à la revalidation d'une vente
  d'appareil relié — **le Maître juge sur SA fiche** (marque retirée entre-temps = vente refusée, comme un prix changé).
  La caisse simplifiée propose un choix limité aux clients professionnels. Le calcul est dans
  `pricing.ts`, partagé entre l'écran et le contrôle de la vente. **Point d'extension neutre** `registerPriceRule`
  (saleExtensions.ts) : sans lui, un prix sous le catalogue exigerait un responsable ; la règle ne vaut que si
  `sectorType = quincaillerie`. **Devis** : mêmes prix que la vente (`quoteUnitPrices`, QuotesService, même règle à la
  création et à la conversion ; le devis ne dépasse jamais le prix demandé). **Devis au carton** (migration 57,
  `quote_items.pack_name/pack_factor`) : l'écran Devis propose les cartons (`PurchaseUnit.price`), la conversion transporte la
  trace à la vente. **Bons de service** : choisir un article ou un carton préremplit libellé et prix de la ligne, sans aucun
  mouvement de stock (ni prix de gros). Fixer ces prix exige `edit_product_prices` (+ approbation au-delà du seuil). Les deux
  tables sont dans l'instantané. La saisie directe des quantités dans le panier (2,5 m) sert aussi à la boucherie, aux matériaux, à la boutique et au supermarché (là, un article à l'unité ou un carton reste entier). Pas de
  liste de réapprovisionnement propre : la page Achats en propose déjà une. **Achat au carton** : point d'extension neutre
  `registerPurchaseUnits` / `listPurchaseUnits` ([purchaseUnits.ts](packages/core/src/services/purchaseUnits.ts)) ; la page
  Achats saisit « N cartons à tel prix » (et compte en cartons à la réception en deux temps) puis convertit en unités de
  base avec `toBaseLine` AVANT `createPurchase`/`receivePurchase`, dont les calculs restent inchangés. **Trace du
  conditionnement** (neutre, [pack.ts](packages/core/src/domain/pack.ts)) : `sale_items` et `purchase_items` gardent
  `pack_name` / `pack_factor` au moment de l'opération (NULL = à l'unité ; quantités et prix restent en unité de base,
  aucun calcul n'en dépend) ; `packTrace` relit « N × carton à tel prix » pour le ticket réimprimé, l'historique des
  achats et la réception (comptée d'office en cartons). Une vente d'un appareil relié la transporte jusqu'au Maître
  (un Maître plus ancien l'ignore). Limites : les opérations d'avant la migration 36 restent en unités, étiquettes à
  l'unité (une par carton saisi), la fenêtre de remboursement et les
  rapports restent en unité de base.
- **Dépôt-vente fournisseur** ([modules/consignment](packages/core/src/modules/consignment), activité `boutique`, onglet
  « Dépôt-vente », migrations 122-124) : marchandise confiée, payée une fois vendue, invendus rendus. La réception crée un
  lot ordinaire au **prix convenu**, numéroté `DV-<ligne>` (recopié par les transferts) : vente, remboursement, pertes,
  marges et inventaire du cœur n'ont rien à savoir. **Ce qui est dû n'est jamais stocké** : (reçu − rendu − reste réel des
  lots) × prix, donc vendu, perdu ou manquant à l'inventaire ; un retour client remis en stock le diminue (sans remise en
  stock, il reste dû). Trop payé = créance déduite du règlement suivant. Le stock confié **n'est pas à l'actif**
  (`registerNotOwnedBatches`, neutre, stockOwnershipExtensions.ts) ; le solde est au passif (`registerBalanceLiability`).
  Journaux : débit Achats / crédit Fournisseurs à chaque sortie d'un lot confié, règlements en trésorerie contre
  Fournisseurs (`consignment_payment` / `_cancel`, tiroir si espèces ; annulation avec motif, rien n'est supprimé). La page
  Dettes signale ce qui est dû. Droits `manage_purchases` (réception, retour, plafond « stock ») et `manage_debts`
  (paiement ; annuler exige aussi `approve_actions`). Maître seulement (tables hors instantané ; les ventes d'un appareil
  relié comptent). Limites : le même article à soi et confié se consomme en FEFO (le plus ancien d'abord, pas de choix au
  comptoir), un écart d'inventaire sans lot n'a pas d'écriture au journal, pas de bon de dépôt imprimé, pas de commission
  en % (on saisit le prix à payer par unité).
- **Matériaux de construction** ([modules/materiaux](packages/core/src/modules/materiaux), activité `materiaux`, onglet
  « Enlèvements », migration 77) : payé à la caisse, enlevé en plusieurs fois. La vente est **ordinaire** : le stock
  **sort à l'encaissement** (la marchandise ne peut plus être vendue) ; le **reste à livrer** n'est jamais stocké
  (`materiaux_holds` − enlèvements non annulés − `materiaux_releases`). Saisie sur l'écran Ventes (`MateriauxSalePanel`,
  « Le client enlève plus tard », `extensions.materiaux`), **client obligatoire**. Enlèvements (`manage_sales`) avec nom et
  véhicule, bon imprimé ou PDF (réimprimable depuis les passages : « duplicata », avec le reste du jour) ; annulation avec motif (`approve_actions`). **Remboursement** : le non enlevé est annulé en
  premier et doit être remis en stock ; la fenêtre demande la part « rapportée par le client »
  (`MateriauxRefundData.returned`). **Inventaire** : le comptage de la surface de vente indique les quantités vendues non
  enlevées à ne pas compter (`getHeldQuantities`). Réservé au Maître (tables hors instantané, remboursement compris).
  **Frais de camion** (migration 146, par passage) : saisis à l'enlèvement, ils sont encaissés par une vente à part sous un
  article interne sans stock (`business_settings.materiaux_delivery_variant_id`, TVA par défaut) ; le passage s'écrit DANS la
  transaction de cette vente (extension `materiaux_delivery`). Annuler un passage facturé exige d'abord de rembourser la vente.
  **Commandes avant arrivage** (onglet « Commandes », migration 147, `materiaux_orders` + `materiaux_order_lines`,
  `MateriauxOrdersService.ts` / `MateriauxOrderExtensions.ts`) : la commande ne touche **pas** au stock ; l'avance
  (`materiaux_order_deposit`) n'est pas du chiffre d'affaires (tiroir, trésorerie, dette au bilan, dossier comptable).
  « Servir » = `createSale` au prix convenu, avance déduite (surface puis réserve), extension `materiaux_order` qui relit la
  commande ; on peut laisser la marchandise « à enlever ». Annuler avec avance : la rendre (droit et plafond de
  remboursement) ou la garder (vente sans TVA). « Arrivée » = calcul d'écran, les commandes les plus anciennes d'abord.
  Limites : le stock n'est **pas réservé** (le comptoir peut le vendre), une commande se sert en entier (pas de livraison
  partielle), pas de correction (annuler et recréer), un prix convenu sous le catalogue au jour du service exige une
  approbation, frais de camion seulement sur un enlèvement, pas d'écran de saisie depuis un devis ou un bon de service,
  chiffre d'affaires compté à la vente et non à l'enlèvement.
- **Location de matériel** ([modules/location](packages/core/src/modules/location), activité `location`, onglets Réservations /
  Matériel à louer, migration 78) : le **parc est le stock du cœur** — le matériel loué n'en sort pas (il reste à nous), il
  est **engagé** sur des dates (`availability.ts`, pic par jour, jours inclus) puis dehors ; un retard bloque jusqu'à
  aujourd'hui. Fiche par article : tarif/jour, caution, prix de remplacement. **Réservation** (client obligatoire, avance
  `location_advance`) → **sortie** (vente de la location par `createSale`, avance déduite, caution `location_caution`) →
  **retours** partiels pointés bon / cassé / manquant (cassé et manquant sortent du stock en perte `rental_damage` au coût
  des lots) → **clôture** : pénalité de retard (`business_settings.location_late_percent` % du tarif du jour par pièce
  rendue) et casse vendues sans TVA, imputées sur la caution, reste rendu. Avance et caution ne sont **pas du chiffre
  d'affaires** (dette au bilan, tiroir, trésorerie, dossier comptable). Ventes sous trois articles internes sans stock ;
  un crochet refuse de vendre ce qui est chez un client ; l'inventaire indique les quantités dehors à ajouter au comptage.
  Maître seulement (tables hors instantané).
  **Modification et avance** (`updateBooking`, `addBookingAdvance`, réservation pas encore sortie) : la réservation ignore sa
  propre quantité ; le tarif figé d'une ligne reste acquis ; si le total passe sous l'avance, le trop-perçu est rendu dans la
  même transaction (droit et plafond de remboursement). Au bilan, l'avance se lit dans les paiements **datés**, pas dans
  `location_bookings.advance`. Le client d'une réservation ne se change pas.
  **Frais** (migration 116) : livraison et installation, compris dans `rental_total`, vendus au départ sous deux articles
  internes, avec la TVA de la location ; non facturés si la réservation est annulée.
  **Documents** ([rentalDocuments.ts](packages/printer/src/rentalDocuments.ts)) : contrat A4 (PDF, signatures) et bon de sortie
  (PDF ou imprimante, sans prix, à pointer), disponibles dès la réservation. **Pièce d'identité** facultative
  (`id_document`) : sur le contrat seulement, **jamais sur le ticket, le bon ni à l'audit**.
  **Réparation** (migration 117) : au retour, « à réparer » (avec réparation facturée facultative, ajoutée à la casse) ne sort
  rien du stock mais le matériel est **indisponible sur toutes les dates**, non vendable, jusqu'à « réparé » ou
  « irréparable » (`resolveRepair`, perte `rental_damage`, sans facturation automatique au client). Un retard sur une pièce à
  réparer est pénalisé comme les autres.
  Limites : pas de bon de retour imprimé, pas de mise en réparation hors retour de location, le coût payé au réparateur se saisit
  dans Dépenses, le comptage ne sait pas de quel emplacement le matériel est parti, une clôture ou une sortie ne s'annule pas
  (rembourser la vente ne rouvre pas la réservation).
- **Dépôt de boissons / buvette** ([modules/boissons](packages/core/src/modules/boissons), activité `boissons`, onglets Vente /
  Réception / Emballages / Consignes, migration 44) : stock **en bouteilles** ; des **types d'emballages**
  Maître seulement (tables hors instantané). Limites : casse = sortie du stock même si réparable, pas de livraison ni de
  bon de sortie imprimé avant la sortie, le comptage ne sait pas de quel emplacement le matériel est parti, une clôture
  ou une sortie ne s'annule pas (rembourser la vente ne rouvre pas la réservation).
- **Dépôt de boissons / buvette** ([modules/boissons](packages/core/src/modules/boissons), activité `boissons`, onglets Vente / Tables et ardoises /
  Réception / Emballages / Consignes, migrations 44, 128, 129) : stock **en bouteilles** ; des **types d'emballages**
  (`boisson_containers` : bouteille ou casier, consigne) partagés par plusieurs boissons, une **fiche** par produit
  (`boisson_profiles` : bouteille, casier, bouteilles par casier, prix du casier). Vides en magasin et consignes par client =
  grands livres `boisson_empty_movements` / `boisson_deposit_movements` (par type d'emballage, pas par produit).
  **Vente** (`extensions.boissons`) : par boisson, casiers partis et emballages rendus ou bus sur place (→ vides) ; le reste
  est consigné, encaissé à part (`boisson_deposit`, hors chiffre d'affaires), client obligatoire. **Casier** : ligne de
  `N × contenance` bouteilles à `prix du casier / contenance` avec trace `pack_name`/`pack_factor` ; `registerPriceRule` et
  `registerPurchaseUnits` comme la quincaillerie. **Retour** : consigne moyenne en espèces. **Remboursement** : consigne au
  prorata, **jamais plus que ce que le client détient encore** ; un casier n'est rendu que par `contenance` bouteilles
  remboursées ; emballage échangé rendu au client si la boisson est remise en stock. **Achat** : vides rendues dans la
  transaction. Bilan (`registerBalanceLiability`) et feuille « Consignes emballages » du dossier comptable
  (`registerAccountantSection`). Fiches et types dans l'instantané, écritures de grands livres réservées au Maître.
  **Casier panaché** (`mixKeyOf` : même type de casier ET même contenance) : `extensions.boissons.mixed[] = { crates,
  cratesReturned, parts[] }`, des casiers entiers ; les lignes de vente portent la trace « Casier panaché » avec une quantité
  partielle au prix casier de CHAQUE boisson / contenance (la règle de prix les compte ensemble). Au remboursement, une ligne
  dont la quantité vendue n'est pas un compte rond de casiers se cumule avec les autres du même casier : le casier revient
  avec sa dernière bouteille. **Prix frais** (`boisson_profiles.cold_price`, 0 = aucun, jamais sous le prix ambiant, droit
  `edit_product_prices`) : bouteille au frais = max(prix frais, prix du produit) ; ligne tracée « Frais » (contenance 1, donc
  pas un casier). Le stock ne distingue pas frais et ambiant, et rien n'empêche de vendre du frais au prix ambiant.
  **Tables et ardoises** (`BoissonsTabs.ts`, `boisson_tabs` / `boisson_tab_lines`) : une addition par table (nom libre) ou par
  client (ardoise). **Rien ne sort avant l'encaissement** (`payTab` = `createSale` + extension `boissons-tab` qui relit
  l'addition) ; ce qui est servi n'est plus vendable ailleurs (crochet `boissons-tab`, surface de vente) et l'inventaire
  indique de l'ajouter au comptage. À l'encaissement, les bouteilles restées vont dans les vides, les emportées sont
  consignées. **Annuler** (ligne, tout ou partie, ou addition) : motif, `approve_actions` ou le code d'un responsable
  (`requireApproval`, seuil 0), ligne gardée, actions d'audit `boisson_tab_line_cancel` / `boisson_tab_cancel`. Prix du
  moment de l'encaissement, pas du service. Maître seulement (tables hors instantané). Limites : pas de casier sur une
  addition, pas de partage d'addition ni de transfert de table, casier panaché et prix frais absents de l'écran Ventes
  normal, une boisson bue jamais payée se déclare en perte (page Stock, puis ajuster les vides).
  Rien n'est partagé avec le gaz au-delà des points d'extension du cœur. **Écran Ventes normal, caisse simplifiée, devis converti** : la consigne est un **crochet** de vente (`registerSaleHook`) : sans
  saisie, les bouteilles partent avec le client, consigne encaissée et client obligatoire ; le panneau « Emballages consignés »
  (`SalePanel` du registre web, [salePanel.ts](apps/web/src/modules/salePanel.ts), neutre) permet « bu sur place / rendu » et les
  casiers emportés. Un appareil relié ne consigne rien (grands livres non répliqués). Limites : pas de promotions sur l'écran boissons, variante de
  base seulement. **Ticket** : ticket commun depuis Vente boissons et l'historique, avec la consigne (hors total) et les
  emballages rendus par type (`registerReceiptExtras`).
  **Consigne fournisseur** (grand livre `boisson_supplier_deposit_movements`, migration 54) : payée à part à la réception
  (`extensions.boissons.lines[].consigned`, hors facture et hors charges, `boisson_supplier_deposit`), suivie par fournisseur,
  récupérée au montant moyen quand les vides repartent (à la réception, ou « Rendre au fournisseur » avec le fournisseur
  choisi). C'est une **créance au bilan** (`registerBalanceAsset`, neutre, balanceExtensions.ts) et une écriture de trésorerie
  en face du compte Fournisseurs (`TreasuryEntry.counterpart`). Un achat annulé ou retourné ne la reprend pas.
- **Pharmacie** ([PharmacyService.ts](packages/core/src/modules/pharmacie/PharmacyService.ts), onglet « Ordonnances ») :
  **rien de médical n'est affirmé ni décidé** — l'application liste, le pharmacien choisit. DCI, dosage, forme et « sur
  ordonnance » sont des champs de `products`. **Équivalents** = même DCI et même dosage (forme si les deux l'ont,
  `areEquivalent`), une offre par présentation avec stock surface / réserve, hors lots périmés ; **recherche par molécule**
  (≥ 3 lettres, `matchesMolecule`) à la vente. **Ordonnance** : un `registerSaleHook` exige prescripteur, patient et date non
  future pour tout produit sur ordonnance (référence facultative), dans la transaction de la vente ; les champs sont des
  colonnes de `sales` (patient et date : migration 46), répliqués avec la vente. **Registre** (`listPrescriptionRegister`,
  droit `manage_sales`) : ventes portant une ordonnance, lues dans `sales`. Nom du patient : ni audit, ni ticket.
  **Tiers payant** (onglet « Tiers payant », droit `manage_insurance`, migration 56, `InsuranceService.ts` + calculs purs
  `insurance.ts`) : l'organisme est un PAYEUR, pas un client ; l'application ne décide aucun droit. La vente entière est la
  recette du jour ; à la caisse (`extensions.pharmacie` : organisme, matricule, patient, taux corrigeable) le patient ne doit
  que sa part (crédit compris), la part assureur étant comptée comme une avance (`registerSalePrepayment`, recalculée, jamais
  reçue de l'écran). Base = prix de vente des seuls produits pris en charge (par défaut ceux sur ordonnance, exceptions dans
  `pharmacy_insurable_products`), après la remise sur la facture. Un organisme par vente. **Créance** = part − rejets −
  retours − règlements, toujours recalculée ; à l'actif du bilan (`registerBalanceAsset`), compte 4112 (modifiable).
  **Règlement** : alloué aux plus anciennes créances (ou aux cochées), lignes miroir `insurance_payment` dans `payments`
  (espèces : tiroir, datées du jour) ; annulé avec motif sans rien supprimer. **Rejet** au cas par cas : réclamé au patient
  (créance client, journal 411/4112) ou perte de la pharmacie (charge, 651/4112). **Remboursement** d'une vente assurée : la
  part de l'organisme lui revient (`registerRefundPayer`), seul ce que le patient a porté lui est rendu ; si l'organisme avait
  déjà payé, la créance devient négative et se déduit du règlement suivant. Vente assurée réservée au Maître, hors caisse
  simplifiée ; tables hors instantané.
  **Contrôles de délivrance** (migration 101, activité pharmacie seulement) : un lot périmé ne se vend **pas**, aucune
  dérogation (`registerExpiredSaleBan`, tous les produits). Est un **médicament** tout produit non coché
  `products.not_medicine` (un produit sur ordonnance ou au registre en reste un) : péremption obligatoire à l'achat, à la
  réception et à l'entrée manuelle (`registerExpiryRequirement`, `getExpiryRequiredVariants` ; l'import CSV ne sait donc
  pas poser leur stock), et « Remettre en stock » décoché au remboursement (`registerRestockOffByDefault`).
  **Ordonnance** : durée de validité saisie par le pharmacien (Ordonnances, droit `manage_settings`, 0 = pas de contrôle) ;
  quantité totale prescrite, renouvellements compris, saisie à la vente (`sale_items.prescribed_quantity`, répliquée) ; même
  ordonnance = prescripteur + patient + date (références différentes = deux ordonnances) ; servir une seconde fois exige la
  quantité, la première enregistrée fait foi (retours déduits, plaquettes en fraction de boîte). **Registre des
  stupéfiants** (onglet « Stupéfiants », `ControlledRegister.ts`) : produits que le pharmacien coche, aucune liste fournie ;
  lecture du grand livre de stock avec solde ; `controlled_since` n'est jamais effacé. Limites : le Maître ne recontrôle pas
  une vente reçue d'un appareil relié (chacun ne voit que les ordonnances qu'il connaît). Points d'extension neutres ajoutés : `registerRefundPayer`, `registerBalanceAsset`,
  `registerThirdPartyShares` / `registerMiscEntries` (journaux). Limites : pas de taux par produit ni de plafond, pas de
  saisie de prise en charge depuis un devis, les Créances clients ne listent pas les assureurs.
- **Habillement / chaussures** ([modules/habillement](packages/core/src/modules/habillement), onglets « Tailles et couleurs »
  et « Échanges ») : la grille n'a aucune table propre. Un article en grille = un produit dont chaque case est une **variante ordinaire**
  (`attributes` = `{"taille","couleur"}`, lecture neutre dans [variantGrid.ts](packages/core/src/domain/variantGrid.ts)) ;
  la première case réutilise la variante de base. `createClothingArticle` / `addClothingCells` écrivent produit, cases,
  codes-barres et stock de départ dans UNE transaction ; l'approbation du stock porte sur la valeur **totale**. **Tout écran
  qui choisit « un produit » doit passer par la case** : la caisse ouvre `VariantGridPicker` (une tuile par article), achats
  et devis listent chaque case (`productOptions`), le nom porté sur le ticket est `variantDisplayName` (« Chemise (M /
  Rouge) »). **Échange** (`exchangeClothing`) = `createRefund` puis `createSale`, chacun dans sa transaction ; la vente est
  d'abord **essayée** (extension `habillement` qui l'annule en fin de transaction) pour ne pas rembourser un échange
  impossible ; si la vraie vente échoue malgré tout, `ExchangeIncompleteError` dit ce qui a déjà été rendu (ne pas
  relancer l'échange). « Même article au prix payé » est une remise manuelle (approbation des remises). Réservé au Maître.
  **Prix par taille** (`sizePrices`, éditeur de Tailles et couleurs) : `price_override` des cases de la taille, toutes
  couleurs ; vide ou égal au prix de l'article = la case suit l'article. Sur un article existant : droit
  `edit_product_prices` et seuil d'approbation prix. **Ticket d'échange** : ticket commun de la vente de remplacement,
  avec ce qui a été repris et la différence (`registerReceiptExtras`, relu dans le journal d'audit).
  **Avoirs** ([HabillementVouchers.ts](packages/core/src/modules/habillement/HabillementVouchers.ts), migration 131) : au
  remboursement ou à l'échange, « rendre en avoir » au lieu d'argent (`extensions.habillement.asVoucher`, payeur de
  remboursement : ce qui reste dû sur la vente est effacé d'abord). L'avoir n'est **pas du chiffre d'affaires** : dette au
  bilan, compte 4198 au journal des ventes (**non validé par un comptable**), feuille « Avoirs » du dossier comptable, solde
  jamais stocké. Il se dépense à l'écran Ventes (panneau `VoucherSalePanel`, `onCovered` retire le montant du reste à payer),
  comme une avance (`registerSalePrepayment`) sans paiement. **Ce qu'un avoir a payé ne redevient jamais de l'argent** : au
  retour, cette part revient en un nouvel avoir. Numéro `BA-AAAA-000001`, au porteur (le client est noté s'il est connu),
  bon imprimable ([voucherSlip.ts](packages/printer/src/voucherSlip.ts)). **Délai d'échange**
  (`business_settings.exchange_delay_days`, migration 132, 0 = sans limite, réglé sur la page Échanges) : au-delà, tout
  remboursement ou échange exige un responsable quel que soit le montant (`registerRefundDeadline`, neutre). Conséquence :
  en habillement, les remboursements se font **sur le Maître** (un appareil relié ne connaît pas les avoirs).
  Limites : promotions « facture » et points non appliqués à la vente de remplacement, le code-barres et les étiquettes de la
  page Produits ne visent que la première case (les étiquettes par case sont sur la page Tailles et couleurs) ; un avoir
  n'expire pas, ne se vend pas (pas de carte cadeau), ne s'annule pas et ne se rend pas en argent ; il ne se dépense pas
  depuis un devis.
- **Téléphonie / électronique** ([modules/telephonie](packages/core/src/modules/telephonie), activité `telephonie`, onglets
  Atelier / Garantie / IMEI et séries, migration 48) : le stock reste celui du cœur ; `telephonie_units` dit QUELS appareils le
  composent (numéro normalisé, unique ; jamais plus d'appareils en stock que de stock à l'enregistrement),
  `telephonie_unit_sales` garde chaque vente (garantie figée, reprise). Fiche par produit (suivi, garantie en mois). **Vente** :
  `registerSaleHook` (les crochets reçoivent désormais `extensions[id]`) exige un numéro en stock par pièce suivie
  (`extensions.telephonie.serials`) : devis et autres écrans sans saisie sont refusés, appareil relié aussi (seules les fiches
  sont dans l'instantané). **Réception** : `extensions.telephonie.lines` sur `createPurchase` / `receivePurchase` (qui accepte
  maintenant `extensions`) ; les numéros manquants se saisissent après coup. **Remboursement** : numéros rendus (devinés si
  tous reviennent) ; non remis en stock = retiré. **Atelier** : `telephonie_repairs`, même principe que les commandes de
  boulangerie (acompte `phone_repair_deposit` hors chiffre d'affaires et dette au bilan, remise par `createSale`, extension
  `telephonie-repair`), états reçu → devis → réparation → prêt. **Double IMEI** (migration 55, `serial2`) : saisi « IMEI1 + IMEI2 », un seul appareil retrouvé par l'un ou l'autre. **Ticket de
  dépôt** ([repairTicket.ts](packages/printer/src/repairTicket.ts), imprimante ou PDF depuis Atelier). **Pièces détachées** (migration 56, `telephonie_repair_parts`) : comprises dans le devis, elles sortent du stock (réserve
  puis surface) à la remise seulement, tout ou rien ; leur coût entre dans les marges (`registerSaleCostSource`) ;
  réparation offerte = perte `repair_free` (droit `record_stock_losses`). Limites : acompte conservé après annulation = aucune pièce sortie,
  pertes et inventaires ne retirent pas les numéros (l'écran signale l'excédent).
  **Devis et annulation** (migration 113) : baisser un devis déjà donné demande l'accord « remise » quel que soit le montant
  (un devis donné ne s'efface pas) ; annuler exige un **motif**, et, si la réparation a des pièces, la **quantité montée** de
  chacune : elles sortent du stock en perte `repair_cancelled` (droit `record_stock_losses` s'il y en a). **Retrait** :
  `ready_at` posé à « prêt » (effacé sinon), « non retiré » après 7 jours (`UNCOLLECTED_REPAIR_DAYS`), message WhatsApp
  préparé, date notée (`reminded_at`), rien n'est envoyé seul. **Garantie sur réparation** en jours, datée à la remise,
  imprimée sur le ticket ; « Retour sous garantie » crée une réparation liée à devis 0.
  **Rachats d'occasion** (onglet « Rachats », migration 114, `BuybackService.ts`, droit `manage_purchases`) : nom et numéro de
  pièce du vendeur obligatoires (choix produit, **aucune règle légale n'est affirmée**), IMEI, article suivi. C'est un
  `createPurchase` au fournisseur interne « Rachats d'occasion », reçu tout de suite (`immediate`), au coût du rachat. Un
  appareil déjà vendu peut revenir (`bought_back_at` : garantie de vente close). **Reprise (troc)** : mode `trade_in`, déduite
  à l'écran Ventes (« Reprise à déduire », extension `telephonie-tradein`, `registerSalePrepayment`), dette au bilan tant
  qu'elle n'est ni déduite ni payée au vendeur. **Techniciens** (onglet, migration 115, `TechnicianService.ts`, modèle salon) :
  commission = % du prix **moins le coût des pièces**, gagnée à la remise, reprise au prorata au remboursement ; versement =
  dépense « Salaires » verrouillée, annulable avec motif ; dette 422 et au bilan. Limites : un devis bas saisi dès la création
  n'est pas contrôlé ; les pièces montées sont déclarées par qui annule ; un rachat ne s'annule pas, et un achat de rachat
  retourné ou rejeté ne met pas sa fiche à jour ; pas de reprise en caisse simplifiée ni sur appareil relié.
- **Salon de coiffure / beauté** ([modules/salon](packages/core/src/modules/salon), activité `salon`, onglets Rendez-vous /
  Prestations / Commissions, migration 49) : une **prestation** = un produit ordinaire + `salon_services` (durée), **sans
  stock** (`registerStockExemption`) ; les produits vendus gardent leur stock. **Employés** (`salon_staff`, pas forcément
  des utilisateurs) : commission par défaut en % du payé (TTC, remises déduites) ou montant par prestation, exception par
  employé et prestation (`salon_commission_rules`). **Rendez-vous** : prévu → arrivé → encaissé (ou annulé / absent),
  chevauchement signalé, jamais bloqué ; `checkoutAppointment` = `createSale` + extension `salon` qui relit le rendez-vous
  dans la transaction. **Commissions** = grand livre `salon_commission_entries` (taux figé ; reprise au prorata au
  remboursement) ; une prestation vendue ailleurs (écran Ventes, appareil relié) est « à attribuer ». **Versement** =
  dépense « Salaires » (tiroir si espèces) + `salon_commission_payouts`, plafonné au dû ; cette dépense est verrouillée
  dans Dépenses (`registerExpenseLock`, [expenseLocks.ts](packages/core/src/services/expenseLocks.ts)) ; annuler la
  supprime, la ligne reste avec son motif. Prestations dans l'instantané réseau ; `applyRemoteEvents` accepte une vente
  sans mouvement si tous ses articles sont sans stock. Une commission est une **charge quand elle est gagnée** et une dette tant qu'elle n'est pas versée (bilan « Commissions
  dues aux employés », négative si trop versé) ; au journal SYSCOHADA : charge / 422, puis le versement solde le 422
  ([accruedChargeExtensions.ts](packages/core/src/services/accruedChargeExtensions.ts), point d'extension neutre). Les
  exports qui listent les dépenses montrent toujours les versements. **Encaissement d'un
  rendez-vous** : promotions en cours (cochées d'avance) et points comme à la caisse, calculés par `priceCheckout`
  ([checkoutPricing.ts](packages/core/src/modules/salon/checkoutPricing.ts), partagé écran / service). **Ticket** : depuis
  Rendez-vous (PDF ou imprimante), par le constructeur commun ci-dessous. Limite : une prestation ne se retire pas du
  catalogue.
  **Produits consommés** (`SalonConsumables.ts`, migration 134, `salon_service_products`, écran Prestations, lavage
  compris) : quantités PAR prestation, dans l'unité du produit. `registerSaleHook` les sort à CHAQUE vente (réserve puis
  surface, FEFO, jamais bloquant, solde négatif si manque) ; mouvements `salon_consumption` notés `service:<variante>`,
  coût dans les marges (`registerSaleCostSource`). Un remboursement ne les rend pas. Vente d'un appareil relié : c'est le
  Maître qui sort les produits en l'appliquant (`registerRelayedSaleHook`, neutre, saleExtensions.ts). Fiches hors
  instantané, réservées au Maître ; l'estimation à l'écran est au prix d'achat.
  **Rappel de rendez-vous** (`reminded_at`, migration 135) : liste « à préparer » (prévus aujourd'hui à venir et demain,
  avec un numéro), message WhatsApp prérempli, rien n'est envoyé seul ; déplacer, annuler ou marquer absent efface la date.
- **Lavage auto** ([modules/lavage](packages/core/src/modules/lavage), activité `lavage`, onglets File des véhicules /
  Prestations / Commissions, migration 80) : **reprend le salon** pour les prestations sans stock, les laveurs (« employés »),
  les commissions, versements et écritures (mêmes tables `salon_*`, mêmes écrans). Propre au métier : `wash_tickets` +
  `wash_ticket_services` (immatriculation ou description, numéro d'arrivée du jour, laveur facultatif à l'entrée,
  obligatoire pour démarrer et encaisser). États en attente → en lavage → prêt → encaissé (ou annulé) ; un même véhicule
  n'est pas deux fois dans la file. `checkoutWashTicket` = `sellBookedServices`
  ([serviceCheckout.ts](packages/core/src/modules/salon/serviceCheckout.ts), partagé avec le rendez-vous du salon) +
  extension `lavage` qui relit le ticket dans la transaction. Les produits consommés par prestation du salon valent aussi
  pour le lavage. L'immatriculation figure sur le ticket de caisse ; un véhicule
  déjà venu préremplit le client. Maître seulement (tables hors instantané).
  **Plusieurs laveurs** (migration 137, `wash_ticket_washers` ; `wash_tickets.staff_id` = le premier) : parts égales, ou
  toutes saisies et totalisant 100 %. Chaque laveur touche **son propre taux sur sa part** (une écriture de commission par
  laveur ; le dernier absorbe l'arrondi). Le bilan du jour compte le véhicule à chacun et partage l'encaissé.
  **Tarif par gabarit** (migration 138, `WashSizes.ts`, écran Prestations) : un tarif = une **variante** de la prestation
  (`attributes.gabarit`, affichée « Lavage (4x4) ») ; le service choisit la variante d'après le gabarit du ticket. Taux de
  commission et fiche de produits : ceux de la prestation de base sauf réglage propre (`registerServiceBase`). Fixer un tarif
  exige `edit_product_prices` et l'approbation prix. Baisser le montant après le début exige `approve_actions`.
  **Nᵉ lavage offert** (migration 139, `WashLoyalty.ts`, réglage `manage_settings`, 0 = non) : compte recalculé depuis les
  tickets payés (immatriculation, sinon client), à partir de l'activation ; un lavage entièrement remboursé ne compte pas.
  Offert = une unité de la prestation la plus chère, sans approbation (`registerGrantedDiscount`, neutre,
  saleExtensions.ts : le service relit le droit, toute autre remise reste contrôlée) ; le laveur garde sa commission sur le
  prix normal. Limites : l'écran Ventes ne vend que le prix de base, sans fidélité ; écarts d'un franc possibles sur les
  bases de commission partagées.
  **Contrôles d'argent** (migration 84) : annuler exige un **motif**, et `approve_actions` dès que le lavage a commencé
  (`started_at`, jamais effacé, même remis en attente). Après le début, retirer ou remplacer une prestation exige le même
  droit ; toute correction de prestations ou de laveur est journalisée (`wash_ticket_update`). Un **paiement d'avance**
  lie la vente (`sale_id`) sans sortir le véhicule de la file : prestations et laveur sont figés, « prêt » le clôt, et
  l'annuler exige que la vente soit entièrement remboursée. **Bilan du jour** (`WashReport.ts`, `approve_actions`) : entrés,
  lavés, encaissés (remboursements déduits), **lavés non encaissés** (tous jours), annulés avec motif, total par laveur.
- **Ticket d'une vente enregistrée** : [saleReceipt.ts](apps/web/src/features/sales/saleReceipt.ts)
  (`buildSaleReceiptData`, boutons [SaleReceiptButtons](apps/web/src/components/SaleReceiptButtons.tsx)) sert l'historique
  et les écrans de module. Un module y ajoute ses lignes (frais compris dans le total) et ses mentions par
  `registerReceiptExtras` ([receiptExtensions.ts](packages/core/src/services/receiptExtensions.ts)) : ne pas réécrire un
  constructeur de ticket par métier.
- **Boucherie / poissonnerie** ([modules/boucherie](packages/core/src/modules/boucherie), activité `boucherie`, onglets Découpe /
  Fraîcheur / Balance, migration 50 : `butcher_cuttings`, `butcher_cutting_outputs`). **Découpe** (`cutPiece`, transaction
  propre) : sort la pièce en FEFO (réserve ou surface, **lots périmés jamais**), entre chaque morceau en surface de vente dans
  un lot `DC-<n>`. Le coût des lots sortis est réparti **au prorata de la valeur de vente** (poids × prix au moment de la
  découpe, `allocateCuttingCost` ; au poids si aucun prix). La **perte** (pièce − morceaux) est un mouvement `loss` motif
  `cutting` : `LossesService` la passe en charge à son coût de lot, sans code propre (les suivants d'une même perte citent le
  premier). Elle exige `record_stock_losses` et un responsable seulement si elle dépasse la **part tolérée** de la pièce
  (`business_settings.butcher_loss_tolerance_percent`, 10 % par défaut, migration 52) ET le seuil d'approbation stock. Date limite d'un
  morceau = aujourd'hui + jours de vente (repris de la dernière découpe), **jamais après celle de la pièce**. Pièce et
  morceaux dans la même unité (l'écran ne propose que les produits au kg). **Fraîcheur** (`getFreshness`) : lots datés (restes
  réels) et bilan du jour (découpé / vendu / jeté / reste) ; périmés par `writeOffExpiredBatches`, invendus par
  `recordUnsold` (boulangerie). **Balance** : l'écran et les tables du supermarché ; la page Ventes lit les étiquettes et
  accepte la saisie d'un poids dans le panier. `getDayMovementTotals` ([dayMovements.ts](packages/core/src/services/dayMovements.ts))
  est partagé avec la fin de journée de la boulangerie. Réservé au Maître. **Annulation** (`cancelCutting`, migration 55) : motif obligatoire, refusée dès qu'un morceau a bougé ;
  mouvements inverses `butcher_cutting_cancel` (la perte est reprise par `LossesService`). **Perte habituelle par pièce**
  (`butcher_piece_yields`) : remplace la tolérance générale. La perte d'une découpe annulée ne compte plus dans les Contrôles ni le résumé du jour
  (`withoutCancelledCuttingLosses`, `LossesService.ts`). **Abattage** (même écran, `cutPiece` avec `slaughter`, migration 105
  `butcher_cuttings.kind` / `live_weight`) : un animal acheté comme un produit (à la tête ou au kg vif) sort de la réserve et
  devient carcasse et abats **au kg**, qui portent tout son coût — au prix de vente s'ils en ont tous un, sinon **au poids**
  (la carcasse sans prix ne doit pas coûter 0). Ni perte ni approbation de perte : l'écart avec le poids vif n'est que le
  rendement affiché. Chaque produit entre en réserve ou en surface. Limites : aucun suivi sanitaire ni traçabilité par
  animal, frais d'abattage à saisir dans les Dépenses (hors coût des morceaux).
- **Garage / mécanique** ([modules/garage](packages/core/src/modules/garage), onglets Réparations / Véhicules, migration 51) :
  `garage_vehicles` (immatriculation unique, comparée sans espaces ni tirets), `garage_orders` + `garage_order_lines` (pièces =
  variantes du catalogue, main-d'œuvre = libellé libre). États devis → accepté → en cours → terminé → facturé / annulé.
  Rien ne sort du stock avant la **facturation** (`invoiceRepairOrder` = `createSale` + extension `garage` qui relit l'ordre et
  compare articles et total dans la transaction : une seule sortie). La main-d'œuvre est vendue sous un article interne sans
  stock (`business_settings.garage_labor_variant_id`, « Prestation atelier » dans l'historique des ventes). **Remise** à la facture (montant, approbations de la caisse, jamais sous
  l'acompte). Une pièce peut être **prise en réserve** (`garage_order_lines.from_reserve`, migration 53 ; `SaleItemInput.locationId`,
  neutre, même boutique ; le remboursement rend chaque lot là d'où il est sorti). **Acompte**
  (`garage_order_deposit`) : hors chiffre d'affaires, dette au bilan, journal de trésorerie, dossier comptable ; jamais
  au-dessus du total ; à l'annulation il est rendu (droit et plafond de remboursement) ou conservé (vente sans TVA). Écritures
  réservées au Maître ; trois tables dans l'instantané, sans clé étrangère vers les clients (numérotation différente). Limites :
  un seul acompte rendu en bloc, prix figé au devis
  (sous le catalogue = approbation).
  **Argent et pièces** (migrations 110-112) : le **début des travaux** (`started_at`, posé à « en cours » ou « terminé »,
  jamais effacé) ferme la correction libre : retirer une pièce, en mettre moins ou moins cher, ou baisser le total de
  main-d'œuvre (`reducesRepair`) exige `approve_actions` et un motif (action d'audit `reduce_repair_order`). Toute annulation
  exige un motif, et `approve_actions` après le début. **Pièces retenues** : un ordre accepté ou commencé retient ses pièces
  (`getReservedParts`, crochet de vente, par emplacement) ; pour la facture d'un ordre seuls comptent les ordres commencés
  avant lui (pas de blocage mutuel). L'inventaire les signale. **Annulation** : les pièces posées (`usedParts`, obligatoire
  après le début, 0 compris) sortent en perte `repair_abandoned` au coût des lots. **Mécanicien** : les employés, taux et
  versements du salon (onglet Commissions) ; commission sur la main-d'œuvre seule, écrite dans la transaction de la facture,
  reprise au remboursement. **Garantie** : mois (et km facultatifs) fixés à la facture, mention sur le ticket, avertissement
  à l'ouverture d'un devis du même véhicule. **Entretien** : `next_service_date` sur le véhicule, liste à 14 jours
  (`listServiceReminders`), message WhatsApp préparé, rien n'est envoyé seul. Limites : transferts, pertes et ventes d'un
  appareil relié ne sont pas contrôlés contre les pièces retenues ; la garantie n'ouvre pas de réparation gratuite ;
  une facture sans mécanicien ne s'attribue pas après coup ; pas de rappel au kilométrage.
- **Couture / tailleur** ([modules/couture](packages/core/src/modules/couture), activité `couture`, onglets Commandes / Mesures /
  Tailleurs, migration 81). **Mesures** : une fiche par client et par personne habillée ; la pièce commandée en garde une copie
  texte (`measurements`), corriger la fiche ne change pas les commandes prises. **Commande** (`couture_orders` + `couture_order_items`) :
  date promise, vêtements (photo du modèle, tissu du client) et tissu de l'atelier (variantes du catalogue). Étapes **par pièce**
  (à couper → couture → essayage → retouches → prêt) ; la commande est prête quand toutes le sont. **Livraison**, entière ou
  **partielle** (`deliverCoutureOrder` avec `lines`, migration 142) = `createSale` + extension `couture` qui relit la commande :
  seul ce qui part est vendu et son tissu sort du stock à ce moment-là, la confection sous un article interne sans stock
  (`business_settings.couture_labor_variant_id`). Une ligne `couture_deliveries` par vente porte la part d'**acompte**
  (`couture_order_deposit`, mêmes règles que le garage) : au prorata de la valeur livrée, tout le reste à la dernière
  (`planDelivery`, [coutureDelivery.ts](packages/core/src/modules/couture/coutureDelivery.ts), partagé écran / service) ; le
  dernier vêtement emporte tout le tissu restant. Ce qui est livré ne se modifie plus (prix, article, étape). La commande reste
  ouverte tant qu'il reste à livrer. **Tissu coupé** : `cut_at` est posé quand une pièce quitte « à couper » (jamais effacé) ;
  annuler exige alors de dire combien de tissu est coupé (`cutFabric`, 0 permis), qui sort en perte `couture_cut` (surface puis
  réserve, droit `record_stock_losses`, seuil d'approbation stock) ; réduire le tissu de la commande demande `approve_actions`. **Paie à la pièce** (`CoutureWages.ts`, grand livre
  `couture_tailor_entries`) : acquise quand la pièce passe à « prêt » (charge et dette à ce moment), gardée en retouches,
  reprise si la pièce recule autrement ; une pièce payée ne change plus de tailleur, tarif ni quantité. Versement = dépense
  « Salaires » verrouillée, annulable avec motif. **Avance** (`couture_tailor_payouts.kind = 'advance'`, migration 145) : même
  dépense, sans plafond au dû (seuil d'approbation dépense) ; le solde devient négatif et les pièces suivantes la retiennent.
  Bilan : acomptes non imputés (`couture`) et paie due (`couture-wages`) au passif, avances non retenues (`couture-advances`) à
  l'actif, tailleur par tailleur. Écran : retard et échéance à 3 jours, message WhatsApp préparé. Limites : Maître seulement (tables hors
  instantané), le tissu promis à une commande n'est pas réservé, pas d'étiquettes, de fiche de travail pour le tailleur ni de devis PDF.
  **Suivi** (migration 86) : rendez-vous d'essayage (`fitting_date`, au plus tard à la date promise, signalé le jour même
  puis dépassé tant qu'une pièce attend) ; `ready_at` posé quand tout est prêt, effacé si une pièce recule ou s'ajoute ;
  « À retirer » liste les commandes prêtes, « Non retirée » à 7 jours (`UNCOLLECTED_DAYS`), date du dernier message
  préparé (`reminded_at`, rien n'est envoyé seul). **Reçu** de commande / d'acompte
  ([coutureOrderTicket.ts](packages/printer/src/coutureOrderTicket.ts), imprimante ou PDF, sans les mesures). Les mesures
  se saisissent aussi dans la commande (`newMeasures`, fiche écrite dans la même transaction).
- **Auberge / petit hôtel** ([modules/auberge](packages/core/src/modules/auberge), onglets Chambres / Réservations / Registre, migration 79) :
  `auberge_rooms` (prix à la nuit et au passage, 0 = non proposé ; « à nettoyer » après un départ), `auberge_stays` (une seule
  note ouverte par chambre, prix figé à l'arrivée) et `auberge_stay_items` (consommations). **Le stock ne sort qu'au départ**
  (`checkoutStay` = `createSale` + extension `auberge` qui relit la note et compare articles et total) ; à l'ajout, le rayon
  moins ce qui est déjà sur les notes ouvertes doit suffire. La même réserve vaut pour TOUTE vente (crochet
  `auberge`, `getOpenNoteQuantities`, surface de vente) ; l'inventaire de la surface indique les quantités sur notes à ajouter
  au comptage. Les transferts, les pertes et les ventes d'un appareil relié ne sont pas contrôlés. Le registre montre le
  montant de la vente (remise comprise) et sa recherche porte sur tous les séjours (200 affichés au plus). Nuitées et passages sont vendus sous des articles internes sans
  stock (`business_settings.auberge_*_variant_id` : nuitée, passage, départ tardif, taxe). Décompte pur `billing.ts` : nuits =
  changements de jour local, passages = tranches avec 15 min de tolérance, au moins 1 ; facturer moins que l'écoulé, retirer
  une consommation ou annuler un séjour exige `approve_actions`. **Avance** (`auberge_deposit`) : hors chiffre d'affaires,
  dette au bilan, journal de trésorerie, dossier comptable ; jamais au-dessus de la note, à rendre en partie avant
  d'encaisser une note plus petite ; à l'annulation rendue ou conservée. Écran derrière l'ouverture de caisse. Nom client
  obligatoire pour une nuitée, pièce d'identité facultative (jamais sur le ticket ni à l'audit). Limites : Maître seulement
  (tables hors instantané).
  **Réservations** (`AubergeBookings.ts`, onglet « Réservations », migration 144, `auberge_bookings`) : nuitées seulement,
  chambre prise de l'arrivée au départ exclu (jours locaux). `availability.ts` (`assertRoomFree`) refuse toute nuit déjà
  réservée ou occupée : réservation, modification, arrivée d'un client sans réservation, prolongation, changement de chambre,
  passage devenu nuitée, retrait d'une chambre. Un passage ne bloque pas une nuit. **Avance** `auberge_booking_deposit`
  (mêmes règles que l'avance de séjour ; la dette au bilan suit la réservation puis le séjour). Arrivée
  (`checkInRoomBooking`, à partir du jour prévu) : séjour au prix convenu ; en retard, seules les nuits restantes. Annulation :
  motif ; avec avance, `approve_actions` et choix rendue / conservée. Une réservation dépassée reste à annuler à la main.
  **Passage → nuitée** (`convertToNight`) : la nuitée REMPLACE le passage, au prix de la nuit du jour ; moins cher que les
  passages écoulés = `approve_actions`. **Départ** (migration 143, réglages sur la page Chambres, droit `manage_settings`) :
  heure de départ (vide = aucune) et supplément de départ tardif (montant fixe, 0 = aucun), facturé un autre jour que
  l'arrivée après l'heure ; le lever exige `approve_actions`. **Taxe de séjour** (0 = aucune) : par personne et par nuit,
  figée à la réservation / à l'arrivée, sans TVA, hors remise, ligne de la vente (donc **comptée dans le chiffre
  d'affaires** ; son reversement se saisit en dépense), total dans le dossier comptable. **Registre** : export Excel par
  période (`exportGuestRegister`, `export_reports`, audité) ; ce n'est pas un formulaire officiel. **À confirmer** (rien n'a
  été vérifié) : montant, assiette et exonérations de la taxe, son traitement comptable et la TVA du supplément ;
  informations et format exigés par la police.
- **Mobile Money** ([modules/mobilemoney](packages/core/src/modules/mobilemoney), onglet « Mobile Money », migration 69) :
  l'application **enregistre** les opérations faites sur le téléphone de l'opérateur, elle ne déplace aucun argent.
  Module **générique** (`enableMobileMoney`, coupé par défaut, ajoutable à toute activité) + activité `mobile_money` pour un
  point qui ne fait que cela. Comptes par opérateur et par boutique ; le **solde électronique** n'est jamais stocké (somme de
  `float_delta` des opérations non annulées) et ne descend jamais sous zéro. **Dépôt** : solde -, caisse + ; **retrait** :
  l'inverse ; approvisionnement / déstockage (espèces ou banque) ; commission reçue, solde de départ (une fois, avant tout) ;
  **contrôle du solde** : l'écart avec le téléphone est enregistré, motif obligatoire. L'argent des clients n'est **pas du
  chiffre d'affaires** (paiements `mobile_money_in/out` : tiroir et trésorerie) ; frais, commissions et écarts sont des
  « Autres revenus » (`registerOtherIncome`, neutre, balanceExtensions.ts) compris dans le résultat net. Le solde est à
  l'actif du bilan. Journaux : contrepartie au compte Mobile Money des réglages SYSCOHADA, commissions 7072, écarts 658/758,
  solde de départ 471 (**comptes non validés par un comptable**). Annuler = motif, rien n'est supprimé, mouvements inverses
  datés du jour dans la caisse de qui annule. Droits `manage_mobile_money` (dépôt, retrait) et `supervise_mobile_money`
  (tout le reste). La page exige une caisse ouverte.
  **Identité** (migration 119) : `customer_name` / `id_document` facultatifs ; `mobile_money_require_identity` les exige au
  **retrait**. La pièce ne va **ni à l'audit, ni sur un ticket, ni dans un export**. Aucun seuil légal codé.
  **Crédit et forfaits** (compte `kind = airtime`) : solde en valeur faciale, `value_delta` = valeur au coût (égal à
  `float_delta` pour l'argent). Achat au prix payé (`cost`), vente en espèces (`recordAirtimeSale`, prix et crédit sorti
  distincts pour un forfait), coût moyen pondéré figé à la vente ; seule la **marge** est un « Autre revenu » (le prix n'est
  pas du chiffre d'affaires). Actif au bilan au coût, comptes 3112 / 7073 (non validés). Un achat ou solde de départ de crédit
  ne s'annule plus après une vente ou un contrôle. Tout mouvement d'argent passe par `cashMovement` (`operations.ts`).
  **Alertes** (`MobileMoneyAlerts.ts`, appelé par `useAlertDispatcher`, Maître ou Solo) : solde sous le seuil du compte, et
  caisse ouverte sous `mobile_money_low_cash_threshold` (hors activité `mobile_money` : seulement la caisse de qui a saisi
  une opération) ; une alerte par passage (`__alert_state`, préfixe `mm:`).
  Limites : Maître seulement (tables hors instantané), aucun barème de commission calculé, les ventes payées « mobile money »
  n'entrent pas dans le solde de l'agent, pas de ticket ni de catalogue de forfaits.
- **Grossiste / demi-gros** ([modules/grossiste](packages/core/src/modules/grossiste), activité `grossiste`, onglets Encours
  clients / Commandes / Tournées / Commerciaux, migrations 81 et 88). **Crédit** : le plafond reste celui du cœur ; une créance
  échue (date de la créance + délai du client, sinon réglage, 30 j) fait tomber le droit à zéro, donc **accord d'un
  responsable** pour tout nouveau crédit (point d'extension neutre `registerCreditBlockRule`,
  [creditRules.ts](packages/core/src/services/creditRules.ts), lu par `checkCreditApproval`). **Tournées** : commandes en
  attente + marchandises en plus ; rien ne quitte le stock au départ, mais ce qui est à bord ne se vend pas au comptoir
  (crochet de vente). Livraison (quantités ajustables, prix convenu à la commande) et vente en route = `createSale` au nom
  du livreur ; ses espèces n'entrent dans un tiroir qu'à la remise (`grossiste_driver_settlement`, `registerDrawerExclusion`).
  Retour : refusé tant qu'une commande reste (livrer ou reporter), manque tracé (`grossiste_tour_gap`) sans ajustement.
  **Commissions** : % hors taxe, règle réglable (`collected` par défaut : gagnée au paiement et aux règlements de crédit,
  reprise sur l'argent rendu ; `sale` : gagnée à la vente, reprise au retour), taux et règle figés sur la vente
  (`grossiste_sales`), montants toujours recalculés ; charge quand gagnée, dette 422 jusqu'au versement (dépense « Salaires »
  verrouillée). Le commercial d'une vente = celui de la commande, sinon de la fiche client. Limites : Maître seulement
  (tables hors instantané, une vente d'appareil relié n'est pas commissionnée), pas de PIN du livreur, chargement depuis la surface de
  vente uniquement.
  **Cartons et prix de gros** : ceux de la quincaillerie (onglet « Cartons et gros »). Commandes, chargement et ventes en
  route les proposent ; `priceGrossisteLines` (partagé écran / service) applique les règles de la caisse. Une ligne de
  commande garde `packagingId` / `pack` et son prix convenu, même livrée en partie : sous le seuil du prix de gros, la vente
  demande un responsable. Quantités toujours en unité de base ; le retour de tournée se compte à l'unité.
  **Manquant du livreur** ([GrossisteDriverDebts.ts](packages/core/src/modules/grossiste/GrossisteDriverDebts.ts), migration
  107, `grossiste_driver_debts`, panneau des Tournées) : une remise incomplète crée une dette (paiement miroir
  `grossiste_driver_shortfall`, sortie de trésorerie, actif au bilan). Remboursement (`open_close_cash`, tiroir de qui
  reçoit) ; passage en perte (`approve_actions`, motif, jamais sa propre dette, charge) ; annulation d'une de ces deux
  saisies avec motif, rien n'est supprimé. Un excédent à la remise ne compense rien. Journal SYSCOHADA : 421 / 658
  (**non validés par un comptable**). La migration reprend les manques déjà constatés.
  **Bon de livraison** ([deliveryNote.ts](packages/printer/src/deliveryNote.ts)) : commandes en attente (Commandes et
  Tournées), imprimante ou PDF, avant la livraison.
  **Échéance** : chaque créance d'un grossiste reçoit `dueDate` à sa création (`registerCreditDueRule`, aussi à la
  réception d'une vente d'appareil relié) : Créances, relances et encours voient le même retard ; changer le délai ne
  déplace pas les créances ouvertes (celles d'avant la migration 88 restent sans échéance). **Dette encaissée en tournée**
  (`collectDebtOnTour`, `grossiste_tour_repayments`) : règlement ordinaire au nom du livreur, les espèces restent à
  remettre (`registerRepaymentDrawerExclusion`). **Inventaire** : le comptage de la surface indique les quantités à bord,
  à ajouter.
- **Élevage de volailles** ([modules/volaille](packages/core/src/modules/volaille), activité `volaille`, onglets « Bandes » / « Plateaux et gros »,
  migrations 82 et 125 à 127 : `poultry_flocks`, `poultry_operations`, `poultry_egg_products`, `poultry_schedule`). **Aucun argent ne passe par le module** : poussins, aliment et soins
  sont des produits achetés normalement puis SORTIS du stock vers une bande (réserve puis surface, FEFO, lots périmés exclus) ;
  œufs et volailles ENTRENT en surface de vente dans un lot `VL-<n>` à leur coût de revient et se vendent à la caisse. Effectif,
  coût et indicateurs se recalculent depuis le carnet (`indicators.ts`). **Coût des œufs** : aliment + soins depuis le premier
  jour de ponte, pas encore répercutés (l'élevage d'avant la ponte reste sur les poules) ; `eggs_per_unit` (1 par défaut) donne
  la quantité entrée. **Plateaux** : stock tenu en œufs, plateau = conditionnement de la quincaillerie (`sellsPacks`, mêmes
  tables, contrôle de prix, achats, devis et prix de gros). **Date limite** : `egg_shelf_days` (21 proposé, vide = sans date) sur
  le lot ; passé la date, la vente exige la dérogation habituelle. **Volailles sorties** : coût de la bande au prorata des sujets. Le coût non répercuté est à l'actif
  (`registerBalanceAsset` « Élevage en cours ») ; la **clôture** (effectif nul) passe le reste en perte (`registerOtherIncome`
  négatif, droit `record_stock_losses`). **Dépenses rattachées** : coût total seulement, la charge reste à sa date ; le montant est relu dans Dépenses (corrigée =
  suit, supprimée = ne compte plus). **Résultat par bande** (`results.ts`) : les lots `VL-<n>`, recopiés par les transferts,
  sont suivis jusqu'aux ventes (HT, remises et remboursements déduits, vente partagée au prorata des quantités) ; résultat à
  ce jour = ventes − coût total. Annulation
  avec motif (mouvements inverses), refusée si les œufs/volailles ont bougé ou si le coût est déjà parti ; l'arrivée des
  poussins ne s'annule pas. Droit `manage_stock`, Maître seulement, tables hors instantané.
  **Calibres** : un produit par calibre (`poultry_egg_products` ; aucune ligne = `egg_variant_id` seul). Un ramassage à
  plusieurs calibres = une saisie par calibre (liées par `group_id`, **annulées ensemble**), coût réparti par la valeur de
  vente (`allocateCuttingCost` de la boucherie) ; au nombre d'œufs dès qu'un calibre n'a pas de prix à l'unité. Les cassés
  sont portés par la première saisie. **Calendrier** (`PoultrySchedule.ts`) : vaccins et soins **saisis par l'éleveur** (âge
  en jours ou date), aucun protocole proposé ; badge sur la bande (en retard, aujourd'hui, demain) et une alerte unique par
  soin dans la file du propriétaire la veille (`collectPoultryCareAlerts`). « Fait » ne sort rien du stock (saisir aussi
  « Soins »). **Pesées** : saisie `weighing` (échantillon, kg), sans effet sur stock ni coût. **Indice de consommation**
  (chair) = kg d'aliment ÷ kg de poids vif à la dernière pesée, ou sur toute la bande quand tout est sorti avec son poids ;
  poids des poussins retiré seulement s'ils sont pesés le jour d'arrivée. Pondeuses : grammes d'aliment par œuf bon. Le poids
  d'un aliment (`weight_kg`) est d'office la quantité pour un produit au kg, saisi sinon (`setFeedWeight` après coup) ; un
  seul aliment sans poids rend l'indice inconnu. Limites : calendrier non recopié d'une bande à l'autre, pas d'indice par
  masse d'œufs, le journal SYSCOHADA ne passe pas d'écriture pour la perte de clôture.
- **Vente** : un module s'enregistre via `registerSaleExtension` ([saleExtensions.ts](packages/core/src/services/saleExtensions.ts)) ;
  `createSale(..., extensions: { <id>: données })` l'exécute DANS la transaction de la vente (un refus annule tout).
  Le fichier du module doit être importé par `core/index.ts` (l'enregistrement est un effet de bord d'import ; dans un
  test, importer explicitement le fichier).
- **Gaz** : pleines = stock WariBox ; vides et consignes = grands livres `gas_empty_movements` / `gas_deposit_movements`.
  La consigne n'est **pas du chiffre d'affaires** : paiement séparé (`referenceType` `gas_deposit` / `gas_deposit_refund`),
  compté dans le tiroir (`CashSessionService`) et la trésorerie (`getCashFlow`). Limites : écritures réservées au Maître
  (non répliquées).
  **Dossier comptable** : point d'extension neutre `registerAccountantSection`
  ([accountantExtensions.ts](packages/core/src/services/accountantExtensions.ts)) ; le gaz y ajoute la feuille « Consignes »
  (une ligne par encaissement ou restitution, boutique et jour local du paiement) et deux totaux au résumé, hors ventes.
  **Remboursement** : `createRefund(..., extensions)` appelle TOUS les modules enregistrés via `registerRefundExtension`
  ([saleExtensions.ts](packages/core/src/services/saleExtensions.ts)), dans sa transaction ; le module gaz retrouve la consigne
  de la vente d'origine (`deposit_sale`), rend au prorata des bouteilles remboursées (paiement `gas_deposit_refund`, espèces,
  jamais dans le remboursement de vente) ; bouteille remise en stock = revient pleine, sinon entre en vides (surchargeable par
  `extensions.gaz.lines[].emptiesReturned`). **Échange** : pleine remise en stock = la vide du client lui est rendue
  (mouvement `exchange_return`, correction par `emptiesGivenBack`) ; sans remise en stock les vides ne bougent pas ; s'il n'y
  a plus assez de vides en magasin, tout le remboursement est refusé (ajuster les vides puis recommencer). Vente sans
  consigne ni échange : aucune écriture. Limite : les soldes se calculent par produit, pas par variante (une vente mêlant
  échange et consigne sur deux variantes d'un même produit n'est pas produite par les écrans).
  **Livraisons** ([GasDeliveryService.ts](packages/core/src/modules/gas/GasDeliveryService.ts)) : une commande « en attente »
  réserve sans toucher au stock ; `completeDelivery` crée la vente via `createSale` (sa propre transaction, non réentrante :
  on « prend » d'abord la commande en `delivering`, et un échec la remet en `pending`), attribuée au LIVREUR — ses espèces
  (vente et consigne, écartées par `registerDrawerExclusion`, même si le livreur est le caissier)
  ne sont pas dans le tiroir de la caisse tant que `settleDriverCash` (`gas_driver_settlement`, ignoré par `getCashFlow` pour
  ne pas compter deux fois) ne les a pas remises. Le passage à « livrée » s'écrit DANS la transaction de la vente
  (`extensions.gaz.delivery`) : une commande restée en `delivering` après un plantage n'a donc pas de vente, et le bouton
  « Reprendre » (`recoverDelivery`) la remet en attente. Une commande bloquée par une version antérieure peut avoir sa vente :
  `listRecoveryCandidates` la propose pour la rattacher (écarter cette proposition demande un second choix explicite). La
  reprise ne crée jamais de vente. **Achats** : `createPurchase(..., extensions: { gaz: { lines: [{ variantId, emptiesReturned }] } })` sort les vides
  rendues dans la même transaction. **Frais de livraison** (migration 40, `gas_deliveries.delivery_fee`, 0 par défaut) : saisis sur la commande, passés à `createSale({ deliveryFee })` à la validation ; ils sont dans `sales.total` (recette, TVA nulle, pas de points de fidélité), dans les espèces du livreur si payés en espèces, jamais à crédit ni consigne. **Ticket gaz** : [GasReceiptService.ts](packages/core/src/modules/gas/GasReceiptService.ts) relit frais, vides reprises et consigne dans les grands livres ; la consigne est imprimée sous le paiement, hors total ; ils passent par le ticket commun (`registerReceiptExtras`) : même ticket depuis Vente gaz, Livraisons et l'historique des ventes. Pas de tournées multi-arrêts, ni acompte à la commande.
  **Toute vente** (écran Ventes, caisse simplifiée, devis converti) : la sortie des bouteilles est un **crochet**
  (`registerSaleHook`, activité gaz) ; sans saisie c'est un échange, le panneau `GasSalePanel` dit combien sont consignées
  (`lines[].deposits`, mélange possible). Appareil relié sans saisie : rien n'est écrit. **Caisse ouverte** exigée par les
  écrans Vente gaz, retour de consigne et remise du livreur (garde d'écran, pas de service). **Consigne fournisseur**
  (`gas_supplier_deposit_movements`, migration 70) : `extensions.gaz.lines[].consigned` à la réception, hors facture et
  hors coût, `gas_supplier_deposit` ; créance au bilan ; récupérée au montant moyen seulement par « Rendre au fournisseur »
  avec le fournisseur choisi (un échange la laisse chez lui). Annuler un achat ne la reprend pas.
  **Troc entre marques** (migration 72) : sur l'écran Vente gaz seulement. Le client rend la vide d'un AUTRE modèle de même
  contenance (`lines[] = { mode: "troc", trocProductId }`), sauf modèle « refusé au troc ». Supplément par bouteille réglé
  sur la fiche du modèle RENDU (`gas_profiles.troc_surcharge`, 0 par défaut) : il est **compris dans le prix unitaire** de
  la vente (ticket, TVA, FNE et remboursement suivent sans code propre) et le crochet refuse une vente qui l'oublie (prix
  avant remise ≥ catalogue + supplément). Mouvement de vides `troc` sur le modèle reçu, `swap_product_id` = modèle vendu ;
  un remboursement avec remise en stock rend la vide du modèle reçu. La page Bouteilles montre le **solde troc**.
  **Bouteilles prêtées** ([GasLoanService.ts](packages/core/src/modules/gas/GasLoanService.ts), grand livre
  `gas_loan_movements`) : ni vide ni consigne, client obligatoire, tout vendeur (Vente gaz ou panneau de la page Ventes,
  `lines[].loans`), sans plafond ni échéance. Page Consignes (droit `manage_stock`) : soldé par le retour d'une vide du même
  modèle, ou par le paiement de la consigne au tarif du jour (bouteille perdue ou gardée : elle devient consignée,
  `gas_deposit` avec `reference_type` « loan »). Rembourser la vente solde ce qui est encore prêté. Ni créance en argent ni
  dette au bilan. Limites : pas de troc depuis l'écran Ventes ni un devis (la livraison, elle, les gère : voir Tournées).
  **Parc et comptage du soir** (`GasParkService.ts`, migration 71) : parc = pleines + vides + défectueuses + consignées et
  prêtées chez les clients. **Défectueuse** (`gas_defective_movements`, photo obligatoire) : sort du stock vendable (pleine, FEFO, mouvement
  `gas_defective`) ou des vides sans être une perte ; le gaz d'une pleine garde son coût, à l'actif du bilan ; échangée par
  le fournisseur ou déclaration annulée (motif) = retour en réserve dans un lot `DEF-<n>` au même coût. **Comptage**
  (`gas_counts`, onglet « Comptage du soir ») : à l'aveugle, tous les modèles d'un coup ; l'attendu n'est calculé qu'à la
  validation, rien n'est ajusté, rien ne se modifie ; un manque au total déclenche une alerte (action d'audit
  `container_count`). Limite : « à l'aveugle » vaut pour cet écran, qui a le droit `manage_stock` voit le stock ailleurs.
  **Livraisons : troc et prêt par ligne** : `DeliveryItem.mode` (`exchange|deposit|loan|troc`, absent = `gas_deliveries.mode`) et
  `trocProductId` ; un modèle ne figure qu'une fois par commande (le crochet lit une entrée par variante). Le troc se contrôle
  à la commande ET à la validation ; le supplément du modèle rendu est ajouté au prix unitaire de la vente. La consigne ne se
  compte (et n'entre en espèces du livreur) que pour les lignes en consigne.
  **Tournées** ([GasTourService.ts](packages/core/src/modules/gas/GasTourService.ts), onglet « Tournées », migration 73,
  `gas_tours`) : le livreur emporte des commandes en attente (+ des pleines en plus pour vendre en route). Les bouteilles
  **ne quittent pas le stock** : elles restent à la surface de vente, seulement « à bord » donc réservées
  (`getReservedByProduct` compte, par tournée ouverte, chargé − livré, et ignore les commandes de la tournée) ; la vente d'une
  livraison les sort comme d'habitude. Une seule tournée ouverte par livreur (verrou). **PIN du livreur** = son PIN de compte
  (6 à 8 chiffres, `verifyPin`, compteur d'essais), vérifié HORS transaction au départ et au retour ; pas de PIN à 4 chiffres.
  **Clôture** (`closeTour`, une transaction) : refusée tant qu'une commande est en attente ou en cours ; compare par modèle
  pleines attendues (chargé − livré) et vides attendues (mouvements `exchange`/`troc` des ventes de la tournée) à ce qui est
  compté, enregistre l'écart (`gap_full`, `gap_empty`, seuls les manques) et l'alerte d'audit `gas_tour_gap`, **sans rien
  ajuster** (le comptage du soir relèvera le manque ; aucune retenue : c'est la paie) ; si le livreur détient des espèces, la
  remise est obligatoire et passe par `settleDriverCashInTx` (même transaction, tiroir de qui reçoit ; caisse ouverte exigée
  à l'écran). `abandonTour` (droit `approve_actions`, motif) : clôture forcée, tout est compté manquant, les commandes en
  attente sont libérées. Une commande peut être créée dans une tournée (`createDelivery({ tourId })`, prise sur ce qui est à bord).
  **Commissions des livreurs** ([GasDriverCommissions.ts](packages/core/src/modules/gas/GasDriverCommissions.ts), même schéma
  que le salon) : barème par livreur `gas_driver_rates` = montant par bouteille + % des frais de livraison (0 par défaut, droit
  `manage_expenses`) ; une ligne du grand livre `gas_driver_commission_entries` écrite dans la transaction de la vente à la
  validation (taux figé, livraison avec livreur seulement) ; remboursement = reprise au prorata des bouteilles (les frais ne se
  reprennent pas). Charge quand elle est gagnée, dette 422 jusqu'au versement (`registerAccruedCharges`, `registerBalanceLiability`),
  versement = dépense « Salaires » verrouillée (`registerExpenseLock`), annulable avec motif. La commission **ne se déduit pas**
  des espèces remises (le cahier le suggérait) : elle se verse à part. Limites : tout est réservé au Maître (tables hors
  instantané), pas de plafond de chargement, un chargement ne se complète pas après le départ (sauf commande créée en route).
  **Caisse et trésorerie** ([GasTreasuryService.ts](packages/core/src/modules/gas/GasTreasuryService.ts), onglet « Trésorerie »,
  migration 74) : **deux caisses = une LECTURE calculée** sur une période (`getTwoCashView`), jamais deux soldes tenus :
  roulement = coût du gaz vendu (`getIncomeStatement.cogs`) + consignes nettes, marge = ventes − coût, puis charges, pertes, net ;
  aucun argent ne passe de l'une à l'autre. **Paiement mobile** : toute vente d'un dépôt de gaz payée en `mobile_money` exige
  `extensions.gaz.mobile = { operator: wave|orange|mtn, reference }` (4 à 6 lettres/chiffres), vérifié par le crochet de vente
  (`recordMobilePaymentInTx`, table `gas_mobile_payments`, une ligne par vente) : sans cela toute la vente est refusée. La
  colonne `payments.method` reste `mobile_money` (aucun changement du cœur, rien dans la synchro) ; `SaleExtensionContext`
  reçoit `amountPaid` et `SalePanelProps` le mode de paiement. Livraison payée en mobile : `completeDelivery({ mobile })`
  (saisie par fenêtres de dialogue). `getMobileTotals` = argent REÇU par opérateur (ventes consigne comprise, consignes, dettes de clients),
  à pointer sur le téléphone marchand. **Comptes mobiles** ([GasMobileAccounts.ts](packages/core/src/modules/gas/GasMobileAccounts.ts), migration 98) : Wave /
  Orange Money / MTN ont un **solde calculé** (dernier solde constaté sur le téléphone + paiements `mobile_money`
  d'après : table `payments`, `credit_repayments`, `supplier_debt_payments`) ; seul le COMPTE de chaque paiement est noté
  (`gas_mobile_channels` ; une vente suit sa ligne `gas_mobile_payments`, une annulation suit l'écriture d'origine).
  Point d'extension neutre `recordPaymentChannel` ([paymentChannels.ts](packages/core/src/services/paymentChannels.ts)),
  appelé DANS la transaction par les services qui encaissent ou paient : au dépôt de gaz un paiement mobile sans compte est
  refusé (hors rejeu d'un appareil relié). **Toute nouvelle écriture `mobile_money` doit l'appeler**, et l'écran offrir
  `MobileAccountField` (comptes déclarés par `mobileAccounts` dans le registre web) ; sinon le paiement apparaît « sans
  compte » dans Trésorerie (attribuable une fois). Retrait vers la caisse / dépôt depuis la caisse (`gas_mobile_transfers`,
  lignes `gas_mobile_to_cash` / `_from_cash`, ni recette ni charge, annulation avec motif). Soldes au tableau de bord et
  dans Trésorerie (droit `approve_actions`). Un solde peut devenir négatif (affiché en rouge, rien n'est bloqué).
  **Clôture de caisse** : le total attendu par opérateur vient des mêmes mouvements reçus.
  **Vides entre boutiques** (`transferEmpties`, page Bouteilles) : `transfer_out` / `transfer_in`, sans transit ni PIN.
  **Coffre / banque** (`gas_vault_movements`, droit `approve_actions`, Maître seulement) : un versement sort des
  espèces du tiroir sans être une charge (paiements miroir `gas_vault_in` / `gas_vault_out`, `drawer` ±1, `cashFlow: none` : la
  trésorerie reste la même, donc pas de ligne de bilan à part) ; retrait plafonné au solde ; **annuler ne supprime rien** (motif,
  ligne miroir inverse datée du jour, refusé si un retrait a repris une partie). **Justificatif des dépenses** : `expenses.receipt_image`
  (vignette, ≤ 60 000 caractères, jamais renvoyée par `listExpenses` : `hasReceipt` + `getExpenseReceipt`) ; au-dessus de
  `business_settings.gas_expense_photo_threshold` (réglé dans Trésorerie, 0 = jamais) un dépôt de gaz refuse la dépense sans photo
  (`createExpense` seulement : les versements de commission en sont dispensés). Le plafond de caisse reste celui des
  **approbations existantes** (seuil + PIN ou validation ultérieure) : pas d'OTP à distance. Limites : la photo reste sur
  l'appareil (non répliquée), l'appareil photo n'est imposé que sur téléphone (`capture`), pas de rattachement de la dépense à un véhicule.
  **Paie** ([GasPayrollService.ts](packages/core/src/modules/gas/GasPayrollService.ts), onglet « Paie », droit **`manage_payroll`**
  — Admin et Propriétaire seulement par défaut —, Maître seulement, migration 75, tables hors instantané) : employés
  (`gas_payroll_staff`, pas forcément des comptes : `user_id` ne sert qu'à lire les commissions de livraison), **avance** = sortie
  immédiate (dépense « Salaires », tiroir si espèces) plafonnée à `business_settings.gas_advance_max_percent` (50 %) du salaire de
  base sauf pour un responsable (`approve_actions`), jamais au-delà de base + primes du mois ; **prime** manuelle avec motif ;
  **retenue** jamais automatique : proposée depuis un comptage avec manque (`listCountShortfalls`, plafonnée à sa valeur, le comptage
  n'est pas modifié) ou saisie avec motif, prise par tranches d'au plus **1/3 du net du mois** (`DEDUCTION_CAP_RATIO`), reste reporté
  (`getPendingDeductions` = décidé − déjà pris sur les fiches payées). **Fiche** : net = base + primes − avances − retenues ; payer =
  une dépense « Salaires » du NET (les avances sont déjà sorties : la charge se compte à mesure des sorties, pas d'accrual), chiffres
  figés dans `gas_payroll_slips`, une fiche active par employé et mois ; une fiche payée bloque avances/primes de ce mois (annuler la
  fiche d'abord). Annuler ne supprime rien : motif, dépense retirée, ligne gardée ; dépenses verrouillées (`registerExpenseLock`).
  Les **commissions de livraison** restent versées par Tournées : la fiche les affiche sans les ajouter au net (aucun double
  paiement). **Provision** = lecture seule : (charges fixes `gas_fixed_charges` + salaires de base actifs) ÷ 30 par jour, comparée à
  la marge brute du mois (`getTwoCashView`), rien n'est bloqué. Audit : ids et période seulement, jamais de nom ni de montant.
  Limites : pas de cotisations sociales (CNPS) calculées, pas de fiche imprimable, pas de congés ni d'heures, Maître seulement.
  **Contrôle de l'argent** (migration 83) : la **validation du contrôle du jour** (Audits) verrouille les dépenses de cette
  date **et, pour le jour même, les ventes et remboursements de la boutique** (crochet de vente et extension de
  remboursement du gaz) ; `reopenGasDay` (droit `reopen_closed_day`, Admin et Propriétaire, motif, alerte) la rouvre, et on la revalide
  ensuite. **Restreindre le Gérant** (Paramètres, `GasManagerRights.ts`) : retire prix, inventaire et suppression de dépense,
  sur clic seulement. **Clôture de caisse** (`GasCashClosing.ts`, point d'extension neutre `registerCashCloseExtension`,
  dans la transaction de clôture) : totaux Wave / Orange Money / MTN obligatoires (comparés à tout l’argent mobile reçu (ventes, consignes, dettes de clients) de la
  boutique depuis l’ouverture, sans bloquer, alerte `gas_mobile_gap`), détail des billets facultatif mais égal au montant
  compté ; table `gas_cash_closings`. Alertes au propriétaire : dépense annulée (avec motif), ou modifiée en montant ou
  en date (pas un changement de mode de paiement seul). **Carburant** : catégorie proposée au dépôt de gaz
  (`getExpenseCategories`), stockée « Carburant », affichée traduite. **Stock bas** (`GasStockAlerts.ts`, appelé par
  `useAlertDispatcher`, Maître ou Solo) : pleines d'une boutique (réserve comprise) ≤ seuil du produit (seuil 0 = rien),
  une alerte par passage sous le seuil (`__alert_state`, clé `gaslow:`) ; une baisse et une remontée entre deux passages
  (60 s) ou application fermée ne se voient pas.
  **Audits et indicateurs** ([GasAuditService.ts](packages/core/src/modules/gas/GasAuditService.ts), onglet « Audits », droit
  `approve_actions`, migration 76) : tout est une **lecture calculée** sur les lots précédents (comptage du soir, sessions de
  caisse, tournées et leurs écarts, paiements mobiles, coffre, dépenses, dettes fournisseurs, parc, paie) ; seules deux choses se
  gardent, parce qu'une personne les fait : la **validation** d'un contrôle (`gas_audit_signoffs`, une ligne par boutique, niveau
  et période, jamais modifiée ; **une note est obligatoire s'il y a des écarts**) et la **relance faite** (`gas_loan_reminders`).
  Trois niveaux : **jour** (journée locale, validée le soir), **semaine** (lundi → dimanche, due dès le lundi, validable une fois
  écoulée), **mois civil** (dû dès le 1er suivant) ; un contrôle non validé après son échéance est « en retard », rien n'est
  bloqué (agenda : 7 jours, 4 semaines, 3 mois, sans remonter avant la première fiche gaz). Jour : comptage fait / manque, écart de
  caisse (au-delà de `cashVarianceThreshold`), caisses et tournées encore ouvertes, écarts de clôture de tournée, total mobile à
  pointer. Semaine : achats reçus / règlements / dettes échues, trocs qui s'accumulent (vides reçues par troc > 2 × ventes des 30
  jours, `TROC_ACCUMULATION_RATIO`), **carburant par bouteille livrée** (dépenses dont la catégorie contient carburant / essence /
  gasoil ; 150 par défaut), versement au coffre. Mois : valeur du parc, comptages, résultat, et avec `manage_payroll` seulement
  fiches de paie impayées et couverture des charges fixes. **Indicateurs** : valeur du parc au prix de la consigne, couverture
  (masquée sans le droit de paie ou sans charge saisie), résultat net du mois, **rotation par marque** (jours pour écouler les
  pleines au rythme des 30 derniers jours, lent au-delà de 30), alertes actives. Seuils réglables (`business_settings.gas_fuel_max_per_bottle`,
  `gas_slow_stock_days`, `gas_loan_reminder_hours`, droit `manage_settings`). **Relance à 48 h** des bouteilles prêtées : liste dans
  l'écran, bouton « Message au client » (WhatsApp prérempli, rien n'est envoyé seul), une alerte unique par prêt dans la file du
  propriétaire (`collectLoanReminderAlerts`, appelé par `useAlertDispatcher` en activité gaz, Maître ou Solo ; clé = client, modèle,
  date du plus ancien prêt) ; « Relance faite » met la ligne en veille pour le même délai. `gas_tour_gap` (clôture de tournée avec
  manque) devient aussi une alerte (`eventAlertFromAudit`). Limites : tables hors instantané (Maître seulement), ventes
  des 30 jours sans retrancher les remboursements, rapprochement des références mobiles = pointage humain avant validation, pas
  de rattachement des dépenses à un véhicule (carburant = tout le dépôt), pas d'envoi automatique au client ni aux gérants.

  **Prise en main (lot 1 inspiré de l'application GazPro de l'utilisateur, migration 99)** : l'écran Vente gaz est en
  **tuiles** (couleur de marque `gas_profiles.color`, réglable page Bouteilles, sinon tirée du nom) avec un **panier**
  à plusieurs modèles et la monnaie à rendre dessinée ([ChangeIcons](apps/web/src/components/ChangeIcons.tsx)).
  `buildGasCart` ([GasCart.ts](packages/core/src/modules/gas/GasCart.ts), pur) fait du panier les articles et la saisie
  `extensions.gaz` (une entrée par variante ; un troc se vend seul sur son modèle). La réception met par défaut le gaz
  **au rayon** (`transferStock` après l'achat). Le registre web déclare les **tuiles d'accueil** (`shortcuts`) et le groupe de
  menu d'un onglet (`group` : « Au quotidien », finances). GazPro est à `D:\myApps\Gestion de magasin de gaz` (lecture seule) ;
  lots suivants prévus : prix négocié et gros, relances suivies ; acompte, feuille de route, quartiers ; objectifs des
  vendeurs, résultats comparés, dettes saisies à la main, recherche, bon des vides, prix officiel.

  **Clients (lot 2 GazPro, migration 100)** : prix d'une bouteille = **prix convenu avec le client** (`gas_customer_prices`),
  sinon **gros** (`gas_profiles.wholesale_price`, dès `wholesale_min_qty` bouteilles du modèle, ou sans minimum pour un
  client professionnel ; 0 = aucun), sinon catalogue (`gasUnitPrice`, pur, partagé par le panier, la livraison et le crochet de
  vente ; `registerPriceRule("gaz")` évite l'accord d'un responsable). Fixer ces prix exige `edit_product_prices`. Page
  « Relances et prix » (`manage_credits`, Maître seulement) : dettes en cours et consignes de plus de 60 jours
  (`OLD_DEPOSIT_DAYS`, les retours soldent les plus anciennes), relance notée avec date promise (`gas_customer_reminders`),
  message WhatsApp préparé (rien n'est envoyé seul). Limites : l'écran Ventes, la caisse simplifiée et les devis ne
  proposent pas ces prix d'eux-mêmes ; pas d'approbation au-delà d'un seuil pour un prix convenu.

  **Livraisons (lot 3 GazPro, migration 140)** : **acompte à la commande** (`gas_deliveries.advance` / `advance_method`, au plus
  gaz + frais, jamais la consigne) = paiement `gas_delivery_advance` (tiroir, trésorerie, pas du chiffre d'affaires, dette au
  bilan, journal, dossier comptable ; `GasDeliveryAdvance.ts`) ; la vente de livraison le déduit par `registerSalePrepayment("gaz")`,
  le livreur n'encaisse que le reste ; annulation ou échec le rend par le même moyen (`manage_refunds`, plafond de
  remboursement). Commandes en attente **regroupées par quartier** (`area`, repris de la dernière commande du client) et
  **feuille de route** A4 ([deliveryRoute.ts](packages/printer/src/deliveryRoute.ts), par livreur) avec le montant à encaisser
  (`getDeliveryAmounts`, aux prix du jour). Limites : acompte non modifiable (annuler et ressaisir), pas d'acompte conservé ; la
  demande d'approbation d'un remboursement n'a pas de saisie de PIN sur cet écran (refus).

  **Pilotage (lot 4 GazPro, migration 141)** : page **Vendeurs** (`manage_payroll`, `GasSellers.ts`) : objectif mensuel et
  commission en % des ventes du mois du vendeur (remboursements déduits, livraisons exclues), calculée à la lecture, charge au
  versement seulement (dépense « Salaires » verrouillée, annulable). **Dettes diverses** (`manage_expenses`, `GasManualDebts.ts`) :
  charge comptée à la saisie (`registerAccruedCharges`, compte 408 **non validé par un comptable**), dette au bilan, chaque
  paiement = dépense qui la solde ; rien n'est supprimé. **Résultats** (`view_reports`, `GasResults.ts`, lecture : six mois, seuil
  d'équilibre = charges fixes, et salaires avec `manage_payroll`, ÷ taux de marge des 3 derniers mois). **Recherche** (`GasSearch.ts`,
  chaque famille sous le droit de son écran). **Bon des vides** (page Bouteilles, PDF sans mouvement). **Prix officiel**
  (`gas_profiles.official_price`) : l'écran Vente gaz avertit au-dessus, rien n'est bloqué. Limites : Maître seulement, pas de
  prêts ni d'argent emprunté dans les dettes, l'alerte de prix officiel ne vaut que sur l'écran Vente gaz.

## Environnement de dev (spécifique à cette machine)

- Le projet a été renommé depuis `C:\Users\djaka\APPLI GESTION BOUT` vers
  `WariBox` le 2026-08-12 — si des chemins absolus vers l'ancien nom
  réapparaissent (`node_modules` cassés, `.claude/launch.json`, scripts
  `.cmd`), c'est ce renommage qui n'a pas été propagé. Solution : `pnpm
  install` pour régénérer les liens, et corriger les chemins en dur.
- `pnpm` n'est pas sur le PATH système global de cette machine. Installé
  localement via `npm install -g pnpm@9.15.0 --prefix
  "$HOME/.npm-global"` ; [dev-web.cmd](dev-web.cmd) et
  [preview-web.cmd](preview-web.cmd) incluent maintenant `C:\Users\djaka\.npm-global`
  dans leur PATH pour le trouver.
- `pnpm run build` (= `turbo run build` → `tsc -b && vite build` pour
  `apps/web`) est la vérification de référence — passe proprement à ce jour.
- `pnpm lint` (web) = vérification de types (`tsc --noEmit`) : il n'y a pas d'ESLint.
- `pnpm run test` (racine, via turbo) exécute maintenant les tests de
  `packages/core` (vitest) — voir journal ci-dessous.
- **Même piège de renommage côté cache Rust** (voir point ci-dessus, mais ça
  avait échappé au nettoyage initial) : `apps/desktop/src-tauri/target/release`
  et les 4 dossiers `target/<arch>-linux-android/release` peuvent contenir des
  chemins absolus figés vers l'ancien `APPLI GESTION BOUT` dans leurs
  `build/*/output`/`.d`/`root-output` — le symptôme est un échec de
  `tauri build`/`tauri android build` avec une erreur "chemin d'accès
  introuvable" qui mentionne l'ancien chemin, alors que cargo pense le build
  script à jour (son fingerprint ne dépend pas du chemin absolu du projet).
  **Solution** : `rm -rf` le(s) dossier(s) `release` concerné(s) sous
  `target/` (pas besoin de toucher `debug/`) puis relancer le build — force
  une recompilation complète mais fiable. Vu le 2026-08-14 sur `target/release`
  ET sur les 4 cibles Android en même temps.
- **Build Android natif sur Windows, pas WSL** : contrairement à ce que
  supposait (à tort) le commentaire de
  [collect-releases.mjs](scripts/collect-releases.mjs), cette machine a
  Android Studio + SDK + NDK 27.2.12479018 installés nativement sur Windows
  (`ANDROID_HOME`/`ANDROID_NDK_HOME`/`JAVA_HOME` déjà positionnés dans
  l'environnement) — `pnpm --filter @gestion-boutique/desktop tauri android
  build` fonctionne directement, aucun besoin de WSL.
- **Signature Android** : `gen/android/app/build.gradle.kts` (fichier
  généré une fois par `tauri android init` puis éditable — contrairement à
  `tauri.build.gradle.kts`/`tauri.properties` qui restent auto-générés à
  chaque build, voir leur en-tête) lit maintenant un `signingConfig` release
  depuis `gen/android/keystore.properties` s'il existe (sinon build non signé,
  comportement par défaut d'Android Gradle Plugin — un APK non signé ne
  s'installe sur aucun appareil réel). `gen/` entier est gitignored, donc le
  keystore et ses mots de passe ne partent jamais sur le dépôt — mais ça veut
  aussi dire qu'ils **ne survivent pas à un `git clone` propre ni à une
  suppression de `gen/`**, à sauvegarder à part si on veut réutiliser la même
  identité de signature d'une machine/session à l'autre. Un keystore de test
  (`gen/android/waribox-test-release.keystore`, alias `waribox`, mot de passe
  dans `gen/android/keystore-password.txt`) a été généré le 2026-08-14 —
  **usage test/sideload uniquement**, à remplacer par un vrai keystore de
  prod avant toute distribution réelle (Play Store ou autre). Un APK signé
  avec ce keystore de test est incompatible en mise à jour avec l'ancien APK
  du 2026-08-06 (signé avec un keystore différent, disparu depuis) : impossible
  d'installer par-dessus sans désinstaller l'ancien d'abord.

## État actuel et ce qu'il faut savoir avant de reprendre

- **Vérification de référence** : `pnpm exec turbo run build test` (compile tout le monorepo, ~350 tests dont
  les parcours métier sur une vraie base SQLite en mémoire — voir `packages/core/src/test/`), et
  `cargo test --lib` dans `apps/desktop/src-tauri` pour le serveur réseau Rust. Une CI GitHub
  ([.github/workflows/ci.yml](.github/workflows/ci.yml)) lance le premier à chaque push/pull request, plus
  `pnpm audit --prod`. Node ≥ 22.13 requis (les tests utilisent `node:sqlite`).
- **Tout le contrôle d'accès est côté client** (droits, seuils d'approbation, PIN) : il protège contre
  l'erreur et l'employé qui utilise l'interface, pas contre quelqu'un qui ouvre la console du navigateur
  ou lit le disque. La base n'est pas chiffrée sur l'appareil ; les sauvegardes peuvent l'être (mot de passe). Décidé (2026-12-13) : pas de chiffrement de la base dans l'application, on s'en remet au chiffrement du disque et au mot de passe de sauvegarde ([étude](docs/ETUDE-CHIFFREMENT-BASE.md)).
- **Mode réseau Maître / Appareil relié** : le Maître fait foi pour le catalogue et le stock ; l'appareil
  relié les reçoit (empreintes, alignement du stock) et ne les modifie pas. Répliqués : ventes, dépenses, mouvements de
  stock, demandes d'approbation, remboursements, règlements de créances et de dettes, sessions de caisse, achats et
  réceptions, tickets de service, inventaires (règles de conflit : [docs/REPLICATION.md](docs/REPLICATION.md)). Le relié
  envoie une **opération** (`COMMAND_EVENT_TYPES`) que le Maître rejoue avec le même service ; le Maître renvoie l'**état
  des documents** (`sync/documents.ts`, fusion par `sync_id`). Une nouvelle table de document = `sync_id` + une entrée dans
  `SPECS` ; une nouvelle opération = un événement, sa fonction `replay…` (sans transaction propre) et un test à deux
  appareils (`test/twoDevices.ts`). Devis, points, pertes du pressing et registres gaz/boissons/téléphonie ne sont pas
  partagés ; le reste est bloqué ou reste local sur
  l'appareil relié (bandeau). Se relier REMPLACE les données de l'appareil (`resetBusinessData`, copie de
  sécurité d'abord) ; la progression de synchro est liée à l'identité du Maître (`getHelloSeq`).
  Échanges **chiffrés** (protocole 2 : défi + preuve HMAC du jeton, AES-256-GCM, voir `frameCrypto.ts`) ; un
  appareil perdu se **révoque** depuis le Maître. La révocation change le **code de jumelage** (bouton aussi à part) : les autres appareils rescannent ;
  les anciens codes ne sont acceptés que d'un appareil révoqué, pour qu'il s'efface (`hello_accepted`, `network.rs`). **Personnes par appareil** ([deviceAccess.ts](packages/core/src/sync/deviceAccess.ts)) : le Maître refuse tout
  événement au nom d'une personne non autorisée sur l'appareil et ne lui envoie pas ses empreintes (par défaut : tous
  sauf les comptes détenant utilisateurs/réglages/journal d'audit). Tout nouveau champ d'événement désignant un acteur
  doit figurer dans `ACTOR_KEYS`. Chaque appareil a en plus un **secret** remis par le Maître et prouvé à chaque
  connexion (son identifiant circule en clair). Jamais testé sur deux appareils physiques. Voir `packages/core/src/sync/` et
  les entrées du 2026-09-04 à 2026-10-31 du journal.
- **Caisse simplifiée** : troisième mode de la page Ventes ([SimpleCashScreen.tsx](apps/web/src/features/sales/SimpleCashScreen.tsx))
  qui ne fait qu'afficher le panier de `SalesPage` ; un employé peut y être verrouillé (`users.simple_cash_only`).
  Les photos produit sont des vignettes en base (`products.image_data_url`, ≤ 60 000 caractères, validées par
  `cleanProductImage`). Voix = synthèse du système, facultative, français/anglais.
- **Android** : `pnpm android:sync` après tout `tauri android init` (réapplique `MainActivity.kt` et le
  trafic non chiffré vers le Maître) ; `gen/` est ignoré par git.
- **Limites connues, assumées** : le journal SYSCOHADA et les rapports comptables ne lisent que la période, mais le
  bilan (cumul de trésorerie depuis l'origine, solde du stock) relit par nature tout l'historique ; devis et
  ajustements de points ne sont pas répliqués entre appareils.
- **Journal détaillé de chaque chantier** (décisions, preuves, pièges, ce qui n'a pas été fait) :
  [docs/JOURNAL.md](docs/JOURNAL.md) — à lire avant de toucher au réseau, aux approbations ou aux rapports.

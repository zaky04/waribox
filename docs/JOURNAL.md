# Journal des décisions et travaux de WariBox

Historique daté, du plus ancien au plus récent (l'état actuel et les conventions sont dans
[CLAUDE.md](../CLAUDE.md)). Chaque entrée dit ce qui a été fait, ce qui a été vérifié et comment,
et ce qui a été volontairement laissé de côté. À compléter à chaque changement structurant.

### 2026-08-12 — Diagnostic environnement + sécurisation transactions + tests

**Contexte** : reprise du projet après un renommage de dossier qui avait cassé
l'environnement local (voir section Environnement ci-dessus). Après
réinstallation, le build passait déjà sans erreur TypeScript — bon signal sur
la qualité générale du code.

**Risque identifié en relisant `SalesService.createSale` /
`RefundsService.createRefund`** : `drizzle-orm/sqlite-proxy` n'a pas de
transactions natives, et aucun service n'en utilisait — les opérations
multi-étapes (vente : ligne de vente → mouvement de stock → paiement → crédit
→ points fidélité) n'étaient pas atomiques. Risque réel bien que l'app soit
single-user local : une exception en cours de séquence pouvait laisser un état
partiel (stock décrémenté sans paiement enregistré, etc.), et deux appels
concurrents pouvaient valider la même unité de stock avant qu'aucun n'écrive.

**Fait** :
- Ajouté `withTransaction()` dans
  [client.ts](packages/database/src/client.ts) — `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`
  bruts envoyés au worker + verrou de sérialisation (connexion SQLite unique,
  donc pas de vraie concurrence à gérer, juste éviter les transactions
  imbriquées).
- Enveloppé toute la séquence lecture-validation-écriture de `createSale` et
  `createRefund` dedans (pas seulement les écritures — voir la convention
  ci-dessus).
- Installé `vitest` dans `packages/core` (rien n'existait avant) + 17 tests
  unitaires sur les fonctions de calcul pures : `computeTaxAmount`,
  `computeSaleItemTotal` (renommé depuis `computeItemTotal`, qui entrait en
  conflit avec l'export du même nom dans `ServiceOrdersService.ts` — les deux
  fonctions sont des duplications volontaires, voir leurs commentaires),
  `pointsToDiscount`, `computeTier`, `allocateAcrossMagnitudes` (y compris un
  test qui reproduit le scénario réel de remboursements partiels répétés).
- Vérifié en conditions réelles dans le navigateur (pas juste le typecheck) :
  création de compte → produit → entrée de stock → vente au comptoir → stock
  décrémenté correctement → remboursement avec remise en stock → stock revenu
  à sa valeur d'origine. Aucune erreur console/serveur à aucune étape.
- Corrigé au passage : chemins absolus obsolètes dans `.claude/launch.json`,
  `dev-web.cmd`, `preview-web.cmd` (voir section Environnement).

**Pas fait / laissé de côté délibérément** (hors périmètre de cette session,
à reprendre si besoin) :
- Pas de transaction ajoutée sur `PurchasesService` (achats) — même risque
  théorique, non traité faute de demande explicite.
- Pas de tests d'intégration sur le rollback réel (nécessiterait un harnais
  SQLite en mémoire compatible avec le type `Database` du proxy — pas fait
  pour rester dans le périmètre demandé).
- ESLint toujours non installé.

### 2026-08-12 — Bug : le sélecteur de boutique ne suivait pas la désactivation du multi-boutique

**Symptôme rapporté** : après avoir désactivé "Activer plusieurs boutiques"
dans Paramètres, le sélecteur de boutique dans la barre du haut restait
affiché un moment avant de disparaître.

**Cause racine** : [StoreSwitcher.tsx](apps/web/src/features/stores/StoreSwitcher.tsx)
chargeait `multiStoreEnabled` et la liste des boutiques **une seule fois, à
son montage** (`useEffect` sans dépendance réactive). Comme il vit dans
`TopBar`, monté une seule fois par session (jamais démonté au changement
d'onglet), il ne se remettait à jour qu'au prochain démontage de tout l'arbre
authentifié — concrètement, un verrouillage/déverrouillage de session (manuel
ou automatique via `useIdleLock`), pas un simple délai. Les 5 autres endroits
qui lisent `multiStoreEnabled` (Dashboard, Rapports, Journaux, Utilisateurs,
`Nav` via `enabledModules`) n'ont pas ce problème : ils rechargent les
paramètres à chaque montage, qui a lieu à chaque visite de leur onglet.

**Fait** : aligné `StoreSwitcher` sur le pattern déjà en place pour `Nav` —
`multiStoreEnabled` et la liste des boutiques sont maintenant chargés dans
l'effet déjà existant de `MainContent` ([App.tsx](apps/web/src/app/App.tsx))
qui tourne à chaque changement d'onglet, et passés en props à `TopBar` puis
`StoreSwitcher` (qui ne fait plus sa propre lecture). Vérifié dans le
navigateur : activation → sélecteur apparaît après changement d'onglet ;
désactivation + sauvegarde → sélecteur disparaît dès le changement d'onglet
suivant, sans verrouillage/déverrouillage.

**Limite connue du correctif** : si l'utilisateur reste sur l'onglet
Paramètres après avoir sauvegardé, le sélecteur ne se met pas à jour tant
qu'il ne change pas d'onglet (l'effet ne tourne que sur `[db, tab]`). Pas
gênant en pratique (le sélecteur n'est de toute façon pas visible depuis
Paramètres dans le flux normal), mais à garder en tête si ce composant est
retouché.

### 2026-08-13 — Transactions achats, coût par lot pour la marge, runner de migrations, réappro, reçu WhatsApp

**Contexte** : suite des 3 correctifs suggérés en fin de session précédente,
plus deux nouvelles fonctionnalités (suggestion de réappro, envoi du reçu par
WhatsApp). Un opérateur mobile money spécifique par transaction (4e piste
proposée) a été explicitement écarté par le porteur du projet — pas fait.

**Correctif 1 — Transaction sur les achats** : `PurchasesService.createPurchase`
enveloppé dans `withTransaction()`, même modèle que `createSale`/`createRefund`.

**Correctif 2 — Runner de migrations suivies** : nouvelle table `__migrations`
+ tableau `MIGRATIONS` dans [client.ts](packages/database/src/client.ts),
chaque migration numérotée exécutée une seule fois, dans sa propre
transaction, sans avaler les erreurs — voir la section *Base de données /
migrations* ci-dessus pour la coexistence avec `MIGRATION_SQL` (legacy, gelé,
inchangé pour ne rien casser sur les bases existantes).

**Correctif 3 — Coût d'achat historisé par lot** :
- `stock_batches.unitCost` (migration `id: 1`), renseigné par
  `PurchasesService.createPurchase`, qui crée maintenant un lot par ligne
  achetée (avant : le stock d'achat ne passait par aucun lot).
- `ReportsService.getCostOfGoodsSoldBySaleAndVariant` calcule le coût réel à
  partir des mouvements de vente et du lot d'où ils proviennent, avec repli
  sur `products.purchasePrice` si lot inconnu — utilisé par
  `getMarginsSummary` et `getProductMarginsBreakdown` (remplace l'ancien
  calcul uniforme sur le prix d'achat courant). `allocateCostByQuantityShare`
  (testée) répartit le coût au prorata si une même variante apparaît sur
  plusieurs lignes d'une même vente.
- **Bug trouvé et corrigé pendant la vérification navigateur** :
  `StockService.transferStock` (Réserve ↔ Surface de vente) ne conservait pas
  l'association au lot — un transfert perdait le lot d'origine, donc le
  correctif ci-dessus ne s'appliquait jamais dans le flux normal
  Achat → Réserve → Transfert → Surface de vente → Vente (la quasi-totalité
  des ventes réelles). Corrigé en faisant suivre le même ordre FEFO que
  `consumeStockFefo` côté source, avec création d'un lot "miroir" (même
  coût/péremption) à l'emplacement de destination. Vérifié bout en bout dans
  le navigateur : achat à 650/unité (prix catalogue 500) → transfert → vente
  de 2 unités → rapport Marges affiche bien coût 1300 (2×650) et marge 700
  (35%), pas 1000/50% (2×500) comme avant le correctif.

**Fonctionnalité — Suggestions de réappro** : dans
[PurchasesPage.tsx](apps/web/src/features/purchases/PurchasesPage.tsx),
panneau listant les produits en stock bas (`getLowStockProducts`) avec une
quantité suggérée (ramène au double du seuil d'alerte), un clic pré-remplit
le panier d'achat existant — aucune nouvelle persistance, réutilise
entièrement le flux `createPurchase` déjà en place.

**Fonctionnalité — Reçu de vente par WhatsApp** :
`buildReceiptWhatsAppMessage` dans [whatsapp.ts](apps/web/src/lib/whatsapp.ts)
formate un message texte (l'app étant 100% locale sans serveur, pas de page
de reçu à héberger — un message pré-rempli est la seule forme de "reçu
numérique" possible ici). Bouton dans le bloc post-vente de
[SalesPage.tsx](apps/web/src/features/sales/SalesPage.tsx), téléphone
pré-rempli si un client enregistré avec un numéro est sélectionné, sinon
saisie libre (couvre le client de passage, très fréquent en POS). Lien
`wa.me` généré et contenu vérifiés dans le navigateur (URL et message
interceptés via `window.open`).

**Vérifié dans le navigateur**, pas juste le typecheck : le scénario complet
achat/transfert/vente/marge ci-dessus, la suggestion de réappro (calcul de
quantité + pré-remplissage du panier), et le lien WhatsApp généré. Aucune
nouvelle erreur console à aucune étape (des erreurs résiduelles d'une
expérimentation de debug ratée en cours de session — un second worker
`db-worker.js` créé manuellement, qui est entré en conflit de verrou avec
celui de l'app et a corrompu l'état OPFS de cet onglet — ont nécessité de
recréer le compte de test une fois ; sans lien avec le code livré).

**Pas fait / laissé de côté délibérément** :
- Opérateur mobile money spécifique (Orange Money/MTN/Wave/Moov) par
  transaction — écarté explicitement, non nécessaire selon le porteur du
  projet.
- ESLint toujours non installé.
- Pas de test d'intégration automatisé sur `transferStock`/le flux
  achat→marge (vérifié manuellement dans le navigateur, voir ci-dessus) —
  nécessiterait le même harnais SQLite en mémoire déjà noté comme hors
  périmètre à la session précédente.

### 2026-08-13 — Alertes péremption WhatsApp, indicateur sauvegarde, étiquettes après achat, rapport de clôture de caisse

**Contexte** : suite de la session précédente — 4 fonctionnalités proposées et
validées par le porteur du projet, avec une exigence précise sur la 4e
(visible Gérant/Propriétaire/Admin, traces d'ouverture/fermeture de caisse
dans le journal).

**Alerte WhatsApp péremptions proches** ([StockPage.tsx](apps/web/src/features/stock/StockPage.tsx)) :
même pattern que l'alerte stock bas déjà en place (`handleNotifyLowStock`),
réutilise le même numéro configuré (`business_settings.lowStockAlertPhone`) —
pas de champ dédié supplémentaire. Vérifié : lien `wa.me` et message
interceptés, contenu correct.

**Indicateur "sauvegarde en retard"** ([DashboardPage.tsx](apps/web/src/features/dashboard/DashboardPage.tsx)) :
nouvelle carte KPI utilisant `isBackupDue`/`listBackups` (déjà présents dans
`BackupService.ts`, non exploités jusqu'ici pour ça) + `settings.backupFrequency`.
Visible seulement pour `manage_settings` (Admin/Propriétaire) — aligné sur qui
peut effectivement agir depuis Paramètres → Sauvegardes. Vérifié : affiche
correctement "Jamais / En retard" sur une base sans sauvegarde.

**Étiquettes après un achat** ([PurchasesPage.tsx](apps/web/src/features/purchases/PurchasesPage.tsx)) :
le panier est capturé avant d'être vidé (`lastPurchaseLines`), un bouton dans
le bloc post-achat régénère un PDF d'étiquettes (`buildLabelSheetPdf` +
`ensureVariantBarcode`, même pattern que ProductsPage) avec une copie par
unité reçue. Vérifié : PDF de 89 Ko généré sans erreur.

**Rapport de clôture de caisse** (Rapports → onglet "Caisse", nouveau) :
- `CashSessionService.listCashSessions` (nouveau) — historique des sessions,
  ouvertes ou fermées, filtrable par période/boutique.
- `buildCashSessionsReportPdf`/`Excel` dans `packages/reports`, même
  convention que les autres rapports (`buildReportPdf`/`buildWorkbookBlob`).
- Onglet gated au niveau de la page (comme Ventes/Trésorerie) — `view_reports`
  suffit déjà à obtenir exactement Gérant/Propriétaire/Admin (Vendeur/Caissier
  ne l'ont pas), donc aucun nouveau système de permission n'a été nécessaire
  pour satisfaire l'exigence "visible par Gérant, Propriétaire, Admin".
- **Traces d'ouverture/fermeture dans Journaux → Actions** : déjà
  implémentées avant cette session (`CashSessionService.openSession`/`closeSession`
  appellent déjà `logAction` avec `openingAmount`/`closingAmount`+`expectedAmount`+`difference`,
  et `open_cash_session`/`close_cash_session` sont déjà dans `ACTION_LABELS`
  de JournalsPage.tsx) — rien à coder, seulement vérifié dans le navigateur
  que le format correspond à la demande ("tel jour, telle personne a ouvert
  la caisse avec tel montant à telle heure et l'a fermé avec tel montant à
  telle heure") : confirmé, ligne par ligne, avec écart calculé correctement
  sur un test réel (ouverture 0 → vente 2000 en espèces → fermeture comptée à
  1900 → écart -100 affiché aussi bien dans le rapport que dans le journal).

**Pas fait / laissé de côté** :
- Pas de mise en forme du timestamp de fermeture de session (`closedAt` est
  stocké en ISO avec millisecondes par `closeSession`, `openedAt` en format
  SQL `CURRENT_TIMESTAMP` — les deux s'affichent tels quels dans le rapport
  Caisse, incohérents visuellement mais corrects). Pré-existant, hors
  périmètre de cette session.
- Repéré en passant : `update_product` n'a pas d'entrée dans `ACTION_LABELS`
  (JournalsPage.tsx) et s'affiche donc en anglais brut dans Journaux → Actions,
  contrairement à `create_product`. Pré-existant, pas corrigé (hors périmètre).

### 2026-08-13 — Audit de sécurité : permissions manquantes côté service (défense en profondeur)

**Contexte** : audit de sécurité demandé explicitement, portée large (auth,
autorisation, injection, secrets, config Tauri...). Constat principal :
`requirePermission` (défense en profondeur, garde contre un appel direct qui
contournerait la restriction purement visuelle de l'UI — voir son commentaire
dans [permissions.ts](packages/core/src/domain/permissions.ts)) n'était câblé
que sur une poignée de services (Remboursements, Promotions, Boutiques,
Paramètres, Sauvegardes, Maintenance) depuis l'origine du projet. **Tout le
reste — ventes, achats, stock, produits, clients, fournisseurs, dépenses,
devis, tickets de service, créances, dettes, sessions de caisse — n'avait
aucune vérification de permission côté service**, uniquement des boutons
cachés côté UI. Un commentaire du code lui-même
([ServiceOrdersService.ts:257-259](packages/core/src/services/ServiceOrdersService.ts:257))
documentait d'ailleurs le schéma de permissions *prévu* sans jamais l'avoir
câblé — signe que ce n'était pas un choix délibéré mais un oubli systémique.

**Fait** : `requirePermission`/`requireAnyPermission` ajoutés à toutes les
fonctions de service qui écrivent des données, avec la permission qui
correspond exactement à ce que l'UI vérifie déjà (pour ne rien changer au
comportement observable) :

| Service | Fonctions | Permission |
|---|---|---|
| SalesService | createSale | manage_sales |
| PurchasesService | createPurchase | manage_suppliers (comme Nav) |
| StockService | transferStock | manage_stock |
| CashSessionService | openSession, closeSession | manage_sales |
| ProductsService | createCategory/createProduct/createVariant/updateProduct/updateVariantBarcode | manage_products |
| CustomersService | createCustomer | manage_customers |
| CustomersService | updateCustomer | edit_customers |
| SuppliersService | createSupplier | manage_suppliers |
| SuppliersService | updateSupplier | edit_suppliers |
| ExpensesService | createExpense | manage_expenses |
| ExpensesService | updateExpense, deleteExpense | edit_expenses |
| QuotesService | createQuote, convertQuoteToSale | manage_quotes |
| QuotesService | updateQuoteStatus | edit_quotes |
| ServiceOrdersService | createServiceOrder, updateServiceOrderItemStatus | manage_service_orders |
| ServiceOrdersService | updateServiceOrder, updateServiceOrderItem | edit_service_orders |
| DebtsService | recordDebtPayment | manage_debts |
| CreditsService | recordCreditRepayment | manage_credits **ou** manage_service_orders |

**Deux subtilités traitées explicitement** (pour ne pas casser des usages
internes légitimes en gardant une fonction partagée) :
- **Primitives partagées non gardées** : `StockService.recordMovement`/
  `createBatch` et `CustomersService.insertCustomer` (nouvelle primitive
  interne, extraite de `createCustomer`) restent volontairement sans
  vérification — elles sont réutilisées par plusieurs flux de haut niveau
  qui ont chacun leur propre permission déjà vérifiée (une vente crée un
  client via `findOrCreateCustomerByName` sans que le caissier n'ait besoin
  de `manage_customers`). Deux nouvelles fonctions dédiées,
  `addManualStockEntry`/`recordStockLoss`, gardent spécifiquement les deux
  actions manuelles de StockPage (qui appelaient ces primitives directement,
  sans aucune garde).
- **`requireAnyPermission`** (nouveau, dans permissions.ts) : pour
  `recordCreditRepayment`, invoquée à la fois depuis Créances
  (`manage_credits`) et depuis le suivi des tickets de service
  (`manage_service_orders`, pour régler une créance née d'un ticket
  partiellement payé) — une seule des deux permissions suffit.

**Correctif additionnel** : `verifyMaintenanceCode` n'avait aucun
anti-brute-force, contrairement au mot de passe/PIN (`MAX_FAILED_ATTEMPTS`/
`LOCKOUT_MS` déjà dans AuthService). Ajouté le même mécanisme, avec deux
nouvelles colonnes sur `business_settings` (migration `id: 2`, voir le
runner de migrations mis en place à la session précédente).

**Vérifié dans le navigateur**, pas juste le typecheck : créé un compte
Admin + un compte Caissier, impersonation vers Caissier, ouverture de caisse
et vente complète (VTE-2026-000001) réussies sans erreur — confirme que les
nouvelles vérifications de permission ne cassent pas le travail quotidien
d'un rôle restreint. Nav confirmée cohérente (Caissier ne voit que
Accueil/Ventes/Devis). `pnpm run build` (rebuild forcé) et les 20 tests
unitaires passent.

**Autres constats de l'audit (pas de correctif nécessaire)** :
- Hachage des mots de passe/PIN/code de maintenance : Argon2id, paramètres
  conformes à la recommandation OWASP, sel aléatoire — voir
  [hash.ts](packages/core/src/auth/hash.ts). Aucun changement nécessaire.
- Aucune injection SQL trouvée — Drizzle ORM utilisé partout, aucune
  concaténation de chaîne SQL avec une entrée utilisateur.
- Aucun XSS trouvé — pas de `dangerouslySetInnerHTML`/`innerHTML`/`eval`
  dans `apps/web/src`. Le logo (upload libre, y compris SVG) est rendu via
  `<img src>`, pas `<object>`/inline DOM — un SVG malveillant n'y exécute
  jamais de script.
- Session non persistée (`stores/session.ts` est un store Zustand en
  mémoire, rien en `localStorage`/`sessionStorage`) — un rechargement de
  page exige une reconnexion, pas de jeton à voler.
- CSP Tauri déjà correcte ([tauri.conf.json](apps/desktop/src-tauri/tauri.conf.json)) :
  pas de `script-src 'unsafe-inline'`, scope `connect-src`/`frame-src`
  limité à `self` + Google (nécessaire pour la sauvegarde Drive).
- OAuth Google Drive : scope `drive.file` (l'app ne voit que les fichiers
  qu'elle a elle-même créés, jamais tout le Drive), jeton en mémoire
  uniquement.
- `impersonateUser` (Admin/Propriétaire peuvent se connecter comme n'importe
  qui sans mot de passe) est une fonctionnalité voulue et documentée
  (dépannage), pas une faille — les deux rôles qui y ont accès ont de toute
  façon déjà toutes les permissions.

**Pas fait / laissé de côté** :
- Permissions en lecture seule (ex. `view_accounting`, `view_reports` sur
  les fonctions `get*`) non ajoutées côté service — seules les écritures ont
  été gardées, cohérent avec le périmètre déjà établi par le code existant
  (RefundsService etc. ne gardent que les mutations).
- Pas de test automatisé sur le rejet effectif d'un appel sans permission
  (vérifié par lecture de code + le même mécanisme déjà utilisé avec succès
  ailleurs dans le projet), faute d'un harnais d'intégration — même limite
  que le reste du projet (voir pistes ci-dessous).

### 2026-08-13 — Analyse concurrentielle + veille réglementaire FNE (Côte d'Ivoire)

**Contexte** : demande explicite d'analyser le marché concurrentiel et la
logique interne de l'app pour proposer des améliorations. Recherche web
réelle effectuée (pas de mémoire figée) sur 3 familles de concurrents :
généralistes cloud (Loyverse/Square/Odoo POS), POS "Afrique offline"
génériques (digabloPos, InkeepX, CliqPOS, TselevPOS), ERP/compta SYSCOHADA
francophones (KiboERP, Nimba ERP, Madata, CassKai, DIAM POS, OdaSoft).

**Constat le plus important — obligation légale, pas juste une feature** :
la **Facture Normalisée Électronique (FNE)** est obligatoire en Côte d'Ivoire
depuis le **1er décembre 2025**, pour toute entreprise sans exception de
régime fiscal (pas seulement les assujetties à la TVA) — décret n°0337 du
9 mai 2025, DGI. Sanctions : amendes jusqu'à 10M FCFA, attestation de
régularité fiscale bloquée (donc accès aux marchés publics bloqué) sans
inscription. WariBox a un export SYSCOHADA comptable périodique mais
**aucune émission de facture certifiée FNE à la vente** — plusieurs
concurrents directs (Madata, CassKai) en ont déjà fait un argument
commercial. Non traité cette session : le porteur du projet n'a pas encore
de compte DGI/clé API FNE, donc pas de vraie spec à coder contre (voir
ci-dessous). **À reprendre dès qu'un compte DGI est disponible.**

**Recherche technique sur l'API FNE** (pour préparer une future intégration) :
pas de doc officielle exploitable à distance (PDF DGI illisible via fetch),
mais le SDK PHP tiers non-officiel [PRODESTIC/fne-sdk-php](https://github.com/PRODESTIC/fne-sdk-php)
donne la forme réelle de l'API :
- Auth par clé API, obtenue dans l'espace entreprise **après validation par
  la DGI** (pas un simple sign-up développeur) — environnements test/prod
  distincts, URL de prod communiquée par la DGI à la validation.
- Opérations : certification facture de vente, certification document
  d'achat, note d'avoir (référence la facture d'origine).
- Facture : template **B2C/B2B/B2F/B2G** (B2B exige le NCC du client),
  lignes avec taux de taxe (`TAX_TVA` 18%, `TAX_TVAB` 9%, `TAX_TVAC`/`TAX_TVAD` 0%).
- Réponse : numéro de facture normé + NCC + token QR code + **quota de
  "stickers" restants** (pas illimité, à surveiller).
- **Aucun mécanisme de file d'attente offline documenté** côté DGI (juste un
  "retry automatique en cas d'erreur réseau") — à construire entièrement côté
  WariBox si implémenté un jour : facture émise localement tout de suite
  (comme aujourd'hui), statut "en attente de certification FNE", tentative en
  tâche de fond au retour réseau.

**Autres écarts identifiés vs le marché** (moins urgents, proposés mais pas
retenus pour implémentation cette session — le porteur du projet a choisi de
ne rien faire coder cette session, juste garder l'analyse) :
- Réappro prédictif basé sur la vitesse de vente réelle (30 derniers jours)
  plutôt que le seuil fixe actuel (`getLowStockProducts` — voir la feature
  "Suggestions de réappro" de la session du 2026-08-13 précédente).
- Sync multi-appareils temps réel (CRDT/local-first) — écart architectural
  majeur, pas une simple feature : WariBox reste "un appareil = une base"
  même en multi-boutique (le multi-boutique existe en données, pas en
  synchronisation temps réel entre postes). Noté pour référence future
  uniquement, aucune action engagée.

**Pas fait / laissé de côté délibérément** :
- Intégration FNE : bloquée faute de compte DGI réel pour tester contre la
  vraie API — coder contre les specs déduites d'un SDK tiers non-officiel
  serait risqué (probable réécriture au premier vrai test). Reprendre dès
  qu'un accès DGI existe, idéalement avec le PDF officiel
  `FNE-procedureapi.pdf` fourni en texte lisible plutôt qu'en PDF binaire.
- Réappro prédictif et correctif `ACTION_LABELS` (`update_product`) :
  proposés, non retenus pour cette session (porteur du projet : "rien pour
  l'instant") — restent en piste ci-dessous.
- Sync multi-appareils : hors périmètre, gros chantier d'architecture.

### 2026-08-14 — Build Windows/Android/PWA + bug "mise à jour depuis Paramètres" ne fonctionne pas

**Contexte** : demande de builder les trois cibles (Windows, Android, PWA),
puis signalement d'un bug sur l'installation de mise à jour depuis
Paramètres.

**Build des trois cibles** — PWA (`pnpm build`), Windows (`pnpm
build:desktop`) et Android (`pnpm --filter @gestion-boutique/desktop tauri
android build`) tous fonctionnels, livrables rassemblés par `pnpm
collect:releases` dans `releases/`. Deux obstacles rencontrés et corrigés,
tous deux documentés dans la section *Environnement de dev* ci-dessus :
chemins absolus obsolètes dans le cache Rust (`target/release` + les 4
cibles Android), et absence de keystore de signature Android (un keystore de
test a été généré, voir section Environnement).

**Bug rapporté — "la mise à jour depuis les paramètres ne fonctionne pas"** :
important de comprendre d'abord ce que cette fonctionnalité *n'est pas* : il
n'existe **aucune mise à jour automatique** dans WariBox (pas de
`tauri-plugin-updater`, pas de manifeste de releases, pas de vérification
"nouvelle version disponible"). Ce que Paramètres propose
([SettingsPage.tsx:1053](apps/web/src/features/settings/SettingsPage.tsx:1053))
est un flux **manuel** : l'utilisateur choisit lui-même un `.exe`/`.msi` déjà
présent sur le disque, saisit le code de maintenance, puis l'app lance ce
fichier via `openPath` (`@tauri-apps/plugin-opener`) avant de se fermer.
C'est comme ça depuis le tout premier commit, pas une régression.

**Deux bugs distincts trouvés et corrigés** :
1. **Message d'erreur inutile** : le pattern `err instanceof Error ?
   err.message : "texte générique"`, répété à plusieurs endroits de
   `SettingsPage.tsx`, avale le vrai message quand une commande Tauri rejette
   avec une simple chaîne côté Rust (fréquent avec l'IPC Tauri) plutôt qu'un
   objet `Error` JS — exactement ce qui se produisait ici. Ajouté un helper
   `describeError()` (juste après `downloadBlob` dans SettingsPage.tsx) qui
   récupère le message réel dans ces cas aussi ; appliqué aux deux points de
   la chaîne mise à jour (`handlePickUpdateFile`, `handleInstallUpdate`).
   **Seuls ces deux points ont été corrigés** — le même pattern existe à 8
   autres endroits du fichier (sauvegarde, import, logo...), non touchés
   (hors périmètre du bug signalé, voir piste ci-dessous).
2. **Cause racine réelle, révélée par le correctif ci-dessus** : `"Not
   allowed to open path"` — Tauri v2 distingue *permission* (le droit
   d'appeler `open_path`) et *scope* (quels chemins elle peut ouvrir).
   `opener:allow-open-path` était accordée dans
   [capabilities/default.json](apps/desktop/src-tauri/capabilities/default.json)
   **sans scope** — le schéma généré confirme explicitement que cette
   permission seule active la commande "without any pre-configured scope",
   donc scope vide = aucun chemin autorisé. Corrigé en ajoutant `"allow":
   [{"path": "**"}]` à cette permission — un scope large est justifié ici
   puisque la fonctionnalité laisse délibérément l'utilisateur choisir un
   fichier n'importe où sur le disque (clé USB, Téléchargements, dossier
   WhatsApp Desktop...).

**Correctif additionnel — bloc "Installer une mise à jour" visible sur
Android** : une fois Windows confirmé fonctionnel, question posée sur l'état
des autres cibles. Réponse : la PWA a son propre vrai mécanisme de mise à
jour (service worker + [UpdateBanner.tsx](apps/web/src/components/UpdateBanner.tsx),
monté inconditionnellement dans `App.tsx`, sans rapport avec Paramètres —
rien à corriger dessus). Mais sur Android, `isTauriRuntime()` (qui ne teste
que `isTauri()`, vrai pour desktop **et** mobile) laissait le bloc "Installer
une mise à jour" s'afficher alors qu'il est entièrement pensé pour Windows
(sélecteur filtré sur `.exe`/`.msi`, `openPath` qui ne sait pas installer un
`.apk` de cette façon) — pas cassé comme le bug Windows, juste incohérent/
inutile sur ce runtime. Ajouté `isDesktopTauriRuntime()` dans
[tauriRuntime.ts](apps/web/src/features/settings/tauriRuntime.ts) (détection
`navigator.userAgent` contenant `"Android"`, faute de
`@tauri-apps/plugin-os`), utilisé uniquement pour gater ce bloc dans
`SettingsPage.tsx` — `isTauriRuntime()` reste inchangée et utilisée telle
quelle ailleurs ([openExternalUrl.ts](apps/web/src/lib/openExternalUrl.ts)),
où desktop et Android doivent au contraire être traités pareil. Voir la
convention ajoutée plus haut (*Conventions métier importantes*) pour ne pas
retomber dans ce piège sur un futur bloc desktop-only.

**Pas fait / laissé de côté** :
- Les 8 autres occurrences du pattern `instanceof Error ? ... : "texte
  générique"` dans SettingsPage.tsx (sauvegarde locale/Drive, import,
  logo...) ont le même défaut potentiel (message réel avalé en cas de rejet
  non-`Error`) mais n'ont pas été touchées — aucun bug rapporté dessus,
  hors périmètre de cette session.
- Toujours pas de vraie mise à jour automatique (vérification de version,
  téléchargement) — le flux reste manuel par design actuel, non remis en
  cause cette session.

### 2026-08-15 — Nouvelle page "Historique des ventes" (Propriétaire/Gérant/Admin)

**Contexte** : demande explicite d'un menu dédié pour Propriétaire/Gérant/
Admin listant tout l'historique des ventes, avec un bouton "Rapport" par
vente générant un PDF détaillé, filtrable par date/vendeur/boutique/mode de
paiement/client. Proposition faite avant codage (format du PDF : ticket
existant vs A4 ; filtres à ajouter) — porteur du projet a choisi le format
ticket existant et les trois filtres supplémentaires.

**Fait** :
- [SalesService.ts](packages/core/src/services/SalesService.ts) :
  `SaleFilters` étendu avec `storeId`/`customerId`/`paymentMethod` (ce
  dernier résolu via une requête sur `payments` — le mode de paiement n'est
  pas sur `sales`). Deux nouvelles fonctions : `getSalePayment` (paiement
  d'une vente précise) et `listSalePayments` (tous les paiements de vente en
  une fois, pour afficher le mode de paiement dans une liste sans requête
  par ligne).
- [SalesHistoryPage.tsx](apps/web/src/features/sales/SalesHistoryPage.tsx)
  (nouveau) : liste filtrable (date, vendeur, boutique si multi-boutique,
  mode de paiement, client via `SearchableSelect`, recherche par numéro),
  reprend le pattern déjà établi par l'onglet Ventes de Journaux (`FilterBar`
  + tableau) mais gated sur `view_reports` au lieu de `view_audit_logs` —
  Journaux lui-même n'a pas été touché (reste Admin-only, c'est voulu).
  Bouton "Rapport" par ligne : reconstruit un `ReceiptData` complet depuis la
  vente stockée (`listSaleItems` + `getSalePayment`/map de paiements déjà
  chargée + listes users/customers/variants/products déjà en mémoire) et
  réutilise **`buildReceiptPdf`** (déjà existant dans `packages/printer`,
  jusqu'ici seulement appelé juste après une vente en cours) — aucun nouveau
  gabarit PDF créé, conformément au choix du porteur du projet.
- [Nav.tsx](apps/web/src/app/Nav.tsx) : nouvel onglet `sales_history`
  ("Historique des ventes"), permission `view_reports` (déjà exactement
  Propriétaire/Gérant/Admin, rien à changer côté permissions.ts),
  `moduleKey: "sales"` (suit l'activation/désactivation du module Ventes,
  comme Devis).

**Vérifié dans le navigateur**, pas juste le typecheck : compte Admin créé,
produit + stock + vente réels (VTE-2026-000001), page Historique des ventes
confirmée avec les bonnes colonnes (numéro/date/client/vendeur/mode de
paiement/total/statut), filtre "Vendeur" et filtre "Mode de paiement"
vérifiés (ce dernier avec un cas négatif : sélectionner "Mobile Money" sur
une vente en espèces vide bien la liste, "Réinitialiser" la fait
réapparaître), génération du PDF "Rapport" interceptée et confirmée (blob
PDF valide, nom de fichier correct). Aucune erreur console à aucune étape.
`pnpm run build` et les 20 tests unitaires passent.

**Pas fait / laissé de côté** :
- Pas de test manuel du filtre "Boutique" (nécessiterait d'activer le
  multi-boutique et de créer une deuxième boutique) ni du filtre "Client"
  (nécessiterait un client enregistré) — code identique en structure aux
  filtres déjà testés (`storeId`/`customerId` sur `sales`, même mécanique
  que `userId`), risque jugé faible, mais à garder en tête si un bug y est
  signalé.
- Pas de vérification UI qu'un rôle Vendeur/Caissier ne voit pas l'onglet
  (confiance placée dans `view_reports`, déjà utilisé et vérifié par
  ailleurs pour Rapports).

### 2026-08-15 — Bug texte coupé sur les PDF ticket + rapport Tickets de service dans Rapports

**Contexte** : retour utilisateur sur un vrai ticket de service produit en
PDF (capture d'écran) — deux problèmes distincts repérés dessus.

**Bug 1 — texte coupé sur les PDF ticket** :
[receiptPdf.ts](packages/printer/src/receiptPdf.ts) utilisait une taille de
police fixe (9pt Courier) quelle que soit la largeur du ticket (58mm/32 col
ou 80mm/48 col), sans jamais faire de retour à la ligne. Or 9pt Courier fait
environ 1.9mm/caractère — largement plus que ce que suppose `columns`
(1.56mm/car. pour tenir 32 caractères dans 50mm utiles) : toute ligne pleine
(séparateurs, articles) débordait déjà de 20 à 30% de la page, et les
phrases fixes (adresse, "Merci de votre visite !", "Conservez ce ticket...")
n'étaient jamais retournées à la ligne — d'où le texte visiblement tronqué
en fin de ticket. **Corrigé** :
- `renderLines` calcule maintenant la taille de police pour que `columns`
  caractères Courier tiennent exactement dans la largeur utile du PDF
  (`usableWidthMm / columns / COURIER_MM_PER_PT`, plafonné à 9pt) — vérifié
  mathématiquement avec la vraie librairie jsPDF (`doc.getTextWidth`) : la
  ligne séparatrice de `columns` caractères mesure maintenant pile la
  largeur utile, sur les deux préréglages.
- Nouveau helper `wrapText`/`pushWrapped` : toute ligne de texte libre
  (nom/adresse/téléphone/email du commerce, nom client, phrases de pied de
  ticket, libellé d'article trop long pour `padLine`) est maintenant
  retournée à la ligne sur `columns` caractères, comme le ferait une
  imprimante ESC/POS physique — plutôt que de continuer hors-page. Appliqué
  identiquement dans `buildReceiptPdf` (reçu de vente) et
  `buildServiceOrderTicketPdf` (bon de dépôt), les deux partageant `renderLines`.
- Vérifié avec un ticket de service réel (description d'article
  volontairement longue) : PDF généré sans erreur, aucun texte visuellement
  coupé.

**Fonctionnalité — Nouvel onglet "Tickets de service" dans Rapports** :
demande explicite car aucun moyen n'existait de régénérer un rapport PDF
pour un ticket de service **déjà passé** (seul le ticket tout juste créé
pouvait être exporté, exactement le même trou que pour les ventes avant la
session du 2026-08-15 précédente). Proposition faite avant codage (onglet
Rapports vs bouton dans l'Historique existant de Tickets de service vs page
dédiée) — porteur du projet a choisi l'onglet dans Rapports, cohérent avec
Ventes/Marges/Trésorerie/Caisse déjà là.
- [ServiceOrdersService.ts](packages/core/src/services/ServiceOrdersService.ts) :
  `listServiceOrders(db, storeId?)` → `listServiceOrders(db, filters:
  ServiceOrderFilters)` (`storeId`/`from`/`to`, même pattern que
  `SaleFilters`) — **signature changée**, les 3 autres points d'appel
  existants (`ServiceOrdersPage.tsx`, `DashboardPage.tsx`, `CreditsPage.tsx`)
  mis à jour en conséquence. Nouvelle fonction `getServiceOrderPayment`
  (même rôle que `SalesService.getSalePayment`).
- [ReportsPage.tsx](apps/web/src/features/reports/ReportsPage.tsx) : nouvel
  onglet "Tickets de service", visible seulement si le module Tickets de
  service est activé (`enableServiceOrders`, même convention que l'onglet
  "TVA" gated par `taxEnabled`) — gated par `view_reports` comme le reste de
  la page (Propriétaire/Gérant/Admin). Bouton "Rapport" par ligne :
  reconstruit un `ServiceOrderTicketData` depuis le ticket stocké
  (`listServiceOrderItems` + `getServiceOrderPayment` + `businessSettings`
  déjà chargés dans `refresh()`) et réutilise **`buildServiceOrderTicketPdf`**
  (déjà existant, jusqu'ici seulement appelé juste après la création d'un
  ticket) — même principe que le bouton "Rapport" de Historique des ventes.

**Vérifié dans le navigateur**, pas juste le typecheck : module Tickets de
service activé (repéré désactivé par défaut sur ce compte de test — piège à
retenir : le module n'est pas coché par défaut à l'installation), ticket
TCK-2026-000001 créé avec une description d'article volontairement longue,
onglet "Tickets de service" confirmé dans Rapports avec les bonnes colonnes,
génération du rapport PDF interceptée et confirmée (blob valide, nom de
fichier correct). Aucune erreur console. `pnpm run build` et les 20 tests
unitaires passent.

**Pas fait / laissé de côté** :
- Pas de filtre dédié (vendeur, statut paiement) sur l'onglet Tickets de
  service — réutilise seulement les filtres date/boutique déjà globaux à la
  page Rapports, non demandé explicitement pour cette fonctionnalité.
- Le mode de paiement n'apparaît pas sur le PDF du bon de dépôt — le
  template `ServiceOrderTicketData` n'a jamais eu ce champ (contrairement à
  `ReceiptData` des ventes), pas ajouté ici (hors périmètre du bug/demande
  signalés).

### 2026-08-15 — 4 petits correctifs + réappro prédictif

**Contexte** : suite de la proposition de la session précédente (5 pistes),
porteur du projet a validé les 4 premières pour implémentation immédiate ;
la 5e (FNE) reste notée en piste ci-dessous, bloquée faute de compte DGI.

1. **Pattern `instanceof Error` généralisé** : les 8 occurrences restantes de
   `err instanceof Error ? err.message : "texte générique"` dans
   `SettingsPage.tsx` (sauvegarde locale/Drive, téléchargement, logo, import,
   code de maintenance) remplacées par `describeError()` — même correctif
   que celui déjà appliqué au flux de mise à jour le 2026-08-14, généralisé
   au reste du fichier.
2. **`update_product` ajouté à `ACTION_LABELS`** (JournalsPage.tsx) →
   "Produit modifié". Vérifié dans le navigateur : modification d'un produit
   affiche maintenant le libellé français dans Journaux → Actions (avant :
   `update_product` brut).
3. **Format de date `closedAt` aligné sur `openedAt`** dans
   [CashSessionService.ts](packages/core/src/services/CashSessionService.ts) :
   `closeSession` utilisait `new Date().toISOString()` (format `...T...Z` +
   millisecondes) alors qu'`openedAt` vient du défaut SQL `CURRENT_TIMESTAMP`
   (`YYYY-MM-DD HH:MM:SS`, UTC, sans ms) — même repli que
   `AuthService`/`MaintenanceService` pour `lockedUntil`
   (`.toISOString().replace("T", " ").slice(0, 19)`). Vérifié dans le
   navigateur : les colonnes Ouverture/Fermeture du rapport Caisse affichent
   maintenant un format identique.
4. **Réappro prédictif** : nouvelle fonction
   [StockService.getSalesVelocity](packages/core/src/services/StockService.ts)
   (vitesse de vente réelle par variante sur `days` derniers jours, lue
   depuis le grand livre `stock_movements` où `movementType='sale'`).
   `PurchasesPage.tsx` : la quantité suggérée couvre maintenant les 30
   prochains jours au rythme de vente réel des 30 derniers jours
   (`dailyVelocity × 30 − stockActuel`), avec repli sur l'ancien calcul
   (ramener au double du seuil d'alerte) si le produit n'a aucune vente sur
   la période — nouvelle colonne "Basé sur" dans le tableau pour indiquer
   quel mode s'est appliqué. Vérifié dans le navigateur avec un scénario
   réel : 6 unités vendues sur la période, stock ramené à 4 (sous le seuil
   de 5) → suggestion de 2 (6 − 4), étiquetée "Ventes réelles (30j)".

**Vérifié dans le navigateur**, pas juste le typecheck, pour les 4 points
(voir détails ci-dessus). Aucune erreur console. `pnpm run build` et les 20
tests unitaires passent.

### 2026-08-15 — Bilinguisme FR/EN : infrastructure + premier lot de pages

**Contexte** : demande explicite de rendre l'app bilingue. Périmètre
(interface + documents) et approche (infra + pages principales d'abord,
reste en sessions suivantes) validés avant codage — voir la nouvelle section
*Internationalisation (i18n)* ci-dessus pour l'architecture, ce journal ne
couvre que ce qui a été fait concrètement cette session.

**Fait** :
- Nouveau package [`@gestion-boutique/i18n`](packages/i18n) : instance
  `i18next` partagée + dictionnaires `fr.json`/`en.json`.
- `apps/web` : `react-i18next` installé, `I18nextProvider` monté à la racine
  de `App.tsx`, store `useLanguageStore` (localStorage, même convention que
  le thème), sélecteur FR/EN ajouté dans `TopBar.tsx`.
- Cinq surfaces converties aux clés de traduction : `Nav.tsx` (les 19
  entrées de menu), `TopBar.tsx` (bannière d'impersonation, boutons),
  `DashboardPage.tsx` (Accueil, toutes les cartes KPI), `SalesPage.tsx`
  (mode Caisse/Formulaire, panier, promotions, fidélité, paiement,
  `OpenCashSessionScreen.tsx`/`CloseCashSessionPanel.tsx` inclus), et
  `SalesHistoryPage.tsx` (filtres, tableau, bouton Rapport).
- [FilterBar.tsx](apps/web/src/components/FilterBar.tsx) (composant partagé
  Journaux/Stock/Dépenses/Historique des ventes) converti au passage —
  repéré pendant la vérification de Historique des ventes (labels "Du/Au/
  Recherche/Réinitialiser" codés en dur dans le composant partagé, pas
  seulement dans la page). **Effet de bord accepté** : les pages qui
  utilisent `FilterBar` mais ne sont pas encore converties (Journaux, Stock,
  Dépenses) afficheront désormais ce composant en anglais si la langue est
  EN, alors que le reste de leur page reste en français — mélange
  temporaire inévitable tant que ces pages ne sont pas converties à leur
  tour, pas un bug.

**Vérifié dans le navigateur**, pas juste le typecheck : bascule FR→EN en
direct confirmée sans rechargement sur toutes les surfaces ci-dessus,
persistance confirmée après rechargement complet de la page (`localStorage`
relu au montage), scénario complet en anglais (ouverture de caisse → vente
→ historique des ventes → génération PDF "Report") vérifié sans erreur,
retour EN→FR confirmé. Aucune erreur console. `pnpm run build` et les 20
tests unitaires passent.

**Pas fait / laissé de côté délibérément** (périmètre restant, voir
Prochaines pistes) :
- Le reste des ~18 pages de `apps/web/src/features/` (Paramètres, Produits,
  Stock, Journaux, Dépenses, etc.) reste en français en dur — converties une
  à une dans les sessions suivantes, pas en un seul passage (risque
  d'erreurs trop élevé vu le volume, décision prise avant de commencer).
- L'écran de connexion (`AuthGate`/login) n'a pas été converti — visible
  volontairement en test : après un rechargement de page en anglais, l'écran
  de connexion s'affiche quand même en français (pas un bug, juste hors du
  périmètre de ce premier lot).
- Les messages d'erreur métier levés par `packages/core` (ex. "Stock
  insuffisant...") restent en français en dur — nécessiteront de remplacer
  chaque `throw new Error("...")` par une clé de traduction résolue via
  `t()` depuis `@gestion-boutique/i18n`, page par page en même temps que
  l'UI qui les affiche. Confirmé pendant la vérification : ce message
  s'affiche bien tel quel (en français) même avec l'UI en anglais, car
  c'est le vrai message d'erreur du service qui prime sur le texte de
  repli traduit du `catch`.
- Documents (tickets ESC/POS, PDF, rapports Excel) : aucun converti — même
  mécanique (`t()` importable directement dans `packages/printer`/
  `packages/reports`), à faire quand les pages correspondantes (Ventes,
  Rapports) seront converties. Le PDF "Rapport" généré depuis Historique des
  ventes reste donc en français quelle que soit la langue de l'interface.

### 2026-08-16 — Bilinguisme FR/EN : Paramètres converti

**Contexte** : suite du rollout i18n, plus gros morceau restant —
[SettingsPage.tsx](apps/web/src/features/settings/SettingsPage.tsx) (~1100
lignes, le plus gros fichier de pages de l'app).

**Fait** :
- Toutes les sections converties : Entreprise (nom/adresse/téléphone/email/
  indicatif WhatsApp/téléphone alerte stock/TVA/logo/format ticket), Modules
  actifs, Multi-boutique, Export SYSCOHADA (le texte de la carte, pas le
  contenu de `SyscohadaAccountsSection` — voir "Pas fait"), Points de
  fidélité (ratio + paliers Bronze/Argent/Or), Sécurité (verrouillage auto),
  Sauvegardes (locale/import/Google Drive + tableau d'historique), et
  Maintenance (code + flux "Installer une mise à jour" en entier, y compris
  tous les messages d'étape et d'erreur).
- Les listes `FREQUENCY_PRESETS`/`DESTINATION_LABELS`/`RECEIPT_PRESETS`
  (const module-level à l'origine) déplacées à l'intérieur du composant pour
  rester réactives au changement de langue — même correctif que
  `PAYMENT_METHOD_LABELS` sur `SalesHistoryPage.tsx` la session précédente,
  le même piège se reproduit à chaque fois qu'un tableau d'options utilise
  `t()`.
- **Perte cosmétique mineure acceptée** : le paragraphe d'avertissement
  SmartScreen mentionnait `.exe`/`.msi` en gras (`<strong>`) au milieu du
  texte français — la version traduite (`settings.maintenance.updateWarning`)
  est un seul bloc de texte sans ce gras, pour éviter la complexité d'un
  composant `Trans` dès ce premier passage. Le sens reste intact, seule la
  mise en emphase est perdue.

**Bug trouvé et corrigé pendant la vérification navigateur** : le bouton
"Choisir un dossier" (section Sauvegarde locale) avait été oublié lors de la
conversion — repéré parce qu'il restait affiché en français au milieu d'une
page entièrement en anglais lors du test. Corrigé et revérifié.

**Vérifié dans le navigateur**, pas juste le typecheck : page Paramètres
entière parcourue en anglais (toutes les sections listées ci-dessus),
bouton "Save" cliqué avec confirmation "Saved." affichée correctement,
retour en français confirmé. Aucune erreur console. `pnpm run build` et les
20 tests unitaires passent.

**Pas fait / laissé de côté délibérément** :
- [StoresSection.tsx](apps/web/src/features/stores/StoresSection.tsx) (135
  lignes, gestion des boutiques) et
  [SyscohadaAccountsSection.tsx](apps/web/src/features/settings/SyscohadaAccountsSection.tsx)
  (275 lignes, mapping des comptes SYSCOHADA) — tous deux rendus à
  l'intérieur de Paramètres quand leur module respectif est activé, mais pas
  convertis cette session (410 lignes à eux deux, sous-fonctionnalités plus
  spécialisées que le cœur de Paramètres). **Même effet de bord que
  `FilterBar`** : si multi-boutique ou SYSCOHADA est activé et que la langue
  est EN, ces deux blocs s'afficheront en français au milieu d'une page
  Paramètres autrement en anglais — pas un bug, juste pas encore converti.
  **Convertis dans la foulée, voir entrée suivante.**

### 2026-08-16 — Bilinguisme FR/EN : StoresSection + SyscohadaAccountsSection convertis

**Contexte** : suite immédiate de l'entrée précédente — les deux blocs
explicitement laissés de côté (rendus conditionnellement dans Paramètres
selon les modules Multi-boutique/SYSCOHADA activés).

**Fait** :
- [StoresSection.tsx](apps/web/src/features/stores/StoresSection.tsx)
  entièrement converti (`storesSection.*` : en-tête, description, tableau
  boutiques, formulaire d'ajout, erreurs).
- [SyscohadaAccountsSection.tsx](apps/web/src/features/settings/SyscohadaAccountsSection.tsx)
  entièrement converti (`syscohadaSection.*`, y compris le sous-namespace
  `roles.*` pour les 11 libellés de rôle de compte — Clients, Fournisseurs,
  TVA ventes/services/achats, Banques, Caisse, Mobile Money, Achats, Ventes,
  Services). `ROLE_FIELDS` (tableau `{key, label}` utilisant `t()`) déplacé à
  l'intérieur du composant — même piège récurrent que
  `FREQUENCY_PRESETS`/`PAYMENT_METHOD_LABELS` des sessions précédentes.

**Vérifié dans le navigateur**, pas juste le typecheck : multi-boutique et
export SYSCOHADA activés temporairement depuis Paramètres pour faire
apparaître les deux blocs, page entière parcourue en anglais (boutique
"Boutique principale" avec bouton "Disable", formulaire "Add a store", les
11 libellés de rôle de compte SYSCOHADA, "Save accounts", tableau des
mappings de charge par catégorie avec les catégories existantes — données
utilisateur, restent en français, comportement attendu), retour en français
confirmé. Les deux modules désactivés à nouveau après vérification pour
laisser l'état de test comme trouvé. Aucune erreur console (hors WebSocket
HMR habituel). `pnpm run build` et les 20 tests unitaires passent.

**Pas fait / laissé de côté** : aucun — ces deux blocs étaient le seul
reliquat non converti de la page Paramètres, celle-ci est maintenant
intégralement bilingue.

### 2026-08-16 — Bilinguisme FR/EN : Journaux, Stock, Dépenses convertis

**Contexte** : suite du rollout, ciblant en priorité Journaux/Stock/Dépenses
puisque les trois utilisent déjà le composant partagé `FilterBar` (traduit
le 2026-08-15) — les convertir élimine le mélange de langue transitoire que
`FilterBar` traduit créait sur ces pages tant qu'elles restaient en français.

**Fait** :
- [JournalsPage.tsx](apps/web/src/features/journals/JournalsPage.tsx)
  entièrement converti : les 3 onglets (Ventes/Stock/Actions), leurs
  filtres, colonnes de tableau, et les listes `PAYMENT_STATUS_LABELS`/
  `MOVEMENT_TYPE_LABELS`/`LOSS_REASON_LABELS`/`ACTION_LABELS` (déplacées à
  l'intérieur du composant — même piège récurrent que les sessions
  précédentes). `ACTION_LABELS` couvre les 29 types d'action du journal
  d'audit (`journals.actionLabels.*`).
- [RefundModal.tsx](apps/web/src/features/journals/RefundModal.tsx) et
  [RefundHistoryModal.tsx](apps/web/src/features/journals/RefundHistoryModal.tsx)
  convertis dans la foulée (`journals.refundModal.*`/
  `journals.refundHistoryModal.*`/`journals.refundMethods.*`) — ouverts
  depuis l'onglet Ventes de Journaux, auraient sinon laissé une modale
  entièrement en français au milieu d'une page traduite.
- [StockPage.tsx](apps/web/src/features/stock/StockPage.tsx) entièrement
  converti (`stock.*`) : alertes stock bas/péremptions proches (texte UI —
  les messages WhatsApp générés par `handleNotifyLowStock`/
  `handleNotifyExpiring` restent volontairement en français, même
  traitement que les autres documents/communications sortantes non encore
  converties, voir *Pas fait*), tableau de stock, formulaires Entrée/
  Transfert/Retrait. `LOSS_REASONS` réutilise les clés
  `journals.lossReasons.*` déjà créées pour Journaux plutôt que de dupliquer
  les 4 libellés.
- [ExpensesPage.tsx](apps/web/src/features/expenses/ExpensesPage.tsx)
  entièrement converti (`expenses.*`) : formulaire, filtres, tableau.
  `EXPENSE_CATEGORIES` (Loyer, Eau, Électricité...) **non traduites** — ce
  sont des valeurs de données réellement stockées en base (catégorie de la
  dépense), pas du texte d'interface, même raisonnement que les catégories
  de mapping SYSCOHADA de la session précédente.

**Vérifié dans le navigateur**, pas juste le typecheck : bascule FR→EN sur
les 3 onglets de Journaux (Ventes/Stock/Actions, y compris les 29 libellés
d'action et la liste déroulante des types de mouvement), ouverture de la
modale Rembourser depuis Journaux → Ventes confirmée traduite, page Stock
parcourue en anglais (formulaires Entrée/Transfert/Retrait, motifs de
retrait), page Dépenses parcourue en anglais (formulaire + tableau + liste
déroulante méthode de paiement), retour en français confirmé sur Dépenses.
Aucune erreur console (hors WebSocket HMR habituel). `pnpm run build` et les
20 tests unitaires passent.

**Difficulté rencontrée pendant la vérification** : le pane navigateur ne
compositait pas de frames dans cette session (`screenshot` a échoué avec
"the Browser pane is not displayed"), rendant les clics par coordonnée
(`computer` avec `coordinate`) peu fiables — plusieurs tentatives de
connexion ont tapé le texte dans le mauvais champ. Contourné en utilisant
`form_input` (par `ref`, fiable) pour remplir les champs et
`javascript_tool` pour déclencher les clics de navigation/soumission
lorsque `computer` par `ref` ne suffisait pas — usage exceptionnel pour de
la vérification, pas pour modifier le code de l'app.

**Pas fait / laissé de côté délibérément** :
- Messages WhatsApp générés par `StockPage.tsx` (alertes stock bas et
  péremptions proches envoyées au gérant) — restent en français en dur,
  même statut que les autres documents/communications sortantes
  (tickets, rapports) non encore convertis.
- `RefundModal`/`RefundHistoryModal` couverts, mais aucun autre modal de
  l'app vérifié pour un french-only résiduel similaire — à surveiller page
  par page au fur et à mesure de la conversion du reste de l'app.

### 2026-08-16 — Bilinguisme FR/EN : Produits, Clients, Fournisseurs convertis

**Contexte** : suite du rollout — trois pages CRUD de taille comparable
converties dans la foulée.

**Fait** :
- [SuppliersPage.tsx](apps/web/src/features/suppliers/SuppliersPage.tsx),
  [CustomersPage.tsx](apps/web/src/features/customers/CustomersPage.tsx) et
  [ProductsPage.tsx](apps/web/src/features/products/ProductsPage.tsx)
  entièrement convertis (`suppliers.*`/`customers.*`/`products.*`) :
  formulaires de création/édition, tableaux, ajustement de points fidélité
  (Clients), impression d'étiquettes et champ de taux de TVA conditionnel
  (Produits, `products.taxRate` interpolé avec le taux par défaut).
- **Non traduit délibérément** : `TIER_LABELS` (Bronze/Argent/Or, affiché
  sur `CustomersPage.tsx`) est exporté par `packages/core` — relève du
  chantier "messages métier de `packages/core`" encore à traiter, pas de
  cette page.

**Vérifié dans le navigateur**, pas juste le typecheck : bascule FR→EN sur
les 3 pages (tableaux + formulaires de création ouverts), retour FR
confirmé sur Fournisseurs. Aucune erreur console (hors WebSocket HMR
habituel). `pnpm run build` et les 20 tests unitaires passent.

**Note technique** : dans cette session, les clics par coordonnée
(`computer` action `left_click` avec `coordinate` brut) échouaient de façon
intermittente sans pane visible ; les clics par `ref` (résolus en interne
par le nom d'élément plutôt que la coordonnée figée) se sont montrés
fiables et ont suffi pour toute la vérification de cette passe — pas
besoin de repasser par `javascript_tool` cette fois.

**Pas fait / laissé de côté** : aucun pour ces 3 pages — seul le libellé de
palier fidélité partagé (`TIER_LABELS`, côté `packages/core`) reste en
français, comme documenté ci-dessus.

### 2026-08-16 — Bilinguisme FR/EN : Achats, Créances, Dettes convertis

**Contexte** : suite du rollout — les 3 pages financières restantes liées
aux fournisseurs/clients.

**Fait** :
- Nouveau namespace partagé `common.debtCreditStatus` (Ouverte/Partielle/
  Soldée) réutilisé par [DebtsPage.tsx](apps/web/src/features/debts/DebtsPage.tsx)
  et [CreditsPage.tsx](apps/web/src/features/credits/CreditsPage.tsx) — les
  deux avaient un `STATUS_LABELS` identique dupliqué, fusionné en une seule
  clé plutôt que dupliqué une 3e fois.
- `DebtsPage.tsx`/`CreditsPage.tsx` entièrement convertis (`debts.*`/
  `credits.*`) : tableau, formulaire de paiement inline, bouton "Notifier
  sur WhatsApp" (Créances) — **le message WhatsApp généré par
  `handleNotifyOverdue` reste en français**, même statut que les autres
  communications sortantes non encore converties (voir Stock).
- [PurchasesPage.tsx](apps/web/src/features/purchases/PurchasesPage.tsx)
  entièrement converti (`purchases.*`) : panier d'achat, suggestions de
  réappro (avec interpolation `{{days}}` pour la fenêtre de 30 jours),
  formulaire fournisseur/paiement, historique des achats. `PAYMENT_METHODS`
  déplacé à l'intérieur du composant (même piège récurrent que les sessions
  précédentes).

**Vérifié dans le navigateur**, pas juste le typecheck : bascule FR→EN sur
les 3 pages, retour FR confirmé sur Dettes. Aucune erreur console (hors
WebSocket HMR habituel). `pnpm run build` et les 20 tests unitaires passent.

**Pas fait / laissé de côté** : le message WhatsApp de relance de créance
en retard (`CreditsPage.handleNotifyOverdue`) reste en français en dur,
même raisonnement que les messages WhatsApp de `StockPage.tsx` (journal
précédent) — à traiter avec le lot "documents/communications sortantes".

### 2026-08-16 — Bilinguisme FR/EN : Promotions et Utilisateurs convertis

**Contexte** : suite du rollout — les deux pages restantes de taille
raisonnable avant les 5 plus grosses (Rapports, Comptabilité, Devis,
Tickets de service).

**Fait** :
- [PromotionsPage.tsx](apps/web/src/features/promotions/PromotionsPage.tsx)
  entièrement converti (`promotions.*`) : formulaire de création (portée
  produit/facture, sélection multi-produits avec compteur interpolé
  `{{count}}`), tableau avec badges de statut (Désactivée/En cours/
  Programmée-expirée).
- [UsersPage.tsx](apps/web/src/features/users/UsersPage.tsx) entièrement
  converti (`users.*`) : formulaire de création/édition, tableau,
  impersonation. **Noms de rôle non traduits** (Admin/Propriétaire/Gérant/
  Vendeur/Caissier) — données seedées côté `packages/core`, même statut que
  `TIER_LABELS`.
- **Bug trouvé et corrigé pendant la vérification navigateur** : la colonne
  "Email" du tableau utilisateurs réutilisait par erreur la clé du label de
  formulaire (`users.email` = "Email (optionnel)"), affichant donc
  "EMAIL (OPTIONAL)" en en-tête de colonne. Nouvelle clé dédiée
  `users.emailColumn` = "Email" ajoutée, `UsersPage.tsx` corrigé pour
  l'utiliser sur la colonne du tableau (le label du formulaire garde
  `users.email`).

**Vérifié dans le navigateur**, pas juste le typecheck : compte de test
recréé (OPFS remis à zéro entre deux sessions de preview, voir limitation
connue), module Promotions activé temporairement pour faire apparaître
l'onglet, bascule FR→EN confirmée sur les deux pages (y compris le bug
ci-dessus repéré puis corrigé), retour FR confirmé. Aucune erreur console.
`pnpm run build` (rebuild après le correctif) et les 20 tests unitaires
passent.

**Pas fait / laissé de côté** : aucun pour ces 2 pages, hors les noms de
rôle déjà documentés ci-dessus.

### 2026-08-16 — Bilinguisme FR/EN : Devis converti

**Contexte** : suite du rollout — dernière page de taille raisonnable
avant les 3 plus grosses restantes (Rapports, Comptabilité, Tickets de
service).

**Fait** :
- [QuotesPage.tsx](apps/web/src/features/quotes/QuotesPage.tsx) entièrement
  converti (`quotes.*`) : panier d'articles, bloc client/validité avec
  totaux, tableau des devis enregistrés avec badges de statut (En attente/
  Accepté/Expiré/Converti), panneau de conversion en vente inline.
  `PAYMENT_METHODS` du panneau de conversion réutilise
  `t("sales.paymentMethods.*")` (mêmes 4 valeurs cash/card/mobile_money/
  credit déjà traduites pour Ventes) plutôt que de dupliquer une 3e fois —
  contrairement aux sessions précédentes qui avaient dupliqué ces libellés
  par page.
- Contenu du PDF de devis (`buildQuotePdf`, libellé "Article" par défaut
  pour une ligne sans nom de produit) volontairement non touché — relève du
  chantier "documents" (`packages/printer`), pas de cette page.

**Vérifié dans le navigateur**, pas juste le typecheck : bascule FR→EN
confirmée (panier vide, bloc client/validité, tableau devis vide), retour
FR confirmé. Aucune erreur console (hors WebSocket HMR habituel).
`pnpm run build` et les 20 tests unitaires passent.

**Pas fait / laissé de côté** : pas de vérification d'un devis réel avec
articles/statuts/conversion (aurait nécessité de recréer un produit sur le
compte de test fraîchement réinitialisé) — code structurellement identique
aux pages déjà vérifiées avec données réelles (Achats, Ventes), risque jugé
faible.

### 2026-08-16 — Bilinguisme FR/EN : Comptabilité convertie

**Contexte** : suite du rollout — avant-dernière page de taille
raisonnable, les 2 restantes (Rapports, Tickets de service) sont les plus
grosses de l'app.

**Fait** :
- [AccountingPage.tsx](apps/web/src/features/accounting/AccountingPage.tsx)
  entièrement converti (`accounting.*`) : les 3 onglets (Compte de
  résultat/Bilan/Export SYSCOHADA), l'avertissement SYSCOHADA (perte
  cosmétique mineure acceptée — le `<strong>` en début de paragraphe
  fusionné dans une seule clé de texte, même tradeoff que
  `settings.maintenance.updateWarning` en session précédente), les 4
  sous-vues SYSCOHADA (Journal des ventes/achats/trésorerie, Balance
  générale) et leurs tableaux.
- **Titres de document traduits, contrairement à la convention habituelle** :
  `SYSCOHADA_TITLES` (passé tel quel à `buildSyscohadaJournalPdf`/`Excel`
  comme titre du document exporté) a été traduit via `accounting.titles.*`
  — décision délibérée différente du traitement des autres documents
  (reçus, tickets) laissés en français : ce titre est construit dans le
  code de la page elle-même (pas un gabarit figé dans `packages/printer`/
  `packages/reports`), donc le traduire coûtait la même chose que traduire
  le reste de la page.

**Vérifié dans le navigateur**, pas juste le typecheck : module SYSCOHADA
activé temporairement, bascule FR→EN confirmée sur les 3 onglets (y compris
la sous-vue "Balance générale" du SYSCOHADA), retour FR confirmé. Aucune
erreur console (hors WebSocket HMR habituel). `pnpm run build` et les 20
tests unitaires passent.

**Pas fait / laissé de côté** : aucun pour cette page.

### 2026-08-16 — Bilinguisme FR/EN : Rapports converti

**Contexte** : suite du rollout — avant-dernière page, ne reste ensuite que
Tickets de service (la plus grosse page de l'app).

**Fait** :
- [ReportsPage.tsx](apps/web/src/features/reports/ReportsPage.tsx)
  entièrement converti (`reports.*`) : les 6 onglets (Ventes/Marges/
  Trésorerie/Caisse/Tickets de service/TVA, les 2 derniers gated par
  module comme avant), filtres date/boutique, cartes KPI, graphiques
  (labels via `t()`, y compris les libellés d'années `"An {{year}}"` du
  graphique de projection de trésorerie), tableaux et boutons d'export
  PDF/Excel de chacun. `PAYMENT_STATUS_LABELS` (utilisé sur l'onglet
  Tickets de service) réutilise `common.paymentStatus.*` déjà existant
  plutôt que dupliquer une nouvelle fois.
- **Composant partagé non traduit, repéré pendant la conversion** :
  [SimpleChart.tsx](apps/web/src/components/SimpleChart.tsx) (utilisé par
  tous les graphiques de Rapports via `BarChart`/`LineChart`) a son propre
  texte "Aucune donnée pour cette période." codé en dur, non touché cette
  session — même situation que `FilterBar` avant sa conversion (voir
  journal 2026-08-15), mais Rapports est pour l'instant le seul
  consommateur du composant donc l'effet de bord reste local à cette page.

**Vérifié dans le navigateur**, pas juste le typecheck : bascule FR→EN
confirmée sur les 4 onglets accessibles sans module supplémentaire (Ventes/
Marges/Trésorerie/Caisse, y compris la table de projection de trésorerie
avec ses libellés d'année interpolés), retour FR confirmé. Aucune erreur
console (hors WebSocket HMR habituel). `pnpm run build` et les 20 tests
unitaires passent.

**Pas fait / laissé de côté** : les onglets TVA et Tickets de service
(gated par les modules `taxEnabled`/`enableServiceOrders`) n'ont pas pu être
vérifiés en direct dans le navigateur cette session — l'activation de ces
deux modules depuis Paramètres pendant la vérification ne persistait pas.
**Correctif** : fausse alerte, cause identifiée et corrigée dans la session
suivante — voir piste 6 ci-dessous (c'était un piège du script de
vérification, pas un bug de l'app).

### 2026-08-16 — Bilinguisme FR/EN : Tickets de service converti (dernière page)

**Contexte** : dernière page de l'app à convertir — `ServiceOrdersPage.tsx`
(~1000 lignes, la plus grosse page), ce qui clôt le rollout "pages" du
bilinguisme FR/EN.

**Fait** :
- [ServiceOrdersPage.tsx](apps/web/src/features/serviceOrders/ServiceOrdersPage.tsx)
  entièrement converti (`serviceOrders.*`) : les 3 vues (Nouveau ticket/
  Suivi/Historique), le panier d'articles en saisie libre, le bloc client/
  paiement, le suivi de statut par article avec notification WhatsApp
  (message généré non traduit, même statut que les autres communications
  sortantes), le remboursement de solde à crédit, et la vue Historique
  (correction d'un ticket déjà créé). Trois `Record` de libellés de statut
  distincts (`itemStatus`, `aggregateStatus`, `paymentStatus`) — non
  fusionnés malgré des valeurs qui se recoupent partiellement, car indexés
  par des unions de types différentes (`ServiceOrderItemStatus` vs
  `ServiceOrderAggregateStatus`) et `paymentStatus` a un accord grammatical
  différent de `common.paymentStatus` ("Payé"/"Partiel", masculin car
  accordé avec "ticket", contre "Payée"/"Partielle" dans `common.*`,
  accordé avec "vente") — vérifié explicitement dans le navigateur (voir
  ci-dessous) pour confirmer que la réutilisation aurait été fausse.
  `PAYMENT_METHODS` réutilise `sales.paymentMethods.*` (mêmes 4 valeurs).
- **Bug de clé repéré et corrigé pendant l'écriture** : le champ client
  "Client" de la vue Historique réutilisait par erreur
  `t("quotes.noCustomerOption")` ("— Aucun / nouveau —", pensé pour Devis)
  au lieu du texte correct pour ce contexte d'édition ("— Aucun —", sans
  option "nouveau" puisqu'on modifie un ticket existant) — nouvelle clé
  dédiée `serviceOrders.noCustomerEditOption` ajoutée avant même la
  vérification navigateur (repéré en relisant le diff).

**Vérifié dans le navigateur**, pas juste le typecheck, avec des données
réelles cette fois (pas seulement des vues vides) : module Tickets de
service activé (voir piste 6 pour le vrai correctif de méthode de
vérification qui a débloqué ça), ticket TCK-2026-000001 créé avec un
article réel, bascule FR→EN confirmée sur les 3 vues y compris le message
de confirmation post-création, le suivi de statut par article ("Received/
In progress/Ready/Picked up"), et le panneau de correction de la vue
Historique avec ses données réelles. Retour FR confirmé, y compris l'accord
grammatical correct "Payé" (masculin). Aucune erreur console (hors
WebSocket HMR habituel). `pnpm run build` et les 20 tests unitaires
passent.

**Pas fait / laissé de côté** : le message WhatsApp de notification "ticket
prêt" (`handleStatusChange`-adjacent, dans la vue Suivi) reste en français
en dur, même statut que les autres communications sortantes non converties
(Stock, Créances) — à traiter avec le lot "documents/communications
sortantes".

**Avec cette page, toutes les pages de l'app sont désormais bilingues FR/EN.**
Reste : les messages d'erreur métier de `packages/core`, les documents
(tickets/rapports), l'écran de connexion, et le composant `SimpleChart` —
voir Prochaines pistes.

### 2026-08-16 — Bilinguisme FR/EN : écran de connexion (AuthGate) converti

**Contexte** : dernier morceau du périmètre "Interface" du chantier
bilinguisme — l'écran de connexion, explicitement laissé de côté depuis le
tout premier lot (2026-08-15) car non atteignable depuis le sélecteur de
langue du `TopBar` (qui ne s'affiche qu'une fois connecté). Repris
maintenant que toutes les pages post-connexion sont converties.

**Fait** — les 6 écrans de
[apps/web/src/features/auth/](apps/web/src/features/auth/) convertis
(`auth.*`) :
- `LoginScreen.tsx` (`auth.login.*`).
- `SetupAdminScreen.tsx` (`auth.setupAdmin.*`) — écran de création du tout
  premier compte administrateur.
- `ModuleSetupScreen.tsx` (`auth.moduleSetup.*`) — écran affiché une seule
  fois juste après. Les 6 libellés de module réutilisent
  `settings.modules.*` déjà traduits (même liste que Paramètres → Modules
  actifs) plutôt que d'être dupliqués — au passage, le libellé Tickets de
  service légèrement raccourci de cet écran ("...pressing, cordonnerie...")
  s'aligne maintenant sur la version complète de Paramètres ("...pressing,
  cordonnerie, couture, réparation..."), un léger changement de texte
  assumé pour éviter la duplication.
- `PinLockScreen.tsx` (`auth.pinLock.*`) — titre et bouton de déconnexion ;
  le clavier numérique lui-même (chiffres, ⌫) n'a pas de texte à traduire.
- `ChangePasswordModal.tsx` (`auth.changePassword.*`).
- `AuthGate.tsx` lui-même : les deux écrans "Chargement..." intermédiaires
  (`auth.loading`).

**Vérifié dans le navigateur**, pas juste le typecheck : connexion → bascule
FR→EN via TopBar → déconnexion → écran de connexion confirmé en anglais
("Login/Username/Password/Sign in", résout directement la limitation notée
au 2026-08-15 où l'écran restait en français après un rechargement malgré
la langue EN active) → reconnexion → verrouillage de session → écran PIN
confirmé en anglais ("Session locked"/"Log out") → code PIN volontairement
faux saisi pour vérifier qu'une erreur venant de `packages/core`
("Code PIN incorrect") s'affiche bien encore en français au milieu d'un
écran en anglais — comportement attendu et documenté (messages d'erreur
métier non encore convertis, voir Prochaines pistes) plutôt qu'un bug de
cette conversion. Modale "Change my password" ouverte et confirmée
traduite. Retour FR confirmé. Aucune erreur console (hors WebSocket HMR
habituel). `pnpm run build` et les 20 tests unitaires passent.

**Pas fait / laissé de côté** : aucun pour ces 6 écrans.

**Avec cet écran, le périmètre "Interface" du chantier bilinguisme est
intégralement couvert** (toutes les pages + tout l'écran de connexion).
Reste le périmètre "documents" (tickets ESC/POS/PDF, rapports Excel/PDF) et
les messages d'erreur métier de `packages/core` pour compléter le périmètre
initial ("Interface + documents") validé au lancement du chantier — voir
Prochaines pistes.

### 2026-08-17 — Bilinguisme FR/EN : messages d'erreur métier de `packages/core`

**Contexte** : premier morceau du périmètre "documents"/logique métier du
chantier bilinguisme (le périmètre "Interface" étant intégralement couvert
depuis la session précédente) — les messages levés par `throw new
Error("...")` dans `packages/core` restaient en français en dur quelle que
soit la langue de l'UI, comme observé et documenté pendant la vérification
de l'écran PIN le 2026-08-16 ("Code PIN incorrect" affiché en français au
milieu d'un `PinLockScreen` en anglais).

**Fait** :
- `packages/core` n'avait jusqu'ici jamais consommé `@gestion-boutique/i18n`
  (seulement documenté/prévu) — ajouté à ses `dependencies`
  (`"@gestion-boutique/i18n": "workspace:*"`) puis `pnpm install` pour créer
  le lien du workspace. Chaque fichier concerné importe directement
  `import { t } from "@gestion-boutique/i18n";` et l'appelle au point
  d'usage (`throw new Error(t("coreErrors...."))`), sans faire transiter de
  langue ni de fonction `t` à travers les signatures de service — même
  principe déjà documenté dans la section *Internationalisation* ci-dessus,
  exercé ici pour la première fois côté non-React.
- **62 messages convertis** au namespace `coreErrors.<service>.*` (+
  `coreErrors.common.*` pour 3 messages réutilisés tels quels par plusieurs
  services : `tooManyAttempts`, `amountExceedsBalance`,
  `insufficientLoyaltyPoints`), répartis sur 14 fichiers :
  `auth/AuthService.ts`, `domain/permissions.ts` (message par défaut de
  `PermissionError`, sûr car un paramètre par défaut s'évalue à l'appel, pas
  au chargement du module), et les services `Backup`, `Credits`, `Debts`,
  `Loyalty`, `Maintenance`, `Products`, `Promotions`, `Purchases`, `Quotes`,
  `Refunds`, `Sales`, `ServiceOrders`, `Stores`.
- **`TIER_LABELS`** (`Record<LoyaltyTier, string>` statique exporté par
  `LoyaltyService.ts`) remplacé par une fonction `getTierLabel(tier)` qui
  appelle `t()` à chaque invocation — un objet figé au chargement du module
  ne suivrait jamais un changement de langue en cours de session (même piège
  que les listes d'options traduites côté UI — `FREQUENCY_PRESETS`,
  `PAYMENT_METHODS`, etc. — déplacées à l'intérieur du composant à chaque
  fois qu'il s'est reproduit cette session). `CustomersPage.tsx` mis à jour
  pour appeler `getTierLabel(tier)` au lieu d'indexer l'ancien objet.
- **Volontairement pas touché : `DEFAULT_ROLES`** (`permissions.ts`, noms de
  rôle seedés Admin/Propriétaire/Gérant/Vendeur/Caissier) — ces noms sont
  persistés dans la table `roles` par `RolesService.ensureDefaultRoles()` et
  servent à des comparaisons d'égalité ailleurs (`roles.find(r => r.name ===
  ...)` dans `UsersPage.tsx`) : les traduire changerait la donnée stockée
  elle-même, pas juste son affichage, et casserait ces comparaisons.
  Confirmé en anglais dans le navigateur : la liste déroulante de rôle du
  formulaire "New user" affiche bien encore "Admin, Propriétaire, Gérant,
  Vendeur, Caissier" (français) même avec l'UI en anglais — attendu, pas un
  bug de cette session. Nécessitera une vraie stratégie d'affichage (mapping
  nom-stocké → clé de traduction), différente du simple remplacement par
  `t()` utilisé partout ailleurs cette session — laissé pour une session
  dédiée.
- Confirmé par `Grep` (`throw new Error\("[À-ÿ]` sur `packages/core/src/**/*.ts`)
  qu'aucun message français en dur ne subsiste.

**Vérifié dans le navigateur**, pas juste le typecheck : bascule EN, page
Utilisateurs → tentative de création d'un compte avec le pseudo `admin`
(déjà pris) → message "This username is already in use." confirmé en
anglais (`coreErrors.auth.usernameTaken`) ; page Clients → création d'un
client de test → colonne Palier affiche "Bronze" via `getTierLabel` (mot
identique en FR/EN, mais confirme que la fonction s'exécute et résout bien
la clé `loyaltyTiers.bronze`) ; retour FR confirmé. Aucune erreur console
(hors WebSocket HMR habituel). `pnpm run build` et les 20 tests unitaires
passent (aucun test n'asserte sur le texte des messages d'erreur — confirmé
par `Grep` sur `toThrow|\.message` dans `packages/core/src/**/*.test.ts`
avant la conversion, zéro résultat).

**Pas fait / laissé de côté** :
- `DEFAULT_ROLES` (voir ci-dessus) — nécessite une stratégie dédiée.
- Pas re-testé spécifiquement le PIN incorrect (`AuthService` ne lève pas
  d'erreur pour un PIN invalide — à vérifier lequel des messages
  `coreErrors.auth.*` correspondait réellement au "Code PIN incorrect" vu au
  2026-08-16 ; les scénarios testés cette session (pseudo déjà pris, palier
  fidélité) suffisent à valider le mécanisme `t()` dans `packages/core`,
  mais un balayage exhaustif des 62 messages un par un n'a pas été fait).
- `SimpleChart.tsx`, messages WhatsApp, documents `packages/printer`/
  `packages/reports` : toujours pas convertis, voir Prochaines pistes.

### 2026-08-17 — Bilinguisme FR/EN : `SimpleChart` et messages WhatsApp convertis

**Contexte** : suite immédiate de la session précédente — les deux derniers
morceaux du périmètre "documents"/logique-métier-côté-client avant le plus
gros chantier restant (`packages/printer`/`packages/reports`) : le composant
partagé `SimpleChart` (repéré non traduit pendant la conversion de Rapports,
2026-08-16) et les 5 messages WhatsApp générés côté client (Stock, Créances,
Ventes, Tickets de service).

**Fait** :
- [SimpleChart.tsx](apps/web/src/components/SimpleChart.tsx) (`BarChart`/
  `LineChart`) : le texte "Aucune donnée pour cette période." affiché quand
  `data.length === 0` remplacé par `t("common.noChartData")` via
  `useTranslation()` — nouvelle clé dans le namespace `common` déjà existant
  (partagé avec `paymentStatus`/`filterBar`/`debtCreditStatus`) plutôt qu'un
  nouveau namespace pour une seule clé.
- Nouveau namespace `whatsapp.*` dans les dictionnaires, couvrant les 5
  messages :
  - [lib/whatsapp.ts](apps/web/src/lib/whatsapp.ts) : `buildReceiptWhatsAppMessage`
    (reçu de vente) est une fonction pure, pas un composant — appelle `t()`
    importé directement depuis `@gestion-boutique/i18n` (même principe que
    `packages/core`, voir journal 2026-08-17 précédent), plutôt que de faire
    remonter `t` en paramètre depuis `SalesPage.tsx`. `WHATSAPP_PAYMENT_LABELS`
    (dupliquait `sales.paymentMethods.*`) supprimé, remplacé par
    `t(\`sales.paymentMethods.${method}\`, { defaultValue: method })` —
    réutilise la clé déjà traduite plutôt que d'en dupliquer une 4e fois.
  - `StockPage.handleNotifyLowStock`/`handleNotifyExpiring`, `CreditsPage.handleNotifyOverdue`,
    et le message d'avis "ticket prêt" inline de `ServiceOrdersPage.tsx` :
    tous les 4 sont dans des composants qui avaient déjà `t` via
    `useTranslation()` — conversion directe, aucun nouvel import.
  - Le mot de repli "nous" (ex. "chez nous" quand `businessSettings.businessName`
    est vide) devient sa propre clé `whatsapp.defaultBusinessName` plutôt
    qu'un fragment figé dans le template, car "chez {{business}}"/
    "at {{business}}" diffère par sa préposition entre les deux langues — le
    template entier (pas juste le mot de repli) est donc traduit par langue.

**Vérifié dans le navigateur**, pas juste le typecheck : compte de test
recréé (OPFS remis à zéro entre deux sessions de preview, voir limitation
connue), bascule EN, produit de test créé avec un seuil d'alerte stock bas
(5) et 0 en stock pour faire apparaître le bouton "Notify via WhatsApp" sur
Stock — lien `wa.me` intercepté (`window.open` remplacé), texte confirmé :
*"Low stock alert — 1 product(s) to restock at WariBox Test Shop:\n-
Test Widget: 0/5"*. Onglet Rapports → Ventes vérifié en anglais : "No data
for this period." (`common.noChartData`) s'affiche bien sous "Revenue by
day" (aucune vente sur la période, donc graphique vide). Retour FR confirmé
sur le même bouton Stock ("Notifier sur WhatsApp") : texte reproduit à
l'identique du message d'origine (*"Alerte stock bas — 1 produit(s) à
réapprovisionner chez WariBox Test Shop :\n- Test Widget : 0/5"*), confirmant
qu'aucune régression n'a été introduite côté français. Aucune erreur
console. `pnpm run build` et les 20 tests unitaires passent.

**Pas fait / laissé de côté** :
- Pas de vérification directe des messages Créances (`handleNotifyOverdue`)
  et Tickets de service (avis "prêt à récupérer") avec des données réelles
  (aurait nécessité de créer un client avec téléphone + une créance en
  retard, ou un ticket de service au statut "Prêt") — code structurellement
  identique au message Stock déjà vérifié bout en bout (même fonction
  `buildWhatsAppLink`, mêmes clés `t()` interpolées), risque jugé faible.
  Idem pour le reçu de vente WhatsApp (`buildReceiptWhatsAppMessage`) — sa
  conversion en `t()` a été vérifiée par le build/typecheck mais pas
  déclenchée dans le navigateur cette session.
- Reste, pour clore le périmètre "documents" du chantier bilinguisme :
  `DEFAULT_ROLES` (stratégie d'affichage dédiée nécessaire) et le contenu
  des documents `packages/printer`/`packages/reports` (le plus gros
  morceau restant).

### 2026-08-17 — Bilinguisme FR/EN : documents `packages/printer`/`packages/reports` convertis (dernier morceau du chantier)

**Contexte** : dernier morceau du périmètre initial "Interface + documents"
du chantier bilinguisme — le contenu des documents générés par
`packages/printer` (tickets ESC/POS + PDF, devis) et `packages/reports`
(rapports PDF/Excel), jusqu'ici toujours en français en dur quelle que soit
la langue de l'UI (confirmé pendant la vérification de Historique des ventes
au 2026-08-15 : le PDF "Rapport" restait en français avec l'UI en anglais).

**Fait** :
- `@gestion-boutique/i18n` ajouté aux `dependencies` de `packages/printer`
  et `packages/reports` (aucun des deux ne l'utilisait avant), `pnpm install`
  pour créer les liens de workspace — même mécanique que `packages/core`
  (2026-08-17 précédent), `t()` importé et appelé directement au point
  d'usage, sans faire transiter de langue/fonction à travers les signatures.
- Nouveau namespace `documents.*` dans les dictionnaires :
  - `documents.common.*` : les tokens réellement partagés entre reçu/bon de
    dépôt/devis (téléphone, client, sous-total, remise, TVA incluse, total,
    "Ticket {{number}}").
  - `documents.receipt.*` (caissier, ligne de paiement, remerciement),
    `documents.serviceTicket.*` (titre "BON DE DEPOT", téléphone client,
    date de retrait prévue, payé, solde dû, phrase de conservation du
    ticket), `documents.quote.*` (titre, date, validité, 4 en-têtes de
    colonnes).
  - `documents.reports.*`, un sous-objet par rapport (`sales`, `margins`,
    `cashFlow`, `incomeStatement`, `tax`, `balanceSheet`, `syscohadaJournal`,
    `syscohadaBalance`, `cashSessions`) — chacun avec son titre, son
    sous-titre (chaîne unique interpolée avec des paramètres nommés, même
    principe que les messages WhatsApp composés de la session précédente,
    plutôt que concaténer des fragments qui casseraient l'ordre des mots
    d'une langue à l'autre), ses en-têtes de colonnes PDF, et un sous-objet
    `excel.*` pour les noms d'onglet et les clés d'objet JS qui deviennent
    littéralement les en-têtes de colonnes Excel (`{ [t("...")]: valeur }`).
  - [receipt.ts](packages/printer/src/receipt.ts)/[receiptPdf.ts](packages/printer/src/receiptPdf.ts) :
    `PAYMENT_LABELS` (dupliquait `sales.paymentMethods.*` une 5e fois, après
    la duplication déjà supprimée de `whatsapp.ts` la session précédente)
    supprimé, remplacé par `t(\`sales.paymentMethods.${method}\`, {
    defaultValue: method })`.
  - [pdf.ts](packages/reports/src/pdf.ts)/[excel.ts](packages/reports/src/excel.ts) :
    `buildSyscohadaJournalPdf`/`Excel` gardent `data.title` tel quel (déjà
    traduit côté appelant via `accounting.titles.*`, voir session
    2026-08-16) — seul le sous-titre et les en-têtes de colonnes sont
    convertis ici, pas le titre.
  - [labelsPdf.ts](packages/printer/src/labelsPdf.ts) : vérifié, aucun texte
    d'interface en dur (juste nom/prix/code-barres du produit, données) —
    rien à convertir.
- Confirmé par `Grep` (recherche de chaînes contenant des caractères
  accentués dans les deux packages) qu'aucun texte français en dur ne
  subsiste dans `packages/printer/src`/`packages/reports/src`.

**Vérifié dans le navigateur**, pas juste le typecheck — et pas seulement le
texte visible de l'UI cette fois, mais le **contenu réel des PDF générés** :
en interceptant `URL.createObjectURL` (utilisé par le helper `downloadBlob`
partagé de chaque page d'export) pour capturer le `Blob` avant son
téléchargement, puis en décodant ses octets bruts en `latin1` — jsPDF
n'active pas la compression de flux par défaut ici (aucun appel ne passe
`{ compress: true }`), donc le texte apparaît en clair dans le PDF et est
directement cherchable par sous-chaîne, sans bibliothèque d'extraction PDF :
- Rapport Ventes (Rapports → Ventes → Export PDF) en anglais : présence
  confirmée de "Sales report" (titre), et du sous-titre interpolé complet
  *"From 2026-07-18 to 2026-08-17 — Total revenue: 0 — Sales: 0 — Average
  basket: 0"* (aucune valeur manquante/`undefined`), plus les 3 en-têtes de
  colonnes.
- Reçu de vente réel (vente test VTE-2026-000001, 1 unité à 1000) en
  anglais via "Save as PDF" : *"Receipt VTE-2026-000001"*, *"Cashier: Admin
  Test"*, *"Payment (Cash): 1000"* (parenthèses échappées `\(`/`\)` par
  jsPDF, correctement décodées), *"Thank you for your visit"* tous présents.
  **Même reçu régénéré en français** après retour FR : *"Ticket
  VTE-2026-000001"*, *"Caissier : Admin Test"*, *"Paiement (Espèces)"*,
  *"Merci de votre visite"* — texte français identique à l'original,
  confirmant l'absence de régression.
- Export Excel (Rapports → Ventes → Export Excel) : blob `.xlsx` valide
  généré sans erreur (type MIME et taille cohérents) — contenu des colonnes
  non extrait (pas de bibliothèque de lecture xlsx disponible côté
  navigateur pour cette vérification), mais mécanisme `t()` déjà validé à
  l'identique par les PDF ci-dessus (mêmes clés, même `t()`).

Aucune erreur console à aucune étape (hors WebSocket HMR habituel).
`pnpm run build` (build complet du monorepo, ~4 min) et les 20 tests
unitaires passent.

**Pas fait / laissé de côté** :
- Contenu réel non extrait pour les fichiers `.xlsx` (voir ci-dessus) ni
  pour les tickets ESC/POS bruts (`buildReceipt`/`buildServiceOrderTicket`,
  format binaire imprimante — jamais généré ni vérifié dans le navigateur
  faute d'imprimante physique connectée à cette machine ; code
  structurellement identique aux versions PDF déjà vérifiées, mêmes clés
  `t()`, risque jugé faible).
- Pas de vérification du devis PDF (`quotePdf.ts`) ni du bon de dépôt de
  ticket de service (`buildServiceOrderTicketPdf`) avec des données réelles
  cette session — même raisonnement de risque faible (code structurellement
  identique au reçu de vente déjà vérifié bout en bout).
- `DEFAULT_ROLES` (`permissions.ts`) reste le seul point non converti de
  tout le chantier bilinguisme — nécessite une stratégie d'affichage dédiée
  (mapping nom-stocké → clé de traduction), pas un simple remplacement par
  `t()`, voir journal 2026-08-17 précédent.

**Avec cette conversion, le périmètre initial "Interface + documents" du
chantier bilinguisme FR/EN, lancé le 2026-08-15, est intégralement
couvert.** Seul `DEFAULT_ROLES` reste non traduit (affichage uniquement,
sans impact sur les données stockées elles-mêmes).

### 2026-08-17 — Bilinguisme FR/EN : `DEFAULT_ROLES` (dernier point du chantier, désormais clos)

**Contexte** : dernier point resté explicitement en suspens depuis
l'audit du chantier bilinguisme (journal 2026-08-17 précédent, "messages
d'erreur métier de `packages/core`") — les 5 noms de rôle seedés
(Admin/Propriétaire/Gérant/Vendeur/Caissier) sont **persistés en base**
(table `roles`, écrits par `RolesService.ensureDefaultRoles`) et servent à
des comparaisons d'égalité (`UsersPage.tsx` : `roles.find(r => r.name ===
target.roleName)`) — donc, contrairement à tout le reste du chantier, un
simple remplacement du texte source par `t()` aurait changé la donnée
stockée elle-même et cassé ces comparaisons.

**Fait** — stratégie d'affichage dédiée plutôt qu'un remplacement de texte :
- [permissions.ts](packages/core/src/domain/permissions.ts) : nouvelle
  fonction `getRoleDisplayName(storedName: string): string` — construit une
  table de correspondance inverse (`ROLE_NAME_TO_KEY`, nom stocké → clé
  `DefaultRoleKey`, dérivée de `DEFAULT_ROLES` lui-même pour ne jamais
  désynchroniser les deux) puis résout `t(\`roles.${key}\`)`. **Le nom
  stocké en base n'est jamais modifié** — seul l'affichage passe par cette
  fonction, appelée à chaque rendu (même principe que `getTierLabel`, voir
  journal 2026-08-17 précédent : une table figée au chargement du module ne
  suivrait pas un changement de langue en cours de session, mais ici c'est
  la *fonction de résolution* elle-même qui est appelée à chaque rendu, pas
  une valeur mise en cache). Un nom non reconnu (rôle personnalisé
  hypothétique, aucune UI ne permet aujourd'hui d'en créer un) est retourné
  tel quel — c'est une donnée saisie par l'utilisateur, pas du texte
  d'interface, donc pas traduisible.
- Nouveau namespace `roles.*` dans les dictionnaires : `admin`, `proprietaire`,
  `gerant`, `vendeur`, `caissier`. Traductions anglaises choisies pour rester
  des intitulés de poste naturels plutôt que des calques littéraux :
  Propriétaire→Owner, Gérant→Manager, Vendeur→Salesperson, Caissier→Cashier
  (Admin reste Admin dans les deux langues).
- 3 points d'affichage convertis, les seuls trouvés par `Grep` sur
  `roleName`/`role.name` dans `apps/web/src` :
  [TopBar.tsx](apps/web/src/features/auth/TopBar.tsx) (badge de rôle à côté
  du nom de l'utilisateur connecté, visible sur toutes les pages),
  [UsersPage.tsx](apps/web/src/features/users/UsersPage.tsx) (colonne Rôle
  du tableau, et le texte des `<option>` de la liste déroulante de rôle du
  formulaire de création/édition). **Le seul autre point qui lit
  `roleName`** — la résolution du rôle sélectionné en édition
  (`roles.find((r) => r.name === target.roleName)`, ligne 103 de
  `UsersPage.tsx`) — **volontairement pas touché**, comparaison d'égalité
  sur la valeur réelle stockée.

**Vérifié dans le navigateur**, pas juste le typecheck : bascule EN, page
Utilisateurs → formulaire "+ New user" → liste déroulante de rôle confirmée
*"Admin, Owner, Manager, Salesperson, Cashier"* (au lieu des noms français
bruts affichés avant ce correctif) ; retour FR confirmé → même liste
déroulante revérifiée *"Admin, Propriétaire, Gérant, Vendeur, Caissier"*,
identique au texte d'origine (pas de régression). Aucune erreur console
(hors WebSocket HMR habituel). `pnpm run build` et les 20 tests unitaires
passent.

**Pas fait / laissé de côté** : aucun — c'était le tout dernier point
identifié du chantier bilinguisme.

**Avec ce correctif, le chantier bilinguisme FR/EN démarré le 2026-08-15
est intégralement terminé** sur son périmètre initial
("Interface + documents") : plus aucun texte français en dur ne subsiste
dans l'interface, les messages d'erreur métier, les messages WhatsApp, les
documents imprimés/exportés, ni l'affichage des rôles.

### 2026-08-17 — Bilinguisme FR/EN : re-vérification complète, 6 trous supplémentaires trouvés et corrigés

**Contexte** : demande explicite de re-vérifier que tout le chantier
bilinguisme est solide et que rien n'est cassé, plutôt que de faire
confiance aux déclarations "terminé" des sessions précédentes. Plutôt qu'un
simple re-test des scénarios déjà vérifiés, écrit un script Node ponctuel
(scratchpad, pas commité) qui : (1) valide le JSON des deux dictionnaires,
(2) compare l'ensemble des clés FR/EN pour détecter toute clé manquante
d'un côté, (3) extrait tous les appels `t("...")` littéraux du code et
vérifie que chaque clé existe bien dans `fr.json`, (4) balaie tout le code
(`apps/web/src`, tous les `packages/*/src`) à la recherche de texte
contenant des caractères accentués français en dehors des commentaires.

**Bug méthodologique découvert en cours de route** : le tout premier balayage
(motif regex `[À-ÿ]{3,}`, utilisé début de session pour vérifier
`packages/printer`) ne trouvait "aucune correspondance" sur des fichiers qui
contenaient pourtant des chaînes accentuées bien réelles — confirmé en
re-testant le même motif sur le même fichier après coup : toujours aucune
correspondance, alors qu'une recherche littérale sur le texte exact trouvait
les lignes sans problème. Cause non élucidée précisément (probablement une
particularité du moteur regex de l'outil de recherche sur les classes de
caractères Unicode combinées à un quantificateur `{3,}}`), mais **le
résultat "aucune correspondance" de ce motif s'est révélé non fiable** —
d'où le script Node de cette session, qui fait une recherche caractère-par-
caractère explicite plutôt que de compter sur un seul motif regex.

**7 trous réels trouvés et corrigés** (tous vérifiés dans le navigateur,
pas seulement le typecheck) :

1. **`packages/printer/src/PrinterService.ts` + `transport.ts`** — 5 messages
   d'erreur matériel imprimante (Bluetooth/USB) jamais convertis
   (`printerErrors.*`).
2. **`apps/web/src/features/printer/usePrinter.ts` +
   `PrinterPanel.tsx`** — **composant entier jamais traduit** (titre, statut,
   boutons Connecter/Déconnecter/Ouvrir le tiroir, messages d'indisponibilité
   Bluetooth/USB). Repéré parce qu'il est caché derrière le bouton
   "Imprimante"/"Printer" de la page Ventes — jamais ouvert pendant les
   vérifications précédentes malgré des dizaines de passages sur cette page
   (namespace `printer.*`).
3. **`apps/web/src/app/DatabaseProvider.tsx`** — écran d'erreur/chargement de
   la base locale (`database.*`) — traduit sauf le `console.error` et
   l'erreur de mésusage de `useDatabase()` hors provider, qui restent
   volontairement en français (jamais vus par un utilisateur, uniquement des
   diagnostics développeur/erreurs de programmation, même traitement que
   `logo.ts` ci-dessous).
4. **`apps/web/src/components/SearchableSelect.tsx`** — "Aucun résultat"
   (`common.noResults`), composant partagé utilisé par la quasi-totalité des
   sélecteurs produit/client/fournisseur de l'app.
5. **`apps/web/src/components/UpdateBanner.tsx`** — bannière de mise à jour
   PWA, jamais traduite malgré le composant lui-même bien identifié dans le
   journal du 2026-08-14 comme "a son propre vrai mécanisme de mise à jour,
   sans rapport avec Paramètres" — cette remarque portait sur le mécanisme,
   pas sur son texte, qui était resté non converti (`updateBanner.*`).
6. **`apps/web/src/features/sales/BarcodeCameraScanner.tsx`** — permission
   caméra refusée, échec d'accès caméra, instructions, bouton Fermer
   (`sales.scanner.*`).
7. **`apps/web/src/features/settings/backupRunner.ts`** — 2 erreurs de
   sauvegarde locale ("Aucun dossier choisi", "Permission refusée",
   `settings.backups.errors.*`).
8. **`apps/web/src/features/auth/useAuth.ts`** — **la cause racine réelle du
   "Code PIN incorrect" observé en français depuis le 2026-08-16**, alors que
   la session du 2026-08-17 précédente avait converti les 62 messages
   d'erreur de `packages/core` en pensant (à tort) que le message venait de
   là. En réalité `useAuth.ts` (`apps/web`, pas `packages/core`) lève
   lui-même 3 messages en dur ("Identifiants incorrects", "Aucune session
   active", "Code PIN incorrect") — jamais repérés par le balayage du
   2026-08-17 précédent car limité à `packages/core/src`. Cette fois
   converti (`auth.errors.*`) et **vérifié en conditions réelles** :
   verrouillage de session → PIN volontairement faux → "Incorrect PIN" en
   anglais confirmé, puis re-testé en français → "Code PIN incorrect"
   identique au texte d'origine.
9. **`packages/sync/src/googleDrive.ts`** — 6 messages d'erreur de connexion/
   upload Google Drive (`sync.errors.*`), package jamais touché par le
   chantier bilinguisme jusqu'ici (pas de dépendance à `@gestion-boutique/i18n`
   avant cette session).

**Second trou structurel, de la même famille que `DEFAULT_ROLES`** :
**`DEFAULT_LOCATIONS`** ([domain/stock.ts](packages/core/src/domain/stock.ts))
— les noms d'emplacement seedés "Réserve"/"Surface de vente" étaient
affichés bruts (non traduits) dans **6 endroits de `StockPage.tsx`**
(filtre, en-têtes de tableau, 3 formulaires Entrée/Transfert/Retrait) et
dans `JournalsPage.tsx` (colonne emplacement des mouvements de stock) —
visibles dans *toutes* les captures anglaises de ce chantier depuis le
début sans jamais avoir été repérés. Confirmé par lecture de
`StockService.ensureLocationsForStore` que seul `type`
("reserve"/"surface_vente", potentiellement suffixé par boutique) sert aux
comparaisons internes, jamais `name` — donc, comme pour les rôles, aucun
risque à ajouter une fonction d'affichage. Nouvelle fonction
`getLocationDisplayName(storedName)` dans `domain/stock.ts`, même principe
exact que `getRoleDisplayName` (table de correspondance inverse dérivée de
`DEFAULT_LOCATIONS`, résolution à l'appel, nom stocké inchangé). Anglais :
"Réserve" → "Reserve", "Surface de vente" → "Sales floor" (repris du texte
déjà traduit du panneau de transfert, "Reserve ↔ Sales floor transfer",
pour rester cohérent). **Vérifié dans le navigateur** : bascule EN sur
Stock → filtre, en-têtes de tableau et les 3 formulaires affichent bien
"Reserve"/"Sales floor" partout (au lieu du français brut vu jusqu'ici).

**Trou plus profond dans `SyscohadaService.ts`, découvert en creusant
`ROLE_LABELS`** : les libellés de compte SYSCOHADA (`ROLE_LABELS`, ex.
"État, TVA facturée sur ventes de marchandises") **alimentent directement
le champ `intitule` des lignes de journal exportées** (PDF/Excel) — un
objet statique figé au chargement du module (même piège que
`TIER_LABELS`/`DEFAULT_ROLES`), remplacé par une fonction (`t()` appelé à
la génération du compte, pas au chargement). En creusant plus loin,
**4 autres points de `SyscohadaService.ts`** construisaient aussi des
libellés de transaction ("Vente {{numéro}} — {{client}}", "Achat
{{numéro}} — {{fournisseur}}", "Règlement créance/dette — {{label}}",
"Remboursement vente {{numéro}}") et des noms de repli ("Client comptant",
"Client", "Fournisseur") entièrement en français en dur — convertis
(namespaces `syscohadaRoleLabels.*` et `syscohadaLabels.*`).
**Distinction volontaire faite avec `syscohadaExpenseAccounts.accountLabel`**
(seed SQL dans [client.ts](packages/database/src/client.ts), ex.
"Rémunérations directes versées au personnel") : **pas converti**, car
contrairement à `ROLE_LABELS` (fixe, aucune UI pour le modifier), ce champ
est une donnée de configuration comptable modifiable par l'utilisateur via
`upsertExpenseAccountMapping` (section Paramètres → Export SYSCOHADA →
tableau de correspondance charges) — même statut que `EXPENSE_CATEGORIES`
("Loyer", "Salaires"...), traité comme donnée métier, pas texte
d'interface, cohérent avec la convention déjà établie pour ce genre de
champ tout au long du chantier.

**Vérifié dans le navigateur, avec des données réelles** (pas juste le
typecheck) : export SYSCOHADA activé temporairement, Journal des ventes
généré sur la vente test VTE-2026-000001 — confirmé en anglais dans le
tableau ET dans le PDF exporté (intercepté via `URL.createObjectURL`) :
compte 571 libellé "Cash", compte 701 libellé "Merchandise sales", ligne
"Sale VTE-2026-000001 — Walk-in customer". Reproduit ensuite en français
(après re-génération du journal, la donnée déjà affichée ne se retraduit
pas rétroactivement à la simple bascule de langue — comportement attendu,
propre à toute donnée déjà résolue par un appel de service, pas un bug) :
"Caisse", "Ventes de marchandises", "Vente VTE-2026-000001 — Client
comptant" — identique au texte d'origine. Export SYSCOHADA redésactivé
après vérification pour laisser l'état de test comme trouvé.

**Vérifications supplémentaires effectuées** : rebuild forcé
(`turbo run build test --force`, cache ignoré) deux fois au cours de la
session pour écarter tout faux négatif de cache ; script de comparaison de
clés FR/EN (1291 clés de chaque côté, aucune différence) ; script de
validation que chaque `t("...")` littéral du code correspond à une clé
existante (0 manquante) ; re-balayage complet du dépôt après chaque lot de
correctifs pour confirmer la baisse du nombre de correspondances
restantes ; test du composant Imprimante (bouton "Printer" → panneau
traduit) ; test du sélecteur "Aucun résultat"/"No results" sur une
recherche produit sans correspondance.

**Restes identifiés, volontairement non touchés** (catégorisés, pas
oubliés) :
- `apps/web/src/app/DatabaseProvider.tsx` : `console.error` et l'erreur de
  mésusage de `useDatabase()` — jamais vus par un utilisateur.
- `packages/printer/src/logo.ts` : 2 messages d'erreur de rasterisation du
  logo — systématiquement avalés par un `try/catch` silencieux côté
  appelant (`receipt.ts`/`serviceTicket.ts`), jamais affichés ni journalisés.
- `packages/database/src/client.ts` (seed SQL `syscohada_expense_accounts`)
  et `syscohadaDefaultExpenseAccountLabel` : données de configuration
  comptable modifiables par l'utilisateur, traitées comme `EXPENSE_CATEGORIES`
  (donnée métier, pas texte d'interface).
- `packages/maintenance-cli` : outil CLI de maintenance/support technique,
  hors du périmètre "Interface + documents" du chantier (jamais vu par
  l'utilisateur final du commerce) — sortie console entièrement en français,
  décision assumée de ne pas le convertir.

**Résultat de cette re-vérification** : `pnpm run build` et les 20 tests
passent (rebuild forcé, cache ignoré) ; aucune erreur console à aucune
étape de la vérification navigateur ; le chantier bilinguisme est
maintenant réellement complet sur son périmètre déclaré, avec une
méthodologie de vérification (script de balayage + comparaison de clés)
plus fiable que la relecture manuelle qui avait laissé passer ces 9 trous.

### 2026-08-17 — Correctif : chevauchement de texte dans les tableaux PDF de `packages/reports`

**Contexte** : en relisant lui-même les PDF/Excel réellement générés
pendant la vérification du chantier bilinguisme (pas seulement le texte
brut extrait), le porteur du projet a repéré un vrai chevauchement visuel
dans le Journal des ventes SYSCOHADA exporté — "VTE-2026-000001" et "571"
(colonnes Pièce/Compte) fusionnés en un seul bloc de texte illisible, et la
description de transaction débordant sur les colonnes Débit/Crédit. Pas un
bug de traduction (le texte lui-même était correct dans les deux langues,
confirmé par les captures fournies) — un défaut de mise en page préexistant
dans `drawTable()` ([pdf.ts](packages/reports/src/pdf.ts)), révélé par ce
tableau à 7 colonnes de largeurs très inégales (codes courts vs libellés/
descriptions longs). Demande explicite d'étendre le correctif à
**"tous les fichiers générés"**, pas seulement ce tableau.

**Cause racine** : `drawTable()` divisait la page en colonnes de largeur
strictement égale et appelait `doc.text()` sans jamais retourner à la
ligne — contrairement à un navigateur, jsPDF ne retourne jamais
spontanément à la ligne un texte plus long que l'espace disponible, il
continue simplement hors de la zone prévue, d'où le chevauchement dès
qu'une colonne voisine commence avant que le texte précédent ne soit fini.
Risque présent dans **tout texte, indépendamment de la langue** — un
numéro de vente ("VTE-2026-000001") ou un intitulé de compte long
("État, TVA facturée sur ventes de marchandises") posent le même problème
en français qu'en anglais.

**Fait** :
- [pdf.ts](packages/reports/src/pdf.ts) : `drawTable()`/`drawTableRow()`
  réécrits pour retourner chaque cellule à la ligne dans la largeur de sa
  colonne (`doc.splitTextToSize()`), avec une hauteur de ligne dynamique
  par rangée (le nombre de lignes le plus élevé parmi les cellules de la
  rangée) — remplace l'ancienne hauteur fixe de 6mm qui supposait
  implicitement que rien ne débordait jamais. Nouveau paramètre optionnel
  `columnWeights` (répartition proportionnelle plutôt qu'égale) appliqué
  aux 3 tableaux qui ont vraiment besoin de colonnes de tailles très
  différentes : Journal SYSCOHADA (7 colonnes), Balance SYSCOHADA
  (5 colonnes), et la répartition produits (ABC) du rapport Marges
  (6 colonnes) — les autres tableaux (2 à 5 colonnes homogènes) gardent la
  répartition égale d'origine, désormais protégée par le même retour à la
  ligne en filet de sécurité si jamais un contenu inhabituel dépasse.
  Nouvelle fonction `drawWrappedSubtitle()` : les sous-titres interpolés
  (dates + plusieurs montants/compteurs) sont eux aussi retournés à la
  ligne si trop longs pour la largeur de page, avec le début du tableau
  décalé en conséquence pour ne jamais chevaucher une deuxième ligne de
  sous-titre — appliqué à `buildReportPdf` (utilisé par 7 des 9 rapports)
  et directement dans `buildMarginsReportPdf`/`buildCashFlowReportPdf` (les
  2 qui construisent leur sous-titre à la main, hors du chemin commun).
- [quotePdf.ts](packages/printer/src/quotePdf.ts) : même risque identifié
  par analogie (colonne "Article" en texte libre, sans retour à la ligne)
  — corrigé avec le même principe (`splitTextToSize` + hauteur de ligne
  dynamique par article).
- **Pas touché, déjà robuste** : [receiptPdf.ts](packages/printer/src/receiptPdf.ts)/
  [receipt.ts](packages/printer/src/receipt.ts)/[serviceTicket.ts](packages/printer/src/serviceTicket.ts)
  (reçu de vente, bon de dépôt) ont déjà leur propre mécanisme de retour à
  la ligne (`wrapText`/`pushWrapped`/`padLine`) depuis le correctif du
  2026-08-15 sur le texte coupé des tickets — confirmé sur les 2 vrais
  reçus fournis (FR et EN) qu'aucun chevauchement n'y existe.
  [labelsPdf.ts](packages/printer/src/labelsPdf.ts) utilise déjà l'option
  native `maxWidth` de jsPDF (retour à la ligne automatique). Les exports
  Excel ([excel.ts](packages/reports/src/excel.ts)) ne sont pas concernés
  par ce type de chevauchement (les cellules d'un tableur ne se
  superposent jamais visuellement — au pire une colonne trop étroite
  tronque l'affichage jusqu'à ce que l'utilisateur l'élargisse, un
  comportement standard de tableur, pas un bug applicatif).

**Vérifié dans le navigateur, avec les données réelles fournies par le
porteur du projet** (vente VTE-2026-000001) : export SYSCOHADA réactivé
temporairement, Journal des ventes régénéré en PDF, blob intercepté et
décodé en fichier local pour relecture visuelle directe (pas seulement le
texte brut) — confirmé : plus aucun chevauchement, "VTE-2026-000001" et
"571" bien séparés sur des colonnes distinctes, description de transaction
proprement retournée à la ligne dans sa propre colonne sans déborder sur
Débit/Crédit. Un premier passage avait encore un léger défaut cosmétique
(l'en-tête "Compte" coupé en "Compt"/"e" sur deux lignes, faute d'une
colonne large de quelques mm) — poids de colonnes réajustés
(`[1.3, 1.6, 1.0, 2.3, 2.6, 1.0, 1.0]`) et revérifié : "Compte" tient
maintenant sur une seule ligne, tout le reste du tableau reste correct.
Rapport des ventes (2-3 colonnes homogènes, déjà correct avant ce
correctif) revérifié aussi pour confirmer l'absence de régression après le
changement de `buildReportPdf`. `pnpm run build` (rebuild forcé, cache
ignoré) et les 20 tests unitaires passent. Aucune erreur console.

**Pas fait / laissé de côté** :
- Alignement à droite des colonnes numériques (Débit/Crédit/Montant) — pas
  demandé, purement cosmétique, risque de régression visuelle non justifié
  pour ce correctif ciblé sur le chevauchement/troncature.
- Vérification visuelle exhaustive de chaque combinaison rapport × langue
  (18 rapports PDF possibles) — le mécanisme de retour à la ligne est
  générique et déjà vérifié sur le cas le plus complexe (7 colonnes,
  contenu le plus long) ; risque jugé faible sur les tableaux plus simples
  déjà couverts par le même filet de sécurité.

### 2026-08-17 — Audit et correctifs responsive (mobile/tablette)

**Contexte** : retour explicite du porteur du projet — "l'application n'est
pas assez responsive, sur les petits écrans surtout mobile, la manipulation
n'est pas assez facile". Aucune media query n'existait nulle part dans
l'app avant cette session (confirmé par recherche sur tout `apps/web/src`)
— l'app n'avait jamais été vérifiée à une largeur inférieure au bureau.
Vérification faite en conditions réelles (navigateur redimensionné à
375px, 768px, 1280px), pas seulement en lisant le code : un script
JS (`window.__checkOverflow()`, injecté dans la page) mesure
`document.documentElement.scrollWidth` vs `window.innerWidth` après
chaque navigation pour détecter tout débordement horizontal forçant la
page entière à défiler sur le côté — bien plus fiable qu'une inspection
visuelle, en particulier dans cet environnement où `computer`/`screenshot`
échouent régulièrement (pane non composité, déjà documenté dans ce
fichier).

**3 causes racines systémiques trouvées**, chacune répétée dans un grand
nombre de fichiers (pas des bugs isolés — un même défaut de layout copié-
collé partout dans l'app depuis le début) :

1. **Aucune ligne à largeur fixe ne repassait à la ligne** (`flexWrap`
   manquant). Motif `display: "flex", justifyContent: "space-between"`
   (titre de page + bouton(s) d'action) trouvé sans `flexWrap` dans **26
   occurrences sur ~20 fichiers** — confirmé en direct que ça casse la page
   dès que le titre + les boutons ne tiennent pas sur une seule ligne à
   375px (ex: la barre du haut, `TopBar.tsx`, poussait toute la page à
   502px de large sur un écran de 375px). Un second motif, moins visible au
   premier passage — le groupe de boutons *à l'intérieur* de cette même
   ligne (`display: "flex", gap: 8`, sans son propre `flexWrap`) — repéré
   après coup en testant réellement la page Ventes en mobile (le groupe
   "Mode Caisse/Mode Formulaire/Imprimante/Fermer la caisse" débordait tout
   seul une fois le premier niveau corrigé) : **16 occurrences
   supplémentaires**, plus quelques variantes avec un `gap` différent
   (6 occurrences). Corrigé partout par l'ajout de `flexWrap: "wrap"`
   (+ `gap` si absent) — un no-op sur grand écran (le contenu tient déjà
   sur une ligne), donc aucun risque de régression visuelle desktop.
2. **Aucun tableau ne pouvait défiler dans sa propre largeur** — tous les
   `<table style={tableStyle}>` (19 fichiers, 30 tableaux au total, y
   compris un cas de tableau imbriqué dans `ServiceOrdersPage.tsx`) étaient
   rendus à leur largeur de contenu réelle, sans conteneur
   `overflow-x: auto` — un tableau à 6-7 colonnes force alors toute la page
   (en-tête sticky compris) à défiler horizontalement sur mobile. Chaque
   `<table>` est maintenant enveloppé dans `<div style={{ overflowX:
   "auto" }}>` — le tableau défile dans sa propre boîte, le reste de la
   page (nav, en-tête) reste fixe. Approche par enveloppe DOM plutôt que le
   classique `table { display: block; overflow-x: auto }` en CSS global :
   ce dernier casse l'alignement des colonnes entre `<thead>` et `<tbody>`
   (deux contextes de mise en page de tableau séparés, chacun dimensionne
   ses colonnes indépendamment) — pas acceptable pour des tableaux de
   données.
3. **Grilles à colonne fixe qui ne s'empilent jamais** —
   `gridTemplateColumns: "1fr 380px"` (liste de produits/articles + panier)
   codé en dur dans **4 pages structurellement identiques** (Ventes, Achats,
   Devis, Tickets de service) : sur un écran de 375px, la seule colonne
   fixe de 380px dépasse déjà la largeur de l'écran à elle seule — la page
   la plus utilisée d'un POS (Ventes) était donc essentiellement inutilisable
   en mobile. Une media query ne peut pas s'exprimer dans un objet
   `CSSProperties` (contrainte du style inline utilisé partout dans cette
   app) — nouvelle classe partagée `.cart-layout-grid`
   ([index.css](apps/web/src/app/index.css)) : `1fr 380px` au-dessus de
   720px (identique à l'ancien rendu desktop, vérifié pixel pour pixel :
   508px/380px sur 1280px de large), colonne unique en dessous. Les 4 pages
   utilisent maintenant `className="cart-layout-grid"` au lieu de leur
   style inline dupliqué.

**Autres correctifs, plus ciblés** :
- [Nav.tsx](apps/web/src/app/Nav.tsx) : les 19 onglets passent de
  `flexWrap: "wrap"` (jusqu'à 5-6 lignes de boutons empilées, énorme perte
  d'espace vertical sur mobile) à une **bande défilante horizontalement en
  une seule ligne** (`overflowX: "auto"`, motif d'onglets mobile standard)
  — vérifié que la nav défile dans sa propre boîte (1740px de contenu dans
  375px) sans jamais faire déborder la page.
- [sharedStyles.ts](apps/web/src/components/sharedStyles.ts) :
  `pageStyle.padding` passe de `24` fixe à `clamp(12px, 4vw, 24px)` — moins
  de marge perdue sur petit écran, identique à 24px au-delà d'environ
  600px de large, sans avoir besoin de media query (fonction CSS pure).
- 3 modales ([ChangePasswordModal.tsx](apps/web/src/features/auth/ChangePasswordModal.tsx),
  [RefundModal.tsx](apps/web/src/features/journals/RefundModal.tsx),
  [RefundHistoryModal.tsx](apps/web/src/features/journals/RefundHistoryModal.tsx)) :
  largeur fixe (380px/560px) remplacée par `width: "min(380px, 100%)"` (ou
  560px) + `padding: 16` sur l'overlay — la modale se réduit pour tenir
  dans un écran plus étroit que sa largeur "normale" au lieu de déborder ;
  `maxHeight: "85vh", overflowY: "auto"` ajouté à `ChangePasswordModal`
  (déjà présent sur les deux autres) pour qu'un clavier virtuel mobile ne
  pousse jamais le bas du formulaire hors d'atteinte.

**Vérifié dans le navigateur, à 3 largeurs** (375px mobile, 768px tablette,
1280px desktop), avec des comptes/données réels (pas des pages vides) :
**les 20 onglets de navigation un par un** (Accueil, Ventes, Historique des
ventes, Devis, Produits, Stock, Clients, Fournisseurs, Achats, Créances,
Dettes, Rapports — les 4 sous-onglets, Dépenses, Comptabilité — Bilan
compris, Paramètres, Utilisateurs, Journaux, Tickets de service — les 3
vues, Promotions), plus l'écran de connexion, l'écran de verrouillage PIN,
une modale (Rembourser, ouverte depuis Journaux), et un formulaire
("Nouveau produit") — **zéro débordement horizontal de page restant** sur
toute cette liste. Confirmé qu'à 1280px la grille Ventes/panier rend
exactement comme avant (508px/380px, aucun changement visuel desktop).
`pnpm run build` (rebuild forcé, cache ignoré) et les 20 tests unitaires
passent. Aucune erreur console (hors WebSocket HMR habituel).

**Pas fait / laissé de côté** :
- Pas de refonte de la nav en menu hamburger/tiroir — la bande défilante
  horizontale est un correctif net et à faible risque (une seule classe
  CSS, pas de nouvel état React, pas de changement de comportement au
  clic) ; un vrai menu tiroir serait une refonte plus lourde, pas demandée
  explicitement et hors du périmètre "s'assurer que l'app s'adapte à tous
  les écrans" de cette session.
- Pas de revue de la taille des cibles tactiles (zones de clic bouton/lien
  trop petites au doigt) au-delà de ce qui découle déjà des correctifs
  ci-dessus — un audit distinct, non demandé cette fois.
- Le clavier numérique de `PinLockScreen` (chiffres 1-9/0/⌫) n'a pas été
  spécifiquement testé au tactile (grille de boutons déjà en `display:
  grid`, taille de bouton déjà généreuse) — risque jugé faible.
- `BarcodeCameraScanner` (plein écran, déjà à `maxWidth: 480, width:
  "100%"`) non retouché — déjà responsive avant cette session.

### 2026-08-17 — Responsive : re-vérification avec captures réelles, 3 bugs supplémentaires trouvés et corrigés

**Contexte** : le porteur du projet a testé lui-même sur un vrai téléphone
après le correctif responsive précédent et fourni 3 captures d'écran réelles
(Accueil, Produits, Clients) — retour : "j'ai l'impression que tu n'as pas
analysé toutes les fenêtres [...] je n'ai même pas testé toute l'appli".
Deux défauts visibles sur les captures : les colonnes de droite des tableaux
(ÉTIQUETTES, boutons Modifier/Ajuster points) restaient coupées sans aucun
indice qu'il fallait défiler horizontalement, et un grand espace vide sous
le tableau sur Produits/Clients.

**Diagnostic de l'espace vide** : **pas un bug** — vérifié par inspection
directe (`main` mesurait 427px de haut sur un viewport de 812px) : avec un
seul produit/client en base de test, le tableau est simplement court sur un
écran de téléphone haut. Avec un vrai catalogue de 20-50 produits, cet
espace se remplit naturellement. Rien à corriger ici.

**Correctif réel — indice de scroll horizontal invisible** : le
`overflow-x: auto` posé sur chaque tableau (session précédente) fonctionnait
mais n'était signalé que par la scrollbar `::-webkit-scrollbar` globale
(10px, couleur `var(--color-border)`) — visible mais discrète, facilement
manquée sur un vrai écran tactile où rien n'indique qu'il reste du contenu
caché tant qu'on n'a pas déjà commencé à toucher l'écran. Nouvelle classe
`.table-scroll` dans [index.css](apps/web/src/app/index.css) : technique CSS
pure "scroll shadows" (dégradés `background-attachment: local`/`scroll`
superposés, sans JS) — une ombre de bord apparaît uniquement du côté où il
reste du contenu caché, disparaît automatiquement une fois arrivé au bout.
Les **30 wrappers `<div style={{ overflowX: "auto" }}>`** posés la session
précédente (19 fichiers) remplacés par `className="table-scroll"`.

**3 vrais bugs de débordement trouvés pendant le balayage** — la méthode de
vérification précédente (`scrollWidth > window.innerWidth`) s'est révélée
elle-même défaillante : l'émulation mobile élargit le viewport layout pour
englober le contenu qui déborde, donc `scrollWidth` ET `innerWidth`
grandissent ensemble après coup, rendant la comparaison aveugle. Corrigé en
comparant contre une référence fixe (375px, la largeur réellement demandée)
plutôt que contre `window.innerWidth`. Avec cette méthode plus fiable,
balayage de **tous les onglets + sous-onglets + modales** (pas seulement
quelques pages comme la session précédente) :
1. **Rapports → onglet "Tickets de service"** : son tableau n'avait jamais
   eu de wrapper `overflow-x` du tout (contrairement aux tables voisines du
   même fichier) — raté par le "sweep" de la session précédente car ce
   n'était pas un simple oubli de wrapper mais une table jamais wrappée dès
   l'origine. Corrigé.
2. **Rapports → 3 rangées de cartes KPI** (onglets Ventes/Marges/TVA) :
   `display: "flex", gap: 16` sans `flexWrap` — TVA a 4 cartes, déborde le
   premier à 375px (les rangées à 3 cartes de Ventes/Marges passaient de
   justesse, mais couraient le même risque). Les 3 corrigées avec
   `flexWrap: "wrap"`, même motif que le reste de l'app.
3. **Comptabilité → onglet SYSCOHADA (Journal ventes/achats/trésorerie ET
   Balance générale)** : les 2 tableaux n'avaient eux non plus jamais eu de
   wrapper — chacun un tableau à 5-7 colonnes, le pire cas possible sur
   mobile. Corrigés (`className="table-scroll"`).
4. Repéré en passant, même motif manquant : le tableau de mapping de charges
   SYSCOHADA dans
   [SyscohadaAccountsSection.tsx](apps/web/src/features/settings/SyscohadaAccountsSection.tsx)
   (jamais wrappé), et les rangées de boutons de 3 modales
   (`ChangePasswordModal`, `RefundModal`, `RefundHistoryModal`) sans
   `flexWrap` — corrigés par précaution (risque faible vu la largeur des
   modales déjà contrainte, mais coût nul).

**Vérifié dans le navigateur, à 375px, avec des données réelles créées pour
l'occasion** (pas des pages vides) : compte Admin, produit "Samsung Galaxy
A14 128Go Noir" (nom volontairement long, pour reproduire le cas de la
capture fournie), client réel — balayage systématique des 18 onglets
principaux + tous les sous-onglets accessibles (Journaux ×3, Rapports ×6 y
compris TVA et Tickets de service, Comptabilité ×3 y compris les 4 vues
SYSCOHADA, Tickets de service ×3) + module Promotions + panier Ventes avec
un article ajouté + PrinterPanel + ouverture de caisse + tentative
d'encaissement, chaque fois avec le script `scrollWidth vs 375px fixe` :
**zéro débordement restant** après les 3 correctifs ci-dessus (contre 3
trouvés avant correction). `pnpm run build` et les 20 tests unitaires
passent. Modules de test (TVA/Promotions/multi-boutique/SYSCOHADA) réactivés
temporairement pour atteindre ces pages, puis désactivés à nouveau après
vérification pour laisser l'état de test comme trouvé.

**Leçon retenue pour toute future vérification responsive** : ne jamais
comparer `scrollWidth` à `window.innerWidth` sur mobile (les deux peuvent
dériver ensemble) — comparer à la largeur de viewport réellement demandée en
constante fixe. Et un "sweep" par simple recherche de motif texte
(`style={{ overflowX: "auto" }}`, `flexWrap`) ne trouve que ce qui a déjà été
*commencé* à corriger — une table qui n'a jamais eu de wrapper à l'origine
(comme les 2 cas SYSCOHADA et le cas Tickets de service ci-dessus) est
invisible à ce genre de recherche ; seul un parcours réel de chaque page/
sous-page dans le navigateur les révèle.

### 2026-08-17 — Responsive : fermeture des derniers trous (surfaces non rouvertes + tablette)

**Contexte** : à la question explicite "est-ce que le responsive est vraiment
effectif partout ?", plutôt que de réaffirmer une confiance non regagnée
après le correctif précédent, liste honnête de ce qui restait non revérifié
(3 modales éditées sans être rouvertes, StoresSection, Devis/Créances/Dettes
avec données réelles, formulaires Stock/Produits/Utilisateurs/Dépenses/
Promotions, écran PIN, et le point de rupture tablette 768px jamais testé du
tout) — puis fermeture effective de chacun.

**4 vrais bugs supplémentaires trouvés**, tous variantes du même motif déjà
documenté (ligne `display:"flex"` avec plusieurs enfants interactifs, sans
`flexWrap`) mais qui avaient échappé aux recherches précédentes car soit
imbriqués dans un conteneur qui, lui, avait bien `flexWrap` (le `flexWrap`
du parent ne protège pas ses propres enfants directs), soit sur un objet de
style étalé sur plusieurs lignes (invisible à une recherche mono-ligne) :
1. [DebtsPage.tsx](apps/web/src/features/debts/DebtsPage.tsx) — ligne
   montant + boutons Confirmer/Annuler du paiement de dette (avait
   `flexWrap` côté Créances mais pas côté Dettes, incohérence entre les deux
   pages jumelles).
2. [CreditsPage.tsx](apps/web/src/features/credits/CreditsPage.tsx) — même
   ligne montant + boutons, mais imbriquée dans un conteneur externe qui
   avait déjà `flexWrap` alors que la ligne elle-même (le vrai contenu à
   largeur variable) ne l'avait pas.
3. [ServiceOrdersPage.tsx](apps/web/src/features/serviceOrders/ServiceOrdersPage.tsx) —
   ligne "Solde restant : X" + champ + bouton du remboursement de créance
   liée à un ticket de service (style étalé sur plusieurs lignes).
4. [CustomersPage.tsx](apps/web/src/features/customers/CustomersPage.tsx) —
   ligne d'ajustement de points fidélité (2 champs + 2 boutons).

Trouvés par une recherche `Grep` élargie (avec `multiline: true` pour
couvrir les styles étalés sur plusieurs lignes) plutôt que par balayage
navigateur cette fois — plus rapide et plus exhaustif pour ce motif précis
une fois qu'on sait exactement quoi chercher.

**Vérifié dans le navigateur**, à 375px ET 768px cette fois (le point de
rupture tablette n'avait jamais été testé avant cette session) : les 19
onglets principaux + tous les sous-onglets (Journaux, Rapports y compris
TVA/Tickets de service, Comptabilité y compris les 4 vues SYSCOHADA, Tickets
de service) balayés aux deux largeurs, écran de connexion, écran PIN
verrouillé, StoresSection + mapping SYSCOHADA (modules réactivés
temporairement), formulaires d'édition Produits/Utilisateurs, formulaire
Dépenses, formulaire Promotions, Devis avec un article réellement ajouté au
panier, page Stock avec les 3 formulaires (Entrée/Transfert/Retrait) et une
vraie tentative de saisie, ligne "Ajuster points" de Clients réellement
ouverte (confirmée sans débordement après le correctif #4 ci-dessus). Grille
Ventes/panier confirmée en mode 2 colonnes correct à 768px
(`306.4px 380px`, juste au-dessus du seuil de 720px). `pnpm run build` et
les 20 tests unitaires passent (deux fois, après chaque lot de correctifs).
Modules de test désactivés à nouveau après vérification.

**Pas vérifié** : le flux complet de remboursement de créance/dette avec de
vraies données (bloqué par un souci de stock à 0 sur le produit de test,
sans rapport avec le responsive) — le correctif de code est identique à un
motif déjà vérifié des dizaines de fois ailleurs dans l'app
(`flexWrap: "wrap"` sur une ligne input+boutons), risque jugé nul.

### 2026-08-17 — Nav mobile : bouton menu au lieu du défilement horizontal

**Contexte** : la barre d'onglets (19 entrées) défile horizontalement
depuis le tout premier correctif responsive (2026-08-17, choix déjà motivé
à l'époque par le fait qu'un retour à la ligne prenait 5-6 lignes de haut) —
une ombre de bord y avait été ajoutée entre-temps pour signaler qu'il reste
du contenu à droite (voir plus haut, "re-vérification avec captures
réelles"). Retour explicite du porteur du projet : au comptoir sur mobile,
il ne veut **aucun défilement de ce menu**, quelle que soit sa visibilité —
soit un bouton menu, soit un retour à la ligne automatique.

**Décision** : bouton menu plutôt que retour à la ligne, puisque le retour
à la ligne avait déjà été écarté une fois pour la même raison (hauteur
perdue) — les deux options réglaient le problème signalé, mais une seule
n'entrait pas en contradiction avec une décision déjà prise.

**Fait** — [Nav.tsx](apps/web/src/app/Nav.tsx) rend maintenant deux
présentations du même menu, basculées par media query (`max-width: 720px`,
même seuil que `.cart-layout-grid`) plutôt que par un état React/écouteur de
redimensionnement — plus simple et sans re-render au resize :
- `.nav-full` (bureau/tablette, inchangé) : la ligne défilante existante.
- `.nav-compact` (mobile) : un bouton pleine largeur (`☰` + libellé de
  l'onglet actif, pour savoir où on est sans ouvrir le menu) qui déplie une
  liste verticale de tous les onglets visibles juste en dessous
  (`position: absolute`, `maxHeight: 70vh` + `overflowY: auto` au cas où —
  19 entrées tiennent déjà sans avoir besoin de scroller sur un écran de
  taille normale). Fermeture au clic sur un onglet ou en perdant le focus,
  même mécanique `onBlur` + délai de 150 ms + `onMouseDown` sur les options
  que [SearchableSelect.tsx](apps/web/src/components/SearchableSelect.tsx)
  (le délai laisse le `mousedown` de l'option s'exécuter avant que le
  `blur` du bouton ne referme le menu).
- Nouvelles classes `.nav-full`/`.nav-compact` dans
  [index.css](apps/web/src/app/index.css), même doc-comment étendu que
  `.table-scroll` (réutilisée telle quelle pour l'ombre de bord de `.nav-full`,
  son fond `var(--color-bg)` correspond déjà à celui de la nav — pas besoin
  d'une classe dédiée).

**Bug trouvé et corrigé pendant la vérification navigateur** : premier
passage, les deux présentations s'affichaient **simultanément** sur mobile
au lieu que `.nav-full` se cache — cause : `<nav className="nav-full" style={{ display: "flex", ... }}>`
gardait `display: "flex"` en style inline, qui l'emporte toujours sur une
règle de classe CSS (même sous media query) à spécificité égale ou
inférieure. Un style inline ne peut pas être conditionné par une media
query, donc il faut laisser la classe CSS être seule responsable de
`display` dès qu'un composant doit basculer entre plusieurs présentations
selon la largeur d'écran — `display: "flex"` retiré du style inline de
`<nav>`, laissé uniquement dans la règle `.nav-full` de index.css.

**Vérifié dans le navigateur** : à 375px, `.nav-full` a `display: none` et
`.nav-compact` a `display: block` (confirmé après le correctif ci-dessus) ;
menu ouvert, les 18 onglets visibles pour ce compte listés correctement,
clic sur "Produits" → menu se ferme, page change, libellé du bouton devient
"☰ Produits", aucun débordement (`scrollWidth` toujours égal à la largeur
de viewport). À 768px et 730px : `.nav-full` repasse à `display: flex`,
`.nav-compact` à `display: none` — comportement bureau/tablette inchangé.
`pnpm run build` et les 20 tests unitaires passent.

**Suivi immédiat — seuil remonté à 1024px** : retour du porteur du projet
après ce premier correctif — sur tablette aussi, le menu défilait encore
(720px ne couvrait que les téléphones). Périmètre voulu : bouton menu sur
téléphone **et** tablette, ligne complète réservée à un vrai écran
d'ordinateur. Seuil de `.nav-full`/`.nav-compact` remonté de 720px à
1024px (bascule tablette/ordinateur standard — un iPad classique en
paysage, 1024px, reste donc en mode tablette/menu compact), sans toucher
au seuil de `.cart-layout-grid` (720px, problème différent : largeur de la
colonne panier). Vérifié dans le navigateur à 1024px (`.nav-compact`
affiché) et 1200px (`.nav-full` affiché, comportement bureau inchangé).
`pnpm run build` et les 20 tests unitaires passent.

### 2026-08-18 — Bug : sauvegarde locale "Choisir un dossier" cassée sur Android

**Contexte** : signalement d'un échec concret sur Android — clic sur
"Choisir un dossier" (Paramètres → Sauvegardes → Sauvegarde locale) rejette
avec `Failed to execute 'showDirectoryPicker' on 'Window': The user aborted
a request.` alors qu'aucune annulation n'a eu lieu côté utilisateur. Demande
explicite de vérifier en même temps le flux de restauration.

**Cause racine** : [isFileSystemAccessSupported()](packages/sync/src/folderHandle.ts)
ne faisait qu'une détection de fonctionnalité (`"showDirectoryPicker" in
window`) pour choisir entre le flux "dossier" (File System Access API) et
le flux de repli "téléchargement manuel". Or Chrome pour Android — et donc
le WebView Android utilisé par le build Tauri, qui partage le même moteur —
expose bien la propriété JS `showDirectoryPicker` sur `window`, mais n'a
**jamais livré l'interface native de sélection de dossier** derrière (API
desktop-only à ce jour). L'appel rejette donc immédiatement avec un
`AbortError` générique, indiscernable en apparence d'une vraie annulation
utilisateur — d'où le message trompeur.

**Fait** : `isFileSystemAccessSupported()` exclut maintenant explicitement
Android par user-agent, même détection et même raison que
[isDesktopTauriRuntime()](apps/web/src/features/settings/tauriRuntime.ts)
(pas de `@tauri-apps/plugin-os` installé dans ce projet). Sur Android, la
page affiche donc maintenant directement le flux de repli déjà existant et
fonctionnel ("Ce navigateur ne prend pas en charge la sauvegarde
automatique dans un dossier, télécharge une sauvegarde manuellement") —
même chemin que Firefox/Safari desktop empruntaient déjà avant ce
correctif, pas un nouveau flux.

**Vérifié dans le navigateur**, avec un vrai cycle complet plutôt qu'une
simple lecture de code : user-agent Android simulé →confirmé bascule vers
le flux de repli (plus de bouton "Choisir un dossier" cassé) → sauvegarde
téléchargée (blob de 392 Ko intercepté, entrée "Réussie" dans l'historique)
→ nom d'entreprise modifié après la sauvegarde → **restauration** du
fichier téléchargé (simulée via `DataTransfer` sur l'input file réel, pas
un mock) → rechargement automatique de l'app (comportement voulu, voir
`handleImportBackup`) → reconnexion → nom d'entreprise confirmé revenu à sa
valeur d'avant-sauvegarde (la modification post-sauvegarde n'a pas
survécu) → table des sauvegardes revenue à "Aucune sauvegarde" (cohérent :
l'export capture les octets *avant* l'insertion de la ligne d'historique de
cette sauvegarde elle-même). **Le flux de restauration fonctionne
correctement**, aucune régression trouvée. Revérifié aussi que le flux
desktop ("Choisir un dossier" visible) n'est pas affecté par ce correctif
(user-agent desktop normal). Aucune erreur console applicative (hors
WebSocket HMR habituel). `pnpm run build` et les 20 tests unitaires
passent.

**Pas fait** : le flux "Sauvegarder maintenant" du dossier choisi (partie
haute du même bloc, utilisée quand `isFileSystemAccessSupported()` est
vrai) n'a pas été testé en conditions réelles sur desktop cette session —
inchangé par ce correctif, hors périmètre du bug signalé.

**Suivi — même cause racine, deuxième symptôme repéré par le porteur du
projet sur l'ancien APK (pas encore mis à jour avec le correctif
ci-dessus)** : "Sauvegarder maintenant" (le bouton du flux dossier,
utilisable une fois un dossier "choisi" via l'appel cassé) rapportait
`status: "success"` dans l'historique alors qu'aucun fichier n'était
réellement écrit nulle part. Cause exacte dans
[backupRunner.ts](apps/web/src/features/settings/backupRunner.ts) :
`writeBackupFile()` (`handle.getFileHandle` → `createWritable` → `write` →
`close`) résout sa promesse sans lever d'erreur sur Android même sur un
`handle` non fonctionnel — la primitive elle-même ment sur son succès, pas
seulement le premier appel (`showDirectoryPicker`) qui, lui, rejette
franchement. Le correctif ci-dessus (masquer tout le flux dossier sur
Android) couvre aussi ce deuxième symptôme : `writeBackupFile` ne devient
plus jamais atteignable sur Android, plus de faux "succès" possible.
Vérifié qu'aucun mécanisme d'écriture native Android n'existe par ailleurs
dans le projet (pas de `@tauri-apps/plugin-fs` installé, aucune permission
`fs:*` dans `capabilities/default.json` — seul `plugin-dialog` est présent,
utilisé uniquement pour le sélecteur de fichier `.exe`/`.msi` sur desktop) —
confirmé avec le porteur du projet que le flux de téléchargement manuel
(dépôt dans le dossier Téléchargements de l'appareil, sans choix de
dossier) est le comportement attendu et suffisant, pas une régression à
combler par un mécanisme natif supplémentaire.

### 2026-08-18 — Zones système Android (barre de statut/navigation) qui recouvrent le contenu

**Contexte** : capture d'écran réelle sur Samsung A14 — le texte du nom
d'utilisateur en haut est partiellement caché sous la barre de statut
(heure/réseau/batterie), et le bouton "Enregistrer" en bas de Paramètres
est caché sous la barre de navigation système Android.

**Cause racine** : [MainActivity.kt](apps/desktop/src-tauri/gen/android/app/src/main/java/com/waribox/app/MainActivity.kt)
(généré par `tauri android init`, non versionné — voir *Environnement de
dev*) appelle `enableEdgeToEdge()`, qui fait dessiner le contenu web sous
les barres système plutôt qu'à côté. Rien côté web ne réservait cet
espace : ni `viewport-fit=cover` dans `index.html`, ni aucun usage de
`env(safe-area-inset-*)` nulle part dans le CSS. Désactiver
`enableEdgeToEdge()` n'aurait pas été une solution durable : `targetSdk`
est à 36 (`gen/android/app/build.gradle.kts`), et Android impose de plus en
plus ce mode indépendamment de la demande de l'app sur les versions
récentes — la vraie solution est que l'app gère elle-même ces marges,
pas qu'elle essaie de désactiver un comportement qui deviendra obligatoire.

**Fait** :
- [index.html](apps/web/index.html) : `viewport-fit=cover` ajouté au
  meta viewport — condition nécessaire pour que `env(safe-area-inset-*)`
  se résolve à autre chose que 0.
- [index.css](apps/web/src/app/index.css) : `body` reçoit
  `padding-top`/`padding-bottom: env(safe-area-inset-*)` — vaut 0 sans
  zone système à éviter (desktop, PWA non edge-to-edge), donc sans effet
  ailleurs qu'Android edge-to-edge.
- [App.tsx](apps/web/src/app/App.tsx) : l'en-tête sticky (TopBar +
  BusinessHeader + Nav) passe de `top: 0` à `top: "env(safe-area-inset-top)"`
  — un élément `position: sticky` se bloque à sa propre valeur `top`,
  indépendamment du padding déjà posé sur `body` ; avec `top: 0` il
  repasserait sous la barre de statut dès le premier défilement, rendant
  le padding de `body` inutile après le tout premier rendu.

**Pas vérifié** : impossible de reproduire une vraie valeur non-nulle de
`env(safe-area-inset-*)` dans cet environnement de développement (aucun
appareil avec encoche/barres système réelles disponible — Chrome desktop
résout toujours ces variables à 0, donc le test ne peut que confirmer
l'absence de régression visuelle en `0px`, pas que le correctif fonctionne
réellement). `pnpm run build` et les 20 tests unitaires passent, aucune
régression visuelle observée en desktop. **Nécessite un test sur l'appareil
Android réel du porteur du projet pour confirmation** — si les zones
restent coupées après ce correctif, cela indiquerait que le WebView
Android de Tauri (`enableEdgeToEdge()` + WebView) ne transmet pas
correctement les insets système au moteur CSS de la page (relais natif
Kotlin manquant plutôt qu'un problème résolvable en CSS seul), auquel cas
il faudrait ajouter la relève côté Kotlin (`ViewCompat.setOnApplyWindowInsetsListener`).

### 2026-08-18 — Audit complet (sécurité, bugs, écrans, fonctionnalités) : 2 correctifs

**Contexte** : demande explicite d'un audit complet — fonctionnalités,
adaptation à tous les écrans, bugs, failles de sécurité. Méthode : lecture
systématique de toutes les fonctions de mutation de `packages/core`
(recensées via `grep`, 65 fonctions), recherche d'injection SQL/XSS/secrets
exposés, calcul réel (formule WCAG, pas à l'œil) du contraste des couleurs
de statut, et re-balayage des largeurs déjà couvertes par les sessions
précédentes. Rapport complet publié en Artifact ("WariBox Audit").

**Faille de sécurité confirmée et corrigée** :
[LoyaltyService.adjustPoints](packages/core/src/services/LoyaltyService.ts)
— seule fonction de mutation du projet sans aucune vérification de
permission (les 40 autres l'ont toutes déjà, voir audit du 2026-08-13).
N'importe quel compte connecté pouvait l'appeler directement (ex. console
du navigateur) pour créditer/débiter les points de fidélité de n'importe
quel client, sans limite — points convertibles en vraie remise sur une
vente (`pointsToDiscount`), donc un vecteur de fraude réel, pas cosmétique.
Le bouton "Ajuster points" (`CustomersPage.tsx`) n'était lui-même gardé que
par la permission de l'onglet Clients (`manage_customers`), que Vendeur
possède par défaut. **Corrigé** : `requirePermission(actingPermissions,
"manage_customers")` ajouté, `actingPermissions: PermissionSet` en 3e
paramètre (même patron que les 40 autres), appelant (`CustomersPage.tsx`)
mis à jour pour passer `user.permissions`. Vérifié dans le navigateur :
fonctionne toujours normalement pour Admin (50 points crédités sur un
client de test), aucune autre régression (`adjustPoints` n'a qu'un seul
appelant dans tout le projet).

**Bug de lisibilité confirmé et corrigé — contraste des couleurs de statut** :
4 couleurs fixes (`#f87171` rouge, `#86efac` vert, `#fdba74` orange,
`#facc15` jaune), utilisées comme couleur de texte brut directement sur le
fond de page dans **84 endroits sur 28 fichiers** (erreurs de formulaire,
confirmations, soldes en retard, bordures d'accent de carte). Ces valeurs
sont bien choisies pour le thème **sombre** (6.5:1 à 12.7:1 de contraste
contre `--color-bg` sombre, largement au-dessus du minimum WCAG AA de
4.5:1) mais s'effondrent en thème **clair** (1.3:1 à 2.6:1 — quasi
invisibles). *Note méthodologique* : un premier calcul de contraste fait
plus tôt dans cette session avait un bug de découpage du code hex
(`slice(1,3)` au lieu de `slice(0,2)`) qui donnait des chiffres faux
laissant croire à un problème dans les deux thèmes — recalculé et vérifié
à la main avant de corriger quoi que ce soit, voir historique de la
conversation.

**Fait** : 4 nouvelles variables CSS dans
[index.css](apps/web/src/app/index.css) (`--color-danger`,
`--color-success`, `--color-warning`, `--color-caution`), avec des valeurs
distinctes pour `:root` (sombre, valeurs existantes conservées telles
quelles) et `:root[data-theme="light"]` (nouvelles valeurs plus foncées,
chacune vérifiée ≥4.5:1 contre `--color-bg` clair : rouge `#b91c1c` 6.18:1,
vert `#0e7a37` 5.20:1, orange `#a3410f` 6.04:1, jaune `#a16207` 4.71:1 — le
jaune est le plus juste des quatre, intrinsèquement le plus difficile à
foncer tout en restant reconnaissable comme jaune sur fond blanc plutôt que
comme brun, pas un raccourci pris ici). Les 84 occurrences remplacées par
les variables correspondantes via un script Node ponctuel (remplacement
littéral exact par fichier, pas de regex approximative) — 83 sur 84
automatiques, 1 corrigée manuellement (espacement différent de celui
attendu). **Volontairement pas touché** : `SimpleChart.tsx` (couleurs de
barres de graphique, pas du texte), `sharedStyles.ts` `BADGE_COLORS`
(paires fond+texte auto-contenues, contraste interne à la pastille,
indépendant du thème de la page — un système différent, pas concerné par
ce bug), et le fond du bouton "Fermer maintenant" de Paramètres
(`background:`, pas `color:` — texte déjà foncé dessus, non concerné).

**Vérifié dans le navigateur** : déclenché une vraie erreur de validation
et un vrai message "Enregistré." — couleur calculée confirmée
`rgb(185, 28, 28)` (= `#b91c1c`) en thème clair, `rgb(248, 113, 113)`
(= `#f87171`, valeur d'origine inchangée) en thème sombre après bascule en
direct sans rechargement, `rgb(134, 239, 172)` (= `#86efac`) pour un
message de succès en thème sombre. `pnpm run build` et les 20 tests
unitaires passent.

**Reste du rapport d'audit** (voir Artifact "WariBox Audit" pour le détail
complet) : aucune injection SQL, aucun XSS, aucun secret exposé, session
non persistée, hachage Argon2id partout, CSP Tauri correcte, OAuth Google
Drive en PKCE sans client secret — tout confirmé sain, rien à corriger. 12
largeurs d'écran vérifiées sans débordement (320px à 1200px, portrait et
paysage, y compris un cas non testé avant cette session : téléphone en
paysage 812×375). Un seul point encore en attente de confirmation
appareil réel : les zones système Android (voir entrée précédente,
2026-08-18).

### 2026-08-18 — Aucun fichier généré ne se sauvegardait sur Android (pas que les sauvegardes) — nouveau mécanisme natif

**Contexte** : suite du correctif "Choisir un dossier" cassé sur Android
(voir entrée du 2026-08-18 précédente sur le sujet) — le porteur du projet
signale que même le repli "Télécharger une sauvegarde maintenant" ne
fonctionne pas non plus sur son appareil réel.

**Cause racine, plus large que prévu** : `downloadBlob()` (blob URL +
`<a download>` + `.click()`, dupliqué dans **9 fichiers** de l'app pour
tous les documents générés — reçus, tickets, étiquettes, et les exports
PDF/Excel des rapports/comptabilité/devis) repose sur le mécanisme de
téléchargement du navigateur. Contrairement à un vrai Chrome, **le
composant WebView brut d'Android n'a aucun gestionnaire de téléchargement
intégré** — un clic sur un lien `<a download>` n'y produit simplement
aucun effet sans câblage natif dédié (`WebView.setDownloadListener` côté
Kotlin), absent de [MainActivity.kt](apps/desktop/src-tauri/gen/android/app/src/main/java/com/waribox/app/MainActivity.kt)
(scaffold minimal généré par `tauri android init`, voir entrée précédente).
**Donc le bug ne touchait pas que les sauvegardes : aucun document généré
(reçu, ticket, étiquette, rapport) n'était réellement récupérable sur
Android** avant ce correctif — la vérification précédente (qui concluait
"le téléchargement fonctionne") avait été faite dans un vrai Chrome
desktop avec un user-agent Android simulé, pas dans le vrai WebView
embarqué de Tauri, ce qui ne pouvait pas révéler ce problème spécifique au
moteur.

**Décision** : le porteur du projet a demandé la "vraie" solution (choix
de dossier natif) plutôt qu'un simple repli, à condition de ne rien casser
sur les autres plateformes — et d'étendre ça aux reçus/rapports, pas
seulement aux sauvegardes.

**Fait** — nouveau mécanisme natif via Tauri, strictement limité à Android
(desktop garde son flux existant, PWA/navigateur garde son flux existant —
aucun des deux n'est cassé, donc aucune raison d'y toucher) :
- Nouveau plugin [tauri-plugin-fs](https://v2.tauri.app) ajouté (`Cargo.toml`,
  enregistré dans [lib.rs](apps/desktop/src-tauri/src/lib.rs)) — absent du
  projet jusqu'ici (seul `tauri-plugin-dialog` était présent, utilisé
  uniquement pour le sélecteur de fichier `.exe`/`.msi` sur desktop).
  Permissions ajoutées dans
  [capabilities/default.json](apps/desktop/src-tauri/capabilities/default.json)
  (`fs:allow-write-file`/`allow-mkdir`/`allow-exists`, scope large `**` —
  même raisonnement et même précédent que `opener:allow-open-path` déjà
  présent : l'utilisateur choisit lui-même l'emplacement, pas de chemin
  prévisible à restreindre à l'avance) + `dialog:allow-save`.
- [packages/sync/src/nativeFolder.ts](packages/sync/src/nativeFolder.ts)
  (nouveau fichier) : `isAndroidTauriRuntime()` (même détection user-agent
  qu'`isDesktopTauriRuntime()` côté web, inversée), `pickNativeFolder(kind)`
  (sélecteur de dossier natif Android via Storage Access Framework, à
  travers `plugin-dialog` — une vraie fonctionnalité du système
  d'exploitation, contrairement à `showDirectoryPicker`), `writeNativeFile`
  (écrit dans le dossier déjà choisi, via `plugin-fs` + `@tauri-apps/api/path`
  pour joindre le chemin), `saveNativeDocument` (pour les documents
  ponctuels : écrit directement si un dossier "documents" est déjà
  configuré, sinon ouvre la boîte "Enregistrer sous" native de
  `plugin-dialog` — pas besoin d'avoir tout configuré à l'avance pour un
  premier export). Chemins mémorisés en `localStorage` (deux clés
  séparées, `backup` et `documents`) — plus simple que la persistance
  `IndexedDB` de `FileSystemDirectoryHandle` côté web (ici ce n'est qu'une
  chaîne de caractères, pas un objet complexe à sérialiser).
- [backupRunner.ts](apps/web/src/features/settings/backupRunner.ts) :
  `runLocalBackup` bascule sur ce nouveau chemin natif quand
  `isAndroidTauriRuntime()`, garde le chemin web existant sinon.
- [SettingsPage.tsx](apps/web/src/features/settings/SettingsPage.tsx) :
  le bloc "Sauvegarde locale" devient à 3 branches (web `showDirectoryPicker`
  sur desktop, natif sur Android, téléchargement de repli sur les autres
  navigateurs) au lieu de 2 — même apparence/textes que le flux desktop
  existant, juste un chemin natif au lieu d'un handle web. Nouveau bloc
  "Documents générés" (choix d'un dossier séparé pour reçus/tickets/
  étiquettes/rapports), visible uniquement sur Android.
- [apps/web/src/lib/saveFile.ts](apps/web/src/lib/saveFile.ts) (nouveau) :
  point d'entrée unique `saveGeneratedFile(blob, filename)` remplaçant les
  9 copies locales de `downloadBlob()` — bascule sur `saveNativeDocument`
  sur Android, garde le mécanisme blob-URL existant partout ailleurs.
  **32 points d'appel mis à jour** dans
  AccountingPage/ProductsPage/SalesHistoryPage/SalesPage/PurchasesPage/
  QuotesPage/ServiceOrdersPage/ReportsPage/SettingsPage (y compris le
  filet de sécurité "avant-import" de la restauration de sauvegarde, qui
  tournait sur toutes les plateformes sans distinction) — plusieurs
  fonctions d'export, jusqu'ici synchrones, sont passées `async` pour
  pouvoir `await` le nouvel appel.

**Vérifié** : `pnpm run build` (typecheck complet du monorepo) et les 20
tests unitaires passent. Vérifié dans le navigateur (desktop, seule
plateforme testable ici) : export PDF d'un rapport toujours fonctionnel
(blob de 3579 octets intercepté, mécanisme de téléchargement inchangé),
section "Documents générés" bien absente sur desktop (ne s'affiche que sur
Android), flux "Choisir un dossier" desktop inchangé — **aucune
régression détectée sur ce qui fonctionnait déjà**.

**Pas vérifiable dans cet environnement** : le chemin natif Android
lui-même (`plugin-dialog`/`plugin-fs` en conditions réelles — sélection
d'un dossier via Storage Access Framework, écriture dans un chemin
`content://`) ne peut être exercé que dans un vrai WebView Android, absent
de cet environnement de développement. Écrit au meilleur de la
documentation officielle Tauri v2 disponible, mais **nécessite un test sur
l'appareil réel du porteur du projet avant de considérer le sujet clos** —
même limite déjà rencontrée pour le correctif des zones système Android.
Si l'écriture via un chemin natif issu du sélecteur de dossier s'avère ne
pas fonctionner telle quelle (le mapping `content://` → écriture
`plugin-fs` est le point le plus incertain de ce correctif), la boîte
"Enregistrer sous" ponctuelle (`saveNativeDocument` sans dossier
préconfiguré) reste un filet de repli qui a de meilleures chances de
fonctionner nativement, SAF gérant lui-même l'écriture dans ce cas.

### 2026-08-18 — Le sélecteur de dossier natif Android n'existe pas : pivot vers une écriture directe dans Téléchargements

**Contexte** : le point signalé comme "pas vérifiable dans cet
environnement" de l'entrée précédente vient de trancher tout seul —
l'appareil réel du porteur du projet ("bluetasks") a rejeté l'appel
`pickNativeFolder` avec l'erreur exacte **"Folder picker is not
implemented on mobile"**, capture d'écran à l'appui.

**Cause racine** : contrairement à l'hypothèse de l'entrée précédente (qui
pariait sur Storage Access Framework via `plugin-dialog`), le sélecteur de
dossier de `@tauri-apps/plugin-dialog` (`open({ directory: true })`)
**n'est tout simplement pas implémenté sur mobile** — une limitation du
plugin Tauri lui-même, documentée nulle part de façon évidente au moment
d'écrire le correctif précédent, et qu'aucune configuration côté app
n'aurait pu contourner. Le sélecteur de fichier (`.exe`/`.msi`, desktop
uniquement, utilisé par "Installer une mise à jour") n'est pas concerné —
seul le mode `directory: true` est en cause.

**Décision** : abandon complet de l'idée "laisser choisir un dossier" sur
Android — puisque même le sélecteur natif s'avère indisponible, aucune
approche interactive ne peut être garantie sur cette plateforme. Écriture
directe et **sans aucune boîte de dialogue** dans le dossier Téléchargements
public de l'appareil, via `BaseDirectory.Download` de `@tauri-apps/plugin-fs`
— une fonctionnalité documentée et non-interactive du plugin (contrairement
au sélecteur de dossier, qui l'était mais cassé). Rejoint ce que le porteur
du projet avait déjà dit accepter en repli plus tôt dans ce chantier
("si il atterrit dans le dossier téléchargement je n'ai rien contre").

**Fait** — [packages/sync/src/nativeFolder.ts](packages/sync/src/nativeFolder.ts)
réécrit de zéro, **tout le concept de choix/mémorisation de dossier
supprimé** (`NativeFolderKind`, `loadNativeFolderPath`, `pickNativeFolder`,
`clearNativeFolderPath`, `writeNativeFile`, `saveNativeDocument` —
disparus). Ne reste que `isAndroidTauriRuntime()` (inchangée) et une
nouvelle fonction unique, `writeToAndroidDownloads(filename, bytes)` :
`writeFile(filename, bytes, { baseDir: BaseDirectory.Download })`, sans
dialogue, sans chemin à construire à la main.
- [capabilities/default.json](apps/desktop/src-tauri/capabilities/default.json) :
  portée `$DOWNLOAD/**` ajoutée aux permissions `fs:allow-write-file`/
  `allow-mkdir`/`allow-exists` (en plus du `**` déjà large existant), et les
  deux permissions de portée prédéfinies `fs:scope-download`/
  `fs:scope-download-recursive` ajoutées par précaution — `BaseDirectory.Download`
  résout un chemin interne à `plugin-fs`, pas nécessairement couvert par un
  simple `**` littéral selon comment ce chemin est comparé au scope. Le
  build Tauri (`tsc -b` + `vite build` du côté web, seule partie vérifiable
  dans cet environnement) valide déjà que rien côté TypeScript ne casse ;
  la validation du schéma de permissions Tauri lui-même (ces deux chaînes
  sont-elles de vrais identifiants v2 ?) ne peut être confirmée qu'au
  prochain `tauri android build` réel.
- [backupRunner.ts](apps/web/src/features/settings/backupRunner.ts) :
  `runLocalBackup` appelle directement `writeToAndroidDownloads` sur
  Android, plus de vérification "dossier déjà choisi" (il n'y a plus de
  dossier à choisir).
- [saveFile.ts](apps/web/src/lib/saveFile.ts) : `saveGeneratedFile` appelle
  `writeToAndroidDownloads` au lieu de l'ancien `saveNativeDocument` — les
  32 points d'appel existants (voir entrée précédente) n'ont pas eu besoin
  d'être retouchés, seul le point d'entrée a changé.
- [SettingsPage.tsx](apps/web/src/features/settings/SettingsPage.tsx) : le
  bloc "Sauvegarde locale" sur Android n'a plus qu'un texte d'information
  (`settings.backups.androidAutoLocation`, nouvelle clé) + le bouton
  "Sauvegarder maintenant", sans aucun état de dossier ni bouton "Choisir un
  dossier"/"Ne plus utiliser ce dossier". Le bloc entier "Documents
  générés" (choix d'un dossier séparé pour reçus/rapports) est supprimé —
  il n'y a plus rien à choisir, `saveGeneratedFile` écrit toujours au même
  endroit. Namespace i18n `settings.documents.*` (devenu mort, confirmé par
  recherche de `settings\.documents\.` dans `apps/web/src` : aucune
  correspondance) retiré des deux dictionnaires.
- Les flux desktop (`showDirectoryPicker`) et navigateur/PWA
  (téléchargement blob) ne sont pas touchés par ce pivot — seule la branche
  Android change.

**Vérifié** : `pnpm run build` (typecheck complet du monorepo, confirme
qu'aucune référence aux exports supprimés de `nativeFolder.ts` ne
subsiste nulle part ailleurs dans le code) et les 20 tests unitaires
passent. Comparaison de code directe (pas de nouvelle session navigateur)
confirmant que la branche desktop/PWA de `saveFile.ts`/`backupRunner.ts`
est restée octet pour octet identique à avant ce pivot.

**Pas vérifiable dans cet environnement** — comme pour le correctif
précédent, l'écriture réelle via `BaseDirectory.Download` sur un vrai
WebView Android ne peut être exercée que sur l'appareil du porteur du
projet. **Cette fois cependant, le mécanisme utilisé est une fonctionnalité
documentée et non-interactive de `plugin-fs`** (par opposition à un
sélecteur de dialogue dont le support mobile n'était pas garanti et s'est
avéré absent) — risque résiduel jugé plus faible, mais toujours à confirmer
sur l'appareil réel avant de considérer le sujet clos.

### 2026-08-27 — `BaseDirectory.Download` n'écrit PAS dans le dossier Téléchargements public : cause racine trouvée dans le code source de Tauri, vraie correction via MediaStore

**Contexte** : test réel du correctif précédent, cette fois sur BlueStacks
(émulateur Android sur PC, capture d'écran à l'appui) — la sauvegarde
locale est enregistrée en base avec le statut "Réussie" (donc
`writeToAndroidDownloads` ne lève aucune erreur), mais le fichier reste
introuvable nulle part sur l'appareil. Demande explicite du porteur du
projet de ne pas se contenter d'un nouveau pari : "inspecte bien ce bug et
resous une bonne fois pour toute avec la bonne méthodologie."

**Méthodologie cette fois** : au lieu de supposer le comportement de
`BaseDirectory.Download` par analogie avec desktop, lecture directe du
code source Rust/Kotlin des crates concernées, trouvées dans le cache
local de compilation Cargo (`~/.cargo/registry/src/.../tauri-2.11.5/`) —
donc la version exacte réellement utilisée par ce projet, pas une
supposition depuis la documentation publique.

**Cause racine, confirmée dans le code source** :
[`tauri-2.11.5/mobile/android/src/main/java/app/tauri/PathPlugin.kt:78-80`](https://docs.rs/tauri/2.11.5/) —
la commande native `getDownloadDir` (invoquée par
`BaseDirectory.Download` de `@tauri-apps/plugin-fs` sur Android) est
implémentée ainsi :
```kotlin
fun getDownloadDir(invoke: Invoke) {
    resolvePath(invoke, activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)?.absolutePath)
}
```
`getExternalFilesDir()` renvoie un dossier **privé à l'application**
(`/storage/emulated/0/Android/data/com.waribox.app/files/Download`), pas
le dossier Téléchargements public partagé
(`/storage/emulated/0/Download`) que l'utilisateur voit dans l'app
Fichiers. Sur Android 11+ (API 30+), `/Android/data/` est même masqué par
défaut du gestionnaire de fichiers système pour les autres apps ET pour
l'utilisateur — le fichier n'est donc trouvable par personne, alors que
l'écriture elle-même réussit sans la moindre erreur (d'où le statut
"Réussie" trompeur observé). C'est une limitation du résolveur de chemins
de Tauri lui-même sur Android — `BaseDirectory.Download` n'y a jamais
signifié "dossier Téléchargements public" comme sur desktop, contrairement
à l'hypothèse du correctif précédent.

**Vraie solution — MediaStore, le mécanisme officiellement recommandé par
Google pour ce cas depuis Android 10 (stockage cloisonné/scoped
storage)** : après recherche du paysage des plugins Tauri tiers pour
Android (`tauri-plugin-android-fs` par aiueo13, crate + package npm
`tauri-plugin-android-fs-api`, tous deux en version 29.0.0, compatible
avec `tauri ^2.8.2` déjà utilisé ici) et lecture de sa documentation Rust
réelle (docs.rs) et de ses déclarations TypeScript (`.d.ts` téléchargé et
lu directement, pas résumé par un outil de résumé automatique qui s'est
montré peu fiable sur cette tâche — plusieurs réponses tronquées/à côté
de la plaque pendant cette investigation) :
- Ce plugin écrit via `PublicStorage::create_new_file` (Rust) /
  `createNewPublicFile` (JS), qui insère réellement dans la collection
  MediaStore `Downloads` d'Android — visible par l'app Fichiers, les
  autres apps, et signalé par une notification système, exactement comme
  un vrai téléchargement de navigateur.
- **Aucune permission requise sur Android 10 et supérieur** (confirmé par
  le README : "this plugin does not add permissions to the application"
  par défaut) — MediaStore n'exige pas `WRITE_EXTERNAL_STORAGE` pour
  qu'une app insère ses propres fichiers.
- **Android 9 (API 28) et inférieur** (avant le stockage cloisonné —
  concerne notamment BlueStacks, dont l'image "P64" testée par le porteur
  du projet est une image Android 9 "Pie") : nécessite les permissions
  `WRITE_EXTERNAL_STORAGE`/`READ_EXTERNAL_STORAGE`, demandées
  automatiquement à l'exécution (`requestPermission`, activé par défaut
  dans `createNewPublicFile`) — mais leur déclaration dans
  `AndroidManifest.xml` doit être explicitement activée via le feature
  Cargo `legacy_storage_permission`, qui la génère automatiquement au
  build **uniquement** pour ces versions (aucun effet sur Android 10+).
  Confirmé dans la documentation Rust du crate (`PublicStorage::request_permission`,
  section "Version behavior").

**Fait** :
- [Cargo.toml](apps/desktop/src-tauri/Cargo.toml) : nouvelle dépendance
  `tauri-plugin-android-fs = { version = "29", features =
  ["legacy_storage_permission"] }`, ajoutée sous
  `[target.'cfg(target_os = "android")'.dependencies]` — ce crate ne
  supporte que Android (ses propres métadonnées Cargo l'indiquent
  explicitement : `windows/linux/macos/ios = none`), donc pas question de
  la mettre en dépendance normale au risque de casser le build desktop.
- [lib.rs](apps/desktop/src-tauri/src/lib.rs) : `.plugin(tauri_plugin_android_fs::init())`
  ajouté, mais seulement sous `#[cfg(target_os = "android")]` — la variable
  `builder` est construite en deux temps (commun, puis enrichi
  conditionnellement) plutôt qu'en un seul chaînage, pour permettre cette
  branche conditionnelle proprement.
- **Nouveau fichier** [capabilities/android.json](apps/desktop/src-tauri/capabilities/android.json) :
  capacité séparée avec `"platforms": ["android"]` (champ du schéma ACL
  Tauri v2 qui restreint une capacité à une liste de plateformes — vérifié
  dans la doc officielle avant de l'utiliser), portant la permission
  `android-fs:default` (préfixe déduit du nom `"android-fs"` passé à
  `tauri::plugin::Builder::new(...)` dans le code source du plugin, pas
  deviné). Fichier séparé plutôt qu'ajout dans `default.json` : ce dernier
  s'applique à toutes les plateformes (desktop compris), et une permission
  inconnue du crate `tauri-plugin-android-fs` (absent du build desktop)
  y ferait échouer la validation du schéma ACL au build Windows. Tauri
  charge automatiquement tous les fichiers du dossier `capabilities/` sans
  liste explicite dans `tauri.conf.json` ici, donc aucun câblage
  supplémentaire nécessaire.
- [capabilities/default.json](apps/desktop/src-tauri/capabilities/default.json) :
  les ajouts `$DOWNLOAD/**`/`fs:scope-download`/`fs:scope-download-recursive`
  du correctif précédent (pour l'hypothèse `BaseDirectory.Download`,
  maintenant caduque) retirés — plus aucun code n'utilise
  `@tauri-apps/plugin-fs` pour cet usage, les garder aurait été un vestige
  trompeur.
- [packages/sync/package.json](packages/sync/package.json) : nouvelle
  dépendance `tauri-plugin-android-fs-api` (même version `29.0.0` que le
  crate Rust, pour rester synchronisé).
- [packages/sync/src/nativeFolder.ts](packages/sync/src/nativeFolder.ts) :
  `writeToAndroidDownloads(filename, bytes)` réécrit pour appeler
  `createNewPublicFile(PublicGeneralPurposeDir.Download, filename, null)`
  puis `writeFile(uri, bytes)` (import dynamique, même style que le reste
  du fichier) — `mimeType: null` laisse le plugin l'inférer de l'extension
  du nom de fichier plutôt que de faire remonter ce paramètre à travers
  tous les appelants. Signature de la fonction inchangée, donc **aucun
  appelant** (`backupRunner.ts`, `saveFile.ts`) n'a eu besoin d'être
  retouché — seul le corps de la fonction change.
- Historique complet des deux tentatives précédentes conservé dans le
  commentaire en tête de `nativeFolder.ts`, pour que la prochaine session
  qui retouche ce fichier comprenne pourquoi une approche aussi
  raisonnable que `BaseDirectory.Download` ne fonctionnait pas — sans
  cette trace, la tentation de revenir dessus (ça semble être la bonne
  API standard) serait grande.

**Vérifié** : `pnpm run build` (typecheck complet du monorepo, y compris
la résolution du nouveau package `tauri-plugin-android-fs-api`) et les 20
tests unitaires passent. **Build Windows complet** (`pnpm run
build:desktop`) : succès, MSI + NSIS produits — confirme que la nouvelle
dépendance Android-only n'est ni compilée ni ne casse quoi que ce soit
sur ce target (le journal de build ne montre aucune étape "Compiling
tauri-plugin-android-fs" pour le binaire desktop, seulement pour les 4
cibles Android). **Build Android complet** (`tauri android build`) :
succès, APK + AAB produits — c'est la vérification la plus importante de
cette session, car elle valide que `android-fs:default` est un
identifiant de permission réel reconnu par le schéma ACL Tauri v2 et que
le champ `"platforms": ["android"]` de `capabilities/android.json` est
accepté (une erreur sur l'un ou l'autre aurait fait échouer ce build avec
une erreur de validation de schéma, pas une erreur silencieuse). Le crate
`tauri-plugin-android-fs` et sa dépendance transitive `sync_async` se
compilent sans erreur pour les 4 architectures (aarch64, armv7, i686,
x86_64), la partie Kotlin du plugin compile aussi (un seul avertissement
de dépréciation Java sur `WEBP`, sans rapport avec ce correctif).

**Pas vérifiable dans cet environnement** : comme pour les deux tentatives
précédentes, l'écriture réelle dans MediaStore sur un vrai appareil/
émulateur Android ne peut être exercée que là-bas. **Cette fois la
confiance repose sur une lecture directe du code source de la solution
(Tauri lui-même pour comprendre la cause, le plugin tiers pour la
correction) plutôt que sur une supposition non vérifiée** — mais reste,
par nature, à confirmer par un test réel avant de considérer le sujet
clos. Point de vigilance signalé au porteur du projet : demande de
tester spécifiquement sur BlueStacks (Android 9 probable, "P64") pour
exercer le chemin `legacy_storage_permission` (demande de permission à
l'exécution), pas seulement sur le Samsung A14 (Android 13, chemin
MediaStore direct sans permission) — les deux chemins de code sont
différents et doivent être validés séparément.

**Suivi immédiat — permission ACL manquante, trouvée dès le premier test
réel** : test sur BlueStacks, erreur affichée directement dans l'UI (pas
un échec silencieux cette fois) : `Command plugin:android-fs|write_file
not allowed by ACL`. Cause : `android-fs:default` résout vers
`android-fs:all-without-delete`, dont la description exacte dans le
schéma généré par Tauri est *"This enables all commands except those that
delete existing entries (**such as remove, truncate, copy or write**)"* —
`write_file` y est explicitement classé à part de `create_new_file`
(seule la création d'un nouveau fichier est couverte par le set
`default`, pas l'écriture de son contenu). Trouvé en lisant directement
[gen/schemas/mobile-schema.json](apps/desktop/src-tauri/gen/schemas/mobile-schema.json)
(généré par le build précédent, donc la vérité exacte pour la version
29.0.0 réellement utilisée) plutôt qu'en re-devinant depuis la doc
publique. **Corrigé** : [capabilities/android.json](apps/desktop/src-tauri/capabilities/android.json)
ajoute explicitement `android-fs:allow-create-new-public-file` et
`android-fs:allow-write-file` en plus de `android-fs:default` (ACL
additive, aucun risque à lister les deux). Rebuild Android confirmé :
`gen/schemas/capabilities.json` (l'ACL réellement embarquée dans l'APK)
contient bien `android-fs:allow-write-file` après ce correctif — nouvel
APK envoyé au porteur du projet pour un second test réel.

### 2026-08-28 — Bug persistant de texte de pied de ticket coupé : le calibrage par nombre de caractères était une hypothèse fragile, remplacé par une mesure réelle jsPDF

**Contexte** : après confirmation que la sauvegarde Android fonctionne
(entrée précédente), le porteur du projet signale un texte encore coupé
sur le bon de dépôt PDF généré ("Conservez ce ticket, il vous sera
demandé au retrait.") — capture d'écran à l'appui, texte tronqué
symétriquement des deux côtés (~5 caractères manquants au début, ~5 à la
fin). Reproduit une seconde fois sur un ticket différent (contenu
d'articles et montants différents), avec le **même point de coupure
exact** — écarte l'hypothèse initiale d'un cache de service worker
obsolète (suggérée en premier lieu, mais un cache aléatoirement périmé
n'aurait pas dû produire un point de coupure aussi identique deux fois
de suite sur du contenu différent).

**Investigation** : le correctif du 2026-08-15 (voir plus haut) avait
déjà ajouté `wrapText`/`pushWrapped` à
[receiptPdf.ts](packages/printer/src/receiptPdf.ts), avec une décision
de retour à la ligne basée sur `text.length <= columns` — une hypothèse
implicite que la taille de police calculée (`usableWidthMm / columns /
COURIER_MM_PER_PT`) fait *exactement* correspondre `columns` caractères
à `usableWidthMm`, donc que n'importe quelle chaîne plus courte que
`columns` caractères tient forcément dans la largeur utile. Vérifié
mathématiquement avec `doc.getTextWidth()` (la vraie métrique jsPDF, pas
une estimation) sur les 45 valeurs possibles de `columns` (20 à 64, la
plage autorisée par la validation de Paramètres) : cette hypothèse est
correcte à ±quelques dixièmes de mm pour la plupart des valeurs, mais
tombe pile dans une zone limite risquée pour un réglage personnalisé de
"Format du ticket" proche de 53 caractères (la longueur exacte de la
phrase de pied de ticket) — une chaîne de test.length<=columns peut alors
soit tenir de justesse, soit déborder légèrement selon des écarts
d'arrondi, **sans aucune marge de sécurité**. Le porteur du projet utilise
un réglage personnalisé sur son compte de test ("Krat Business") — la
valeur exacte n'a pas été confirmée, mais le point de coupure identique
et reproductible pointe vers un réglage fixe dans cette zone à risque
plutôt qu'un problème aléatoire.

**Fait — remplacement complet de l'heuristique par nombre de caractères
par une mesure réelle** :
- Nouvelle fonction `createMeasurer(widthMm, fontSize)` : crée un
  document jsPDF jetable (jamais rendu, seulement utilisé pour
  `getTextWidth`) configuré à la police/taille réellement utilisée pour
  le rendu final.
- `wrapText`/`pushWrapped` prennent maintenant une fonction `measure:
  (text) => number` et une largeur maximale en mm (`maxWidthMm`) au lieu
  de `columns` — la décision de couper une ligne se base désormais sur
  la **même métrique que celle utilisée par jsPDF pour positionner le
  texte**, éliminant l'hypothèse de correspondance caractères↔mm.
- **Marge de sécurité de 10%** (`WRAP_SAFETY_MARGIN = 0.9`) appliquée à
  la largeur utile pour la décision de retour à la ligne — filet de
  sécurité supplémentaire, au cas où un écart de rendu existe entre
  l'environnement de développement (où toutes les mesures ci-dessus ont
  été vérifiées correctes) et le moteur WebView réel de l'appareil du
  porteur du projet, qui n'a pas pu être testé directement dans cette
  session. Coût : au pire une ligne de plus occasionnellement, largement
  préférable à un texte coupé.
- Les lignes à largeur fixe déjà garanties exactement `columns`
  caractères par construction (séparateurs, lignes d'article combinées
  via `padLine`) **ne sont pas concernées** — elles restent basées sur le
  nombre de caractères, cette calibration précise étant confirmée exacte
  par la mesure (`doc.getTextWidth('-'.repeat(columns))` correspond très
  précisément à `usableWidthMm`, vérifié pour tout `columns` de 20 à 64).
- Appliqué identiquement à `buildReceiptPdf` (reçu de vente) et
  `buildServiceOrderTicketPdf` (bon de dépôt), les deux partageant cette
  infrastructure.

**Vérifié** : rebuild du module en direct dans le navigateur (import
`/@fs/...` du fichier source, pas de bundle mis en cache) avec le
contenu exact du ticket signalé par le porteur du projet — confirmé
qu'avec l'ancienne logique, `columns=53` à `58` ne retournait à la ligne
à aucun moment (reproductible), et qu'avec la nouvelle logique + la
marge de 10%, ces mêmes valeurs déclenchent maintenant correctement le
retour à la ligne. `pnpm run build` et les 20 tests unitaires passent.

**Pas vérifiable dans cet environnement** : le point précis qui a causé
le débordement réel sur l'appareil du porteur du projet (écart de mesure
exact entre jsPDF ici et le moteur de rendu WebView réel, ou simplement
un réglage `columns` proche de 53 combiné à l'absence totale de marge de
sécurité dans l'ancien code) n'a pas pu être confirmé avec certitude —
la nouvelle logique corrige le bug **par construction** dans les deux
cas (mesure réelle au lieu d'une estimation, plus une marge de 10%), donc
la correction devrait tenir indépendamment de la cause exacte, mais
nécessite malgré tout une confirmation sur l'appareil réel.

### 2026-09-04 — Mode réseau (Solo/Réseau local/Cloud) : fondation transport Master↔Worker (Phase 1)

**Contexte** : nouveau chantier, inspiré d'une architecture développée en
parallèle par le porteur du projet sur une autre app (Fougag, Flutter) —
trois modes (Solo/Réseau local/Cloud), rôle Master (héberge)/Worker (se
connecte) modifiable à chaud, pairage par QR. Avant de coder quoi que ce
soit, une série de questions a permis d'acter les règles métier propres à
WariBox (différentes de Fougag sur plusieurs points) :

1. Le rôle **Master est toujours sur PC** (desktop Tauri), jamais Android/PWA.
2. Un Worker déconnecté du Master **continue à fonctionner** (ventes,
   mouvements de stock, dépenses — offline-first préservé) et se
   resynchronisera au retour du réseau (mécanisme de sync **pas encore
   construit**, voir Phase 2 ci-dessous) ; en revanche, **les modifications
   de catalogue/paramètres/utilisateurs ne sont possibles que connecté au
   Master** — pas d'édition hors-ligne de ces données, donc pas de conflit
   à arbitrer dessus.
3. Rôle réseau (Master/Worker) et permission utilisateur (Gérant/Vendeur/...)
   sont indépendants : le gérant peut se connecter depuis un Worker (son
   téléphone) avec son compte habituel.
4. Un appareil qui a déjà des données Solo et rejoint un réseau **archive
   (export) puis repart à zéro** côté réseau — pas de fusion automatique.
   Réutilise le mécanisme de sauvegarde déjà existant (`packages/sync`),
   pas un nouveau système de migration de données.
5. **Sécurité réseau local différente de Fougag** : Fougag sécurise sa
   connexion via TLS + certificat auto-signé épinglé par empreinte côté
   client (possible en Dart, `dart:io` expose un hook de validation de
   certificat overridable). Un Worker WariBox tourne en JS
   (navigateur/WebView) — cette plateforme ne permet PAS à du code
   applicatif de contourner la validation TLS standard, donc un `wss://`
   avec certificat auto-signé serait simplement refusé par le navigateur.
   Décision : **`ws://` en clair sur le réseau local, protégé par un jeton
   de pairage secret** transmis via le QR, vérifié par le Master à la
   connexion (avant tout autre traitement) — fonctionne identiquement sur
   PWA/Tauri desktop/Tauri Android, sans code natif côté Worker.

**Périmètre de cette Phase 1** : uniquement la fondation transport (rôle
d'appareil, pairage QR, connexion Master↔Worker, écrans de statut).
**Aucune donnée métier ne transite encore par le réseau** — pas de
réplication ventes/stock, pas de mutation catalogue via RPC au Master.
Même séquencement que Fougag, qui a lui-même construit son "Étape 3" comme
pur transport avant d'y faire transiter la moindre donnée.

**Fait** :
- **[packages/network](packages/network)** (nouveau package, même patron
  que `packages/sync` — pas de build, consommé comme source TS) :
  `WsMessage`/`WsMessageTypes` (enveloppe type/payload/correlationId/
  timestamp, types `hello`/`helloAck`/`ping`/`pong`/`error`/`disconnect` —
  extensible sans rupture pour la suite) et `MasterPairingPayload`
  (contenu du QR : masterId/masterName/host/port/token, `tryDecode` renvoie
  `null` sur contenu invalide plutôt que de lever, un QR scanné peut être
  n'importe quoi). 18 tests vitest.
- **[apps/desktop/src-tauri/src/network.rs](apps/desktop/src-tauri/src/network.rs)**
  (nouveau) : serveur WebSocket du Master sur `tokio`/`tokio-tungstenite`
  (déjà des dépendances transitives de Tauri). Écoute TCP brute (`ws://`),
  vérifie le jeton sur le tout premier message (`hello`) de chaque
  connexion — fermée immédiatement si invalide, avant tout relais au
  frontend. Chaque connexion/message est ensuite relayé tel quel au
  frontend JS via un événement Tauri (`network:master-event`) —
  **aucune logique métier en Rust**, juste de la plomberie réseau (matché
  ligne à ligne sur ce que fait `MasterWebSocketServer` côté Fougag).
  Commandes Tauri : `network_start_master`/`network_stop_master`/
  `network_send_to_worker`/`network_broadcast`/`network_local_ip`.
  Nouvelles dépendances Cargo : `tokio` (features explicites, déjà résolu
  par Tauri), `tokio-tungstenite`, `futures-util`, `rand`,
  `local-ip-address`. Aucune entrée de capacité ACL nécessaire (ce sont des
  commandes de l'app, pas d'un plugin tiers — seul `android-fs` en avait
  besoin).
- **`apps/web/src/stores/deviceIdentity.ts`/`deviceRole.ts`** (nouveaux,
  même patron que `language.ts`/`theme.ts`) : identité (`deviceId` généré
  une seule fois et persisté — contrairement au tout premier jet de ce
  mécanisme côté Fougag, qui régénérait un id à chaque montage d'écran,
  corrigé plus tard dans son historique ; autant partir directement sur la
  bonne version ici) et rôle réseau (`master`/`worker`/`null`=Solo), tous
  deux en `localStorage` — pas une donnée métier, jamais en SQLite/répliqué,
  exactement comme la langue ou le thème.
- **`apps/web/src/features/network/`** (nouveau) : `useMasterServer`
  (démarre le serveur Rust via `invoke`, écoute les événements, traite
  `hello`→`helloAck`/`ping`→`pong` côté JS, maintient la liste des Workers
  connectés) et `useWorkerConnection` (`WebSocket` sortant natif — aucune
  dépendance native nécessaire côté Worker, contrairement au Master qui
  doit écouter un socket ; machine d'état idle/connecting/connected/error/
  disconnected avec timeout de handshake et reconnexion manuelle).
  `NetworkSection.tsx` compose le tout, **réutilise
  `BarcodeCameraScanner.tsx` telle quelle pour scanner le QR** (le
  composant gère déjà `qr_code` dans ses formats reconnus, aucun nouveau
  composant caméra nécessaire) + repli de saisie manuelle (host/port/jeton).
  Nouvelle dépendance `qrcode` (génération, pas lecture) pour l'affichage
  du QR côté Master. Intégré dans Paramètres (nouvelle carte, après
  Multi-boutique).
- Clés i18n `network.*` (fr/en) — le chantier bilinguisme reste intégral,
  aucun texte en dur ajouté.

**Vérifié** : `pnpm run build` (monorepo complet) et `pnpm run test` (38
tests, dont les 18 nouveaux de `packages/network`) passent sans régression.
`cargo check` puis un **build desktop release complet**
(`pnpm run build:desktop`, MSI + NSIS produits) confirment que le nouveau
module Rust compile proprement, pas seulement en mode debug. Dans le
navigateur (web/PWA, seule plateforme testable dans cet environnement) :
le bouton "Devenir Maître" est bien absent (masqué par
`isDesktopTauriRuntime()`, déjà utilisé ailleurs dans le projet pour ce
même genre de restriction), le rôle Worker s'affiche et fonctionne en FR
et EN, et une tentative de connexion vers une adresse injoignable transite
correctement par "Connexion en cours..." puis "Erreur" (confirme que la
machine d'état de `useWorkerConnection` répond bien aux événements
`onclose`/timeout réels d'un WebSocket, pas seulement en théorie). Aucune
erreur console inattendue (seule celle, attendue, du WebSocket refusé).

**Pas vérifiable dans cet environnement** : un vrai appariement Master
(desktop réel) ↔ Worker (second appareil) bout en bout — nécessite de
lancer l'exécutable buildé sur un vrai poste et un second appareil (PWA ou
Android) pour scanner le QR en conditions réelles. À faire par le porteur
du projet avant de considérer cette Phase 1 close.

**Pas fait / laissé pour les phases suivantes (pas anticipé en détail pour
ne pas figer des décisions avant d'avoir vu cette fondation tourner)** :
- **Phase 2** : réplication des données append-only (ventes, mouvements de
  stock, dépenses) entre Worker et Master — le point 2 ci-dessus
  (fonctionnement hors-ligne d'un Worker) n'est pour l'instant vrai que
  parce que chaque appareil garde sa propre base SQLite locale complète
  (comme en Solo) ; encore aucun mécanisme ne fait réellement remonter/
  redescendre ces données une fois reconnecté.
- **Phase 3** : mutations catalogue/paramètres passées en RPC au Master
  (le Worker envoie la demande, le Master l'exécute via `packages/core`
  avec les permissions de l'utilisateur demandeur, puis redistribue le
  résultat accepté à tous les Workers connectés) — voir point 2 ci-dessus.
- **Import manuel côté Master** d'un export Solo (point 4 ci-dessus) — pas
  encore construit, viendra avec la Phase 2/3 une fois qu'il y a une vraie
  base réseau dans laquelle importer.
- **mDNS/auto-découverte** : différé, le QR suffit et fonctionne
  identiquement sur les 3 plateformes pour cette étape.
- **Mode Cloud** : non commencé, comme Fougag qui l'a laissé
  volontairement `Unimplemented` faute de contrat d'API serveur réel à
  spécifier contre (WariBox n'a pas plus de backend cloud existant).
- Persistance de l'état "serveur démarré" entre rechargements de page côté
  Master (si l'utilisateur recharge l'onglet Paramètres pendant que le
  serveur tourne, l'UI perd le lien vers le serveur Rust déjà actif côté
  natif — pas testé, potentiel écart mineur à vérifier en Phase 2).

### 2026-09-04 — Mode réseau, Phase 1b : découverte automatique du Master (mDNS + balayage réseau)

**Contexte** : suite immédiate de la Phase 1 (fondation transport, voir
entrée précédente) — question du porteur du projet : un Worker peut-il
retrouver le Master tout seul sur le réseau, plutôt que de dépendre du QR
à chaque fois ? Choix retenu après présentation des options (mDNS
Tauri-only vs balayage réseau universel) : **les deux**, en complément
l'un de l'autre.

**Cadrage important, acté avant de coder** : ni le mDNS ni le balayage ne
remplacent le QR pour le **tout premier appairage** — les deux ne font que
retrouver une adresse IP, jamais le jeton secret. Leur vraie valeur est de
**reconnecter automatiquement un Worker déjà apparié** dont le Master a
changé d'adresse IP (redémarrage routeur, bail DHCP renouvelé...), sans
repasser par le QR. Le jeton déjà connu reste utilisé pour valider tout
candidat trouvé via le handshake `hello`/`helloAck` existant — la seule
présence mDNS ou un port ouvert ne suffit jamais.

**Recherche de faisabilité faite avant d'écrire le code métier** (pas
supposée, comme le porteur du projet l'avait explicitement demandé pour un
sujet précédent) : la crate `mdns-sd` (0.11.5) a été testée dans un projet
Cargo isolé (scratchpad, jamais dans le dépôt) — annonce + résolution en
conditions réelles sur l'interface Wi-Fi de la machine de développement.
**Piège trouvé pendant ce test** : `127.0.0.1` ne fonctionne PAS comme
adresse annoncée (aucune résolution mDNS), alors que la vraie IP
d'interface (`local_ip_address::local_ip()`, déjà une dépendance depuis la
Phase 1) fonctionne — sans ce test, ce piège serait passé inaperçu jusqu'à
un test réel sur le terrain.

**Fait** :
- **Port fixe du Master** — `DEFAULT_MASTER_PORT` (51823) dans
  [network.rs](apps/desktop/src-tauri/src/network.rs), exposé par la
  nouvelle commande `network_default_port()` (source de vérité unique côté
  Rust, lue par le JS) — nécessaire pour que le balayage réseau sache sur
  quel port sonder chaque adresse (le port choisi par l'OS, `port: 0`
  utilisé en Phase 1, ne s'y prêtait pas). Pas de repli automatique sur un
  autre port si déjà occupé — cas rare sur le PC dédié d'un commerce,
  l'erreur de bind remonte telle quelle.
- **mDNS côté Master** (`network.rs`) : nouvelle dépendance Cargo
  `mdns-sd = "0.11"`. `network_start_master` annonce désormais le service
  (`_waribox._tcp.local.`, propriétés TXT `name`/`masterId`) une fois le
  port lié ; `network_stop_master` désenregistre et arrête le daemon.
  Best-effort : un échec d'annonce (interface indisponible...) n'empêche
  jamais le serveur WebSocket de démarrer, le QR reste toujours la voie de
  secours.
- **mDNS côté Worker** — nouveau fichier
  [discovery.rs](apps/desktop/src-tauri/src/discovery.rs) (Tauri
  uniquement : desktop-worker ou Android, pas de rapport avec la
  restriction "Master = desktop only", qui ne concerne que l'hébergement).
  `network_start_discovery(targetMasterId)`/`network_stop_discovery` :
  parcourt les résolutions mDNS, filtre sur la propriété TXT `masterId`
  (jamais "un Master WariBox quelconque" — uniquement celui déjà apparié),
  relaie au frontend via l'événement `network:discovery-event`.
- **Balayage réseau** — nouveau fichier
  [lanScan.ts](apps/web/src/features/network/lanScan.ts), pur JS/DOM,
  fonctionne identiquement sur PWA/Tauri desktop/Tauri Android :
  `detectLocalIPv4()` (technique standard des candidats ICE WebRTC, sans
  serveur STUN), `probeHost()` (WebSocket jetable, valide via
  hello/helloAck, n'affecte jamais l'état de `useWorkerConnection`),
  `scanForMaster()` (sonde les 254 adresses du /24 détecté, par lots de 24).
- **`useWorkerConnection`** : nouvelle fonction `searchForMaster()` —
  lance mDNS (si Tauri) et le balayage en parallèle, le premier des deux à
  valider un candidat gagne ; nouveaux états `searching`/`searchError`.
  Utilisable seulement si `lastPayload` existe (un appareil jamais apparié
  n'a pas de jeton à réutiliser).
- **[NetworkSection.tsx](apps/web/src/features/network/NetworkSection.tsx)** :
  bouton "Rechercher le Maître sur le réseau" dans la vue Worker (visible
  uniquement si déjà apparié une fois), à côté de "Se reconnecter" (qui
  retente juste la dernière adresse connue, sans balayage). Clés i18n
  `network.worker.search*`/`errors.searchFailed` (fr/en).

**Vérifié** : `pnpm run build` + `pnpm run test` (aucune régression) ;
`cargo check` puis un **second build desktop release complet**
(`pnpm run build:desktop`, MSI + NSIS produits, ~2min16 de compilation)
confirment que `mdns-sd` et les nouveaux modules compilent proprement en
production. Dans le navigateur (PWA, seule plateforme testable ici) :
après une tentative de connexion manuelle échouée (donc `lastPayload`
défini), le bouton "Rechercher..." apparaît bien, le déclenche correctement
(mDNS ignoré car hors Tauri, balayage tenté), et affiche le message
d'échec traduit ("Maître introuvable...") une fois épuisé — sans exception
JS ni blocage de l'UI, le bouton redevient cliquable ensuite. Confirmé en
FR et EN.

**Pas vérifiable dans cet environnement** : le vrai scénario cible
(Worker Tauri déjà apparié, Master change d'IP, "Rechercher..." le
retrouve via mDNS ou balayage) nécessite deux appareils physiques sur le
même réseau — même limite que la Phase 1. Le test de faisabilité mDNS
(scratchpad) confirme que le mécanisme Rust fonctionne sur cette machine,
mais pas le flux complet Worker→Master via l'appli elle-même.

**Pas fait / laissé pour plus tard** :
- Détection WebRTC de l'IP locale non fiable sur tous les navigateurs
  (Firefox masque ces candidats depuis 2021) — traité comme un simple
  "pas de suggestion" (bascule silencieuse sur mDNS seul si Tauri, sinon
  échec propre), pas une régression à corriger.
- Toujours pas de synchronisation de données métier (Phase 2, voir
  entrée précédente) — cette Phase 1b ne fait qu'améliorer la
  reconnexion, elle ne rapproche pas de la réplication ventes/stock.

### 2026-09-04 — Mode réseau, Phase 2 : réplication des ventes, du stock et des dépenses

**Contexte** : suite des Phases 1/1b (transport + découverte, voir entrées
précédentes) — "engage la phase 2" demandé explicitement par le porteur du
projet, avec le périmètre "Ventes + Stock + Dépenses ensemble" (les trois en
une passe, plutôt que Ventes seule d'abord) suite à une question de cadrage.

**Trois découvertes faites en lisant le code réel avant d'écrire quoi que ce
soit**, qui ont changé le périmètre par rapport à une lecture superficielle
(voir le plan détaillé, toujours dans `.claude/plans/` au moment d'écrire
cette entrée) :
1. Une vente touche 7 tables en une transaction (sales, sale_items,
   stock_movements, payments, customer_credits, loyalty_transactions,
   parfois customers) — la réplication devait se faire par "effet complet
   d'une opération", pas table par table.
2. `addManualStockEntry`/`recordStockLoss`/`transferStock`
   ([StockService.ts](packages/core/src/services/StockService.ts)) et
   `createExpense` ([ExpensesService.ts](packages/core/src/services/ExpensesService.ts))
   n'utilisaient PAS `withTransaction` — gap déjà pressenti dans les pistes
   du journal, comblé ici comme prérequis mécanique (pas juste une bonne
   pratique) pour pouvoir répliquer leur résultat comme un tout atomique.
3. Un Worker qui rejoint le réseau (décision Phase 1 : archive puis repart à
   zéro) n'a aucun catalogue — sans un instantané initial (produits,
   emplacements, boutiques, clients, fournisseurs, utilisateurs), rien à
   référencer. Confirmé avec le porteur du projet : ajouté dans cette même
   passe (téléchargement à sens unique, une seule fois à la connexion — pas
   une synchronisation continue, qui reste la Phase 3/RPC catalogue).

**Décision d'architecture rejetée puis remplacée, à ne pas retenter sans
relire ce paragraphe** : la capture générique du SQL brut exécuté pendant
une transaction a été envisagée (éviter d'écrire un événement par
opération) puis explicitement écartée — elle demanderait de deviner, par
coïncidence numérique, qu'un paramètre d'une requête référence
l'identifiant généré par une requête précédente de la même transaction ; un
faux positif corromprait silencieusement des données (ex : une quantité de
vente qui vaudrait par hasard le même nombre que l'id d'une vente toute
jeune). Remplacé par des événements **explicitement construits** à partir
des lignes réellement créées (déjà obtenues via `.returning()` dans le
code existant) — plus de code par opération, mais aucune ambiguïté.

**Le problème central résolu — identifiants locaux incomparables entre
appareils** : chaque appareil garde ses propres compteurs auto-incrémentés
(la Phase 1 a déjà établi que ce n'est pas un proxy réseau, chaque appareil
a sa base locale complète). Solution : colonne **`sync_id` (UUID)** ajoutée
à `sales`/`sale_items`/`payments`/`stock_movements`/`stock_batches`/
`customer_credits`/`loyalty_transactions`/`customers`/`expenses` — c'est
elle qui voyage dans les événements, jamais l'id local brut ; un appareil
qui reçoit un événement crée sa propre ligne (son propre id auto-incrémenté)
mais lui attribue le même `sync_id`, et résout les références croisées en
cherchant l'id local correspondant à ce `sync_id`. Tout ce qui est
**catalogue** (variantId, locationId, storeId, userId) reste en revanche un
id local brut, volontairement : ces tables n'ont qu'un seul écrivain (le
Master, via l'instantané) tant que la Phase 3 n'existe pas, donc les ids
correspondent déjà des deux côtés — pas de traduction nécessaire.

**Fait** :
- **Migration** (`id: 3` dans [client.ts](packages/database/src/client.ts)) :
  `sync_id TEXT` + index unique partiel sur les 9 tables listées ci-dessus ;
  3 nouvelles tables d'infrastructure
  ([schema/sync.ts](packages/database/src/schema/sync.ts)) : `__sync_log`
  (journal append-only faisant autorité, tenu par le Master, assigne le
  `seq` de chaque événement), `__sync_outbox` (file d'attente persistée des
  événements créés localement par un Worker, en attente d'envoi — survit à
  un redémarrage de l'app), `__sync_state` (watermark `lastAppliedSeq` du
  Worker).
- **`packages/core/src/sync/`** (nouveau dossier) :
  - `syncEvents.ts` — types des 5 événements (`sale.created`/
    `stockEntry.created`/`stockLoss.created`/`stockTransfer.created`/
    `expense.created`) + pub/sub minimal (`emitSyncEvent`/`onSyncEvent`),
    sans dépendance réseau (apps/web s'abonne pour router vers le réseau —
    même séparation des responsabilités que le reste du projet).
  - `applyRemoteEvents.ts` — applique un événement reçu à la base locale,
    idempotent (vérifie le `sync_id` racine avant d'écrire), **sans
    vérification de permission** (la confiance vient du jeton de pairage
    déjà validé à la connexion, pas d'une nouvelle autorisation par
    événement — documenté explicitement dans le code, pas un oubli).
  - `snapshot.ts` — `buildCatalogSnapshot`/`applyCatalogSnapshot` : instantané
    du catalogue, ids recopiés tels quels côté Worker (vide d'abord les
    tables cibles, écrasant les valeurs par défaut du bootstrap standard —
    un Worker "reparti à zéro" a par exemple déjà sa propre "Boutique
    principale" à remplacer, pas à cumuler).
  - `syncStore.ts` — accès typé aux 3 tables d'infrastructure
    (`appendToSyncLog`/`listSyncLogSince`/`getMaxSyncSeq`/`enqueueOutbox`/
    `listPendingOutbox`/`markOutboxSent`/`getLastAppliedSeq`/`setLastAppliedSeq`).
- **`createSale`** ([SalesService.ts](packages/core/src/services/SalesService.ts)) :
  génère un `syncId` pour chaque ligne créée (vente, lignes, mouvements de
  stock, paiement, créance, transactions de fidélité, nouveau client de
  passage éventuel), construit l'événement complet, l'émet **après** le
  commit de `withTransaction` (jamais depuis l'intérieur — un rollback
  après émission laisserait un événement fantôme). Forme de retour
  inchangée (`sale` toujours seul renvoyé) — aucun appelant existant à
  modifier. `consumeStockFefo` renvoie maintenant les mouvements créés
  (au lieu de `void`) pour que `createSale` puisse les inclure dans
  l'événement. `redeemPoints`/`earnPoints`
  ([LoyaltyService.ts](packages/core/src/services/LoyaltyService.ts))
  renvoient maintenant la ligne `loyalty_transactions` créée (au lieu de
  respectivement le client mis à jour et `void`) — aucun appelant existant
  n'utilisait la valeur de retour, changement sans risque.
- **Stock/Dépenses** : les 4 fonctions du point 2 ci-dessus enveloppées
  dans `withTransaction` + construction/émission de leur événement, même
  patron que `createSale`.
- **`packages/network`** : 4 nouveaux types de message
  (`sync`/`syncAck`/`snapshotRequest`/`snapshotResponse`) — **aucun
  changement côté Rust**, le serveur relaie déjà n'importe quel message tel
  quel (bénéfice direct du choix de conception de la Phase 1).
- **`apps/web/src/features/network/useMasterServer.ts`** : à la réception
  d'un `hello`, lit `lastSyncSeq` du Worker — envoie l'instantané complet
  (jamais synchronisé) ou le rattrapage `__sync_log` postérieur (déjà
  connu). À la réception d'un `sync` d'un Worker : applique l'événement,
  l'ajoute à `__sync_log` (assigne son `seq`), `syncAck`, diffuse aux
  autres Workers connectés. S'abonne aussi à `onSyncEvent` local (le PC
  Master peut lui-même créer des ventes) pour les traiter identiquement.
- **`useWorkerConnection.ts`** : envoie son `lastSyncSeq` dans `hello`
  (absent = jamais synchronisé) ; vide sa file d'attente locale dès la
  connexion établie ; s'abonne à `onSyncEvent` local pour mettre en file
  puis envoyer immédiatement si déjà connecté ; applique les `sync`/
  `snapshotResponse` reçus et avance son `lastAppliedSeq`.

**Vérifié** : `pnpm run build` + `pnpm run test` (25 tests côté
`packages/core`, dont les nouveaux tests purs de `syncEvents.ts` — la
construction/pub-sub, seule partie testable en vitest sans harnais SQLite
en mémoire, toujours absent de ce projet) ; `cargo check` (aucun changement
Rust attendu, confirmé). **Vérification bout en bout dans le navigateur des
5 opérations réécrites, en conditions réelles (pas juste le typecheck)** —
important vu que ces fonctions sont au cœur de l'app pour TOUS les
utilisateurs, pas seulement le mode réseau : création d'un produit → entrée
de stock (20 unités, `addManualStockEntry`) → vente avec client de passage
créé à la volée (`createSale`, VTE-2026-000001, stock 20→19) → dépense
(`createExpense`) → transfert Surface→Réserve (`transferStock`, 5→14/19
inchangé) → retrait pour péremption (`recordStockLoss`, 12/17). Chaque
étape confirmée par la donnée réellement affichée (pas seulement l'absence
d'erreur), aucune erreur console à aucune étape. Un premier passage de
vérification UI a rencontré plusieurs faux échecs (clics simulés qui
n'atteignaient pas le bon formulaire parmi plusieurs champs de recherche
identiques, ou un simple `.click()` qui ne déclenchait pas le gestionnaire
React) — corrigé en ciblant chaque formulaire par sa position DOM précise
et en simulant la séquence complète mousedown/mouseup/click ; à garder en
tête pour la prochaine vérification UI automatisée sur une page à
formulaires multiples similaires.

**Pas vérifiable dans cet environnement** : le scénario réseau complet
(Worker s'apparie, reçoit l'instantané, crée une vente hors ligne,
reconnecte, la vente apparaît sur le Master) nécessite deux appareils
physiques — même limite que les Phases 1/1b. Seule la logique locale
(construction/application d'événements, transactions, non-régression du
fonctionnement Solo) a pu être vérifiée ici.

**Pas fait / laissé de côté délibérément** :
- Achats (`PurchasesService.createPurchase`) non inclus — pas nommé
  explicitement dans le périmètre demandé (Ventes/Stock manuel/Dépenses),
  `transferStock` si car il fait partie de "Stock".
- Aucune synchronisation continue du catalogue après l'instantané initial
  (Phase 3, RPC).
- Aucune UI dédiée à l'état de synchronisation (ex. "3 ventes en attente
  d'envoi") — uniquement la plomberie.
- Client de passage créé pendant une vente hors ligne : traité comme
  offline-capable (comme le reste de l'événement vente) plutôt que bloqué
  derrière "connecté au Master" — un doublon de nom éventuel est
  corrigible manuellement, jugé préférable à bloquer un geste de caisse
  courant.

### 2026-09-07 — Audit de sécurité du mode réseau (Phase 2) : 2 failles corrigées

**Contexte** : demande explicite d'un check sécurité/fonctionnalités sur le
chantier mode réseau (Phases 1/1b/2, jamais testé sur deux appareils
physiques). Revue menée via `/security-review` (agents indépendants
d'identification puis de filtrage des faux positifs, seuil de confiance
≥8/10 pour retenir une trouvaille) sur le diff non commité — 4 pistes
candidates identifiées, 2 confirmées à haute confiance, 2 écartées (jeton de
pairage comparé en temps non-constant, serveur qui écoute sur `0.0.0.0` —
toutes deux jugées non exploitables concrètement dans le modèle de menace de
cette fonctionnalité : le jeton 128 bits cryptographiquement aléatoire reste
la vraie frontière de sécurité dans les deux cas).

**Faille 1 — événements de synchronisation appliqués sans aucune
revalidation métier** ([applyRemoteEvents.ts](packages/core/src/sync/applyRemoteEvents.ts)) :
une fois le jeton de pairage connu (Worker compromis, capture réseau — le
canal est un `ws://` en clair par design), n'importe quel client WebSocket
pouvait forger directement une trame `sync` **sans jamais passer par
`createSale`/etc.** — `applyRemoteSyncEvent` ne vérifiait ni la cohérence
des totaux, ni les bornes des points de fidélité (gain illimité,
directement convertible en remise réelle via `pointsToDiscount`), ni le
signe/la magnitude des mouvements de stock, ni même l'existence locale des
`userId`/`storeId` référencés — un événement accepté côté Master est en plus
rediffusé à tous les Workers connectés, propageant la corruption à tout le
réseau. **Corrigé** : chaque fonction `apply*Created` revalide maintenant
ses invariants avant d'écrire quoi que ce soit (voir le commentaire en tête
de fichier) — total de vente recalculé à partir des lignes (même formules
que `SalesService.computeSaleItemTotal`/`computeTaxAmount`, réutilisées
directement plutôt que redupliquées), stock consommé par une vente comparé
à la quantité réellement vendue, points de fidélité gagnés bornés par
`total × ratio × multiplicateur_max × 3` (facteur 3 volontaire : tolère un
`business_settings` local en retard sur le Master tant qu'il n'y a pas de
sync continue du catalogue, Phase 3 — voir plus bas), points rachetés
bornés par le solde actuel du client, existence locale de
`userId`/`storeId`/`variantId`/`locationId` vérifiée, signe des mouvements
de stock/transfert vérifié. Une revalidation qui échoue lève une erreur
normale — comme le reste de la fonction tourne dans le `withTransaction`
ouvert par l'appelant (`handleSync` côté Master/Worker), l'échec annule tout
ce qui avait déjà été écrit pour cet événement, sans code de nettoyage
manuel à ajouter. **Ce n'est pas une ré-autorisation métier complète**
(impossible sans rejouer tout `createSale` côté récepteur, ce que le modèle
"replay d'un fait déjà validé" évite délibérément, voir le commentaire
existant) — l'objectif est qu'un événement forgé ne puisse plus créer de
valeur (points, remise, stock) à partir de rien, pas de retrouver une
authentification par événement.

**Faille 2 — l'instantané catalogue transmettait `maintenanceCodeHash` à
tout Worker fraîchement apparié** ([snapshot.ts](packages/core/src/sync/snapshot.ts)) :
`buildCatalogSnapshot` faisait un `select()` complet sans filtre de colonne
sur `users` et `business_settings`, donc l'instantané envoyé à tout
nouveau Worker incluait aussi bien `passwordHash`/`pinHash` de **tous** les
comptes (y compris Admin/Propriétaire) que `maintenanceCodeHash`. Question
posée explicitement au porteur du projet avant de corriger, car il y a un
vrai compromis : l'authentification reste locale/offline-first, donc un
appareil a besoin du hash d'un compte pour que quelqu'un puisse s'y
connecter avec ce compte — retirer `passwordHash`/`pinHash` casserait la
fonctionnalité déjà actée en Phase 1 ("le gérant peut se connecter depuis
un Worker avec son compte habituel", voir plus haut). Réponse retenue :
**retirer uniquement `maintenanceCodeHash`** (+ ses 2 colonnes de
verrouillage anti-brute-force associées, `maintenanceCodeFailedAttempts`/
`maintenanceCodeLockedUntil`, inutiles sans le hash) — ce secret protège une
action strictement desktop (`isDesktopTauriRuntime()`, installer une mise à
jour), sans contrepartie fonctionnelle à perdre sur un Worker. Le risque
résiduel de `passwordHash`/`pinHash` répliqués sur tout Worker apparié (un
téléphone perdu/rooté exposerait les hash Argon2id de tous les comptes de
l'entreprise, pas seulement du sien) reste donc assumé, comme les autres
compromis déjà documentés de ce chantier (`ws://` en clair, pas de sync
continue du catalogue...) — à revisiter si un jour un mécanisme de login
distant (RPC vers le Master) remplace l'authentification locale sur les
Workers.

**Vérifié** : `pnpm run build` (monorepo complet) et `pnpm run test` (25
tests `packages/core` + 18 `packages/network`) passent sans régression.
Pas de changement Rust dans ce correctif. **Pas testé sur un vrai scénario
réseau à deux appareils** — même limite que tout le chantier mode réseau
depuis la Phase 1, non levée par ce correctif.

**Pas fait / laissé de côté** :
- Les 2 pistes écartées par la revue (comparaison de jeton non
  constant-time, écoute `0.0.0.0` plutôt que la seule IP LAN) — jugées non
  exploitables concrètement (le jeton 128 bits reste la vraie frontière de
  sécurité dans les deux cas), mais restent des durcissements "gratuits" à
  faible risque si quelqu'un veut les ajouter par la suite.
- Aucune authentification par événement individuel (voir Faille 1 —
  décision délibérée, pas un oubli).
- `passwordHash`/`pinHash` toujours répliqués à tout Worker (voir Faille 2
  — compromis assumé, décision explicite du porteur du projet).

### 2026-09-19 — Veille bugs/sécurité/fonctionnalités/concurrence + mise à jour des dépendances vulnérables

**Contexte** : demande explicite d'une analyse "prochaines étapes" couvrant
bugs, sécurité, fonctionnalités et concurrence, avec une vraie recherche web
(pas de mémoire figée) — rapport complet publié en Artifact ("Prochaines
étapes WariBox"). Suite immédiate : demande de mettre à jour les dépendances
vulnérables identifiées par cette veille.

**`pnpm audit --prod` (jamais lancé sur ce projet avant cette session)** :
31 avis (2 critiques, 11 élevés, 15 modérés, 3 faibles), tous dans 3
dépendances de rendu de documents figées depuis 2023 — `jspdf@2.5.2`,
`xlsx@0.18.5` (+ `dompurify` transitif via `jspdf`), `drizzle-orm@0.38.4`.
Vérifié par lecture du code réel qu'aucune n'était exploitable dans l'usage
actuel (les chemins vulnérables — `doc.html()` de jsPDF, `sql.raw`/
`sql.identifier` de Drizzle — ne sont appelés nulle part dans le projet),
mais rester aussi loin en retard prive le projet des correctifs accumulés
depuis, pas seulement ceux listés par l'audit.

**Fait** :
- `drizzle-orm` : `^0.38.0` → `^0.45.2` (le dist-tag `latest` réel — les
  versions `1.0.0-beta`/`rc` visibles sur npm sont une série séparée non
  encore stable, pas la cible) dans `packages/core`, `packages/database`,
  `apps/web`.
- `jspdf` : `^2.5.2` → `^4.2.1` dans `packages/printer`/`packages/reports` —
  saut de deux versions majeures, mais confirmé sans rupture d'API pour un
  usage navigateur (les seuls changements cassants documentés dans les
  notes de version 3.0.0/4.0.0 concernent la dépréciation d'IE et une
  restriction d'accès disque côté Node.js, aucun des deux ne concerne ce
  projet — recherche faite avant de lancer la mise à jour, pas après coup).
- `xlsx` : **volontairement pas touché** — SheetJS ne publie plus de
  correctif sur npm depuis des années (dernier `0.18.5`), seulement sur son
  propre CDN hors du registre standard ; aucune version npm plus récente
  n'existe à installer. La faille annoncée (ReDoS) ne s'applique qu'au
  **parsing** d'un fichier `.xlsx` — confirmé par `Grep` que
  `packages/reports` n'appelle jamais `XLSX.read`/`XLSX.parse`, seulement
  l'écriture (`buildWorkbookBlob`) — donc non exploitable ici tel quel.
  Documenté explicitement plutôt que laissé en silence, pour qu'une future
  session ne suppose pas un simple oubli.

**Vérifié** : `pnpm install` puis `pnpm run build` (monorepo complet) et
`pnpm run test` (43 tests) passent sans erreur ni régression de type. Audit
relancé après coup : passé de 31 à **2 avis** (les 2 restants, tous les
deux `xlsx`, ci-dessus expliqués). **Vérification navigateur réelle** —
pas seulement le typecheck — vu que jsPDF change de 2 versions majeures :
compte de test créé, export PDF du rapport Ventes intercepté
(`URL.createObjectURL`) et décodé en octets bruts — blob `%PDF-1.3` valide
de 3579 octets, texte "Rapport des ventes" confirmé lisible en clair dans
le flux PDF généré, aucune erreur console. Confirme que `buildReportPdf`
(le chemin commun à 7 des 9 rapports) fonctionne à l'identique après la
mise à jour.

**Pas fait / laissé de côté** :
- `xlsx` reste sur la version vulnérable (ReDoS non exploitable en
  écriture seule, voir ci-dessus) — à reconsidérer si `packages/reports`
  gagne un jour une fonctionnalité de lecture/import Excel, qui
  réactiverait le chemin de code concerné.
- Pas de vérification navigateur de chaque document généré individuellement
  (reçu ESC/POS, étiquettes, devis, export Excel) — seul le chemin PDF
  partagé le plus utilisé (`buildReportPdf`) a été vérifié en conditions
  réelles ; les autres partagent la même dépendance `jspdf` mise à jour et
  n'ont subi aucune modification de code propre, risque jugé faible.
- Le reste du rapport de veille (mode réseau jamais testé à 2 appareils,
  isolation multi-boutique de la réplication, FNE, positionnement
  concurrentiel) reste à traiter — voir l'Artifact "Prochaines étapes
  WariBox" et la section *Prochaines pistes* ci-dessous.

### 2026-09-19 — FNE : coquille complète activable depuis Paramètres, contrat HTTP déduit du SDK tiers vérifié contre le vrai bac à sable DGI

**Contexte** : suite directe de la veille du même jour — demande explicite
de construire la coquille FNE complète (activable depuis Paramètres) plutôt
que d'attendre indéfiniment un accès DGI. Plan détaillé écrit et approuvé
avant codage (voir `.claude/plans/` au moment d'écrire cette entrée) après
lecture directe du code source du SDK PHP tiers non-officiel
[PRODESTIC/fne-sdk-php](https://github.com/PRODESTIC/fne-sdk-php)
(`HttpClient.php`, `InvoiceService.php`, `Utils/Constants.php`,
`Models/Invoice.php`/`InvoiceItem.php`) — pas seulement son README,
nettement plus précis : URL sandbox en dur
(`http://54.247.95.108/ws`, en clair), endpoint
`POST /external/invoices/sign` (vente et achat), auth `Authorization:
Bearer <clé>`, forme JSON exacte de la requête/réponse.

**Décisions actées avant de coder** (voir le plan pour le détail complet) :
1. Seules les **ventes** sont certifiées — l'endpoint d'achat du SDK est
   spécifiquement pour des bordereaux agricoles/coopératives, pas
   `PurchasesService` générique.
2. **Client de passage sans téléphone/email** (la FNE exige les deux, même
   B2C) : repli sur le téléphone/email de l'**entreprise elle-même**
   (`business_settings`, déjà toujours renseignés) plutôt qu'inventer une
   donnée — pas de nouveau champ.
3. **CORS/contenu mixte** : ajout de `tauri-plugin-http` (appel HTTP natif
   Rust, cross-platform desktop+Android, pas de bloc `[target...]` dédié
   contrairement à `android-fs`) utilisé quand `isTauriRuntime()`, repli
   `fetch()` classique sinon — la section reste visible partout (pas de
   restriction desktop-only), la fiabilité réelle dépend de la plateforme.
4. **Offline-first préservé** : une vente se termine et s'imprime toujours
   immédiatement, jamais bloquée par la certification — même principe que
   `__sync_outbox` du mode réseau (Phase 2).
5. Deux conversions documentées comme "best-effort, à ajuster" dans
   `fnePayload.ts` : remise WariBox = montant absolu → FNE attend un
   pourcentage 0-100 ; taux de TVA numérique → code FNE
   (`TVA`/`TVAB`/`TVAC`/`TVAD`, mapping par seuil).

**Fait** :
- **Migration `id: 4`** : `business_settings` gagne `fne_enabled`/
  `fne_environment`/`fne_api_key`/`fne_api_base_url`/`fne_establishment`/
  `fne_point_of_sale` ; `sales` gagne `fne_status`/`fne_reference`/
  `fne_ncc`/`fne_qr_token`/`fne_balance_sticker`/`fne_error`/
  `fne_certified_at` (toutes nullables — une vente créée avant activation
  garde `fne_status = NULL` pour toujours) ; nouvelle table `__fne_queue`
  (même esprit que `__sync_outbox`, plus simple).
- **`packages/core/src/fne/`** (logique pure, zéro réseau, même séparation
  que `sync/`) : `fneTypes.ts` (contrat déduit), `fnePayload.ts`
  (`buildFneInvoicePayload` + les 2 conversions documentées, réutilise le
  libellé `syscohadaLabels.walkInCustomer` déjà existant pour le client de
  passage), `fneQueue.ts` (accès `__fne_queue`, même patron que
  `syncStore.ts`), `fneEvents.ts` (pub/sub minimal `emitFneQueued`/
  `onFneQueued`, émis seulement après écriture DB confirmée — jamais de
  course avec la ligne réellement insérée). `SalesService.createSale` :
  seul ajout, une vérification `settings.fneEnabled` (settings déjà lu pour
  la fidélité, juste plus jamais conditionné à l'existence d'un client) +
  `enqueueFneCertification`/`emitFneQueued` après le commit.
- **`apps/web/src/features/fne/`** (I/O réelle, même séparation que
  `features/network/`) : `fneHttp.ts` (`certifyInvoice`, bascule
  `@tauri-apps/plugin-http` vs `fetch` natif), `useFneQueue.ts` (monté une
  fois dans `App.tsx`/`MainContent`, comme `useBackupScheduler` — traite la
  file au montage, sur `onFneQueued`, sur l'évènement `online`, et toutes
  les 5 min en filet de sécurité).
- **Tauri** : `tauri-plugin-http = "2"` (Cargo.toml, dépendances communes),
  `.plugin(tauri_plugin_http::init())` (lib.rs), permission `http:default`
  avec portée large (`capabilities/default.json`, même raisonnement déjà
  établi pour `opener:allow-open-path` — l'URL est saisie par l'utilisateur
  lui-même, pas un contenu non fiable).
- **Paramètres** : nouvelle section "Facturation électronique (FNE)",
  même style que la section Google Drive (champ secret + bouton d'action) —
  interrupteur, environnement Test/Production, clé API, Établissement/
  Point de vente (identifiants DGI, texte libre), bouton **"Tester la
  connexion"** (payload minimal factice, affiche le message renvoyé même en
  cas d'échec — voir vérification ci-dessous), compteur de ventes en
  attente + bouton "Réessayer maintenant" (déclenche `emitFneQueued()`).
- **Reçus** (`ReceiptData`, `receipt.ts`/`receiptPdf.ts`) : ligne ajoutée
  juste après le bloc client existant — "Facture certifiée FNE :
  {référence}"/"En attente de certification FNE"/"Certification FNE en
  attente (nouvelle tentative automatique)" selon le statut, rien si la FNE
  n'a jamais été activée pour cette vente. `SalesPage.tsx` (reçu
  immédiat, statut déduit de `businessSettings.fneEnabled` plutôt que
  relu depuis `sale.fneStatus`, encore `null` à cet instant précis — voir
  commentaire dans le code) et `SalesHistoryPage.tsx` (régénération,
  statut relu depuis la ligne `sales` stockée) mis à jour.
- **Pas de QR visuel** dans cette passe (texte de référence seulement) —
  demanderait d'ajouter une dépendance QR à `packages/printer`, hors
  périmètre, amélioration ultérieure possible.

**Obstacle rencontré et résolu — compilation Rust bloquée par une politique
Windows** : `cargo check` a échoué à deux reprises sur la nouvelle chaîne
de dépendances de `tauri-plugin-http` (`rustls`, via `reqwest`) avec
`Une stratégie de contrôle d'application a bloqué ce fichier. (os error
4551)` — Smart App Control (ou équivalent) de Windows refusant d'exécuter
le binaire de build-script fraîchement compilé. Pas quelque chose à
contourner par le code — signalé explicitement au porteur du projet plutôt
que de tenter un contournement, résolu de son côté (probablement une
autorisation Windows), confirmé par un nouveau `cargo check` réussi
ensuite.

**Vérifié, de bout en bout, dans le navigateur — pas seulement le
typecheck** :
1. `pnpm run build` + `pnpm run test` (43 tests) passent.
2. `cargo check` puis **build desktop release complet**
   (`pnpm run build:desktop`, MSI + NSIS produits) — confirme que la
   nouvelle chaîne de dépendances compile et que la permission
   `http:default` est un identifiant ACL Tauri v2 valide (une syntaxe
   fausse aurait fait échouer ce build avec une erreur de validation de
   schéma, même précédent que `android-fs` en août).
3. **Bouton "Tester la connexion" appelé contre le vrai bac à sable DGI**
   (`http://54.247.95.108/ws`, PWA/navigateur, pas Tauri — donc via le repli
   `fetch()` natif, pas le plugin) avec une fausse clé : réponse HTTP 401
   réelle reçue et lisible côté JS (`"Le serveur FNE a répondu (bon
   signe) : Invalid API Key"`) — preuve concrète, sans attendre un vrai
   accès DGI, que l'URL/l'endpoint/le format d'authentification déduits du
   SDK tiers sont corrects, et qu'aucun blocage CORS/contenu mixte ne s'est
   produit depuis ce contexte (les deux origines `http://localhost:5173` et
   `http://54.247.95.108` sont non sécurisées, donc pas de contenu mixte
   ici ; le bac à sable DGI semble en plus envoyer des en-têtes CORS
   permissifs, un point positif inattendu pour la fiabilité en PWA pure).
4. **Scénario complet réel** : produit + 20 unités en stock → FNE activée
   (clé factice) et enregistrée → vente anonyme au comptant
   (VTE-2026-000001, aucun client — exerce exactement le repli
   client-de-passage) → reçu PDF généré et décodé octet par octet
   (`URL.createObjectURL` intercepté) : confirmé "En attente de
   certification" + "FNE" présents juste après l'en-tête, avant le
   séparateur — le texte de repli entreprise a bien été utilisé côté FNE
   sans jamais apparaître sur le reçu (le reçu n'affiche le client que si
   un nom est fourni, comportement inchangé). Compteur Paramètres confirmé
   à **"1 vente en attente de certification — réessayer maintenant"**
   (pluralisation `_one` correcte) : la file d'attente a bien tenté une
   certification automatique en arrière-plan (`useFneQueue`, déclenché par
   `onFneQueued` juste après la vente), reçu la même erreur 401 réelle, et
   correctement laissé la ligne en file pour une nouvelle tentative
   (échec réseau/serveur = retriable, pas un abandon). Aucune erreur
   console inattendue à aucune étape (seules les 2 erreurs 401 attendues).

**Pas fait / hors périmètre de cette passe** (voir le plan pour le détail) :
- Pas de génération d'avoir (`/refund`) — `RefundsService.ts` non touché.
- Pas de QR visuel sur les reçus (texte de référence seulement).
- Achats (`PurchasesService`) non concernés.
- Mapping taxe/remise non vérifié contre un vrai compte DGI (best-effort
  documenté dans `fnePayload.ts`, changement localisé si à ajuster).
- Interaction avec le mode réseau (un Worker qui certifierait ses propres
  ventes) non testée — dépend du test à 2 appareils toujours en attente
  pour tout le chantier réseau (voir piste 7 ci-dessous).
- **La coquille est fonctionnelle et vérifiée contre le vrai bac à sable,
  mais reste non testée avec une vraie clé API DGI** — le jour où le
  porteur du projet obtient un accès réel, le bouton "Tester la connexion"
  dira immédiatement si le contrat déduit tient tel quel ou nécessite un
  ajustement (localisé à `fnePayload.ts`/`fneTypes.ts`).

### 2026-09-20 — Refonte visuelle : icônes SVG + couleur par secteur d'activité (Phase 1)

**Contexte** : retour explicite du porteur du projet — l'interface jugée
"trop monotone, pas assez personnalisable" pour s'adapter à différentes
activités (boutique, pharmacie, restaurant, pressing...). Après un premier
avis honnête (l'interface est fonctionnelle mais visuellement neutre, tous
les emoji comme icônes fonctionnelles n'aident pas), une maquette de
concept a été publiée en Artifact (design non-codé) pour aligner la
direction avant de toucher au vrai code — approuvée dans son principe, avec
deux décisions de cadrage actées explicitement via question posée au
porteur du projet avant de coder :
1. **Le menu reste une barre du haut** (pas de passage à un sidebar — jugé
   trop risqué pour cette passe, réécrirait toute la structure de page déjà
   retravaillée sur plusieurs sessions pour bien fonctionner de 320px à
   desktop, voir les nombreuses entrées responsive d'août ci-dessus).
2. **Le secteur se choisit uniquement dans Paramètres**, pas à
   l'onboarding — un compte existant sans secteur choisi garde le thème
   actuel (bleu/indigo) sans aucun changement de comportement.

**Ce qui a rendu cette passe peu risquée malgré son ampleur visuelle** :
l'app utilisait déjà un système de variables CSS pour l'accent
(`--color-accent`/`--color-accent-2`/`--gradient-accent`/
`--color-accent-soft`/`--bg-glow`, voir [index.css](apps/web/src/app/index.css)),
repris directement par `primaryButtonStyle`
([sharedStyles.ts](apps/web/src/components/sharedStyles.ts)) et l'état actif
de [Nav.tsx](apps/web/src/app/Nav.tsx) — surcharger ces variables par
secteur (exactement comme `:root[data-theme="light"]` le fait déjà pour le
thème clair) propage donc la couleur à tous les boutons/onglets actifs/
anneaux de focus de l'app **sans toucher à leur code** — confirmé en
vérification navigateur sur les pastilles de Nav, le bouton "Enregistrer"
de Paramètres, et même les sous-onglets de Rapports (Ventes/Marges/...),
qui n'ont eux non plus rien eu besoin d'être modifiés.

**Fait** :
- `business_settings.sectorType` existait déjà en base (colonne + support
  dans `UpdateSettingsInput`, jamais exposé côté UI) — **aucune migration
  nécessaire**.
- Nouveau [sectorTypes.ts](apps/web/src/features/settings/sectorTypes.ts) :
  liste curatée à 4 valeurs (`boutique`/`pharmacie`/`restaurant`/`pressing`)
  + `isSectorType()`. Pas de 5e option "Autre" — une valeur vide/`null`
  équivaut déjà à "pas de secteur" et garde le thème actuel.
- [SettingsPage.tsx](apps/web/src/features/settings/SettingsPage.tsx) :
  nouveau champ "Secteur d'activité" (`<select>`) dans la section
  Entreprise. **Piège évité explicitement** : contrairement aux autres
  champs texte de cette section (`businessName.trim() || undefined` — une
  valeur vide ne touche pas le champ existant), `sectorType` est envoyé
  **sans** ce filtre — "Aucun (thème par défaut)" (valeur `""`) doit
  pouvoir écraser un secteur déjà choisi, pas être traité comme "champ non
  renseigné, ignorer".
- [index.css](apps/web/src/app/index.css) : 4 nouveaux blocs
  `:root[data-sector="..."]` (ambre/terracotta boutique, sarcelle
  pharmacie, rouge tomate restaurant, violet/prune pressing), chacun avec
  son pendant `:root[data-theme="light"][data-sector="..."]` pour
  `--color-accent-soft` (même split dark/light déjà appliqué à
  `--color-danger`/etc.). `data-sector` appliqué dans l'effet déjà
  existant de `MainContent` ([App.tsx](apps/web/src/app/App.tsx)) qui
  charge déjà `getSettings(db)` à chaque changement d'onglet — même
  mécanique que `data-theme` ([stores/theme.ts](apps/web/src/stores/theme.ts)),
  mais lu depuis `business_settings` (donnée métier partagée entre
  appareils) plutôt que `localStorage`. **Limite héritée du même patron
  déjà connu pour les autres champs de cet effet** (voir StoreSwitcher,
  journal du 2026-08-12) : l'accent ne se met à jour qu'au changement
  d'onglet suivant la sauvegarde, pas instantanément sur la page
  Paramètres elle-même — confirmé pendant la vérification, comportement
  volontairement pas retouché (cohérent avec le reste de l'app).
- Nouveau [icons.tsx](apps/web/src/components/icons.tsx) : 29 icônes trait
  fin (`viewBox` 24×24, `stroke="currentColor"`, sans remplissage — la
  couleur suit toujours l'élément parent) remplaçant les emoji utilisés
  comme icônes fonctionnelles.
- [Nav.tsx](apps/web/src/app/Nav.tsx) : `TABS` gagne `icon` (composant) et
  `group?: "sales" | "relations" | "finance" | "system"` par entrée
  (`dashboard` hors groupe ; `reports` rattaché à `finance` plutôt qu'un
  groupe à lui seul, pour éviter un cluster orphelin d'un seul item dans le
  menu mobile). `.nav-full` (barre du haut) affiche icône + texte par
  pastille, sans séparateur de groupe (pour ne pas toucher au `flexWrap`
  déjà calibré sur plusieurs sessions de vérification responsive).
  `.nav-compact` (menu déroulant mobile, seuil 1024px — voir journal du
  2026-08-17 "Nav mobile") affiche en plus un intitulé de section entre les
  clusters. Nouvel onglet "Produits" adaptatif : icône ET libellé changent
  selon `sectorType` (pilule/"Médicaments" pharmacie, fourchette/"Plats &
  boissons" restaurant, cintre/"Services" pressing, boîte/"Produits" par
  défaut) via une table `PRODUCTS_TAB_OVERRIDE` — `Nav` reçoit `sectorType`
  en prop (déjà chargé dans `MainContent`, un seul passage supplémentaire).
- [DashboardPage.tsx](apps/web/src/features/dashboard/DashboardPage.tsx) :
  `KpiCard`'s prop `icon` passe de `string` (emoji) à `ReactNode` — 7
  points d'appel mis à jour, **la couleur par carte (`iconColor`) reste
  inchangée** (différenciation sémantique déjà utile, pas remplacée par
  l'accent de secteur). Le cercle translucide décoratif remplacé par un
  bandeau de 3px en haut de carte, même `iconColor` — changement local à
  `KpiCard`, `cardStyle` partagé par 28 autres fichiers **non touché**.
- Autres emoji fonctionnels remplacés (inventaire confirmé par
  exploration) : [TopBar.tsx](apps/web/src/features/auth/TopBar.tsx)
  (bouton thème, `IconMoon`/`IconSun`), [SalesPage.tsx](apps/web/src/features/sales/SalesPage.tsx)
  (bouton scanner, `IconCamera`), 4 boutons "✕" de suppression de ligne
  (SalesPage/ServiceOrdersPage/QuotesPage/PurchasesPage, `IconX`), hamburger
  du menu mobile (`IconMenu`). `topbar.themeDark`/`themeLight`/
  `sales.scanCamera` perdent leur préfixe emoji dans les deux langues.
  **Hors périmètre, volontairement** : emoji décoratifs à l'intérieur de
  messages traduits (WhatsApp, etc.) — pas des icônes d'interface.
- i18n : `nav.groups.*` (4×2), `nav.productsPharmacie`/`productsRestaurant`/
  `productsPressing` (×2), `settings.business.sectorType`/`sectorTypeHint`/
  `sectorNone`/`sectorBoutique`/`sectorPharmacie`/`sectorRestaurant`/
  `sectorPressing` (×2) — chantier bilinguisme FR/EN maintenu intégral.

**Vérifié dans le navigateur**, pas juste le typecheck : compte de test créé,
zéro changement visuel confirmé sans secteur choisi (accent `#38bdf8`
d'origine), puis les 4 secteurs activés un par un depuis Paramètres —
accent confirmé propagé (pastille d'onglet actif, bouton "Enregistrer",
sous-onglets de Rapports) après le changement d'onglet suivant la
sauvegarde, sans rechargement de page ; icône ET libellé de l'onglet
"Produits" confirmés adaptés pour les 3 secteurs qui le personnalisent
(Médicaments/Plats & boissons/Services) ; retour à "Aucun" confirmé
restaurer l'accent d'origine exactement. Bascule thème clair confirmée sur
le secteur pharmacie : `--color-accent-soft` recalculé et lisible dans les
deux thèmes. Responsive re-testé à 375px (menu compact avec groupes et
icônes, accent violet sur la pastille active, aucun débordement horizontal
— `scrollWidth` = 375) et 1280px (barre complète avec icônes, deux lignes,
aucune régression du `flexWrap` déjà calibré). Icônes camera/croix
confirmées visuellement sur la page Ventes (bouton "Scanner (caméra)",
panier). Aucune erreur console à aucune étape. `pnpm run build` et les 43
tests unitaires passent.

**Pas fait / hors périmètre de cette passe** (voir le plan, conservé dans
`.claude/plans/`, pour le détail complet) :
- Pas de sidebar (décision actée ci-dessus) — resterait une passe séparée
  si demandée après avoir vu ce premier résultat en conditions réelles.
- Pas de sélection du secteur à l'onboarding (décision actée) — seulement
  dans Paramètres.
- Pas de nouvelle typographie (Manrope/Public Sans de la maquette de
  concept) — la police système actuelle n'est pas touchée dans cette passe,
  pour limiter le risque de régression visuelle sur les largeurs de colonne
  de tableau déjà calibrées.
- `cardStyle`/`badgeStyle` partagés (28 fichiers) non modifiés — seul le
  style local de `KpiCard` (Dashboard) change.
- Pas de test avec un vrai catalogue de produits par secteur (icônes/
  couleurs uniquement, pas de contenu ou de disposition de page spécifique
  au secteur au-delà de l'onglet "Produits") — hors périmètre de cette
  Phase 1, à considérer si demandé après retour terrain.

### 2026-09-20 — Apparence personnalisable : couleur libre + forme, découplée du secteur d'activité

**Contexte** : suite immédiate de la Phase 1 (icônes + couleur par secteur,
entrée précédente) — retour du porteur du projet après avoir testé : "je ne
vois pas la partie apparence... je veux pouvoir changer l'apparence
(couleur, forme, style) de toute l'appli". Le sélecteur de secteur ne
proposait que 4 couleurs fixes, pas un vrai réglage d'apparence. Question
de cadrage posée avant de coder : thèmes prédéfinis seuls, couleur libre
seule, ou les deux — porteur du projet a choisi **les deux**.

**Décision d'architecture** : plutôt que de garder deux mécanismes
parallèles (blocs CSS statiques par secteur + un futur picker libre),
remplacement complet du mécanisme de couleur de la Phase 1 par un seul
système unifié — les "thèmes prédéfinis" ne sont que des boutons qui
écrivent une couleur connue dans le même champ que le picker libre
`<input type="color">`, pas une notion séparée. `sectorType` est
**découplé de la couleur** : il ne pilote plus que l'icône/libellé de
l'onglet "Produits" (déjà indépendant dans Nav.tsx depuis la Phase 1),
tandis qu'une toute nouvelle section "Apparence" pilote couleur et forme.

**Fait** :
- **Migration `id: 5`** : `business_settings.appearanceAccentColor` (hex,
  nullable) + `appearanceShape` (`"rounded"`/`"square"`, nullable) —
  `null` = thème par défaut pour les deux.
- **[index.css](apps/web/src/app/index.css)** : les 4 blocs
  `:root[data-sector="..."]` de la Phase 1 **retirés** — une couleur libre
  ne se prête plus à des blocs CSS statiques par valeur possible.
- **[lib/color.ts](apps/web/src/lib/color.ts)** (nouveau) : conversion
  hex↔HSL/RGB sans dépendance externe — `lighten()` (dérive
  `--color-accent-2` depuis la seule couleur choisie par l'utilisateur) et
  `toRgba()` (accent-soft/bg-glow).
- **[lib/appearance.ts](apps/web/src/lib/appearance.ts)** (nouveau) :
  `applyAppearance(accentColor, shape, theme)` — pose
  `--color-accent`/`--color-accent-2`/`--gradient-accent`/
  `--color-accent-soft`/`--bg-glow`/`--radius-md`/`--radius-lg` **en style
  inline sur `<html>`** (l'emporte sur toute règle CSS, y compris
  `:root[data-theme="light"]`, donc fonctionne dans les deux thèmes sans
  bloc dédié) ou les retire (retour aux valeurs par défaut de index.css).
  `theme` doit être repassé par l'appelant à chaque fois (pas lu en
  interne) car l'opacité d'accent-soft/bg-glow diffère clair/sombre —
  **appelé à deux endroits** : l'effet déjà existant de `MainContent`
  ([App.tsx](apps/web/src/app/App.tsx), post-connexion) et un nouvel effet
  dans [AuthGate.tsx](apps/web/src/features/auth/AuthGate.tsx) (indépendant
  de `user`, donc actif dès l'écran de connexion/PIN/configuration — sans
  lui, "toute l'appli" aurait exclu l'écran de connexion, repéré comme un
  vrai trou avant de livrer).
- **[appearancePresets.ts](apps/web/src/features/settings/appearancePresets.ts)** :
  7 couleurs curatées (les 4 de la Phase 1 renommées Ambre/Sarcelle/Tomate/
  Prune + 3 nouvelles Émeraude/Rose/Ardoise), plus `DEFAULT_ACCENT_COLOR`
  pour la valeur de départ du `<input type="color">`.
- **[SettingsPage.tsx](apps/web/src/features/settings/SettingsPage.tsx)** :
  nouvelle carte "Apparence" (entre Entreprise et Modules actifs) — rangée
  de pastilles cliquables (7 presets + "Par défaut" + un `<input
  type="color">` habillé en pastille pour "Personnalisé"), 2 boutons
  Arrondi/Carré. **Aperçu en direct** : chaque clic appelle aussi
  `applyAppearance(...)` immédiatement (avant Enregistrer), contrairement
  au secteur d'activité (qui n'apparaît qu'au changement d'onglet suivant
  — limite déjà documentée, héritée du même effet `[db, tab]`) — repéré
  comme nécessaire dès le départ : un réglage d'apparence sans aperçu
  immédiat serait frustrant à utiliser. Un aller sans Enregistrer se
  réinitialise normalement à la prochaine lecture des paramètres (même
  comportement que tout champ non sauvegardé ailleurs dans l'app).
  `settings.business.sectorTypeHint` (fr/en) mis à jour pour refléter le
  découplage (ne mentionne plus la couleur).

**Piège technique rencontré et résolu — verrous OPFS lors de la remise à
zéro du compte de test** : la base de test du panneau navigateur intégré
contenait un compte d'une session précédente ("krat") sans mot de passe
connu. Une tentative de suppression du dossier `.gestion-boutique-vfs` via
`navigator.storage.getDirectory()` **depuis la page de l'app elle-même**
échoue silencieusement/partiellement : le worker SQLite de la page a des
`SyncAccessHandle` ouverts sur les fichiers du pool, donc `removeEntry`
soit lève `NoModificationAllowedError`, soit "réussit" sans réellement
libérer le stockage (la donnée survit à un rechargement complet, y compris
fermeture/réouverture d'onglet — un simple `navigate()`/fermeture d'onglet
ne suffit pas si un nouvel onglet rouvre aussitôt l'app et réacquiert des
handles avant la suppression). **Solution fiable** : naviguer vers une
URL du même serveur Vite qui ne sert PAS `index.html` — un asset statique
existant comme `http://localhost:5173/db-worker.js` (servi tel quel, pas
de fallback SPA dessus) — cette page n'exécute aucun JS de l'app, donc
aucun worker SQLite actif ; `navigator.storage.getDirectory()` y a accès
au même stockage d'origine (même port/host) sans concurrence, et la
suppression y est immédiate et définitive (vérifié par re-listage :
dossier vide après coup). Pas un bug applicatif — une contrainte de l'API
OPFS elle-même, mais un piège reproductible pour toute future remise à
zéro d'un compte de test bloqué dans ce panneau.

**Vérifié dans le navigateur**, pas juste le typecheck : compte de test
recréé après la remise à zéro OPFS ci-dessus, section Apparence localisée
(7 pastilles + Par défaut + Personnalisé + Arrondi/Carré) ; clic sur
"Tomate" → confirmé en direct via les variables CSS calculées
(`--color-accent`/`--color-accent-2`/`--gradient-accent`/
`--color-accent-soft`/`--bg-glow` tous corrects, y compris la teinte
éclaircie dérivée pour `--color-accent-2`) **avant même d'enregistrer** ;
clic sur "Carré" → `--radius-md`/`--radius-lg` passés à 6px/8px, confirmé
sur un vrai `border-radius` calculé de carte Dashboard (8px, pas
seulement la variable elle-même) ; Enregistrer → rechargement complet de
la page (avant connexion) → confirmé que l'écran de connexion lui-même
("Se connecter") affiche déjà le dégradé tomate et les coins carrés, sans
être connecté ; reconnexion → confirmé propagé sur le Dashboard (pastilles
KPI, cartes) ; "Par défaut" + "Arrondi" → confirmé retour exact aux
valeurs d'origine (`#38bdf8`, aucun style inline restant sur `<html>`) ;
Enregistrer → confirmé persistant après un nouveau cycle complet
déconnexion/reconnexion. Aucune erreur console à aucune étape (y compris
la migration `id: 5`, appliquée proprement sur une base neuve). `pnpm run
build` et les 43 tests unitaires passent.

**Pas fait / hors périmètre de cette passe** :
- Pas de retouche des `borderRadius: 8`/`999` codés en dur hors de
  `cardStyle`/`inputStyle`/`primaryButtonStyle`/`KpiCard` (ex. pastilles de
  Nav, badges, modales) — ces trois styles partagés déjà branchés sur
  `var(--radius-md/lg)` couvrent la quasi-totalité des cartes/boutons/
  champs de l'app (la surface visuelle dominante), retoucher les dizaines
  d'occurrences isolées restantes serait un balayage plus large et plus
  risqué, non demandé explicitement.
- `badgeStyle` (pastilles de statut, `borderRadius: 999`, forme "pilule"
  intentionnelle) volontairement pas concerné par le réglage de forme —
  une pilule n'a pas de version "carrée" cohérente.
- Pas de nouvelle typographie ni de disposition par secteur (toujours hors
  périmètre, voir entrée précédente).

### 2026-09-24 — Menu en colonne verticale à gauche sur grand écran + bouton "Rejoindre un réseau" invisible

**Bouton invisible (Paramètres → Mode réseau)** : le bouton "Rejoindre un
réseau" de `NetworkSection.tsx` réutilisait `primaryButtonStyle` (texte
`#0f172a`) avec un fond `var(--color-bg)` sombre → texte sombre sur fond
sombre en thème sombre. Corrigé (texte `var(--color-text)` + bordure). Les
autres boutons "secondaires" de l'app redéfinissent tous leur couleur de
texte, seul ce cas était fautif (vérifié par recherche).

**Menu vertical** (demande du porteur du projet, capture à l'appui : les
2 rangées d'onglets mangeaient la hauteur et le contenu centré laissait de
grands vides latéraux). Décision : **≥1024px uniquement**, tablette
(768–1023px : barre horizontale à retour à la ligne) et mobile (<768px :
bouton menu) **inchangés**.
- [Nav.tsx](apps/web/src/app/Nav.tsx) : nouvelle prop `placement`
  (`"header"` par défaut = comportement d'avant ; `"sidebar"` = colonne
  `<aside class="nav-sidebar">`, mêmes onglets/permissions/icônes/
  intitulés de groupe, libellé "Produits" adaptatif conservé).
- [App.tsx](apps/web/src/app/App.tsx) : `<Nav placement="sidebar">` monté
  dans un `.app-body` (flex ≥1024px) à côté d'un `.app-content` qui
  enveloppe les pages ; la hauteur de l'en-tête sticky est mesurée
  (`ResizeObserver`) dans `--app-header-h` pour que la colonne se cale
  juste dessous et ne dépasse jamais la fenêtre (`max-height` + scroll
  interne).
- [index.css](apps/web/src/app/index.css) : `.nav-sidebar` (240px,
  `position: sticky`), `.nav-full` masquée ≥1024px.
- **Vérifié dans le navigateur** (mesures DOM, pas seulement à l'œil) :
  1400px → colonne 240px sticky sous l'en-tête, contenu à x=240, 17
  entrées, 4 groupes, clic "Paramètres" navigue et applique l'accent ;
  1023px → barre horizontale (colonne masquée) ; 1024px → colonne ;
  900px → barre horizontale ; 375px → bouton menu, aucun débordement
  (`scrollWidth` 375). `pnpm run build` + 43 tests passent.
- **Pas fait** : colonne repliable en icônes seules (proposée, non
  demandée explicitement).
- **Piège de vérification** : sur le panneau navigateur intégré, un clic
  `computer`/`ref` sur le bouton submit d'un formulaire peut ne pas
  déclencher `onSubmit` ; `form.requestSubmit()` via `javascript_tool`
  fonctionne. Et après remise à zéro OPFS (voir entrée du 2026-09-20), le
  compte de test doit être recréé.

### 2026-09-25 — Refonte "ticket de caisse" (papier, encre, tampon)

**Contexte** : l'interface était jugée trop standard/« faite par IA ». Direction validée sur maquette (Artifact) puis appliquée.

**Fait** :
- Tokens dans [index.css](apps/web/src/app/index.css) : thème clair « papier » par défaut (le sombre « nuit » reste sélectionnable — un utilisateur existant repasse en clair), aplats sans dégradé/lueur (`--gradient-accent` = couleur unie, `--bg-glow: none`, noms conservés car lus par de nombreux composants), `--tint-1..5` pour les monogrammes produit.
- Polices auto-hébergées `@fontsource` (Familjen Grotesk, IBM Plex Mono pour les montants, Caveat pour les notes manuscrites), incluses dans le precache PWA — aucune dépendance réseau.
- Accent par défaut terracotta `#b4432b`, `--color-on-accent` calculé par luminance ; 3 formes (standard/arrondi/carré) ; nouveaux presets.
- Nouveaux composants : `Stamp` (tampon d'encre animé), `TicketEdge` (bord dentelé).
- Accueil et écran Ventes refaits (ticket avec pointillés, total mono 34px, boutons ±, moyens de paiement en segments, rendu monnaie encadré, coupures rapides).
- Menu latéral gauche ≥1024px (voir entrée du 2026-09-24).

**Pas fait** : écran de clôture de caisse par comptage, reprise des `borderRadius`/polices codés en dur hors styles partagés, feuille ticket spécifique mobile.
**Non vérifié visuellement** : écran Ventes refait (build/tests OK, mais pas de session connectée disponible dans le navigateur de test).

### 2026-09-25 — Menus Configuration / Configuration avancée / Apparence + durcissement sécurité

**Organisation** : Paramètres est éclaté en 3 menus (même composant `SettingsPage`, prop `section`, un seul état et un seul bouton Enregistrer ; les blocs hors-section restent montés en `display: contents/none` pour ne perdre aucune saisie). **Configuration** : entreprise, FNE, SYSCOHADA, remises programmées, fidélité, sécurité, sauvegardes. **Configuration avancée** (verrouillée par le code de maintenance) : modules actifs, multi-boutique, mode réseau, maintenance/mise à jour. **Apparence** : secteur d'activité, couleur d'accent, forme, fond de page (papier/blanc/gris, clair seulement) et police (Familjen/système/serif) — migration 6 (`appearance_background`, `appearance_font`), `applyAppearance` prend maintenant un objet.

**Sécurité corrigée** :
- `updateSettings` écrivait l'objet reçu tel quel (`.set(input)`) : n'importe quel appel pouvait écraser `maintenanceCodeHash` ou remettre à zéro le compteur d'essais. Liste noire des colonnes (`id`, hash, compteurs) ; `setMaintenanceCode` écrit le hash directement.
- Les champs « avancés » (`enableSales/Products/Stock/Suppliers/Purchases/ServiceOrders`, `printPromisedDateOnTicket`, `multiStoreEnabled`) exigent `advancedCode` (code de maintenance) **côté service** dès qu'un code existe et que l'assistant de premier démarrage est terminé — seulement s'ils *changent* (`changedAdvancedSettings`, testée). L'UI garde le code saisi au déverrouillage en mémoire.
- `setMaintenanceCode` vérifiait le code actuel sans compteur d'essais (devinable sans limite) : passe maintenant par `checkMaintenanceCode` (`maintenanceCodeCheck.ts`, fichier séparé pour éviter un import circulaire avec SettingsService).
- Réseau (`network.rs`) : comparaison du jeton de pairage en temps constant.
- `getSettings` : création de la ligne singleton avec `onConflictDoNothing` (deux lectures simultanées au premier lancement faisaient échouer la seconde).

**Bug trouvé en test navigateur** : juste après avoir défini le code, l'écran se reverrouillait aussitôt — le code défini déverrouille désormais la visite en cours.

**Limites assumées** : le code de maintenance sert aussi de « code vendeur » — à définir avant de livrer, sinon le client peut définir le sien en premier. Mode réseau toujours en `ws://` clair avec hash de mots de passe répliqués (voir 2026-09-07). `xlsx` reste vulnérable en lecture seulement (non utilisée). Le refus côté service n'est couvert que par test unitaire de détection + test navigateur du chemin passant ; pas de test d'intégration du rejet (pas de harnais SQLite).

### 2026-09-25 — Multi-devises (XOF/XAF, NGN, GHS, EUR, USD, GBP) : points 1 à 4

**Contexte** : l'app était pensée FCFA (suffixe « F » en dur, montants arrondis à l'entier ; la colonne `business_settings.currency` existait mais rien ne la lisait). Demande : préparer Nigeria, Ghana, zone euro.

**Fait** :
1. **Devise réglable** (Configuration → Entreprise → Devise) : `packages/i18n/src/currency.ts` (comme la langue, partagé UI/documents) — presets code/symbole/décimales/position/séparateurs, `setCurrency()` appelé au chargement (App, AuthGate, sélecteur) et gardé en `localStorage` pour le premier rendu. `formatAmount`/`formatMoney` (écran, séparateur insécable), `formatAmountPlain`/`formatMoneyPlain` (documents : ASCII, code ISO sur les totaux — les imprimantes thermiques et polices PDF standard n'affichent ni NBSP ni ₦/₵). Tickets ESC/PDF, devis, étiquettes, 9 rapports PDF et messages WhatsApp convertis. Un changement de devise **ne convertit pas** les montants déjà enregistrés (dit dans l'interface).
2. **Décimales** : `roundMoney` (`packages/core/src/domain/money.ts`) au centime sur totaux de vente/ticket/achat/devis, paiements, créances/dettes, remboursements (avant : 3×0,10 payé 0,30 = « partiel » à cause de 0,30000000000000004). Champs de prix/paiement/taux de TVA en `step="any"` (sinon la validation HTML refusait les décimales). Tolérance de la validation de synchro réseau passée de 0,5 à 0,02 (0,5 devenait énorme avec des centimes). Bouton « Exact » n'arrondit plus à l'entier ; coupures rapides par devise (`cashQuickAmounts`).
3. **Modes de paiement** : « Mobile Money » réécrit par devise (`Virement / mobile` NGN, `Virement / autre` EUR/USD/GBP ; inchangé XOF/XAF/GHS) en surchargeant les entrées i18next — piège corrigé par un test : i18next modifie sur place les objets JSON importés, les libellés d'origine sont donc mémorisés au chargement.
4. **Zone CFA** : cartes FNE et SYSCOHADA masquées hors XOF/XAF (`cfaZone`) ; indicatif WhatsApp proposé si vide (234/233) ; TVA courante indiquée en aide (7,5 % NGN, 15 % GHS, ~20 % EUR/GBP) sans être appliquée.

**Vérifié** (navigateur + tests : 8 tests de formatage/arrondi) : bascule XOF→NGN→EUR→XOF en direct, vente 3×0,10 payée 0,30 = « Payée », vente 3×1 500,50 avec « Exact », reçu PDF « TOTAL : 4,501.50 NGN », retour XOF identique à avant.

**Pas fait** : conformité fiscale propre à chaque pays (FIRS Nigeria, E-VAT Ghana, certification caisse en France), langue par défaut selon le pays, conversion de montants existants, devise choisie à l'installation (seulement dans Configuration), mode de calcul de TVA autre que TTC-extrait, exports Excel (nombres bruts, non formatés).

### 2026-09-25 — Audit complet (bugs, sécurité, fonctionnalités) : 5 correctifs, 1 chantier restant

**Méthode** : build/tests/`pnpm audit`, balayage statique (fonctions de service qui écrivent sans permission, SQL brut, XSS, secrets), puis parcours réel dans le navigateur avec un jeu de données neuf (fournisseur, client, 3 produits, achat à crédit, dette, transferts, ventes comptant/partielle/carte, remboursement, créance, devis→vente, ticket de service, dépense, promotion, caissier restreint, clôture de caisse, PIN, XSS, toutes les pages FR puis EN).

**Corrigé** : TVA affichée/imprimée sur une vente remisée (le reçu utilisait le montant avant promo alors que la base enregistrée était juste) ; flux de trésorerie sans les remboursements clients ; montant attendu au tiroir sans les acomptes de tickets de service ; `setPin` (exporté, non utilisé) sans contrôle de permission ; montants non formatés dans les messages « dépasse le solde » et à la clôture de caisse.

**Vérifié sain** : verrouillage après 5 essais (même avec le bon mot de passe pendant le blocage), droits du Caissier (menus et données limités à ses ventes), PIN, XSS (noms HTML affichés en texte), aucune erreur console sur 21 pages en FR et EN, aucune fuite de texte français en anglais.

**Corrigé ensuite (même jour)** : le chiffre d'affaires est maintenant NET des remboursements partout — `getSalesSummary` (Accueil, Rapports Ventes), `getTopProducts`, `getMarginsSummary` (donc Compte de résultat), `getProductMarginsBreakdown`. Règle : un remboursement se déduit à la date du remboursement (comme le rapport TVA), revenu = `refund_items.total`, coût annulé seulement si l'article est remis en stock (`refundedCost`, testée). Vérifié : Accueil, Ventes, Marges, TVA et Compte de résultat concordent (284 500 sur le jeu de test).

**Restant** : `earnPoints`/`redeemPoints`/`recordMovement` exportés sans permission (primitives internes, non atteignables hors du bundle) ; remboursements de créances clients absents du tiroir (table sans utilisateur) ; montant compté pré-rempli avec l'attendu à la clôture (favorise l'absence de comptage).

### 2026-09-25 — Contrôles de gestion (permissions, approbations, inventaire, chaîne d'audit)

**Contexte** : demande d'un socle anti-fraude (employés, fournisseurs). Inventaire de l'existant fait avant, voir l'échange ; tout ce qui suit est nouveau. **Tous les seuils sont vides/NULL par défaut : aucun blocage tant que le propriétaire n'active rien** — sauf quelques règles toujours actives (voir « Toujours actif »).

**Données (migration 7)** : réglages `approval_*_threshold`, `cash_variance_threshold`, `price_alert_percent`, `require_purchase_receipt`, `default_credit_limit` ; plafonds personnels `users.limit_refund/stock/credit` ; `audit_log.prev_hash/hash` ; `customers.credit_limit` ; `credit_repayments.received_by/store_id`, `supplier_debt_payments.paid_by` ; `refunds/customer_credits/stock_movements.approved_by` ; `stock_movements.note` ; `purchases.invoice_reference/received_at/received_by`, `purchase_items.received_quantity/previous_unit_cost/price_alert` ; tables `stock_counts`, `stock_count_lines`. Nouvelles permissions : `view_controls`, `approve_actions` (rattrapées sur les rôles existants par `ensureDefaultRoles` au démarrage — Admin/Propriétaire seulement).

**Approbations** ([ApprovalService.ts](packages/core/src/services/ApprovalService.ts)) : au-delà d'un plafond (remboursement, perte/entrée de stock manuelle/régularisation d'inventaire, vente ou ticket à crédit), un responsable (permission `approve_actions`, code PIN) doit approuver ; un utilisateur qui peut approuver n'a lui-même pas besoin d'approbation. Plafond personnel prime sur le seuil global ; NULL = pas de contrôle, 0 = tout contrôler. **Deux temps** : `verifyApprovalInput` (vérifie le PIN, HORS transaction — un PIN faux incrémente le compteur d'essais qui doit survivre à un rollback) puis `checkApproval` (lecture seule, dans la transaction, lève `ApprovalRequiredError`). UI : `ApprovalProvider`/`useApproval().run(action)` redemande le PIN si refusé ([ApprovalProvider.tsx](apps/web/src/features/approval/ApprovalProvider.tsx)). Utilisé par StockPage, RefundModal, SalesPage, ServiceOrdersPage, QuotesPage, InventoryPage.

**Journal infalsifiable** : chaque ligne d'`audit_log` porte `hash = SHA-256(hash précédent | champs)` ; écritures sérialisées (file d'attente) ; `verifyAuditChain` détecte modification, suppression au milieu, insertion hors application (bouton dans Contrôles). Limite : la suppression des DERNIÈRES lignes ou un retour à une ancienne sauvegarde ne se voit qu'en comparant l'empreinte de tête affichée à une valeur notée avant. Journalisé en plus : entrées/pertes/transferts de stock (avant/après, valeur, motif, approbateur), anciennes valeurs pour prix produits, dépenses corrigées, plafonds de crédit clients, rôles/plafonds des utilisateurs, approbations refusées.

**Autres contrôles** : caisse clôturée **en aveugle** (montant attendu jamais affiché avant, recalculé côté service — plus accepté du client — inclut règlements de créances en espèces et tickets de service ; écart au-delà du seuil signalé) ; inventaire physique en aveugle (page Inventaire, écart valorisé, régularisation tracée avec approbation) ; achats : numéro de facture unique par fournisseur, alerte de hausse de prix (dernier coût connu), achats en deux temps optionnels avec réception contrôlée (quantités comptées sans voir la facture, manquant valorisé à réclamer) ; plafonds de crédit par client/par défaut ; règlements de créances rattachés à un encaisseur ; rôles sur mesure (Utilisateurs → Rôles et permissions, Admin verrouillé) et PIN modifiable ; tableau de bord **Contrôles** (signaux par employé/fournisseur, écarts de caisse, inventaires, comparatif de prix fournisseurs, événements sensibles) ; bouton Rembourser dans Historique des ventes pour `manage_refunds` (avant : seulement dans Journaux, Admin).

**Toujours actif (même sans seuil)** : motif obligatoire pour un remboursement et pour une entrée de stock manuelle ; transfert/perte refusés si stock insuffisant ; clôture d'inventaire refusée si rien n'est compté.

**Vérifié dans le navigateur** (migration d'une base existante, puis parcours) : rôle sur mesure, remboursement/perte/crédit/inventaire avec approbation (PIN faux refusé puis bon accepté), clôture de caisse en aveugle, facture en double refusée, alerte de prix, réception avec manquant, tableau de bord et intégrité (32 lignes chaînées), Gérant qui rembourse avec le PIN du propriétaire. Tests : 52 (core) dont chaîne d'audit (modif/suppression/insertion), seuils, écarts d'inventaire, hausse de prix, diff.

**Bug trouvé en test** : l'inventaire n'enregistrait les quantités qu'à la perte de focus du champ — la clôture enregistre désormais toutes les saisies avant de clôturer.

**Limites / pas fait** : régularisations d'inventaire, réceptions d'achats et approbations ne sont pas répliquées en mode réseau (comme les achats) ; `credit_repayments` historiques sans encaisseur (NULL) ; heure = horloge de l'appareil ; le code PIN d'un responsable doit exister (Utilisateurs → Modifier) sinon l'approbation est impossible ; export/rapports PDF du tableau de bord Contrôles non faits.

### 2026-09-25 — Droits par catégorie et par utilisateur, approbation stock réservée Propriétaire/Admin

**Demande** : le gérant peut s'entendre avec son staff pour voler — seuls
Propriétaire/Admin doivent approuver les entrées/sorties de stock, et ils
doivent pouvoir définir les droits par catégorie (rôles) et par utilisateur.

**Fait** :
- `permissions.ts` : `PERMISSION_CATEGORIES` (26 droits répartis en 6
  catégories, chacun une seule fois — testé), `SENSITIVE_PERMISSIONS`
  (`manage_users`, `manage_settings`, `approve_actions`, `view_audit_logs`,
  `view_controls`, `switch_store`), `PermissionOverrides` (`true` = accorde,
  `false` = retire), `applyOverrides`, `assertCanChangePermissions`
  (anti-escalade : on ne peut accorder/retirer un droit sensible que si on
  le possède soi-même).
- Migration `id: 8` : `users.permission_overrides` (JSON). Les droits
  effectifs de `authenticate` = rôle + exceptions ; les approbateurs
  (`ApprovalService`) sont calculés sur ces droits effectifs — donc seuls
  les détenteurs de `approve_actions` (Admin/Propriétaire par défaut, pas
  Gérant) peuvent approuver.
- UI : `PermissionOverridesEditor` (Utilisateurs → « Droits particuliers »,
  Selon le rôle / Autoriser / Interdire par droit) et `RolesSection`
  regroupée par catégorie avec tout cocher/décocher.
- Seuil d'approbation stock : `null` = pas de contrôle, `0` = toute
  entrée/sortie manuelle et régularisation d'inventaire exige un PIN
  Propriétaire/Admin (Configuration → Contrôles de gestion).

**Vérifié dans le navigateur** : caissier avec `manage_stock` accordé
individuellement voit Stock + Inventaire (et pas Utilisateurs) ; seuil à 0 →
entrée manuelle du caissier bloquée par « Approbation requise », seul Test
Admin proposé (pas de Gérant), PIN valide → stock 5. Build + 60 tests OK.

**Limites** : transferts de stock et réceptions d'achat non soumis à
approbation ; approbateurs = PIN obligatoire.

### 2026-09-26 — Remises, dépenses et points sous approbation ; droits par action ; score de risque

**Demande** : hors promotion programmée, aucune réduction sans l'approbation du
propriétaire ; mêmes règles pour les dépenses et les ajustements de points ;
alertes et score de risque par employé ; tout réglable par boutique (seuils,
plafonds par utilisateur, droits créer/modifier/approuver/supprimer).

**Fait** :
- `ApprovalKind` étendu : `discount`, `expense`, `points`. Seuils globaux
  `approval_discount/expense/points_threshold` (**0 par défaut** = tout exige
  une approbation ; vide = pas de contrôle) et plafonds personnels
  `users.limit_discount/expense/points` (migration `id: 9`, aussi les seuils
  d'alerte `alert_refund/loss/discount_percent`).
- **Remise hors promotion** (`createSale`) : `computeUnauthorizedDiscount`
  compare, **côté serveur**, le prix vendu au catalogue (surcharge variante ou
  prix produit) et la remise aux promotions réellement en cours (produit +
  facture) — jamais sur la foi de l'écran. L'échange de points de fidélité
  n'est pas une remise manuelle (exclu). Le montant et le responsable sont
  journalisés (`unauthorizedDiscount`, `discountApprovedBy`).
- **Dépenses** : `createExpense` (montant) et `updateExpense` (seulement la
  hausse) passent par l'approbation ; **points** : `adjustPoints` aussi.
- **Droits par domaine** : nouvelles permissions `approve_refunds/stock/credit/
  discounts/expenses/points` (en plus de `approve_actions` = tout), 
  `delete_expenses` (séparé de `edit_expenses`), `adjust_loyalty_points`
  (avant : ouvert à quiconque avait `manage_customers`, Vendeur compris).
  `listApprovers(kind)` ne propose que les approbateurs du domaine ;
  `checkApproval` revérifie le droit de l'approbateur pour CE domaine.
  Nouvelle catégorie de droits « Approbations ».
- Bouton **Refuser** dans la fenêtre d'approbation (`recordApprovalRejected`,
  compte dans Contrôles).
- **Contrôles** : score de risque 0-100 par employé (`computeRiskScore`,
  plancher à 30 si un signal grave), colonnes Risque et Remises hors promo,
  liste d'**alertes** triée par gravité (`report.alerts`) et carte « Alertes de
  contrôle » sur l'Accueil (droit `view_controls`). Seuils d'alerte réglables
  (Configuration → Contrôles de gestion).

**Vérifié dans le navigateur** : dépense du gérant → « Approbation requise »,
Refuser puis approuver avec le PIN de l'admin ; ajustement de points idem
(message en points) ; devis converti par le caissier après hausse du prix
catalogue → « remise hors promotion de 1 000 » ; **vente avec une vraie
promotion 20 % → aucune approbation demandée** (pas de faux positif) ;
un gérant avec seulement `approve_discounts` n'est pas proposé pour les points ;
alerte + score sur Contrôles et sur l'Accueil. 95 tests.

**Effets à connaître** : les seuils à 0 s'appliquent aussi aux installations
existantes (un gérant qui saisit une dépense a besoin du PIN d'un
Propriétaire/Admin — il doit en avoir un). Les rôles personnalisés qui avaient
`edit_expenses` perdent la suppression tant qu'on ne leur donne pas
`delete_expenses`. **Pas couvert** : prix libres des tickets de service (pas de
catalogue), synchro réseau (l'événement de vente rejoué n'est pas ré-approuvé).

**Suite du 2026-09-26 — entrées et sorties de stock approuvées** : le seuil
d'approbation stock passe à **0 par défaut** (migration `id: 10` : les seuils
vides existants sont mis à 0 ; le propriétaire peut les vider à nouveau).
Approbation aussi pour la **marchandise qui entre par un achat** (`createPurchase`
en achat simple, `receivePurchase` en deux temps, montant = valeur au coût de ce
qui entre) ; le responsable est enregistré sur les mouvements (`approved_by`) et
dans le journal. Pertes/casse/péremption/vol et entrées manuelles l'étaient déjà
(même seuil). Vérifié : gérant → retrait de stock et achat demandent le PIN de
l'admin, stock mis à jour après approbation. **Non gardés** : transferts entre
emplacements (traçables, pas d'entrée/sortie réelle). **Trous repérés sur les
tickets de service (pressing), non corrigés** : remise saisie à la création sans
approbation ; prix d'un article modifiable après encaissement
(`updateServiceOrderItem` recalcule le total sans rejouer paiement/créance, sans
valeur avant/après dans le journal) ; statut d'un article réversible
(retiré → reçu) et retrait possible sans vérifier le solde.

### 2026-09-26 — Contrôles des tickets de service (pressing & autres services)

**Contexte** : le propriétaire d'un service n'est ni au comptoir ni gérant.
Trous repérés (voir entrée précédente) fermés, migration `id: 11`.

- **Tarifs facultatifs** (`service_tariffs`, `ServiceTariffsService`) : le
  propriétaire les définit s'il le souhaite (Configuration → « Tarifs des
  services », droit `manage_settings`) ; **sans tarif la saisie reste
  entièrement manuelle**. Une ligne choisie dans un tarif garde une copie du
  prix de référence (`service_order_items.tariff_price`, relu côté serveur,
  jamais du client) ; une ligne manuelle n'a pas de référence, seule sa
  remise compte. Réduction (prix sous tarif ou remise) → approbation kind
  `discount` (`computeTicketUnauthorizedDiscount`).
- **Nouveau domaine d'approbation `ticket`** (`approve_tickets`,
  `approval_ticket_threshold` = 0 par défaut, `users.limit_ticket`) pour :
  baisse du total d'un ticket **déjà encaissé ou à crédit**
  (`updateServiceOrderItem`, seule la baisse compte, avant/après journalisés),
  **annulation**, **retour arrière d'un retrait**, et **retrait avec un solde
  dû** (montant = solde). Un retrait sur un ticket soldé ne demande rien.
- **Annulation formelle** (`cancelServiceOrder`, jamais de suppression) :
  motif obligatoire, approbation, impossible si un article est déjà retiré ;
  l'encaissé est remboursé par une **ligne de paiement négative** (la caisse et
  la trésorerie se rééquilibrent seules) et les créances sont soldées. Un
  ticket annulé est exclu du Suivi, du compte de résultat, de SYSCOHADA, de la
  liste des tickets des Rapports et de l'Accueil.
- **Contrôles** : tickets « prêts » jamais retirés depuis N jours
  (`stale_ticket_days`, 30 par défaut), retraits avec solde dû, numéros
  manquants dans les suites de ventes/tickets (`findNumberGaps`), tickets à zéro
  ou très bas (< 30 % de la moyenne) et annulations par employé ; alertes
  `subject: "shop"`.
- **Résumé du jour** (`getDailySummary`/`buildDailySummaryText`) : chiffres du
  jour + tout ce qui demande attention, à envoyer par WhatsApp au numéro
  « à notifier » (Contrôles → Résumé du jour) ; **vérification par appel**
  (`getVerificationSample`) : tirage au sort d'opérations avec client + téléphone,
  message WhatsApp de confirmation, part d'opérations anonymes signalée.

**Vérifié dans le navigateur** : tarif « Repassage » créé ; ticket au prix du
tarif → aucune approbation ; à 200 au lieu de 300 → « remise hors promotion de
100 » ; baisse 300→100 sur ticket encaissé → approbation « ticket de 200 » ;
annulation → motif + approbation, ticket marqué Annulé et masqué du Suivi ;
retour arrière d'un retrait → approbation ; retrait d'un ticket soldé → rien ;
résumé du jour et tirage au sort générés. 88 tests.

**Pas fait / limites** : les points de fidélité gagnés sur un ticket annulé ne
sont pas repris ; un ticket dont le total est augmenté après encaissement ne
crée pas de créance ; les lignes manuelles ne sont pas signalées quand des
tarifs existent (piste : ratio lignes manuelles par employé) ; création d'un
ticket toujours saisie du prix libre sans tarif (par choix du propriétaire).

### 2026-09-26 — File d'approbation (validation ultérieure), Phase A locale

**Deux modes par domaine** (Configuration → Contrôles) : `pin` (défaut, comportement inchangé) ou `later` pour stock/dépenses/points (`business_settings.approval_mode_*`, migration 12). Gestes de comptoir (remise, remboursement, retrait avec solde) gardent le PIN.
- **Stock** : « effet maintenant, validation ensuite » — le mouvement est appliqué, une demande `approval_requests` est créée ; un refus crée des contre-mouvements (grand livre append-only, même lot).
- **Dépenses / points** : « bloqué jusqu'à validation » — rien n'est enregistré, la demande porte le payload rejoué à l'approbation (`insertExpense`, `applyPointsAdjustment`). `ApprovalQueuedError` informe l'utilisateur.
- `ApprovalRequestsService.decideApprovalRequest` ; page **Demandes** (`ApprovalsPage`) ; carte sur l'Accueil.
- **Bug corrigé** : Approuver ne répondait pas car `insertExpense` ouvre sa propre `withTransaction` (pas d'imbrication) ; la dépense est maintenant rejouée hors du wrapper, seul le statut est marqué après. Motif de perte traduit dans le résumé.
- Vérifié navigateur : dépense créée à l'approbation, retrait approuvé, historique. Refus avec contre-mouvement non re-testé après correctif.
- **Pas fait (Phase B)** : validation à distance depuis le téléphone du propriétaire (réplication de `approval_requests` via le mode réseau, lui-même non testé sur deux appareils). `sync_id` déjà présent. Anciennes demandes gardent l'ancien libellé brut (« expiry »).

### 2026-09-26 — Approbations sans frein au commerce : profils, plafond d'approbation, « Contrôle effectué », alerte d'attente

Objectif : que le propriétaire soit présent en permanence, chaque soir ou une fois par mois, sans jamais bloquer l'activité (migration 13).
1. **Profils de contrôle** (`domain/controlProfiles.ts`, Configuration → Contrôles de gestion) : *Présent en permanence* (PIN partout), *Passage chaque soir*, *Hebdomadaire ou mensuel* — remplissent seuils, modes et délai d'alerte (rien n'est enregistré avant « Enregistrer »). Seuils exprimés en FCFA puis mis à l'échelle de la devise (`niceRound`).
2. **Plafond d'approbation par personne** (`users.limit_approve`, Utilisateurs) : au-dessus, un approbateur ne peut plus approuver seul ni chez les autres → il faut un responsable de niveau supérieur. Appliqué dans `checkApproval`/`requireApproval*` (auto-approbation), `approverWithinLimit` (PIN d'un autre), `listApprovers(kind, amount)`, et `decideApprovalRequest` (file). Sans effet sur les points. Nouveau : on ne peut pas trancher sa propre demande.
3. **Contrôle effectué** (`ControlsReviewService`, page Contrôles) : date/auteur/note enregistrés dans `business_settings` + journal (`controls_reviewed`) ; affiche les actions et demandes depuis ce contrôle ; bouton « Afficher depuis le dernier contrôle ».
4. **Alerte d'attente** (`approval_pending_alert_hours`, 48 h par défaut) : demande en attente trop longtemps → alerte `pending_approvals` (danger à 3× le délai), aussi dans le résumé WhatsApp.
- Vérifié navigateur : profil appliqué (valeurs + 24 h), Contrôle effectué, gérant avec approve_expenses + plafond 10 000 → dépense de 20 000 mise en file, plafond relevé à 50 000 → enregistrée directement. 96 tests.
- **Non testé** : alerte d'attente en conditions réelles (dépend de l'horloge), escalade avec un PIN de propriétaire sur un gérant plafonné, profils en autre devise dans le navigateur. Le profil ne configure pas les droits du gérant : à faire dans Utilisateurs.

### 2026-09-26 — Droits plus fins, trous d'approbation fermés, confort d'équipe, validation à distance, ticket de service « à payer »

**Ticket de service : le crédit naît au retrait, pas au dépôt.** Un client n'est pas obligé de payer au dépôt : le solde reste « à payer » (statut `unpaid`, aucune créance, client facultatif). `computeUncovered` = total − encaissé − créances déjà créées ; `getServiceOrderBalanceDue`/`listServiceOrderBalancesDue`. `recordServiceOrderPayment` encaisse avant le retrait (« Solde à payer » dans Suivi). Au **retrait** d'un article avec un solde jamais réglé : client obligatoire, approbation `ticket` + plafond de crédit (`checkCreditApproval`), création de la créance (`convertedToCredit` au journal), statut `credit`. Les anciennes créances créées au dépôt restent valables. Vérifié navigateur : ticket sans client à payer plus tard, acompte (Partiel), retrait sans client refusé, retrait avec client → Crédit 2 500.

**Droits découpés** (migration sans effet visible : `PERMISSION_PARENTS`, `inheritSplitPermissions` au démarrage sur tous les rôles ; une exception sur le droit d'origine d'une personne se répercute sur ses enfants sauf exception propre) : `transfer_stock`, `record_stock_losses`, `manage_inventory`, `manage_purchases`, `receive_purchases`, `edit_product_prices`, `view_costs`, `open_close_cash`, `sell_on_credit`, `export_reports`, `manage_backups` + `approve_prices`, `approve_payments`. Appliqués côté service ET dans l'interface (Stock, Produits, Nav, Ventes, exports Rapports/Comptabilité, sauvegardes).

**Trous d'approbation fermés** (migration 14, seuils 0 par défaut, PIN uniquement) : changement de prix produit (écart max vente/achat, kind `price`), paiement d'une dette fournisseur (kind `payment`), suppression d'une dépense (seuil dépense). Ajoutés aux profils de contrôle.

**Confort d'équipe** (migration 15) : le demandeur voit « Décisions sur vos demandes » à l'Accueil et « Nouveau » dans Mes demandes (`decision_seen`) ; approbation groupée dans Demandes ; modèles de rôles (Magasinier, Gérant adjoint, Caissier confirmé, Comptable, Superviseur — jamais de droit d'approbation/administration).

**Validation à distance (mode réseau)** : deux événements `approvalRequest.created`/`decided` (snapshot de la demande, identité = `sync_id`). Seules les demandes dont l'effet est répliqué voyagent : dépenses et stock manuel (avec `movementSyncIds`) ; points, achats, inventaires restent locaux. La décision est rejouée de façon déterministe sur chaque appareil (dépense : mêmes syncIds `<demande>:expense/payment` que l'événement `expense.created` du décideur ; stock : approbation = `approved_by`, refus = contre-mouvements `<demande>:rev:<mouvement>`, idempotents), après revérification du décideur (`assertCanDecide` : droit, plafond, pas le demandeur). L'instantané initial d'un nouveau Worker inclut les demandes en attente.
- **Non testé** : la validation à distance sur deux appareils réels (comme tout le mode réseau) ; seule la logique pure est testée (111 tests). Le décideur reste soumis au canal `ws://` en clair déjà documenté.
- **Pas fait** : réplication des demandes de points/achats/inventaire ; notification push au propriétaire ; droits par boutique.

### 2026-09-27 — Vérification des services externes et du mode réseau : 4 défauts réels corrigés

Vérifié avec un **faux Maître WebSocket** (Node, sans dépendance) contre l'appli en Appareil relié dans le navigateur — première vraie preuve du mode réseau, qui n'avait jamais quitté la théorie.

**Défauts trouvés et corrigés (tous antérieurs à cette session, jamais vus faute de test réel) :**
1. **Le moteur réseau ne tournait que sur l'écran Paramètres** : `useMasterServer`/`useWorkerConnection` étaient appelés dans `NetworkSection` ; dès qu'on changeait d'onglet, plus aucun événement local n'était mis en file ni envoyé, et le Maître ne répondait plus aux connexions. Remonté dans `NetworkProvider` (monté une fois au-dessus de `AuthGate`), que Paramètres ne fait que piloter.
2. **Aucune reconnexion** : le Maître régénérait un jeton à chaque démarrage (et le serveur Rust gardait l'ancien s'il tournait déjà → QR faux), l'Appareil relié perdait son appairage au redémarrage. Maintenant : jeton du Maître persistant (`waribox-master-token`), Maître relancé tout seul s'il tournait (`waribox-master-running`), Appareil relié qui mémorise son appairage (`waribox-worker-pairing`), se reconnecte au démarrage et réessaie toutes les 15 s après une coupure (sauf refus définitif du jeton). Vérifié : redémarrage du faux Maître → reconnexion automatique.
3. **Envoi en direct cassé après une reconnexion** : `onclose` d'un ancien socket effaçait `socketRef` du nouveau (course dans `connect`) — les événements restaient en file jusqu'à la reconnexion suivante. Corrigé (seul le socket courant compte). Vérifié : dépense créée sur un autre onglet que Paramètres → reçue par le faux Maître.
4. **Blocages plateforme** : la CSP Tauri n'autorisait pas `ws:` (connexion Appareil relié et balayage réseau bloqués dans l'appli desktop/Android) → `ws:` ajouté à `connect-src`. Sur Android, `usesCleartextTraffic` était `false` en release (fichier généré `gen/android/app/build.gradle.kts`, gitignoré) → passé à `true` ; **à refaire si `gen/` est régénéré**.

**Vérifié OK :** handshake hello/helloAck avec jeton, réception de `approvalRequest.created/decided` et `expense.created` d'un Maître (demande visible dans Demandes, décision appliquée, dépense créée une seule fois), décision forgée (décideur = demandeur) refusée, envoi Appareil relié → Maître avec syncAck, file d'attente vidée à la reconnexion (`lastSyncSeq` correct). FNE : le bac à sable DGI répond (« Invalid API Key »). Google Drive : sans Client ID, message clair, aucune exception. Liens WhatsApp : construits correctement.

**Bug WhatsApp corrigé :** `buildWhatsAppLink` retirait le 0 initial du numéro pour tous les pays → numéros ivoiriens (+225 07…) et béninois (+229) faux depuis le passage à 10 chiffres. Le 0 est gardé pour 225/229.

**Non testé (matériel/OS requis) :** le serveur Rust du Maître en conditions réelles (compilé seulement), mDNS, balayage réseau, pare-feu Windows, imprimante (WebView2/Android n'exposent pas forcément Web USB/Bluetooth), OAuth Google réel, installation de mise à jour. Le texte d'introduction du mode réseau (« aucune donnée ne transite encore ») était obsolète, corrigé.

### 2026-09-27 — Pays du commerce et numéros WhatsApp (bug signalé sur un vrai ticket)

**Bug** : notifier un client par WhatsApp ouvrait `wa.me/749693849` (« +7 … n'est pas sur WhatsApp ») pour un numéro enregistré 0749693849 — pas d'indicatif configuré et le 0 était retiré. **Corrigé** : nouveau réglage **Pays du commerce** (Configuration → Entreprise, colonne `business_settings.country`, migration 16, 40 pays dans `packages/i18n/src/countries.ts`) qui fixe l'indicatif (`whatsappCountryCode` reste rempli pour compatibilité ; une installation qui n'avait que l'indicatif retrouve son pays). `toInternationalDigits` : numéro « + »/« 00 » gardé tel quel, indicatif déjà présent sans doublon, sinon indicatif ajouté et 0 initial retiré **sauf 225/229** (Côte d'Ivoire, Bénin). Sans pays ni indicatif dans le numéro, le lien n'est plus construit à l'aveugle : message « choisis le pays… » (`openWhatsApp`, garde sur les liens de Contrôles). Le pays proposé suit la devise si aucun n'est choisi. Vérifié : lien `wa.me/2250707070707`. 119 tests.

### 2026-09-29 — Mode réseau : le jeton de pairage n'était visible nulle part en dehors du QR

**Symptôme rapporté** : scan du QR en erreur, recherche automatique du Maître en erreur, et la connexion manuelle par IP/port « demande un jeton » — sous-entendu, aucun moyen de l'obtenir.

**Cause trouvée, confirmée en lisant `MasterView`** : l'écran du Maître (Configuration avancée → Mode réseau) n'affichait le jeton de pairage NULLE PART en texte — seulement encodé dans l'image du QR. Si le scan échoue pour n'importe quelle raison (pas de caméra sur l'appareil relié, contexte non sécurisé, permission refusée), il n'existait **aucun moyen de récupérer le jeton** pour la connexion manuelle, qui l'exige pourtant. La recherche automatique (`searchForMaster`) n'est elle-même utilisable qu'après un premier appairage réussi (elle réutilise le jeton déjà connu, voir Phase 1b) — sans jeton valide, elle échoue aussi, cohérent avec les 3 symptômes rapportés d'un coup.

**Corrigé** : `MasterView` affiche maintenant l'IP, le port et le jeton en clair (texte sélectionnable, bouton « Copier ces informations ») sous le QR, avec un rappel dans le formulaire de connexion manuelle de l'appareil relié (« Trouve ces 3 valeurs sur l'écran du Maître… »). Vérifié dans le navigateur (invoke Tauri simulé, seule façon de faire apparaître l'écran Maître hors runtime réel) : les 3 valeurs s'affichent et le bouton copier ne lève aucune erreur. 119 tests, build OK.

**Pas résolu / à vérifier sur le terrain** : si le jeton maintenant visible reste malgré tout refusé, ou si aucune connexion (scan ou manuelle) n'aboutit même avec le bon jeton, la cause la plus probable est la **joignabilité réseau**, pas l'application — le pare-feu Windows du PC Maître doit autoriser les connexions entrantes vers le port du serveur (une fenêtre Windows demande normalement l'autorisation au premier démarrage du serveur ; si elle a été refusée ou qu'une politique de sécurité l'a bloquée silencieusement — vu une fois avec Smart App Control lors de la compilation, journal du 2026-09-19 — aucune connexion entrante n'aboutira, quel que soit le mécanisme utilisé côté appareil relié). À vérifier : les deux appareils sur le même réseau Wi-Fi (pas un réseau "invité" isolé), et l'autorisation pare-feu du PC Maître pour WariBox sur les réseaux privés.

### 2026-09-29 — Mode réseau : "Le Maître n'a pas répondu à temps" — diagnostic + 2 correctifs de code, cause probable = pare-feu Windows

**Contexte** : suite immédiate de l'entrée précédente (jeton enfin visible) — la connexion échoue toujours, avec ce message précis.

**Diagnostic mené sur la machine réelle du porteur du projet (celle qui héberge le Maître)** :
- `Get-NetIPConfiguration`/`Get-NetRoute` : plusieurs adaptateurs virtuels présents (VirtualBox Host-Only 192.168.56.1, 2× Hyper-V vEthernet 172.x — cohérent avec Android Studio/émulateur déjà documentés) mais **une seule route par défaut, via Wi-Fi (192.168.100.7)** — `local_ip_address::local_ip()` (utilisé par `network_local_ip`) résout donc la bonne adresse, pas un adaptateur virtuel. Écarté comme cause.
- `Get-NetFirewallRule -DisplayName "*WariBox*"` : **aucune règle**. Profil réseau Wi-Fi : Privé. **Aucune exception pare-feu n'existe pour l'application** — le comportement par défaut de Windows (bloquer silencieusement une connexion entrante non autorisée, sans forcément réafficher de popup selon les cas) explique un blocage total et silencieux, cohérent avec le symptôme : le Worker n'obtient ni erreur immédiate ni réponse, jusqu'à épuiser son propre délai d'attente.
- **Pas modifié moi-même** : ajouter une règle pare-feu est un réglage système/sécurité, hors de ce que je peux faire à la place du porteur du projet — voir la piste ci-dessous pour la solution proposée (exception ajoutée par l'installateur, avec sa propre invite d'élévation que l'utilisateur approuve lui-même).

**2 bugs de code réels trouvés en relisant le protocole, corrigés indépendamment de la cause pare-feu** :
1. **Message d'erreur trompeur sur un refus rapide** (`useWorkerConnection.ts`) : `onclose` ne distinguait pas "le socket ne s'est jamais ouvert" (adresse injoignable, connexion activement refusée — típiquement en quelques millisecondes) de "le délai de 5 s a expiré sans réponse" — les deux affichaient soit le même message de délai, soit, pire, **aucun message du tout** (statut "Erreur" vide) si la fermeture arrivait avant le timer. Corrigé : `timeoutRef.current !== null` au moment de `onclose` signale une fermeture avant toute résolution du handshake → nouveau message dédié (`network.worker.errors.connectionClosed`, distinct du message de délai). Vérifié dans le navigateur : connexion vers un port fermé (localhost) → nouveau message en ~quelques ms ; vers une IP non routable → même message (fermeture rapide côté OS dans cet environnement de test) — les deux chemins de code (fermeture précoce vs délai de 5 s) coexistent et restent corrects.
2. **Fenêtre de perte d'événements côté Maître** (`useMasterServer.ts`) : `listen("network:master-event", ...)` n'était enregistré qu'**après** deux `invoke` (`network_start_master` qui lance déjà la boucle d'acceptation de connexions, puis `network_local_ip`) — un événement Tauri émis avant qu'un `listen()` existe côté JS est perdu sans rejeu. Fenêtre étroite en pratique (un Worker ne se connecte qu'après avoir vu le QR/jeton, bien après ce court instant), sauf pour la reconnexion automatique très rapide d'un Worker déjà apparié juste après un redémarrage du Maître — corrigé en enregistrant le `listen()` en tout premier, avant tout `invoke`, avec nettoyage du listener si un `invoke` suivant échoue.

**Vérifié** : build + 119 tests OK. Les deux nouveaux messages distincts testés dans le navigateur (voir ci-dessus).

**Pas fait — proposé, pas implémenté** : ajouter automatiquement une exception pare-feu Windows au moment de l'installation (custom action NSIS/WiX élevée, avec sa propre invite que l'utilisateur approuve) — éviterait la manipulation manuelle à chaque nouvelle installation. Pas fait cette session (changement d'installateur plus large, pas vérifiable sans un vrai test d'installation élevée). **En attendant, action manuelle nécessaire sur le PC qui héberge le Maître** : autoriser WariBox dans le pare-feu Windows (réseaux privés) — via Panneau de configuration → Pare-feu Windows Defender → "Autoriser une application" (ou `Set-NetFirewallRule`/`New-NetFirewallRule` en PowerShell, à faire par le porteur du projet lui-même, pas par une IA).

### 2026-10-18 — Pack Pharmacie (lots périmés, fiche médicament, ordonnance, détail de boîtes, traçabilité)

**Contexte** : suite d'une analyse concurrentielle (aucun POS africain ne traite sérieusement la pharmacie). Plan validé avant codage. Décisions du propriétaire : périmé = **blocage + dérogation par un responsable (PIN)** ; boîte/plaquette = **action « Détailler »** (pas de conversion automatique à la vente) ; ordonnance = **indicateur + saisie tracée** (pas de registre des stupéfiants).

**Trou réel trouvé dans le code existant** : `consumeStockFefo` triait par péremption mais **ne retirait pas les lots périmés** — un lot périmé se vendait en premier — et `createSale` validait le stock sur le solde total. Idem `transferStock`. Un achat (`createPurchase`/`receivePurchase`) créait aussi le lot **sans date de péremption**. Corrigé pour toute l'app (une boutique alimentaire en profite aussi), pas seulement en secteur pharmacie.

**Règles métier (à ne pas casser)** :
- **Périmé = date STRICTEMENT antérieure à aujourd'hui** (`isExpired`, [domain/expiry.ts](packages/core/src/domain/expiry.ts)). Un lot périmé ne se vend pas, ne se transfère pas, ne s'ouvre pas en détail. Il part par un **rebut tracé par lot** (`writeOffExpiredBatches`) ou par une **dérogation de vente** (`createSale({ expiredOverride: true })`, qui exige TOUJOURS un responsable : `checkApproval` avec `thresholdOverride: 0`, même si les seuils sont vides).
- **Stock vendable ≠ solde** : `getSellableQuantity` = solde − lots périmés (`computeSellableQuantity`). Une ancienne sortie enregistrée sans lot (l'ancien « retrait pour péremption », qui ne touche pas au lot) est supposée avoir évacué les périmés d'abord, sinon un produit dont on a jeté les périmés à la main resterait bloqué.
- `consumeStockFefo` : `includeExpired` vaut `false` par défaut pour une vente, `true` pour un ajustement (écart d'inventaire).
- Un produit **suivi en péremption** exige une date à l'achat (`expiryRequired`) et refuse une marchandise déjà périmée (`receivedExpired`) ; en achat en deux temps, lot et date se saisissent à la **réception**.
- **Ordonnance** : un produit `requires_prescription` oblige une référence sur la vente (`sales.prescription_ref`/`prescriber`), imprimée sur le reçu, répliquée dans l'événement `sale.created`. Un devis converti en vente avec un produit sur ordonnance échoue tant qu'on n'a pas de champ ordonnance côté devis (limite connue).
- **Détailler** (`breakDownPack`, [StockService.ts](packages/core/src/services/StockService.ts)) : −N boîtes, +N × `units_per_parent` unités, au même emplacement ; le **lot suit** (même numéro, même péremption) et le **coût de la boîte est réparti** sur les unités (`breakdownUnitCost`). Un lot est **toujours créé pour les unités détaillées**, même sans lot d'origine — sans lui la marge retomberait sur `products.purchasePrice`, c'est-à-dire le prix d'une boîte appliqué à une plaquette. Lien boîte → détail : `product_variants.parent_variant_id` + `units_per_parent`, **un seul niveau**, même produit. Les présentations apparaissent comme **tuiles séparées** en caisse (`saleTiles` dans SalesPage) ; `addToCart(product)` ne vise que la variante de base (`parentVariantId == null`).
- **Équivalents** (`findEquivalents`) : même DCI + même dosage (accents/espaces ignorés, forme comparée seulement si les deux la renseignent) ; sans DCI aucune équivalence n'est devinée.
- **Traçabilité** (`getLotTrace`) : par numéro de lot (les unités détaillées gardent le numéro) → emplacements, achat/fournisseur d'origine, ventes et clients, avec message WhatsApp de rappel (`whatsapp.lotRecall`). Les clients de passage sans numéro ne sont pas joignables (compté et affiché).

**Fait** : migration `id: 17` (fiche médicament sur `products`, ordonnance sur `sales`, lien boîte→détail sur `product_variants`) ; nouvel événement de synchro `stockBreakdown.created` (appliqué et revalidé dans `applyRemoteEvents.ts` : quantités, même emplacement, lien boîte→détail identique localement) ; `ExpiryPanel` (4 paliers + rebut), `PackPanel`, `LotTracePanel` dans Stock ; section « Pack Pharmacie » dans Apparence avec **catégories de départ** (`installStarterCategories`, idempotent, jamais automatique) ; événements `expired_sale`/`expired_writeoff` dans Contrôles ; 25 tests purs (`expiry.test.ts`, `pharmacy.test.ts`).

**Vérifié dans le navigateur (base neuve puis migration d'une base existante)** : lot périmé exclu de la vente (5 valides vendues, la 6ᵉ déclenche la confirmation puis la dérogation ; le périmé est consommé en dernier recours) ; transfert d'un stock en partie périmé refusé ; rebut (lot vidé, valeur 900 tracée, alerte disparue) ; achat refusé sans date puis avec date passée, accepté avec date valide ; fiche médicament + « Sur ordonnance » ; vente refusée sans référence puis acceptée, référence **dans le PDF du reçu** ; équivalents (accents/espaces normalisés, stock hors périmés) ; Détailler 2 boîtes → 20 plaquettes ; vente de 3 plaquettes ; **marge : coût 990 = 600 + 300 + 3 × 30** (le coût suit la plaquette) ; traçabilité du lot (2 ventes) ; catégories de départ créées une fois, aucun doublon au second clic ; événements visibles dans Contrôles ; aucune erreur console. Build + 144 tests OK.

**Non vérifié / limites** :
- **Réseau** : `stockBreakdown.created` n'a été testé que par construction (revalidation à l'application) ; pas rejoué sur un faux Maître ni sur deux appareils.
- Dérogation par un **non-responsable** (flux PIN de `ApprovalProvider`) non rejouée dans le navigateur ; l'administrateur du compte de test s'auto-approuve.
- Le **rebut** passe toujours par le code PIN (jamais en validation ultérieure) ; l'ancien « Retrait du stock » avec motif Péremption ne vide pas le lot (il reste listé comme périmé tant qu'on n'utilise pas le rebut).
- L'analyse « top produits » additionne boîtes et plaquettes d'un même produit dans une seule ligne (quantité vendue mélangée).
- Pas de registre des stupéfiants, pas de base de médicaments préchargée (DCI saisis à la main), pas de tiers-payant/assurance, conformité réglementaire propre à chaque pays **à valider avec un pharmacien** avant commercialisation.

### 2026-10-26 — Audit de sécurité/robustesse du mode réseau et des PIN, harnais de test SQLite réel

**Contexte** : audit complet demandé avant de décider de la direction de l'évolution. 4 points sérieux corrigés, puis chasse aux « petits blocages futurs ».

**Nouveau harnais de test** : `setDatabaseBackend()` ([client.ts](packages/database/src/client.ts)) remplace le worker SQLite du navigateur par un autre moteur ; [testDb.ts](packages/core/src/test/testDb.ts) branche `node:sqlite` en mémoire (bootstrap, migrations, `withTransaction` et drizzle tournent tels quels). `createDevice()`/`useDevice()` simulent plusieurs appareils (une seule base active à la fois — rebasculer avant chaque opération). [seed.ts](packages/core/src/test/seed.ts) fournit une entreprise minimale (admin/gérant/caissier avec PIN). Cela comble la « piste 2 » (tests d'intégration) pour tout ce qui passe par `packages/core`.

**PIN** : 6 à 8 chiffres, imposé côté service ([pin.ts](packages/core/src/auth/pin.ts)) ; les anciens PIN de 4 chiffres restent valides. Verrouillage progressif ([lockout.ts](packages/core/src/auth/lockout.ts)) : dès 5 erreurs 30 s, puis 5 min (10), 30 min (15), 1 h (20) ; le compteur ne repart à zéro qu'après un succès. **Le hash du PIN n'est plus copié sur les appareils reliés** : l'instantané y met `remote:v1`, et le PIN se vérifie chez le Maître par défi/réponse ([pinProof.ts](packages/core/src/auth/pinProof.ts) : nonce à usage unique 60 s, preuve HMAC liée à une opération). Hors connexion au Maître, un appareil relié ne peut plus valider par PIN ni déverrouiller par PIN (se reconnecter avec le mot de passe). `passwordHash` reste répliqué (compromis assumé).

**Décideur d'approbation** : un événement `approvalRequest.decided` envoyé par un appareil relié est refusé (`FORBIDDEN_FROM_WORKER`) ; la décision passe par le message `approvalDecision` avec preuve de PIN ([ApprovalRequestsService.decideApprovalRequestRemote](packages/core/src/services/ApprovalRequestsService.ts)).

**Protocole Maître extrait et testable** : [masterProtocol.ts](packages/core/src/sync/masterProtocol.ts) (le hook `useMasterServer` ne fait plus que le brancher), [workerRpc.ts](packages/core/src/sync/workerRpc.ts) côté appareil relié. Un événement refusé renvoie `syncRejected` + raison (trace d'audit `sync_event_rejected`) ; l'appareil le garde visible dans Mode réseau (`__sync_outbox.rejected_at/reject_reason`, migration 18) avec Réessayer/Abandonner. Les événements sont traités en file (ordre d'arrivée = ordre du journal). Un type d'événement inconnu est refusé (avant : ignoré puis rediffusé).

**Serveur Rust** ([network.rs](apps/desktop/src-tauri/src/network.rs)) : délai de 10 s pour le `hello`, 32 connexions max, `hello` ≤ 4 Ko, messages ≤ 2 Mo, bannissement 60 s d'une IP après 5 poignées de main ratées (testé sur de vraies connexions, voir la re-vérification ci-dessous).

**Blocages futurs corrigés** : (1) **numéros de documents** calculés par `COUNT(*)+1` alors que `number` est UNIQUE : une vente faite hors ligne sur un appareil relié était refusée à jamais par le Maître dès que le numéro existait déjà, une ligne supprimée faisait réutiliser un numéro, et la suite ne repartait jamais de 1 en début d'année (que le contrôle des numéros manquants suppose). Maintenant `nextDocumentNumber` (max de l'année + 1, [documentNumber.ts](packages/core/src/services/documentNumber.ts)) et, à la réception, `uniqueSaleNumber` suffixe le numéro (`VTE-2026-000004-A1B2`) s'il est déjà pris. (2) `getMaxSyncSeq` relisait tout le journal à chaque connexion. (3) Aucun `ErrorBoundary` : une exception de rendu donnait un écran blanc ([ErrorBoundary.tsx](apps/web/src/components/ErrorBoundary.tsx), par page et global). (4) Pages chargées à la demande (`React.lazy`) : bloc principal 2,36 Mo → 766 Ko. (5) Écran d'erreur d'initialisation de la base : bouton Recharger + consigne de ne pas désinstaller. (6) Migrations 15/16 dans le désordre (inoffensif, réordonnées) + test qui impose des ids sans trou ni doublon. (7) Test de parité des clés FR/EN et de présence de chaque `t("…")` littéral. (8) `*.tsbuildinfo` n'est plus suivi par git ; `pnpm lint` (web) = vérification de types au lieu d'un eslint absent.

**Bug trouvé par la vérification navigateur** : `SetupAdminScreen` gardait `pattern="\d{4}"`/`maxLength={4}` (et `UsersPage` `maxLength={4}`), ce qui rendait impossible la saisie d'un PIN de 6 chiffres malgré la règle côté service — corrigé.

**Dépendances** : surcharges pnpm `dompurify >=3.4.17`, `shell-quote >=1.11.0` ; l'audit passe de 8 à 2 avis, tous deux `xlsx` (écriture seule, non exploitable). La version corrigée n'existe que sur le CDN de SheetJS (hors npm) : `pnpm --filter @gestion-boutique/reports add https://cdn.sheetjs.com/xlsx-0.20.3/xlsx-0.20.3.tgz`, à faire à la main.

**Risques connus restants** : un appareil relié qui connaît le jeton peut émettre une dépense/vente sans approbation (le Maître ne revérifie pas les seuils d'approbation sur ces événements) ; canal `ws://` en clair ; `__sync_log` et `audit_log` grossissent sans purge ; dates de rapport en UTC alors que `todayISO()` est en heure locale (écart d'un jour possible hors UTC) ; le stock d'un appareil relié ne contient que les lots de l'instantané, pas l'historique des mouvements.

### 2026-10-26 — Deuxième passe de recherche de bugs (parcours métier sur base SQLite réelle)

**Méthode** : parcours complets sur le harnais SQLite réel ([BusinessFlows.test.ts](packages/core/src/services/BusinessFlows.test.ts), [BusinessFlows2.test.ts](packages/core/src/services/BusinessFlows2.test.ts)) en vérifiant des invariants (stock, argent, marge, créances) et en lançant les mêmes actions **en parallèle** (`Promise.allSettled`) pour simuler un double clic ou deux postes. Chaque correctif a été validé en réintroduisant le bug : le test correspondant échoue.

**Bugs réels corrigés** :
1. **Vente avec quantité nulle/négative/NaN, prix négatif, remise supérieure à la ligne** acceptée par `createSale` (une vente à 0 était enregistrée, une quantité négative pouvait ajouter du stock). Nouveau [validation.ts](packages/core/src/domain/validation.ts) (`assertValidLines`, `assertValidAmount`, `assertValidTaxRate`) appliqué aux ventes, devis, tickets de service, achats (coût), dépenses, produits (prix/TVA), caisse.
2. **Remboursement d'une vente à crédit** : il sortait la totalité en espèces alors que le client n'avait payé qu'une partie, et la créance restait due pour des articles rendus. Maintenant `createRefund` réduit d'abord la créance ouverte, et ne rend en espèces que le surplus (journal : `cashRefund`, `creditReduced`).
3. **Règlement de créance / paiement de dette** non atomiques : deux règlements simultanés dépassaient le solde, un montant NaN passait. Mis en transaction ; une créance soldée passe maintenant la **vente** (ou le ticket) à « payée » (elle restait « partielle/crédit » à jamais).
4. **Retrait d'un article de ticket** : double clic ou deux articles retirés ensemble créaient **deux créances** pour le même solde (client débité deux fois). Mis en transaction (approbation vérifiée avant, hors transaction).
5. **Vérifications faites avant la transaction, donc périmées** (même famille) : réception d'un achat deux fois (marchandise entrée deux fois), clôture d'inventaire deux fois, annulation d'un ticket deux fois (encaissé remboursé deux fois), approbation d'une demande de points deux fois (points crédités deux fois), conversion d'un devis deux fois (deux ventes), ouverture/clôture de caisse en double. L'état est relu **dans** la transaction (ou réservé par une instruction atomique pour le devis, qui revient à son statut d'origine si la vente échoue).
6. `createProduct`, `createQuote` et l'ajustement de points sont atomiques (produit sans variante, devis sans lignes).
7. `SalesPage` : garde de ré-entrée (`useRef`) sur l'encaissement ; vérifié au navigateur (3 activations simultanées = 1 vente).

**Règle à retenir** : `withTransaction` n'est PAS réentrante (verrou en file : une transaction imbriquée se bloque). Tout contrôle d'état (statut, solde, « déjà fait ») doit être relu **à l'intérieur** de la transaction qui écrit, et une vérification de PIN doit rester **hors** transaction (un échec doit laisser son compteur d'essais). Ne jamais appeler une fonction qui ouvre sa propre transaction depuis l'intérieur d'une autre.

**Connu, non corrigé** : les rapports (`getSalesSummary`, marges, trésorerie) relisent des tables entières puis filtrent en JavaScript — lent au-delà de quelques dizaines de milliers de lignes ; dates des rapports en UTC alors que « aujourd'hui » est en heure locale ; les actions de l'interface autres que l'encaissement s'appuient sur le bouton désactivé + l'atomicité des services (pas de garde de ré-entrée dédiée).

### 2026-10-26 — Re-vérification complète (et ce qu'elle a trouvé)

Demandée parce que les vérifications précédentes laissaient des trous. Méthode : build/tests **sans cache** (`turbo run build test --force`), lockfile figé (`pnpm install --frozen-lockfile`), **chaque commit** compilé et testé seul dans un worktree isolé, Rust sur de vraies connexions, navigateur sur les parcours jamais exercés.

**Défaut trouvé par cette re-vérification** : après l'arrêt du Maître (`stop_server`), une connexion **déjà authentifiée restait ouverte** et continuait de relayer ses messages à l'application. La boucle de lecture s'arrête maintenant avec le writer de la connexion (`select!` sur `writer_task`).

**Serveur Rust testable sans Tauri** : `start_server`/`stop_server`/`handle_connection` ne dépendent plus d'`AppHandle` mais d'un `EventSink` (l'événement Tauri en production, une liste en mémoire en test). `tauri::test::mock_app` est inutilisable ici (Windows : `STATUS_ENTRYPOINT_NOT_FOUND`, manifeste manquant). 14 tests dont 9 sur de vraies connexions (client `tokio-tungstenite`) : mauvais jeton coupé + aucun événement, bannissement après 5 échecs, `hello` valide relayé et réponse serveur→client, message > 2 Mio coupé, connexion TCP/WebSocket muette coupée (`HELLO_TIMEOUT` vaut 800 ms en test), `hello` surdimensionné refusé, plafond de 32 connexions, démarrage idempotent, arrêt. Lancés 3 fois de suite : stables.

**Navigateur** (faux Maître WebSocket Node + faux runtime Tauri injecté dans la page, scripts jetables) : appareil relié connecté de bout en bout ; une dépense créée hors ligne part en `sync`, le Maître répond `syncRejected`, la liste « Événements refusés » s'affiche avec la raison, **Réessayer** renvoie l'événement, **Abandonner** le retire ; côté Maître, `Démarrer le serveur` affiche IP/port/jeton, un `hello` reçoit `helloAck` + instantané (seulement les 2 hash de mot de passe, **aucun hash de PIN ni de code de maintenance**), un événement `approvalRequest.decided` forgé reçoit `syncRejected`. Aussi vérifiés : PIN de 4 chiffres refusé / 6 chiffres accepté dans Utilisateurs, verrouillage réel de l'écran PIN (le bon PIN reste refusé pendant le verrou, puis accepté), `ErrorBoundary` déclenché par une vraie erreur de rendu (message, Réessayer, retour, changement d'onglet), et **aucune clé de traduction brute** sur les 22 onglets en FR et en EN (détecteur validé en y injectant une fausse clé).

**Encore jamais exécuté** : la vérification de PIN à distance par un vrai appareil relié contre un vrai Maître (couverte seulement par les tests vitest qui relient `masterProtocol` et `workerRpc` en mémoire), l'appli Tauri installée (desktop/Android), le réseau sur deux machines.

### 2026-10-26 — Mode focus (plein écran) + PIN de déverrouillage séparé du PIN d'approbation

**Demande** : l'appli se lance en plein écran sur PC et tablette (concentration), avec retour possible en mode fenêtre, mais **sortir demande un code à définir**. En même temps : recenser tous les codes demandés par l'appli et décider lesquels sont communs ou distincts.

**Inventaire des codes (décisions du propriétaire)** :

| Code | Où | Portée |
|---|---|---|
| Mot de passe | connexion, changement de mot de passe | par utilisateur |
| **PIN de déverrouillage** (`users.pin_hash`) | écran de verrouillage de session | par utilisateur, 6-8 chiffres |
| **PIN d'approbation** (`users.approval_pin_hash`, nouveau) | validation d'une remise, remboursement, dépense, perte de stock, etc. | par utilisateur, 6-8 chiffres, **obligatoirement différent** du PIN de déverrouillage |
| **Code de maintenance** (`business_settings.maintenance_code_hash`) | Configuration avancée, installer une mise à jour | un seul pour l'entreprise, 6 caractères mini |
| **Code du mode focus** (`business_settings.focus_code_hash`, nouveau) | quitter le plein écran | un seul pour l'entreprise, 4 caractères mini |

Décisions : code focus **dédié** (≠ maintenance), maintenance et PIN d'approbation **séparés**, PIN de déverrouillage et PIN d'approbation **séparés** (un PIN vu par-dessus l'épaule à l'écran de verrouillage ne permet plus d'approuver).

**PIN d'approbation** : migration `id: 19` ajoute `approval_pin_hash` + compteur d'essais propre (`approval_failed_attempts/locked_until`, un échec de l'un ne bloque pas l'autre) et **copie le PIN existant** dans `approval_pin_hash` pour que les responsables continuent d'approuver après la mise à jour (ils le changent ensuite dans Utilisateurs). `verifyApprovalPin` (AuthService) sert `verifyApprovalInput`/`listApprovers` (un responsable sans PIN d'approbation n'est plus proposé). À distance : le défi/réponse de `pinProof.ts` porte un `kind` (`unlock`|`approval`) — le Maître prend le hash et le compteur correspondants, et `decideApprovalRequestRemote` refuse une preuve du PIN de déverrouillage (`expectedKind: "approval"`). L'instantané remplace aussi `approvalPinHash` par `remote:v1`. `createUser`/`updateUser` refusent deux PIN identiques (y compris quand un seul est modifié, en comparant au hash de l'autre).

**Mode focus** : `tauri.conf.json` démarre la fenêtre PC en `fullscreen: true` (aucun flash) ; permissions `core:window:allow-set-fullscreen/is-fullscreen`. La **décision** (qui a droit au plein écran, quand il s'enclenche, quand un code est exigé) est pure et testée : `packages/core/src/domain/focusPolicy.ts` — téléphone (petit côté < 600 px) = pas de mode focus ; PC Tauri et tablette Android = automatique ; PWA installée = au premier toucher (l'API Fullscreen exige un geste) ; simple onglet de navigateur = jamais forcé (bouton manuel). `apps/web/src/features/focus/` : `FocusProvider` (monté au-dessus d'`AuthGate`, donc actif dès l'écran de connexion), `FocusToggleButton` (barre du haut + bouton flottant sur connexion/verrouillage), `FocusCodeSection` (Configuration → Sécurité). **La sortie n'est pas mémorisée** : chaque lancement repart en plein écran (c'est le but). Sans code défini, la sortie est libre. Le code de maintenance sert de secours (« code oublié ») mais **se vérifie séparément** (compteurs d'essais distincts).
- **Android** : le `WebChromeClient` de wry ferme immédiatement toute demande plein écran de la page (`onShowCustomView` → `onCustomViewHidden`), l'API Fullscreen y est donc inutilisable. Le plein écran passe par un pont natif `WariBoxNative.setImmersive()` posé dans `MainActivity.kt` (`onWebViewCreate` + `addJavascriptInterface`) qui cache les barres système. **`gen/` est ignoré par git** : la copie versionnée est `apps/desktop/android-overrides/MainActivity.kt`, à recopier dans `gen/android/app/src/main/java/com/waribox/app/` après tout `tauri android init` (comme `usesCleartextTraffic`). Un ancien APK sans ce pont n'a pas de mode focus (la politique le détecte).
- **Limites assumées** : en PWA/navigateur, Échap ou F11 quittent le plein écran sans code (impossible à empêcher depuis une page web) — l'appli y rentre au toucher suivant. Sur PC, Alt+F4 / la touche Windows restent disponibles (c'est un mode concentration, pas un kiosque verrouillé). Le hash du code focus est répliqué aux appareils reliés (une tablette Worker doit pouvoir vérifier le code hors ligne) ; pas celui de maintenance, donc le secours « code oublié » n'y fonctionne pas.

**Tests** : 257 (core) dont `focusPolicy`, `FocusCodeService` (verrouillage progressif, secours maintenance, `updateSettings` ne peut pas écraser le hash, instantané), séparation des deux PIN (compteurs, identiques refusés, type de PIN demandé à distance, décision d'approbation refusant une preuve du mauvais PIN).

### 2026-10-31 — Performance des lectures (index + Accueil) mesurée sur 20 000 ventes

**Mesure** (harnais SQLite natif, donc un MINIMUM : le worker WASM d'un téléphone est plusieurs fois plus lent) : avec 20 000 ventes, `getSalesSummary` prenait 253 ms et l'Accueil l'appelle **3 fois** par visite (aujourd'hui, hier, « mes ventes ») en relisant TOUTES les ventes à chaque fois. La base n'avait **aucun index** (hors contraintes UNIQUE).

**Fait** : migration `id: 20` (12 index : `sales(created_at)`, `sales(store_id, created_at)`, `sale_items(sale_id)`, `payments(reference_type, reference_id)`, `stock_movements(variant_id, location_id)`/`(reference_type, reference_id)`/`(batch_id)`, `refunds(created_at)`, `refund_items(refund_id)`, `audit_log(created_at)`, `customer_credits(sale_id)`...) ; `getSalesSummary` filtre en SQL (dates, boutique, vendeur) au lieu de tout relire — 253 ms → 3 ms pour « aujourd'hui ». [ReportsSummary.test.ts](packages/core/src/services/ReportsSummary.test.ts) compare le résultat à un calcul naïf en JavaScript sur 10 cas (bornes 00:00:00 / 23:59:59, remboursements d'anciennes ventes, hors période, autre boutique, autre vendeur) ; deux bugs injectés à la main sont attrapés.

**Suite le même jour** : voir l'entrée « Les derniers restes » ci-dessous (rapport Contrôles, Marges, Historique paginé).

### 2026-10-31 — Les derniers restes : performance, approbations des appareils reliés, sauvegardes chiffrées, fuseaux, Android, xlsx

**Performance (mesures sur 20 000 ventes, harnais natif = minimum)** : `getControlsReport` ne relit plus les tables entières (SQL pour refunds/audit/stock/caisse/créances, Maps au lieu de `.filter()` dans les boucles ; ventes limitées à 6 colonnes mais toutes lues, car numéros manquants et ventes anciennes remboursées l'exigent). `getMarginsSummary`/`getProductMarginsBreakdown`/`getTopProducts` partagent `loadPeriodData` (ventes de la période + remboursements de la période + ventes d'origine, `IN (...)` découpés par 500 : SQLite limite les paramètres) et ne lisent que les mouvements/lots de ces ventes : marges d'un mois **580 → 44 ms**, toute l'année 268 ms. `listSales` accepte `limit`/`offset` et son filtre « mode de paiement » est une sous-requête (l'ancienne liste d'identifiants dépassait la limite de paramètres au-delà de ~32 000 ventes) ; `listSalePayments(db, ids)` ; l'**Historique des ventes** charge 100 ventes à la fois (« Afficher plus de ventes », une ligne de plus lue pour savoir s'il y en a d'autres) et cherche le paiement de chaque ligne dans une Map (avant : `find` sur tous les paiements, par ligne). **Chaque réécriture est prouvée par un instantané pris avec l'ANCIEN code** ([ControlsReport.test.ts](packages/core/src/services/ControlsReport.test.ts), [MarginsReports.test.ts](packages/core/src/services/MarginsReports.test.ts) — recapturer en remettant temporairement l'ancienne version du service, voir l'en-tête du test) et par des mutations injectées à la main (filtre boutique des remboursements, prorata des quantités d'une vente remboursée, type de mouvement, période des remboursements, coût du lot : toutes détectées ; le jeu de données a été complété jusqu'à ce que chaque mutation échoue).

**Approbations des appareils reliés (le gros trou « Risques connus » du 2026-10-26)** : le Maître **revérifie** maintenant les seuils pour `expense.created`, `sale.created` (remise hors promotion, part à crédit + plafond du client, mêmes calculs que `createSale` via `computeUnauthorizedDiscountForItems`) et `stockEntry/stockLoss.created` ([workerApproval.ts](packages/core/src/sync/workerApproval.ts), appelé par `applyRemoteSyncEvent` quand l'origine est `worker`, après le test d'idempotence : le renvoi d'un événement déjà appliqué passe). Un responsable n'est reconnu que par une **autorisation** (`grantId`, [approvalGrants.ts](packages/core/src/sync/approvalGrants.ts)) que le Maître délivre quand il vérifie lui-même un PIN d'**approbation** pour cet appareil : 5 minutes, usage unique, liée au responsable et à l'appareil, retirée de ce qui est consigné/rediffusé. L'appareil la joint à l'événement (`attachApprovalGrant`, `SyncEvent.approverId/actorId/grantId`). Le droit et le plafond du responsable sont revérifiés (`checkApproval`). Tests : [masterProtocol.test.ts](packages/core/src/sync/masterProtocol.test.ts) (autorisation absente, inventée, déjà utilisée, d'un autre appareil, PIN de déverrouillage, renvoi) + mutation « croire l'approbation déclarée ». **Limites** : stock en validation ultérieure accepté sans approbation (la demande suit dans un autre événement, non reliable avec certitude) ; l'autorisation n'est pas liée à UNE opération (5 min, une fois, dans les limites du responsable) ; dérogation de lot périmé non revérifiée ; la voie vente/stock n'est testée que par le code commun (le test bout en bout porte sur la dépense). Piège du banc d'essai : une requête PIN fait passer le moteur sur la base du Maître ; la réponse doit rendre la main à l'appareil relié.

**Sauvegardes chiffrées** : mot de passe optionnel (Configuration → Sauvegardes) → AES-256-GCM, clé PBKDF2-SHA256 600 000 itérations, en-tête `WBXBKP1` avec itérations/sel/IV ([backupCrypto.ts](packages/core/src/backup/backupCrypto.ts)) ; GCM refuse un mauvais mot de passe ET un fichier altéré. Le mot de passe est gardé sur l'appareil (`localStorage`, [backupPassphrase.ts](apps/web/src/features/settings/backupPassphrase.ts)) pour que les sauvegardes automatiques se chiffrent sans rien demander (local, Drive, téléchargement manuel, copie « avant import »), extension `.enc`. L'import reconnaît un fichier chiffré par son en-tête, essaie le mot de passe de l'appareil puis le demande. Sans mot de passe défini, comportement inchangé (fichier `.sqlite3` en clair, toujours importable). **Un mot de passe perdu = sauvegarde irrécupérable** (dit dans l'interface). Vérifié dans le navigateur : fichier chiffré sans « SQLite format 3 » lisible, mauvais mot de passe refusé avec message, bon mot de passe → restauration, rechargement, reconnexion.

**Fuseaux horaires** : les `created_at` sont en UTC mais « aujourd'hui » est un jour local. [localDay.ts](packages/core/src/domain/localDay.ts) convertit les bornes d'un jour local en bornes UTC (`localDayStartUtc/EndUtc`) pour tous les filtres de période (ventes, tickets, stock, audit, caisse, rapports, SYSCOHADA, Contrôles, résumé du jour) et un horodatage UTC en jour local (`utcToLocalDay`) pour les regroupements par jour/mois des rapports. Sans effet en fuseau UTC (Côte d'Ivoire, Ghana, Sénégal) ; en UTC+1 (Nigeria, Cameroun, Bénin) une vente à 23h30 locale tombe dans le bon jour (testé avec `TZ=Africa/Lagos`). **Pas converti** : l'affichage des heures (les écrans montrent encore l'heure UTC brute) et les dates de dépense (jour saisi + midi, ≤ 12 h d'écart).

**Android** : `pnpm android:sync` ([sync-android-overrides.mjs](scripts/sync-android-overrides.mjs)) recopie `android-overrides/MainActivity.kt` dans `gen/` et force `usesCleartextTraffic = "true"` ; `--check` vérifie sans écrire (testé : dérive détectée puis corrigée). À lancer après tout `tauri android init`.

**xlsx** : `xlsx` (SheetJS, failles de lecture, plus de correctif sur npm) n'est plus une dépendance d'exécution — [xlsxWriter.ts](packages/reports/src/xlsxWriter.ts) écrit directement le ZIP/XML d'un classeur (onglets, en-têtes, nombres, textes, échappement XML, noms d'onglet valides, largeurs de colonnes). SheetJS reste en devDependency, uniquement pour **relire** dans les tests ce que l'écrivain produit (10 tests). `pnpm audit --prod` : **0 avis** (avant : 2). Export Excel vérifié dans le navigateur (ZIP valide, nom et type corrects). Non ouvert dans Excel/LibreOffice réels.

**Vérifié** : `turbo run build test --force` (4 tâches), 298 tests core + 18 network + 10 reports ; aucune erreur console. Le code Rust n'a pas changé. **Pas vérifié** : Historique avec plus de 100 ventes dans le navigateur (couvert par `SalesList.test.ts` côté service), mode réseau sur deux appareils réels.

### 2026-10-31 — Analyse complète : le mode réseau ne suivait pas le Maître (4 incohérences graves corrigées)

**Ce que l'analyse a prouvé par des tests réels** (puis corrigé) :
1. **Un appareil relié n'avait AUCUN stock après l'appairage** : le solde se déduit des mouvements, l'instantané ne copiait que les lots. Il ne pouvait rien vendre du stock existant (stock du Maître 5, de l'appareil relié 0).
2. **Le catalogue était figé à l'appairage** : un produit/client/prix/utilisateur créé ensuite sur le Maître n'arrivait jamais ; les événements qui le référençaient (stock, vente) étaient rejetés « variante introuvable » et, le repère de progression avançant malgré tout, **perdus définitivement**. L'interface laissait de plus modifier le catalogue sur l'appareil relié (collisions d'identifiants).
3. **Les opérations non répliquées (achats, remboursements, inventaires...) divergeaient en silence**, et le texte du mode réseau ne le disait pas.
4. **Un remboursement ne reprenait pas les points de fidélité** (acheter, gagner des points, se faire rembourser, échanger les points contre une remise non soumise à approbation).

**Corrections** :
- **Le Maître fait foi pour le catalogue ET le stock** ([snapshot.ts](packages/core/src/sync/snapshot.ts)). L'appareil relié redemande l'état (`snapshotRequest` avec les empreintes SHA-256 des tables déjà reçues → seules les tables changées reviennent) à la connexion, toutes les 5 min, et dès que le Maître envoie `catalogChanged` (le Maître compare ses empreintes chaque minute, `checkCatalogChanged`). Tables d'identifiants du Maître (produits, variantes, rôles, boutiques, utilisateurs, catégories, fournisseurs, emplacements, réglages) : mise à jour/ajout par identifiant puis suppression du reste — **plus de `DELETE` global** (refusé dès que des clés étrangères sont actives, et lent). **Clients et lots : fusion par `sync_id`** (un appareil relié en crée avec ses propres identifiants locaux, déjà référencés par ses ventes ; test avec collision d'identifiants). Réglages propres à l'appareil jamais écrasés (`DEVICE_LOCAL_SETTINGS` : fréquence de sauvegarde, Client ID Drive, colonnes du ticket).
- **Stock : alignement par mouvements de correction** (`rebaseStock`, type `rebase`). Le Maître envoie ses soldes par (variante, emplacement, lot) ; l'appareil enregistre l'écart comme un mouvement, sans toucher à son historique. N'a lieu que si l'appareil est « au calme » : rien en attente d'envoi, aucun événement local créé depuis la demande (compteur synchrone), tous les événements du Maître appliqués (`lastAppliedSeq` ≥ `asOfSeq`) — sinon l'état reçu est périmé et jeté (test : une vente faite pendant l'alignement n'est pas effacée).
- **Plus aucun événement perdu** ([workerSync.ts](packages/core/src/sync/workerSync.ts), testable sans réseau) : tout est traité en file ; un événement qui échoue attend, l'appareil redemande le catalogue et le rejoue ; le repère `lastAppliedSeq` n'avance pas tant qu'un événement attend (le Maître le renverra) ; s'il reste impossible après un catalogue à jour il est abandonné **visiblement** (`applyError`, bandeau). Le `syncAck` porte le numéro attribué par le Maître (`seq`), sinon un appareil qui n'envoie que ses propres événements ne pouvait jamais atteindre `asOfSeq`.
- **Migration 21** : `sync_id` pour les clients et lots d'avant le mode réseau (sans lui une vente à un tel client partait sans client, la créance s'évaporait).
- **Appareil relié = lecture seule sur le catalogue et sur les opérations non partagées** ([relayGuard.ts](packages/core/src/domain/relayGuard.ts), contrôle côté service, drapeau posé par `NetworkProvider`) : refusés avec un message clair — produits, variantes, catégories, clients, fournisseurs, utilisateurs, rôles, boutiques, promotions, tarifs, code du mode focus, réglages de l'entreprise (seuls les réglages propres à l'appareil passent ; une valeur identique ou « vide » n'est pas un changement) ; achats, réception, remboursements, inventaires, rebut des périmés, correction/suppression de dépense, ajustement de points. Restent possibles et partagés : ventes, dépenses, entrées/pertes/transferts de stock, demandes d'approbation. [RelayBanner.tsx](apps/web/src/features/network/RelayBanner.tsx) : état de la connexion, règles, et dernière erreur d'application.
- **Remboursement** : reprend au prorata les points gagnés sur la vente (`refund_reversal`, jamais plus que gagné, solde jamais négatif, cumul à vie — donc le palier — réduit de la totalité).

**Vérifié** : 321 tests core dont [workerSync.test.ts](packages/core/src/sync/workerSync.test.ts) (Maître + appareil relié, vrai protocole des deux côtés : stock de départ, vente appareil→Maître, produit créé et vendu avant le catalogue, achat sur le Maître, clients avec collision d'identifiants, prix, réglage local, état périmé, repère avec événement en attente) et [RefundLoyaltyAndRelay.test.ts](packages/core/src/services/RefundLoyaltyAndRelay.test.ts) ; mutations injectées à la main (garde « au calme », fusion des clients par identifiant du Maître, repère avancé malgré un événement en attente, reprise de points, garde des réglages) : toutes détectées. **Dans le navigateur, l'application réelle reliée à un vrai Maître** (vrai protocole derrière un serveur WebSocket jetable) : première connexion → connexion avec le compte du Maître, stock 12 visible ; produit, achat (+20 en réserve), client et prix créés ensuite sur le Maître → arrivés sur l'appareil relié ; création d'un produit refusée avec le message ; vente faite sur l'appareil relié → reçue et acquittée par le Maître.

**Reste à faire (assumé)** : répliquer vraiment achats, remboursements, règlements de créances/dettes, sessions de caisse, tickets de service, devis, inventaires et ajustements de points (aujourd'hui : bloqués sur l'appareil relié, ou — pour règlements, tickets, devis, caisse — gardés sur l'appareil, ce que dit le bandeau) ; l'appareil relié ne génère pas non plus d'avoir FNE. Un même état de stock est visible au plus tard 5 minutes après un achat du Maître. Non testé sur deux appareils physiques.

**Autres constats de l'analyse, non traités ici** : aucun `PRAGMA foreign_keys` (42 clés étrangères déclarées mais non appliquées) ; permission Tauri `fs:allow-write-file **` accordée sans qu'aucun code n'utilise `plugin-fs` ; montant attendu en caisse qui ignore les dépenses/achats/dettes réglés en espèces depuis le tiroir ; seuils d'approbation par défaut incohérents (remboursement et crédit sans contrôle, le reste à 0) ; heures affichées en UTC brut sur ~10 écrans (l'Accueil convertit) ; messages réseau en français en dur (`workerRpc.ts`, motifs de rejet) ; TVA, journal SYSCOHADA et résumé du jour relisent encore des tables entières ; pas d'intégration continue ; `CLAUDE.md` est devenu très long.

### 2026-10-31 — Les autres constats de l'analyse : tous traités sauf deux (documentés)

- **Clés étrangères activées** (`PRAGMA foreign_keys = ON` à chaque ouverture, [sahpool-worker.js](packages/database/src/sahpool-worker.js) + sa copie `apps/web/public/db-worker.js`) : les ~40 `REFERENCES` du schéma n'étaient que documentaires. Les tests du cœur tournaient DÉJÀ avec les clés actives (`node:sqlite` les active par défaut) — c'est ce qui avait fait échouer le `DELETE` global de l'ancien instantané. Au démarrage, `PRAGMA foreign_key_check` signale (console, jamais bloquant) les lignes orphelines héritées d'avant. Vérifié dans le navigateur : création de compte et de produit sur une base neuve avec les clés actives. **Non observé directement dans le worker WASM** : le réglage lui-même (instruction SQLite standard) n'a pas pu être interrogé depuis la page.
- **Permission d'écriture Tauri retirée** : `tauri-plugin-fs` (Rust, dépendances, capacités `fs:allow-write-file **`/`mkdir`/`exists`) supprimé — aucun code ne l'utilisait plus depuis le passage à `android-fs`. `cargo check` et `cargo test --lib` (14 tests) passent. Reste large par nature : `http` (URL du serveur FNE saisie par l'utilisateur) et `opener:allow-open-path` (installation d'une mise à jour choisie par l'utilisateur) ; la CSP autorise toujours le script de Google pour la sauvegarde Drive.
- **Caisse** ([CashSessionService.getExpectedCashAmount](packages/core/src/services/CashSessionService.ts)) : le montant attendu retire maintenant les achats payés comptant et les dépenses payées en espèces par ce caissier depuis l'ouverture (pour une dépense, l'heure de SAISIE compte, pas sa date d'effet — une dépense de rattrapage saisie aujourd'hui sort bien du tiroir d'aujourd'hui). Test [CashExpected.test.ts](packages/core/src/services/CashExpected.test.ts). **Choix métier à connaître** : une dépense en espèces payée de la poche du propriétaire et saisie par le caissier créera un écart. Les règlements de dettes fournisseurs n'ont pas de mode de paiement enregistré : non comptés.
- **Seuil d'approbation des remboursements à 0 par défaut** (migration 22 pour l'existant, valeur initiale dans `getSettings` pour les nouvelles bases) : c'était, avec le crédit, le seul geste sortant sans contrôle alors que remise, dépense, stock, points, ticket, prix et paiement étaient à 0. Un remboursement exige donc un responsable (un Administrateur/Propriétaire s'auto-approuve). **Changement de comportement pour les installations existantes** : un Gérant sans droit d'approbation a besoin du PIN d'un responsable ; vider ou relever le seuil reste possible dans Configuration → Contrôles de gestion. Le seuil de crédit reste VIDE volontairement (ventes à crédit routinières, déjà bornées par le plafond de crédit du client).
- **Heures locales partout** ([dateTime.ts](apps/web/src/lib/dateTime.ts), `formatDateTime`) : Journaux, Créances, Dettes, Achats, Demandes, Contrôles, Inventaire, Historique des ventes, Rapports (écran et PDF/Excel de caisse), sauvegardes, événements refusés. Identique en fuseau UTC (vérifié : `2026-10-31 13:05`).
- **Messages réseau traduits** : `workerRpc`, `masterProtocol`, décisions d'approbation, numéro de vente, client/lot introuvable (`coreErrors.network.*`) et les **57 contrôles de validation des événements reçus** (`syncChecks.*`, `assertSync` prend maintenant une fonction : le texte n'est construit que si le contrôle échoue). Il reste en français technique : `pinProof.ts` (hash Argon2 invalide), `backupCrypto.ts` (erreur interne) — jamais montrés à l'utilisateur.
- **Lectures filtrées par la base** : TVA (`getTaxCollected`), résumé du jour (`getDailySummary`) et tirage de vérification (`getVerificationSample`) ne relisent plus les tables entières. Prouvé comme pour les marges : instantané pris avec l'ANCIEN code ([TaxAndDailyReads.test.ts](packages/core/src/services/TaxAndDailyReads.test.ts)) ; mutations détectées (filtre boutique des remboursements, types de mouvements, fenêtre de tirage) sauf deux filtres de la base redondants avec un filtre JavaScript conservé en filet de sécurité (mutants équivalents). **Pas fait : le journal SYSCOHADA** (export rare, relit encore ventes/achats/mouvements entiers).
- **Intégration continue** : [.github/workflows/ci.yml](.github/workflows/ci.yml) — `turbo run build test` + `pnpm audit --prod` sur Node 22, à chaque push sur `main` et chaque pull request. Le Rust n'est pas compilé en CI (bibliothèques système de Tauri) : `cargo test --lib` reste local. Non exécutée avant le premier push.
- **Documentation** : `CLAUDE.md` passe de 4 517 à ~280 lignes (architecture, conventions — dont les règles apprises : `withTransaction` non réentrante, jours locaux, `assertMasterOnly`, instantané avant réécriture —, environnement, état actuel) ; tout l'historique est dans [docs/JOURNAL.md](docs/JOURNAL.md). Versions alignées (0.1.6), `engines.node >= 22.13`, dossier vide `packages/ui` supprimé.
- **Dépendances de développement** : `vitest` 2 → 3.2.7, `vite` 6.4.4, surcharges pnpm (`fast-uri`, `nanoid`, `source-map-js`, `brace-expansion`). `pnpm audit` : 50 → 18 avis ; **production : 0**. Restent (outils de développement/compilation seulement) : `xlsx` (relecture dans les tests, aucun correctif publié), `tinypool` (corrigé seulement avec vitest 4), `brace-expansion` 4.x via `workbox-build`.

### 2026-11-01 — Appairage : historique Solo, changement de Maître, Maître restauré

Trois défauts du premier appairage, trouvés en relisant le protocole, prouvés puis corrigés ([WorkerPairing.test.ts](packages/core/src/sync/WorkerPairing.test.ts), deux vraies bases SQLite + le vrai protocole des deux côtés) :
- **Un appareil avec un historique Solo ne pouvait pas se relier** : l'instantané complet remplaçait le catalogue mais laissait les ventes/utilisateurs locaux, dont les clés étrangères (désormais actives) bloquaient le remplacement ou mélangeaient les identifiants. `resetBusinessData` ([snapshot.ts](packages/core/src/sync/snapshot.ts)) vide maintenant toutes les tables métier (hors `business_settings`, `backups`, tables `__*`) avant d'appliquer l'état du Maître, avec `defer_foreign_keys`, dans la même transaction. Les réglages propres à l'appareil survivent. Côté interface : confirmation + **copie de sécurité automatique** `avant-reseau-<date>.sqlite3` (chiffrée si un mot de passe de sauvegarde existe) avant « Rejoindre un réseau » et avant de se relier à un autre Maître ([joinSafety.ts](apps/web/src/features/network/joinSafety.ts)) ; si la copie échoue, on redemande.
- **Changement de Maître** : le numéro de progression (`lastSyncSeq`) n'a de sens que pour le Maître qui l'a attribué. L'appareil mémorise maintenant l'identité du Maître (`__sync_state.pairedMasterId`) ; `getHelloSeq` n'annonce la progression qu'à ce Maître, sinon l'appareil se présente « jamais synchronisé » et reçoit l'état complet. La file d'envoi est abandonnée si le Maître change (ces événements n'y seraient jamais acceptés) et conservée pour le même Maître. Un appareil relié avant l'existence de l'identité adopte le Maître qui répond ; l'ancienne identité « manual » est supposée identique.
- **Maître restauré/réinitialisé** : si l'appareil annonce une progression supérieure au dernier numéro du journal du Maître, le Maître envoie l'état complet (avant : l'appareil ratait tous les événements suivants en silence).
- **Saisie manuelle** : l'identité du Maître est demandée avant la connexion par une **sonde** (`hello` avec `probe: true`, [lanScan.ts](apps/web/src/features/network/lanScan.ts) `identifyMaster`) ; le Maître répond `helloAck` sans enregistrer la sonde comme appareil relié ni envoyer d'état. Le balayage réseau utilise la même sonde.
- **Preuves** : 8 tests ; 5 mutations (retrait de la condition « progression > maximum », du vidage, du nettoyage de la file, du test de Maître identique, du cas « manual ») sont chacune détectées. `turbo run build test --force` : 332 tests (core), typecheck web propre.
- **Non testé** : sur deux appareils physiques (comme tout le mode réseau) ; la boîte de confirmation et la copie de sécurité dans le navigateur.

### 2026-11-21 — Caisse simplifiée (pour les employés qui lisent peu)

Idée issue de l'analyse du marché (voir l'échange du 2026-11-20) : un écran de caisse pensé pour quelqu'un qui lit peu ou pas.
- **Écran** ([SimpleCashScreen.tsx](apps/web/src/features/sales/SimpleCashScreen.tsx)) : troisième mode de la page Ventes (« Simple », à côté de Caisse et Formulaire). Grosses tuiles avec **photo** du produit (monogramme coloré sans photo), quantités en boutons de 56 px, total géant, puis une seconde étape « Payer » : **Espèces** ou **Mobile** seulement, coupures proposées (« Le client donne »), et le **rendu de monnaie dessiné en billets et pièces** (`breakdownChange`, [simpleCash.ts](packages/core/src/domain/simpleCash.ts) ; seuil pièce/billet par devise, `coinsUpTo`). Ce composant ne fait qu'**afficher** : panier, promotions, total et encaissement restent ceux de `SalesPage` — une vente simplifiée est une vente normale (`saleMode: "pos"`), sans client, sans points, sans crédit ni carte. Un produit sur ordonnance bloque la validation (message : caisse normale).
- **Voix facultative** (synthèse vocale du système, hors ligne, [speech.ts](apps/web/src/lib/speech.ts)) : dit le total, la monnaie à rendre, « le compte est bon », « merci ». Désactivée par défaut, préférence de l'appareil (`waribox-voice`), bouton masqué si le système n'a pas de synthèse. `spokenAmount` (« 2500 francs CFA », sans séparateur de milliers, virgule en français) est testée. Français et anglais seulement : les benchmarks 2026 montrent qu'il n'existe pas de modèle fiable pour le dioula/baoulé et que les modèles multilingues hallucinent en bambara.
- **Photo produit** : colonne `products.image_data_url` (migration 23). L'interface réduit toute photo en vignette carrée 128 px JPEG (~3 Ko, `fileToThumbnail`) ; le service refuse tout ce qui n'est pas une vignette `data:image/jpeg|png|webp` ≤ 60 000 caractères (`cleanProductImage` : ni SVG, ni contenu actif). Elle est copiée aux appareils reliés avec le catalogue (testé).
- **Employé assisté** : `users.simple_cash_only` (migration 23), case dans Utilisateurs. Sa caisse est **verrouillée** sur l'écran simplifié (pas de sélecteur de mode). Pour les autres, le mode choisi est mémorisé sur l'appareil (`waribox-sales-mode`). Au passage : le formulaire Utilisateurs ne réinitialisait pas le plafond d'approbation entre deux comptes (corrigé).
- **Preuves** : 12 tests (`SimpleCash.test.ts` : décomposition de monnaie, flottants, reste, toutes les devises, montants dits, photo valide/refusée, photo conservée/retirée, copie sur appareil relié, réglage employé) ; build + 344 tests. Dans le navigateur : photo de 1,4 Mo réduite à 2,7 Ko ; deux ventes réelles (espèces 5 000 pour 2 350 → rendu 2 000+500+100+50 ; mobile) enregistrées dans l'historique avec le bon mode de paiement ; voix interceptée (« Total : 2350 francs CFA », « À rendre : 2650 francs CFA », « Merci ») ; montant insuffisant refusé ; employée assistée sans sélecteur de mode ; mobile 375 px sans débordement ; anglais ; aucune erreur console.
- **Non testé / limites** : la voix réelle (seul l'appel à la synthèse a été vérifié, pas le son), la prise de photo avec la caméra d'un téléphone (champ fichier générique), l'écran sur Android, un produit sur ordonnance en mode simple. La caisse normale n'affiche pas encore les photos. L'employé assisté garde l'accès au bouton « Fermer la caisse » (comptage).

### 2026-11-22 — Pack « patron absent » : alertes, relances, sauvegardes testées, import, saisonnalité (EN COURS)

**Livré et testé (tests du cœur, vérifié dans le navigateur pour les 4 premiers)** :
- **Alertes proactives** ([AlertService.ts](packages/core/src/services/AlertService.ts), [useAlertDispatcher.ts](apps/web/src/features/alerts/useAlertDispatcher.ts)) : événements du journal d'audit (remise hors promotion, ticket annulé, remboursement, perte de stock, écart de caisse) + signaux de Contrôles + résumé du jour à l'heure choisie, mis en file (`__alert_outbox`, migration 24) puis envoyés par une adresse https choisie par le patron (`{text}` : robot Telegram, CallMeBot...) ou, sans adresse, par WhatsApp en un geste depuis Contrôles. **Limite assumée : WariBox n'a pas de serveur, l'envoi automatique n'a lieu que si l'application est ouverte.**
- **Relances de créances échelonnées** (J+1/7/15/30, ton qui monte, [ReminderService.ts](packages/core/src/services/ReminderService.ts), panneau dans Créances) + une alerte par jour au patron.
- **Test de restauration des sauvegardes** : chaque sauvegarde est rouverte dans une base séparée en mémoire (commande `verify` du worker), déchiffrée si chiffrée, relue si écrite dans un dossier ; statuts `verified` / `verify_failed` (alerte au patron).
- **Import de catalogue** CSV/Excel (lecteur .xlsx maison sans dépendance vulnérable), packs de démarrage boulangerie/quincaillerie/restaurant/boutique (noms et unités, aucun prix ni code-barres inventé), **dossier expert-comptable** (Excel multi-onglets, Comptabilité).
- **Réappro saisonnière** (Ramadan, Aïd, Tabaski, Noël, Nouvel An, rentrée ; coefficients indicatifs affichés et désactivables, page Achats).
- Socle IA : contexte de l'assistant SANS nom de client/employé/téléphone, rapprochement de lignes de bon de livraison (testés). SDK `@anthropic-ai/sdk` ajouté à apps/web.

**Reste à faire (non commencé côté interface)** : écrans IA (réglage clé/modèle stockés sur l'appareil, question en langage naturel sur l'Accueil, lecture d'un bon de livraison par photo avec confirmation ligne à ligne), CSP Tauri `https://api.anthropic.com` ; chiffrement des trames du mode réseau avec la clé du jeton ; verrouillage/révocation d'un appareil volé ; approbations à distance par notification ; chiffrement de la base au repos (SQLite WASM n'a pas de chiffrement natif : piste sqlite3mc à étudier) ; tests d'intégration du navigateur pour l'import et l'export comptable.

### 2026-11-22 — Audit des « cul-de-sac » : boutons retour manquants

Retour utilisateur : certaines fonctions n'avaient pas de sortie. Revue de tous les écrans, panneaux, étapes et modales ; ajouts :
- **Ouverture de caisse** et **porte de la Configuration avancée** (écrans qui remplacent la page) : bouton « Retour à l'accueil » ([BackToHomeButton](apps/web/src/components/BackToHomeButton.tsx), `NavigationContext` fourni par App).
- **Rôles et permissions** : l'éditeur n'avait aucun bouton de sortie (aucun du tout pour le rôle Admin verrouillé) → Annuler / Fermer.
- **Inventaire** : le rapport n'avait pas de « Fermer » ; un comptage en cours ne pouvait être que clôturé → « Abandonner cet inventaire » (`cancelStockCount`, sans effet sur le stock puisqu'une régularisation n'est écrite qu'à la clôture ; testé).
- Déjà conformes (vérifiés) : étape Payer de la caisse simplifiée (Modifier), scanner caméra, import de catalogue (✕), formulaires Produits/Clients/Fournisseurs/Dépenses/Utilisateurs/Créances/Dettes, panneau de réception des achats, conversion des devis, modales (mot de passe, remboursements, approbation, code du mode focus), écran PIN (Se déconnecter), mode réseau (Quitter le rôle). Écrans de premier démarrage (création du compte, modules) : rien en amont où revenir, volontairement inchangés.
- Vérifié dans le navigateur : retour depuis l'ouverture de caisse, retour depuis la porte avancée (code défini), abandon d'un inventaire, fermeture de l'éditeur de rôle Admin. Convention ajoutée à CLAUDE.md.

### 2026-11-22 — Écrans IA facultatifs (assistant et bon de livraison par photo)

- **Réglages** ([AiSettingsCard](apps/web/src/features/ai/AiSettingsCard.tsx), Configuration) : désactivé par défaut ; il faut activer ET saisir sa propre clé Anthropic. La clé et le modèle (Opus 5.5 par défaut, Sonnet 5.5 ou Haiku 5.5 plus économiques) restent dans le `localStorage` de l'appareil : jamais dans la base, les sauvegardes ni l'instantané réseau. La carte dit précisément ce qui part et quand.
- **Assistant** ([AssistantCard](apps/web/src/features/ai/AssistantCard.tsx), Accueil, droit `view_reports`) : question en langage courant ; l'IA ne reçoit QUE le résumé chiffré de `buildAssistantContext` (totaux, noms/quantités de produits, stock bas, total des créances — aucun nom de client, d'employé ni téléphone, testé) et ne peut rien modifier.
- **Bon de livraison** ([DeliveryNoteScanner](apps/web/src/features/ai/DeliveryNoteScanner.tsx), Achats) : photo réduite à 1600 px, lignes lues en sortie structurée (JSON schema), rapprochées des produits ; l'utilisateur corrige/décoche chaque ligne avant de les ajouter au panier d'achat — rien n'entre en stock sans valider l'achat. Bouton Fermer/Annuler partout.
- Appels via le SDK officiel `@anthropic-ai/sdk` (côté navigateur avec la clé du commerçant ; sous Tauri via le plugin HTTP, CSP `https://api.anthropic.com` ajoutée). Effort `low`, pas de streaming (réponses courtes). **Pas de repli serveur sur refus** (`fallbacks`) : un refus affiche simplement un message.
- **Vérifié dans le navigateur avec un faux serveur** (`fetch` intercepté, aucune vraie requête) : test de connexion, question → réponse, requête sans donnée personnelle, photo → lignes rapprochées (une ligne inconnue décochée) → panier d'achat (quantité 20, coût 600). **Jamais essayé contre la vraie API** (pas de clé dans cet environnement) : à tester avec une vraie clé avant de s'y fier.

### 2026-11-23 — Mode réseau : échanges chiffrés (protocole 2) et révocation d'un appareil volé

- **Le jeton ne circule plus** ([frameCrypto.ts](packages/network/src/protocol/frameCrypto.ts), [secureSocket.ts](packages/network/src/protocol/secureSocket.ts), [network.rs](apps/desktop/src-tauri/src/network.rs)). Avant : `ws://` en clair avec le jeton dans le hello (lisible par quiconque écoute le réseau local, qui pouvait alors rejoindre et recevoir tout le catalogue). Maintenant : le serveur envoie un **défi** (nonce) dès l'ouverture ; l'appareil répond par un hello portant une **preuve** HMAC-SHA256(jeton, défi + sa nonce + son identifiant) que le serveur Rust recalcule (un hello enregistré ne se rejoue pas ; un hello avec le jeton en clair est refusé). Puis une clé de session HKDF-SHA256 (salée par les deux nonces) chiffre TOUT le reste en AES-256-GCM, un compteur par sens (trame rejouée, retardée, réordonnée, modifiée ou renvoyée dans l'autre sens = refusée). La réponse chiffrée du Maître prouve qu'il connaît le jeton (un faux Maître est détecté). Le serveur Rust ne lit toujours que le premier message et relaie le reste tel quel.
- **Preuves** : HMAC vérifié contre les vecteurs RFC 4231 en JavaScript ET en Rust (les deux implémentations s'accordent) ; 14 tests du canal (altération, rejeu, désordre, mauvais jeton, mauvais sens, gros instantané) ; **6 tests de bout en bout** avec un faux Maître WebSocket Node contre le vrai `SecureSocket` (jeton jamais sur le fil, mauvais jeton refusé, faux Maître détecté, réponse en clair refusée) ; 18 tests Rust sur de vraies connexions (défi différent à chaque connexion, rejeu refusé, ancien protocole refusé).
- **Incompatibilité volontaire** : un appareil ou un Maître de l'ancienne version ne se connecte plus à la nouvelle (message « mettez-le à jour »). Il faut mettre à jour le Maître ET les appareils reliés ensemble. Il faut aussi un contexte sécurisé (https, localhost, application installée) : sans WebCrypto, message explicite.
- **Révocation** (appareil perdu ou volé) : bouton « Révoquer » par appareil sur l'écran du Maître ; le Maître mémorise l'appareil (il ne peut plus se connecter, même en sonde), lui envoie l'ordre, coupe sa connexion ; l'appareil **efface ses données métier, sa file d'envoi et son appairage** (`wipeRelayedDevice`) dès qu'il apprend sa révocation, puis redémarre à zéro. « Autoriser de nouveau » possible. **Limite** : un appareil volé qui ne se reconnecte jamais garde ses données tant que la base n'est pas chiffrée au repos (non fait).
- **Non testé** : un vrai Maître Tauri + un appareil réel (le serveur Rust et le client JS ne sont testés que séparément, par le faux Maître et par les tests Rust) ; la révocation côté interface (testée côté protocole et effacement, pas cliquée dans le navigateur).

### 2026-12-11 — Activités = modules : installation par activité (étape 1, pressing en premier)

- Constat : le gaz avait créé un registre d'onglets et des extensions vente/achat, mais pharmacie, pressing, etc. restaient
  codés en dur (`=== "pharmacie"`, tableau de libellés dans `Nav`, listes de packs) et rien ne reliait une activité aux
  modules génériques. Décision : un profil par activité (`activities.ts`, pur et testé) + registre web enrichi.
- Fait : `ACTIVITY_PROFILES`, écran d'installation en deux temps (activité → modules proposés, « Retour » possible),
  Paramètres qui masquent les modules hors activité (jamais ceux déjà activés), liste des activités / libellé Produits /
  packs de départ lus dans le registre. Pressing : bons de service obligatoires, ventes/produits proposés mais décochés,
  stock/fournisseurs/achats/promotions non proposés. Multi-boutique proposée partout, décochée d'avance (comme avant).
- Vérifié : build + tests, et dans le navigateur (installation Pressing → menu réduit à « Tickets de service »).
- Pas fait (étapes 2-3) : extraire le code pharmacie des pages génériques, brancher le pressing sur son profil métier
  (tarifs par vêtement, statuts, relances), types de paiement déclarés (au lieu de `gas_deposit` en dur dans la caisse),
  crochets remboursement/clôture, liste d'activités actives au lieu d'une seule, toggles pour Clients/Devis/Dépenses/
  Contrôles. Le profil n'est pas appliqué côté service : `updateSettings` accepte encore n'importe quel module.

### 2026-12-11 — Pressing : pièces repérées, express, tarif au kilo, relances (étape 2)

- Constat : les bons de service avaient déjà tarifs, statuts par pièce, retrait partiel, solde dû et alerte « prêt non
  retiré » (Contrôles, 30 j). Ce qui manquait au métier : identifier chaque vêtement, prouver son état à l'arrivée, vendre
  l'urgence, facturer au poids, relancer vite.
- Fait (migration 27) : code et état par pièce (imprimés sur le ticket ESC/POS et le PDF), recherche par code ou n° de
  ticket dans Suivi, service express (réglage `express_surcharge_percent`, case sur le ticket, ligne « Majoration express »),
  unité `pièce/kg` des tarifs (quantité décimale au kilo), `ready_at` + panneau « À relancer » (prêts non retirés depuis
  N jours, tickets en retard) avec message WhatsApp, deux nouveaux messages `whatsapp.serviceOrderReminder/Late`.
  Tests : `PressingService.test.ts` (13). Vérifié dans le navigateur : migration sur une base existante, express 50 %
  (1 000 → 1 500), code pièce retrouvé en minuscules.
- Pas fait : impression d'étiquettes (un code par vêtement à coller), scan caméra du code au retrait, matrice
  vêtement × service, relances sur l'accueil (étape 3 : crochets des modules), les anciens tickets n'ont pas de code
  (la recherche ne les trouve que par leur numéro). Le panneau « À relancer » et le tarif au kilo n'ont été vérifiés que
  par les tests et la compilation, pas à l'écran.

### 2026-12-11 — Pressing : étiquette par vêtement

- Fait : `garmentLabels.ts` (printer) — étiquette = code de la pièce en CODE128 + en clair, description, client, date de
  retrait, état ; deux sorties : imprimante de tickets (`EscPosBuilder.barcode128`, une étiquette puis coupe) et planche A4
  3×8 (PDF). Boutons « Imprimer les étiquettes (n) » / « Étiquettes en PDF » après l'enregistrement d'un ticket, et
  « Réimprimer les étiquettes » / PDF dans le détail d'un ticket (Suivi). Le code se tape ou se scanne dans « Retrouver une
  pièce ».
- Vérifié : octets ESC/POS (commande CODE128 + code exact + une coupe par étiquette, test ponctuel non conservé car le
  package printer n'a pas de vitest), build + tests, boutons visibles à l'écran.
- Pas vérifié : le rendu du PDF et le papier réel d'une imprimante thermique (aucune imprimante ici) ; la lecture du
  code par une douchette ; la taille de l'étiquette thermique dépend du rouleau (largeur du ticket, pas de format dédié).
- Pas fait : scan caméra du code dans la recherche, format d'étiquette réglable.

### 2026-12-11 — Module Boulangerie

- Fait : migration 28 (`bakery_recipes`, `bakery_recipe_items`, `bakery_productions`), `modules/bakery/BakeryService.ts`
  (recettes, planifier / réaliser / annuler une fournée, fin de journée, invendus), 3 écrans (`features/bakery/`), entrées
  du registre, clés i18n `bakery.*` + motif de perte `unsold`, stock rendu obligatoire dans le profil boulangerie.
- Choix : le stock reste celui de WariBox (aucune quantité dupliquée) ; le coût de revient vient des LOTS réellement sortis
  (farine achetée à 600 alors que la fiche dit 500 → 600), repli sur le prix d'achat de la fiche.
- Vérifié : 15 tests (coût, fournée, manque d'ingrédient = rien n'est écrit, fournée non refaisable, recette modifiée sans
  effet sur l'historique, invendus, appareil relié), build + tous les tests, installation → Boulangerie → stock verrouillé,
  menu Recettes / Production / Fin de journée, formulaire de recette.
- Pas vérifié à l'écran : le parcours complet (créer produits → recette → fournée → invendus) ; seulement par les tests.
- Pas fait : sous-recettes, plan de production suggéré (cf. `getSalesVelocity`), rapport de pertes par jour, ticket de
  production imprimé.
- Piège dev : un autre projet (GazPro) répond sur 127.0.0.1:5173 ; WariBox est sur `localhost` / `[::1]`.

### 2026-12-11 — Boulangerie : plan de production suggéré

- Fait : `getSuggestedPlan` / `expectedSalesFor` / `batchesFor` (BakeryService) ; panneau « Plan suggéré pour aujourd'hui »
  en tête de l'écran Production (planifier une ligne ou tout). Basé sur les ventes des mêmes jours de semaine (4 sem.).
- Vérifié : 6 tests de plus (moyenne par jour de semaine, produit récent, repli, déduction stock/planifié, rupture
  d'ingrédient), build + tests complets. Pas vérifié à l'écran (nécessite des ventes passées sur 2 semaines au moins).
- Limites : ignore invendus passés (une boulangerie qui jette 20 % chaque jour sur-produit si la demande est mesurée sur
  les ventes) ; pas de saisonnalité ni jours fériés.

### 2026-12-11 — Étape 3 : cœur plus neutre

- Fait : (1) registre des types de paiement (`registerPaymentKind`) — le tiroir-caisse et la trésorerie n'ont plus de
  `gas_deposit*` en dur ; (2) interrupteurs Clients / Devis / Dépenses / Contrôles (migration 29, défaut actif, profils :
  cochés d'avance sauf Devis, Clients obligatoire pour le gaz, Devis n'est plus lié au module Ventes) ; ils masquent l'onglet.
- Vérifié : build + 477+ tests (les 2 tests de profils mis à jour + 1 nouveau), base existante migrée sans rien perdre,
  décocher Devis/Dépenses dans Configuration avancée les retire du menu (après changement d'onglet), Clients/Contrôles restent.
- Volontairement pas fait : les rappels de l'accueil « via les modules » — le code pressing/pharmacie de l'accueil
  repose sur des modules GÉNÉRIQUES (bons de service, péremption), pas sur une activité : le déplacer n'apportait rien.
  Pas fait non plus : hooks de remboursement / de clôture de journée (aucun besoin concret aujourd'hui : le remboursement ne
  rend pas la consigne gaz — c'est la vraie limite connue), plusieurs activités à la fois (`sectorType` reste unique).
- Piège : une modification des interrupteurs ne se voit dans le menu qu'au changement d'onglet suivant (rechargement des
  réglages à chaque changement de `tab`).

### 2026-12-11 — Boulangerie : sous-recettes

- Fait : migration 30 (`is_intermediate`, `parent_production_id`) ; `completeInTx` (cascade récursive, tout ou rien) ;
  détection de boucle ; coût estimé cumulé (`listRecipes`) ; `explodeRawNeeds` pour les manques du plan suggéré ;
  case « Produit intermédiaire », badges, historique avec les fournées automatiques rattachées.
- Vérifié : 7 tests (coût cumulé 430/kg → 117,5/pièce, cascade, intermédiaire déjà en réserve, retour arrière si une matière
  manque en profondeur, boucles, filtres) + mutation (cascade désactivée → 3 tests échouent), build + tous les tests, formulaire
  à l'écran sur une base migrée. Pas vérifié à l'écran : une fournée avec cascade.
- Limites : l'intermédiaire fabriqué automatiquement l'est par demi-fournée entière (le surplus reste en réserve, il peut
  périmer) ; pas de rendement par taille ; l'intermédiaire n'a pas d'écran de stock dédié (il se voit dans Stock).

### 2026-12-11 — Module Supermarché (balance, réassort, démarque)

- **Activité** `supermarche` : profil dans `ACTIVITY_PROFILES` (ventes, produits, stock, fournisseurs, achats obligatoires ;
  promotions + Clients/Dépenses/Contrôles cochés ; multi-boutique et devis optionnels), entrée du registre web (onglet
  Produits renommé « Rayons », pack de départ `sectorPacks.supermarche` FR/EN avec produits au kilo). Migration **31**
  (`supermarket_plu`, `supermarket_shelf_rules`, `supermarket_markdowns`).
- **Trois outils** ([SupermarcheService.ts](packages/core/src/modules/supermarche/SupermarcheService.ts), onglets Balance /
  Réassort / Démarque) :
  1. **Balance** : un PLU (1–99999) par variante ; `parseScaleBarcode` lit l'étiquette EAN-13 « 2 PPPPP VVVVVV C » (poids en
     grammes ou montant, réglage local `waribox-scale-mode`) ; `resolveScaleBarcode` donne produit + quantité décimale. Branché
     dans `SalesPage.handleBarcodeScan` **seulement** pour l'activité supermarché et **après** la recherche d'un code-barres
     produit exact (les codes internes générés par `ensureVariantBarcode` commencent aussi par 20 : un PLU 0 est de toute façon refusé).
  2. **Réassort** : seuil min / niveau visé par variante ; `getReplenishmentPlan` = (visé − rayon) plafonné par la réserve vendable ;
     `replenish` enchaîne des `transferStock` ordinaires (un par ligne, chacun sa transaction — pas de tout-ou-rien ; lots FEFO
     et coûts conservés, répliqué comme tout transfert).
  3. **Démarque** : produits dont une péremption tombe dans les 7 jours, remise suggérée par palier (≤1 j 50 %, ≤3 j 30 %,
     ≤7 j 15 %) ; `applyMarkdown` crée une promotion de produit jusqu'à la date de péremption. **Refusée tant qu'il reste des lots
     frais du même produit** (la promotion vaut pour tout le produit) — c'est la limite assumée de réutiliser les promotions du cœur.
- Réglages (PLU, seuils, démarque) réservés au Maître (`assertMasterOnly`). Limites : PLU/seuils absents de l'instantané, donc
  un appareil relié ne lit pas les étiquettes de balance ; pas de rayons/familles propres (les catégories du cœur font l'affaire) ;
  paliers de démarque non configurables ; un seul format d'étiquette (préfixe 2, PLU 5 chiffres, valeur 6 chiffres).
- Vérifié : tests Vitest (`modules/supermarche/`), `turbo run build test`, parcours navigateur (installation, Balance : PLU +
  essai d'étiquette 1,25 kg → 1 250 F, Réassort : création d'un seuil, Démarque vide). Le scan réel en caisse n'a pas été
  essayé dans le navigateur (session de caisse non ouverte) ; ni le cas démarque avec stock réel (couvert par les tests).

## Prochaines pistes suggérées

1. Décider d'installer ESLint ou de retirer le script `lint` du
   `package.json` pour ne pas induire en erreur.
2. Un harnais de test d'intégration (SQLite en mémoire compatible avec le
   type `Database` du proxy) permettrait de couvrir automatiquement les flux
   multi-étapes (transferStock, createSale→marge, sessions de caisse) plutôt
   que par vérification manuelle dans le navigateur à chaque session.
3. Si le besoin apparaît : distinguer les opérateurs mobile money (décision
   explicite de ne pas le faire pour l'instant, prise à la session précédente).
4. **FNE Côte d'Ivoire** — ~~bloqué tant qu'aucun compte DGI/clé API n'est
   disponible~~ **coquille complète construite et activable depuis
   Paramètres le 2026-09-19** (voir journal) : contrat HTTP déduit du SDK
   PHP tiers PRODESTIC/fne-sdk-php, vérifié en conditions réelles contre le
   vrai bac à sable DGI (réponse HTTP authentique reçue). Reste seulement à
   saisir une vraie clé API DGI le jour où le porteur du projet en obtient
   une — le bouton "Tester la connexion" révélera immédiatement si le
   contrat déduit tient tel quel ou nécessite un ajustement.
5. ~~Bilinguisme FR/EN~~ — **chantier intégralement terminé** le 2026-08-17
   sur son périmètre initial ("Interface + documents", lancé le
   2026-08-15) : toutes les pages de l'app, tout l'écran de connexion, les
   62 messages d'erreur de `packages/core` (`coreErrors.*`),
   `TIER_LABELS`→`getTierLabel`, `SimpleChart.tsx`, les 5 messages WhatsApp
   générés côté client (`whatsapp.*`), le contenu des documents
   `packages/printer`/`packages/reports` (`documents.*`), et enfin
   `DEFAULT_ROLES` (via `getRoleDisplayName`, mapping d'affichage sans
   toucher au nom stocké en base) — voir le journal et la section
   *Internationalisation* ci-dessus pour le détail complet. Plus aucune
   piste ouverte sur ce chantier.
6. ~~À investiguer : activer "Appliquer la TVA"/"Tickets de service" ne
   persistait pas~~ — **résolu, ce n'était pas un bug applicatif.** Cause
   trouvée en session suivante (2026-08-16, conversion de
   `ServiceOrdersPage.tsx`) : `document.querySelectorAll('button')` avec un
   filtre sur le texte exact "Save" attrapait le *premier* bouton "Save" du
   DOM, qui est un bouton "Enregistrer" par ligne du tableau de mapping
   SYSCOHADA (`SyscohadaAccountsSection.tsx`, un par catégorie de dépense),
   pas le bouton principal de sauvegarde des Paramètres tout en bas de la
   page — les deux partagent le même texte. Une fois ce bouton précis ciblé
   (`.filter(...)[length-1]`, le dernier plutôt que le premier), la
   sauvegarde a fonctionné du premier coup et les deux cases sont restées
   cochées après rechargement. Un piège de script de vérification, pas de
   l'application — à garder en tête pour les prochaines vérifications
   navigateur : toute page avec plusieurs boutons au texte identique
   ("Save"/"Enregistrer"/"Delete"/"Supprimer"...) doit être ciblée par un
   sélecteur plus précis qu'un simple filtre sur le texte.
7. **Mode réseau (Solo/Réseau local/Cloud), Phase 3+** — voir journal
   2026-09-04 : transport (rôle d'appareil, pairage QR, mDNS, balayage
   réseau) et réplication ventes/mouvements de stock/dépenses (via
   `sync_id` + `__sync_log`/`__sync_outbox`/`__sync_state`, instantané
   initial du catalogue) sont posés. Reste à construire : **mutations
   catalogue/paramètres en RPC au Master** (le Worker envoie sa demande,
   le Master l'exécute avec les permissions du demandeur via les fonctions
   `packages/core` existantes — celles-ci vérifient déjà les permissions,
   donc pas de nouveau code d'autorisation, juste le tunnel RPC — puis
   redistribue le résultat accepté à tous les Workers, probablement en le
   faisant simplement transiter par le même mécanisme `__sync_log` que la
   Phase 2 plutôt qu'un système séparé) ; import manuel d'un export Solo
   côté Master (mentionné mais jamais construit) ; Achats
   (`PurchasesService.createPurchase`) dans le même moule que Phase 2 si
   besoin d'un jour ; à plus long terme, Mode Cloud (bloqué comme FNE,
   faute d'un vrai contrat de serveur à spécifier contre). Nécessite
   d'abord un test Master↔Worker réel sur deux appareils physiques (pas
   vérifiable dans cet environnement, pour aucune des phases livrées à ce
   jour) avant de considérer le chantier réseau réellement éprouvé.
8. **Refonte visuelle, Phase 2+** — voir journal 2026-09-20 : icônes SVG +
   couleur d'accent par secteur d'activité (boutique/pharmacie/restaurant/
   pressing, choisi dans Paramètres) posées sur la structure de nav
   existante (barre du haut). Volontairement laissé de côté dans cette
   Phase 1, à reprendre seulement si demandé après retour terrain sur ce
   premier résultat : passage à un sidebar, sélection du secteur à
   l'onboarding, nouvelle typographie (Manrope/Public Sans, explorée dans
   la maquette de concept mais jamais appliquée au vrai code), et toute
   personnalisation allant au-delà de l'accent couleur + icône/libellé de
   l'onglet "Produits" (ex. disposition de page ou contenu spécifique par
   secteur).

## 2026-12-11 — Gaz : le remboursement d'une vente rend la consigne

- Nouveau point d'extension neutre `registerRefundExtension` / `runRefundExtensions` (saleExtensions.ts), appelé par
  `createRefund` DANS sa transaction (après lignes, stock et créance ; un refus annule tout). Tous les modules
  enregistrés sont appelés à chaque remboursement (le module décide s'il a à agir), `input.extensions[id]` n'étant qu'un complément.
- Gaz : consigne retrouvée via les mouvements `deposit_sale` de la vente, rendue au prorata (`deposit_refund`, paiement
  `gas_deposit_refund` en espèces, hors CA), plafonnée à ce qui reste dû ; vides réintégrées si la bouteille n'est pas
  remise en stock pleine. Pas de migration.
- Tests : `GasRefund.test.ts` (partiel, reste, vente sans consigne, annulation). Mutation : sans réintégration des vides
  et avec « toujours exécuter » le test échoue ; le plafond de sécurité (`issuedAmount - alreadyAmount`) n'est pas
  atteignable par un test normal (le prorata suffit), il reste défensif.
- Non fait : remboursement d'une vente d'échange (la vide donnée n'est pas reprise), pas de choix d'UI (l'écran
  RefundModal n'envoie pas `extensions`, les défauts s'appliquent).

## 2026-12-12 — Module Restaurant / maquis (fiches techniques, commandes par table, ticket cuisine)

- **Plats = produits ordinaires + fiche technique** (`restaurant_dish_items`, migration 32 : ingrédients pour UNE portion).
  Le coût réutilise `computeRecipeCost` de la boulangerie (rendement = 1) ; pas de table de recettes dupliquée, pas de
  sous-fiches (un ingrédient doit être un produit en stock ; un ingrédient ne peut pas être un plat, et inversement).
- **Nouveau point d'extension neutre** `registerStockExemption` (saleExtensions.ts) : `createSale` ne contrôle ni ne décrémente
  le stock des variantes qu'un module déclare « sans stock propre » (ici les plats avec fiche). Le cœur ne sait rien du restaurant.
  Un plat dont on retire la fiche retrouve son contrôle de stock habituel ; boissons et produits sans fiche se vendent normalement.
- **Commandes par table** (`restaurant_orders` / `restaurant_order_lines`) : une seule commande ouverte par table ; lignes
  identiques additionnées tant qu'elles ne sont pas parties ; `sendToKitchen` marque les lignes nouvelles et renvoie le ticket
  cuisine (écran + ESC/POS `buildKitchenTicket`) ; une ligne partie ne se retire plus ; annulation de la commande.
- **Encaissement** `payOrder` → `createSale` avec `extensions.restaurant = { orderId }`. L'extension, DANS la transaction de la
  vente : relit que la commande est encore ouverte (pas de double encaissement), vérifie que la vente correspond aux lignes,
  sort les ingrédients (réserve d'abord, puis surface, FEFO, mouvement `adjustment` / `restaurant_order`) et clôt la commande.
  **Un manque d'ingrédient ne bloque pas l'encaissement** (le client a mangé) : le solde passe négatif, visible dans Stock.
- Profil d'activité : `stock` devient obligatoire pour `restaurant`. Onglets `module:restaurant:orders` / `:dishes`.
  Écritures réservées au Maître (`assertMasterOnly`), non répliquées.
- Tests : `Restaurant.test.ts` (12). Mutations vérifiées : sans l'exemption de stock, sans relecture du statut dans la
  transaction, sans consommation, sans repli sur la surface, ligne envoyée retirable → chacune fait échouer un test.
- **Vérifié dans le navigateur** (port neuf 5199 = stockage vide, rien effacé ; compte de test aux valeurs de `test/seed.ts`) :
  profil restaurant à l'installation, fiche (coût 1 100 / marge 56 %), commande, ticket cuisine, refus d'une boisson sans
  stock, encaissement (stock riz −0,4 kg, poulet −0,6 kg), largeur mobile. Deux défauts trouvés et corrigés : le ticket
  cuisine restait affiché après encaissement/annulation ; les ingrédients (prix de vente 0) étaient proposés à la commande.
  Impression ESC/POS non essayée (pas d'imprimante).
- **Pas fait / limites** : un plat apparaît dans les alertes de stock bas (stock 0, seuil par défaut 5) ; coût du plat estimé au prix
  d'achat de la fiche produit (le plat n'a pas de lot, donc la marge des rapports retombe sur `products.purchasePrice` du plat) ;
  remboursement d'un plat non testé (ses ingrédients ne reviennent pas en stock) ; pas de plan de salle, de fusion/transfert de
  table, de découpage de l'addition ni de remise sur l'écran de commande.

## 2026-12-12 — Module Quincaillerie (conditionnements, prix de gros)

- Stock unique en unité de base ; `quincaillerie_packagings` et `quincaillerie_wholesale` (migration 33, dans
  l'instantané). Pas de variante enfant comme en pharmacie : celle-ci tient un stock séparé et demande de « détailler ».
- Nouveau point d'extension `registerPriceRule` / `getAuthorizedUnitPrices` : `computeUnauthorizedDiscountForItems`
  (donc aussi la revalidation d'une vente d'appareil relié) compare au plus bas du catalogue et du prix autorisé.
- **Défaut du cœur corrigé** : `createSale` contrôlait le stock ligne par ligne ; deux lignes d'un même produit (carton
  + pièces) pouvaient ensemble dépasser le stock et laisser un solde négatif. Le contrôle porte sur le total par variante.
- Panier de la page Ventes : lignes identifiées par `key` (variante, ou variante:conditionnement) ; caisse simplifiée
  adaptée. Quantité saisissable en quincaillerie.
- Réapprovisionnement : écarté, la page Achats calcule déjà des suggestions (`suggestRestockQuantity`).
- Tests : `Quincaillerie.test.ts` (13). Mutations vérifiées (seuil, total par ligne, carton partiel, garde d'activité,
  règle ignorée, contrôle de stock par ligne, droit prix, relais, code-barres, gros pas plus bas, instantané, affichage).
- **Vérifié dans le navigateur** (port 5201, stockage neuf) : installation, carton + gros, vente 2 cartons + 1 vis au
  gros + 2,5 m de câble (stock 500 → 299 et 100 → 97,5), scan du code-barres du carton en caisse simplifiée, largeur
  mobile. Pas essayé : impression réelle, appareil relié physique.
- **Pas fait** : achat saisi au carton, conditionnement sur devis/bons de service, réimpression d'un ticket depuis
  l'historique au format carton (elle affiche les unités, prix unitaire éventuellement à décimales), vente au gros par
  client (seule la quantité compte), import CSV des prix.

## 2026-12-12 — Quincaillerie : réception au conditionnement dans les Achats

- Décision prise en l'absence du propriétaire (par la session de coordination). Le prix selon le type de client lui reste.
- Point d'extension neutre `registerPurchaseUnits` ; conversion `toBaseLine` / `toBaseQuantity` côté page Achats, avant
  le service : transaction, lots, coût par lot, dettes et transferts inchangés. Pas de migration.
- Saisie en cartons (coût par carton, proposé = prix d'achat de la fiche × contenance, alerte de hausse comparée par
  carton) et comptage en cartons à la réception en deux temps (aveugle).
- Tests (17 dans `Quincaillerie.test.ts`) ; mutations vérifiées : coût non divisé, quantité non multipliée, résidu
  flottant, unités hors quincaillerie, unités absentes.
- Vérifié dans le navigateur (port 5201) : 5 boîtes de 100 à 600 = 3 000 F, 500 vis en réserve. Réception en deux temps
  et choix « compté en » : couverts par le test du service, pas essayés à l'écran.

## 2026-12-12 — Mode de paiement des règlements de dettes fournisseurs

- Migration 34 : `supplier_debt_payments.method` (33 est réservé à une branche parallèle). `recordDebtPayment` accepte
  `method` (espèces par défaut ; `cash`, `card`, `mobile_money`, `bank_transfer`, `other` ; autre valeur refusée) ; sélecteur
  sur l'écran Dettes. La transaction et la relecture de la dette à l'intérieur existaient déjà, le PIN reste hors transaction.
- **Tiroir** : un règlement en espèces sort du tiroir de celui qui paie (`getExpectedCashAmount`), boutique = celle de la
  dette, comme pour les achats et les créances. Les anciens règlements (mode NULL) ne sont jamais comptés : ni une caisse
  clôturée (montant attendu figé en base) ni une caisse ouverte au moment de la mise à jour ne changent.
- **Trésorerie** : `getCashFlow` inchangé — il comptait déjà ces règlements depuis leur table, aucun `payments` n'est créé.
- **SYSCOHADA** : `getJournalTresorerie` crédite caisse / banque / mobile money selon le mode (une ligne changée) ; NULL
  reste sur la caisse.
- Test `integrity.test.ts` : la règle « pas de trou dans les numéros de migration » tolère le seul 33 (à retirer après
  la fusion de la branche qui l'apporte).
- Tests : `SupplierPayment.test.ts` (4) et `SupplierPaymentLegacy.test.ts` (instantané du tiroir, de la trésorerie, du
  journal et de la balance pris avec l'ANCIEN code sur des règlements sans mode). 9 mutations vérifiées, toutes détectées.
- **Vérifié dans le navigateur** (port 5202, stockage neuf) : achat à crédit de 10 000, caisse ouverte à 50 000, règlement
  de 4 000 en espèces puis 1 000 en Mobile Money, clôture : attendu 46 000.
- Pas fait : pas d'historique des règlements à l'écran Dettes ; pas de reprise du mode des anciens règlements.
- **Décision** (session pilote, propriétaire absent) : un règlement en espèces reste rattaché à la boutique de la dette, comme
  pour les créances clients. Conséquence assumée : réglé depuis le tiroir d'une autre boutique, il n'est déduit d'aucune caisse
  de celle-ci.
- **Export comptable** : feuille « Règlements fournisseurs » (date locale, fournisseur, mode — vide pour les anciens — montant)
  et ligne au résumé, filtrées par la boutique de la dette. Au passage, « Virement » et « Autre » (dépenses comprises)
  sortaient en code brut (`bank_transfer`) : libellés corrigés. Test dans `AccountantExport.test.ts`, 6 mutations détectées.
- **Corrigé ensuite** (décision de la session pilote) : ces trois feuilles de l'export, et les lignes du résumé qui en
  découlent (dont les ventes nettes), ignoraient la boutique demandée. Remboursement = boutique de la vente d'origine ;
  règlement client = boutique de la créance, comme la trésorerie ; une ligne sans boutique sort de l'export par boutique
  (comme dans les autres rapports ; les migrations les rattachent à la première). Export global inchangé :
  `AccountantExportStores.test.ts` (instantané pris avec l'ancien service, 6 mutations détectées).
## 2026-12-12 — Restaurant : remboursement d'un plat et alertes de stock bas

- **Remboursement** : servi = consommé ; les ingrédients ne reviennent que si la ligne demande la remise en stock. L'extension
  `restaurant` de remboursement les rend dans les lots et emplacements sortis (donc à leur coût), au prorata des portions déjà
  remises, dans la transaction. Chaque sortie d'ingrédient porte la note `dish:<variante du plat>` (pas de migration) : la fiche
  peut changer ou disparaître ensuite sans fausser le retour. Vente encaissée sans étiquette : remise en stock refusée avec un
  message, remboursement simple possible.
- **Bug corrigé au passage** : « Remettre en stock » (coché par défaut) sur un plat faisait échouer tout le remboursement
  (« emplacement d'origine introuvable »). Le cœur ignore désormais la remise sur un article sans stock propre, et la fenêtre
  de remboursement la décoche par défaut pour ces articles, avec une explication.
- **Stock bas** : les articles sans stock propre sont exclus de `getLowStockProducts` et des badges des pages Stock et Produits
  (le cœur interroge `getStockExemptVariants`, il ne connaît pas le restaurant). Le seuil du produit n'est pas modifié.
- Tests : `RestaurantRefund.test.ts` (9). 11 mutations, toutes détectées (deux survivaient d'abord : tests renforcés).
  `turbo run build test` vert. Vérifié dans le navigateur (port 5203, stockage neuf) : accueil, Stock, Plats, remboursement
  d'une portion avec remise en stock (riz −1 → −0,5, plat à 0).
- **Vente à la caisse** (décision du 2026-12-12) : un plat vendu depuis l'écran Ventes sort aussi ses ingrédients. La sortie
  a quitté l'extension « commande » pour un crochet neutre `registerSaleHook`, appelé à chaque vente dans sa transaction (une
  seule sortie par vente, table comprise ; devis convertis inclus). Une vente sans plat n'exige rien ; sur un appareil relié,
  qui n'a pas les fiches, un plat reste refusé faute de stock. Tests : 12 ; 15 mutations détectées (le repli sur les lignes de
  commande, devenu inutile, a été retiré).
## 2026-12-12 — Journal SYSCOHADA et rapports comptables : lectures bornées par la période

- **Ce qui relisait des tables entières** : les trois journaux SYSCOHADA (donc la balance), `getCashFlow` (donc la
  projection et le bilan), les tickets de service du compte de résultat, les créances et dettes du bilan. Ils filtrent
  maintenant par la date en SQL puis lisent seulement ce que ces lignes référencent (règlements, ventes remboursées même
  anciennes, créances et dettes réglées). **Aucune écriture ni règle comptable changée.** Le bilan cherche aussi ses
  produits dans des `Map` au lieu d'un `find` par ligne de stock. `inChunks` déplacé dans `domain/periodReads.ts`.
- **Migration 35** : index sur `purchases(created_at)`, `service_orders(created_at)`, `credit_repayments(paid_at)`,
  `supplier_debt_payments(paid_at)`, `supplier_debts(purchase_id)`, `expenses(expense_date)`. Les numéros 33 et 34 sont
  réservés à des chantiers parallèles : `integrity.test.ts` accepte ces deux trous (et eux seuls).
- **Preuve** : `AccountingReads.test.ts` — instantané pris avec l'ANCIEN code (ordre des lignes compris, 4 périodes × 3
  périmètres de boutique) et bornes à la seconde près en UTC+1. 29 mutations injectées, 27 détectées ; les 2 restantes
  (ordre de parcours des ventes/achats, ordre des règlements d'une même pièce) sont sans effet sur la sortie (les
  journaux sont retriés par date et pièce, l'index des règlements rend déjà l'ordre de saisie).
- **Mesures** (harnais `node:sqlite` en mémoire, 200 000 ventes sur 5 ans, dates croissantes ; indicatives, machine
  partagée) — avant → après : journal des ventes (un mois) 5,9 s → 0,1–0,3 s ; achats 2,0 s → 0,01–0,03 s ; balance
  (mois) 6,1 s → 0,2–0,4 s ; balance (année) 7,8 s → 1,3–3,6 s ; flux de trésorerie (mois) 1,8 s → 0,02–0,05 s ;
  bilan 1,2 s → 1,1 s (inchangé, attendu). Sorties identiques (empreintes comparées) sur ce gros jeu aussi.
- **Vérifié dans le navigateur** : démarrage sur base neuve avec la migration 35, sans erreur. L'écran Comptabilité
  n'a pas été rejoué à la main, ni la migration sur une base ancienne volumineuse (création d'index une seule fois).
- **Jours locaux (commit suivant, changement de comportement voulu)** : les tickets de service du compte de résultat
  étaient comptés par jour UTC (les ventes par jour local) et les écritures des trois journaux SYSCOHADA datées du jour
  UTC ; les deux suivent maintenant `localDayStartUtc/EndUtc` et `utcToLocalDay`. Sans effet en UTC (Côte d'Ivoire,
  Ghana, Sénégal) ; en UTC+1 une opération entre 00h et 01h locale change de date, voire de période. Testé aux secondes
  qui encadrent minuit en `Africa/Lagos` (9 dates de journal et les 2 bornes du compte de résultat, chacune vérifiée par
  mutation) ; l'instantané (horodatages en milieu de journée) est inchangé.
- **Constat non traité**, à trancher par le propriétaire : le bilan « à la date » borne la trésorerie mais pas le stock,
  les créances ni les dettes.

## 2026-12-12 — Vérification de bout en bout, activité par activité

Navigateur intégré, stockage neuf (`http://e2e.localhost:5201`), données de test. Base : `33f039b`.

**Corrigé** (chaque correction a un test, vérifié par mutation) :
- **Coût des plats** absent du coût des ventes : les rapports et le compte de résultat ignoraient les ingrédients sortis.
- **Journaux de vente déséquilibrés** du montant de la TVA ; chiffre d'affaires du compte de résultat TTC au lieu de HT ;
  remise sur la facture ignorée par les marges et les remboursements (on pouvait rendre plus que ce qui avait été payé).
  `AccountingReads.snapshot.json` recapturé : seuls CA, total des produits et résultat changent, journaux identiques.
- **Export comptable** : TVA des feuilles Ventes et Remboursements non arrondie.
- **Lots fantômes** : après « Tout sortir » (invendus) ou une casse, les lots gardaient leur quantité ; les alertes de
  péremption et la démarque les affichaient, et « retirer les périmés » les aurait sortis une seconde fois (stock négatif).
  Correction à la lecture seulement, donc valable aussi pour les pertes déjà enregistrées.
- **Deuxième onglet** : message technique en anglais remplacé par « WariBox est déjà ouvert… ».

**Vu et correct** : pressing (ticket express, code de pièce, prêt puis retiré) ; boulangerie (fournée qui fabrique la pâte,
vente, fin de journée) ; gaz (vente avec consigne, bilan équilibré) ; supermarché (étiquette balance, réassort, page
démarque) ; restaurant (plat au comptoir et à table, remboursement avec remise en stock) ; quincaillerie (conditionnement,
prix de gros, achat de 3 cartons = 600 unités, vente d'un carton et d'une pièce) ; clôture de caisse avec règlement
fournisseur en espèces (écart 0) ; compte de résultat et bilan ; contenu de l'export comptable (lu par le service) ;
migration d'une base créée par `5f70e0a` avec des données (journaux, trésorerie, bilan, caisse et dettes identiques) ;
largeur mobile 375 px (aucun débordement sur les pages du menu) ; thème sombre (accueil, Comptabilité).

**Pas vu** : impression réelle, téléchargement du fichier Excel, appareils physiques et mode réseau, pharmacie, thème sombre
et mobile page par page à l'œil (le mobile est vérifié par mesure des débordements).

**Laissé, à trancher par le propriétaire** :
- La TVA est calculée sur les lignes AVANT la remise sur la facture (touche la validation de synchro et la FNE).
- Le bilan n'a pas de ligne « TVA due » (capitaux propres résiduels différents du résultat).
- Les pertes (casse, invendus) ne figurent pas au compte de résultat ; les marges des Rapports restent TTC.
- Les ingrédients à prix 0 apparaissent dans la grille de vente du restaurant et de la boulangerie.
- Gaz : la liste « Vente gaz » montre le stock total, la vente ne prend que la surface de vente (noté pour le chantier gaz).
- Petits : Suivi des tickets affiche « — » tant que la ligne n'est pas dépliée ; l'unité par défaut s'affiche « unite » ;
  le formulaire de règlement des Dettes est en partie coupé à 800 px ; `tsc` de `packages/core` signale une erreur de type
  déjà présente dans `SupplierPaymentLegacy.test.ts`.
## 2026-12-12 — Quincaillerie : la trace du carton (tickets réimprimés, historique des achats)

- **Deux limites levées** : un ticket réimprimé depuis l'historique affiche « 2 × Produit (Carton) » comme à la vente ;
  l'historique des achats affiche sous le fournisseur « Produit : 3 × Carton à 600 ».
- **Migration 36** : `pack_name`, `pack_factor` sur `sale_items` et `purchase_items`. Cliché pris au moment de
  l'opération (un conditionnement renommé ou supprimé ne change pas l'historique). Le stock, les coûts et les calculs
  restent en unité de base ; les lignes anciennes (NULL) s'affichent comme avant. Cœur neutre : `domain/pack.ts`.
- **Réplication** : l'événement de vente porte les deux champs (facultatifs) et le Maître les enregistre. Les lignes de
  vente ne sont pas dans l'instantané et les achats ne sont pas répliqués : rien d'autre à ajouter. Un Maître pas encore
  à jour accepte la vente mais perd la trace.
- **Réception en deux temps** (jamais essayée à l'écran jusqu'ici) : la ligne facturée en cartons est désormais nommée
  « Produit (Carton) » et le comptage est proposé d'office en cartons (avant : « à l'unité », donc « 2 » saisi pour 2
  cartons enregistrait 2 pièces). Le conditionnement facturé reste proposé même s'il a été supprimé entre-temps.
- **Preuve** : tests dans `Quincaillerie.test.ts` et `SaleReplication.test.ts`, 8 mutations injectées, 8 détectées.
  **Navigateur** (port 5203, base neuve) : vente de 2 cartons + 1 pièce, PDF du ticket identique à la vente et à la
  réimpression ; achat direct de 3 cartons ; achat en deux temps de 2 cartons réceptionné en cartons ; stock exact.
  Non essayé à l'écran : impression ESC/POS réelle, ancienne base avec données, deux appareils.
- **Date du ticket réimprimé** (commit suivant) : elle sortait brute, en UTC ; elle passe par `formatDateTime`
  (heure locale). Sans effet en UTC.
## 2026-12-12 — Gaz : remboursement d'un échange, consignes au dossier comptable, reprise des livraisons

- **Remboursement d'une vente d'échange** : si la pleine revient en stock, la vide donnée par le client lui est rendue
  (`exchange_return`), jamais plus que ce qu'il avait donné ; sans remise en stock, rien ne bouge (bouteille défectueuse
  rapportée contre sa vide, ou geste commercial). S'il ne reste pas assez de vides, le remboursement est **refusé en entier**
  plutôt que de fausser le stock de vides. Deux lignes d'un même produit ne rendent plus deux fois la même consigne.
- **Dossier comptable** : nouveau point d'extension `registerAccountantSection`, le cœur reste neutre. Feuille « Consignes » et
  deux totaux au résumé, seulement s'il y en a sur la période ; lus dans `payments` (boutique, jour local), donc alignés sur
  le tiroir. Les règlements des livreurs n'y figurent pas (déjà comptés dans la vente et la consigne).
- **Reprise des livraisons** : la cause est corrigée (vente et « livrée » dans la même transaction) ; l'échec après la vente
  ne remet plus la commande en attente. L'écran Livraisons affiche les commandes bloquées (auparavant invisibles) avec
  « Reprendre ». Aucune migration.
- **Preuve** : `GasLimits.test.ts` (11 tests) ; 26 mutations injectées, 24 détectées. Les 2 restantes (cumul des vides déjà
  rendues, borne de la correction) sont sans effet tant qu'une vente n'est pas mixte échange + consigne sur un même produit.
- **Vente gaz (commit suivant)** : la liste des bouteilles affichait le stock total alors que la vente ne prend que la
  surface de vente. Elle affiche maintenant « en rayon », plus « en réserve » s'il y en a (`GasStockRow.surface`). La
  commande de livraison vérifie toujours le stock total (réserve comprise) : la validation échoue et la commande reste en
  attente tant que les bouteilles ne sont pas transférées en surface.
- **Défaut trouvé au passage (cœur)** : `ensureLocationsForStore` ne retrouvait pas les emplacements suffixés d'une
  boutique supplémentaire et tentait de les recréer (« UNIQUE constraint failed »). Vente gaz, livraisons, boulangerie,
  restaurant et supermarché échouaient donc hors de la première boutique. Corrigé, couvert par le test du stock vendable.

## 2026-12-12 — Historique des règlements (Dettes et Créances)

- **Constat** : aucun des deux écrans ne montrait les règlements déjà saisis (seul le solde restant bougeait).
- **Fait** : bouton « Historique » sur chaque ligne (soldées comprises), panneau commun
  `components/PaymentHistoryModal.tsx` avec Fermer : date et heure locales, montant, mode, qui a payé ou encaissé,
  total. `getDebtPaymentHistory` (droit `manage_debts`) et `getCreditRepaymentHistory` (droit `manage_credits`),
  cantonnées à la boutique courante comme les listes. Lecture seule, sans migration.
- **Choix** : une dette réglée sans mode (avant la migration 34) affiche « Mode inconnu » ; une créance encaissée
  sans mode (le suivi des tickets de service n’en demande pas) affiche « Espèces (mode non précisé) », car le
  tiroir-caisse la compte en espèces. Sans auteur : « Utilisateur inconnu ». Sur les créances, la part effacée sans encaissement (retour de marchandise, ticket annulé) est affichée à part, sinon
  total réglé + solde restant ne recoupait pas le montant initial. L’acompte versé à la vente ou à l’achat n est pas
  un règlement : il n’est pas compris dans le montant initial de la dette ou de la créance.
- **Vérifié** : `turbo run build test` ; `PaymentHistory.test.ts` avec 10 mutations (droits, boutique, filtre par
  dette/créance, tri, jointure du nom, part sans encaissement), toutes détectées ; navigateur (port 5204, base
  neuve, données insérées directement) : les deux panneaux en français, celui des Créances en anglais.

## 2026-12-12 — Mode de paiement à l’encaissement d’une créance depuis les tickets de service

- **Problème** : le suivi des tickets encaissait une créance sans demander le mode ; un paiement Mobile Money ou
  carte était donc compté en espèces dans le tiroir et porté à la caisse au journal.
- **Fait** : sélecteur de mode (espèces, carte, Mobile Money ; espèces par défaut, remis à zéro à chaque ticket
  ouvert). `recordCreditRepayment` enregistre désormais « cash » quand aucun mode n’est donné, et note le mode au
  journal d’activité. Les anciens règlements restent sans mode (toujours traités en espèces), sans migration.
- **Vérifié** : `turbo run build test` ; test du tiroir, du mode enregistré et du compte débité au journal de
  trésorerie, 5 mutations détectées ; navigateur : encaissement Mobile Money sur un ticket, puis historique dans
  Créances, et libellé « Espèces (mode non précisé) » sur un règlement ancien inséré directement.


## 2026-12-12 — Comptabilité : TVA après remise, TVA due, pertes en charge, marges hors taxe

Quatre décisions du propriétaire, à la suite de la vérification de bout en bout. Un commit par décision.

- **TVA après la remise sur la facture** (`domain/tax.ts`) : remise répartie au prorata des lignes, taux différents
  compris, arrondi au centime sur le total de la vente. Remboursement : part de la TVA ENREGISTRÉE (les anciennes ventes
  restent cohérentes), avec correction du résidu quand tout est rendu. La synchro accepte l'ancien calcul d'un appareil
  pas à jour. FNE : la remise globale en % se calcule sur la somme des lignes après leurs remises.
- **Bilan** : ligne « TVA due » au passif (ventes et tickets, moins remboursements, depuis l'origine), résultat cumulé,
  écart avec les capitaux propres et son explication.
- **Pertes** : casse, invendus, périmés et écarts d'inventaire en charge au compte de résultat, au coût des lots, détaillés
  par motif ; journal « Opérations diverses » 658 / 6031 (modifiables, migration 37). `recordStockLoss` sort désormais
  les lots en FEFO. Le coût des ventes ne change pas : pas de double comptage. La « démarque » au sens d'une promotion
  de prix n'est pas une perte (le chiffre d'affaires est simplement plus bas).
- **Marges** des Rapports et des exports : hors taxe, libellés « HT ».
- **Vérifié** : sortie comparée avant/après sur un jeu de données mêlé ; `AccountingReads.snapshot.json` recapturé après
  lecture des différences (nouveaux champs et bilan seulement) ; tests `VatAfterDiscount`, `BalanceVat`, `Losses`,
  `MarginsExclVat`, chacun vérifié par mutation ; `turbo run build test` ; navigateur (port 5201, base neuve) : achat de
  10 à 600, vente de 5 à 1 180 avec -10 % (TVA 810), perte de 2 : résultat 4 500 − 3 000 − 1 200 = 300, bilan avec TVA
  due 810 et écart 0, journaux équilibrés, marges 4 500 / 3 000, en français et en anglais.
- **Pas fait / à voir avec un comptable** : versements de TVA non suivis (les saisir en dépense compterait deux fois) ;
  stock du bilan au prix d'achat actuel et non au coût des lots ; tickets non encaissés absents des créances du bilan ;
  consignes en trésorerie sans dette en face ; aucune TVA déductible sur les achats ; pas d'écriture de stock final dans les
  journaux ; résumé du jour et rapport Contrôles valorisent les pertes au prix d'achat ; pas de feuille « pertes » au
  dossier comptable ; marge affichée sur la fiche technique d'un plat non modifiée ; choix des comptes 658/6031 à
  confirmer ; remise globale FNE non essayée contre la vraie API.
## 2026-12-12 — Petits défauts d'écran relevés à la vérification de bout en bout

- **Ingrédients à 0 F dans la grille de vente** : point d'extension neutre `registerIngredientSource` /
  `getIngredientVariants` (saleExtensions.ts), rempli par le restaurant (ingrédients des fiches) et la boulangerie
  (ingrédients des recettes et produits intermédiaires). La page Ventes (grille, liste du mode formulaire, caisse
  simplifiée) écarte une matière première **sans prix de vente** ; avec un prix, elle reste vendable. Le scan d'un
  code-barres n'est pas concerné.
- **Suivi des tickets** : l'état « Reçu (0/2) » s'affiche sans déplier (`listServiceOrderItemsForOrders`).
- **Unité « unite »** : affichée « unité » / « unit » (`lib/unitLabel.ts`), y compris dans le champ de la fiche produit ;
  la valeur enregistrée ne change pas.
- **Dettes** : le formulaire de règlement est sur sa propre ligne sous la dette (à 800 px la liste des modes sortait
  de l'écran).
- **`SupplierPaymentLegacy.test.ts`** : la dépense de test écrivait `paidBy` (colonne inexistante) au lieu de `userId` ;
  `tsc` de `packages/core` passe, l'instantané est inchangé.

**Vu à l'écran** (`http://ui.localhost:5202`, base neuve, activité restaurant, données créées par les services) : les
trois modes de vente, le Suivi, les Dettes à 800 px, une fiche technique et la fiche produit.

**Limites** : une matière première qui n'est encore dans aucune fiche ni recette reste proposée à 0 F ; un appareil
relié ne reçoit pas les fiches ni les recettes, les ingrédients y restent visibles. Unités vues seulement en français.

## 2026-12-12 — Versements de TVA à l'État

- **Fait** : Comptabilité → « Versements de TVA » : TVA collectée, versée, restant due ; saisie (date en jour local,
  montant, mode, période, note) avec Annuler ; liste, annulation d'une erreur avec motif et Fermer. Table
  `vat_payments`, migration 38 (39 réservée à un autre chantier). Droit `manage_vat_payments` (Admin, Propriétaire,
  modèle « Comptable » ; pas le Gérant par défaut). Maître seulement, non répliqué.
- **Effets** : réduit la TVA due et la trésorerie ; sort du tiroir en espèces (à l'heure de saisie) ; aucun effet sur
  le compte de résultat ; journal de trésorerie débit 4441 / crédit trésorerie ; feuille « Versements TVA » au dossier
  comptable (seulement s'il y en a).
- **Annulation** : contrepassation datée du jour (journal et flux de trésorerie montrent les deux mouvements). Pour le
  tiroir, un versement annulé n'a jamais eu lieu : une caisse déjà clôturée garde son écart, les suivantes ne bougent pas.
- **Choix** : un trop-versé est accepté (signalé à la saisie, affiché comme crédit sur l'État).
- **Vérifié** : `VatPayments.test.ts` (5 tests), 26 mutations, 25 détectées, la dernière sans effet (la date par défaut
  d'une ligne est déjà celle de l'annulation) ; `AccountingReads.snapshot.json` recapturé (deux champs ajoutés au
  bilan, rien d'autre ne change) ; `turbo run build test` ; navigateur (`tva.localhost:5201`, base neuve) : saisie puis
  annulation d'un versement.
- **À voir avec un comptable** : compte 4441 et absence d'écriture de liquidation ; aucune TVA déductible sur les achats,
  la « TVA due » est donc la TVA collectée ; pénalités de retard à saisir en dépense, pas en versement.

## 2026-12-12 — Bilan complet : tickets non encaissés, consignes, stock au coût des lots

- **Créances** : les soldes à payer des tickets de service (non annulés) s'ajoutent aux créances, avec « dont tickets ».
- **Consignes** : dette « Consignes à rendre » fournie par le module gaz via le nouveau point d'extension
  `registerBalanceLiability` (cumul du grand livre à la date ; la ligne disparaît à zéro).
- **Stock** : reste de chaque lot (sorties sans lot retirées en FEFO) × coût du lot ; repli sur le prix d'achat, puis
  sur la moyenne des lots pour un article sans prix d'achat. Quatre lectures quel que soit le catalogue.
- **Écart** : sans saisie à la main, capitaux propres = résultat cumulé. Le reste vient de ce que le résultat ne compte
  pas (stock ou argent apportés à la main, corrections hors inventaire, stock sans lot dont
  le prix a changé) ; l'écran le dit.
- **Preuve** : `BalanceComplete.test.ts`, instantané pris avec l'ancien `AccountingService` sur un jeu mêlé ; seuls
  stock, créances, passif, capitaux et écart changent, recalculés à la main (écart restant = les corrections manuelles
  du jeu) ; `AccountingReads.snapshot.json` recapturé (mêmes champs) ; 15 mutations, toutes détectées.
- **Pas fait** : un trop-perçu sur ticket (total corrigé à la baisse) n'est pas une dette au bilan ; les consignes
  n'ont pas d'écriture dans les journaux SYSCOHADA ; l'écart n'est pas détaillé poste par poste.

## 2026-12-12 — Bilan : avances sur commandes fournisseurs non reçues

- **Actif** « Avances aux fournisseurs » : l'argent réellement versé pour les commandes « en attente » (paiement à la
  commande + règlements de leur dette), arrêté à la date du bilan comme la trésorerie. Ligne affichée et exportée
  seulement si elle n'est pas nulle.
- **Passif** : la dette d'une commande non reçue n'y figure pas. À la réception, l'avance disparaît, le stock entre et
  le reste dû redevient une dette : rien ne change par rapport à avant pour une commande reçue.
- **Inchangé** : l'écran Dettes liste toujours ces dettes (on peut les régler avant la réception) ; son total peut donc
  dépasser « Dettes fournisseurs » du bilan.
- **Preuve** : nouveau cas dans `BalanceComplete.test.ts` (commandes partiellement payée, non payée, payée ; règlement
  avant réception ; réception) ; 14 mutations, toutes détectées ; `AccountingReads.snapshot.json` recapturé (avances,
  dettes, totaux et écart seulement).
- **Limites** : les journaux SYSCOHADA ne passent l'achat qu'à la réception et n'isolent pas l'avance ; une réception
  incomplète laisse la dette entière (l'écart le montre), comme avant.
## 2026-12-12 — Quincaillerie : prix de gros pour les clients professionnels

**Décision du propriétaire** : un client marqué « professionnel » (artisan, revendeur) a le prix de gros sans minimum de
quantité ; la règle de quantité reste pour les autres ; le prix des cartons ne change pas.

- Marque `customers.is_professional` (**migration 39**). Le cœur la porte sans savoir à quoi elle sert ; la poser ou la
  retirer exige `manage_products` + `edit_product_prices` (droits de fixation des prix, sans seuil d'approbation : il n'y a
  pas de montant à juger). Modifier le reste d'une fiche ne demande rien de plus. Changement tracé au journal d'audit.
- `registerPriceRule` reçoit `{ customerId }` ; `computeUnauthorizedDiscountForItems` l'exige (createSale et
  `assertWorkerEventApproved`). La marque part aux appareils reliés avec la fiche client (instantané, rien à ajouter).
- Écran : le prix suit le client choisi (changé ou retiré compris). La caisse simplifiée n'avait aucun choix de client :
  elle propose maintenant une liste des seuls professionnels (affichée s'il y en a), et garde un professionnel déjà choisi
  quand on y passe ; tout autre client, saisie de nom et points restent effacés comme avant.
- **Migration 38 réservée à une autre branche** : le test de numérotation (`integrity.test.ts`) a une exception
  TEMPORAIRE pour le seul 38, à retirer à la fusion de cette branche. Les migrations sont suivies une par une : la 38
  s'appliquera même sur une base qui a déjà la 39.
- Preuves : `ProfessionalCustomer.test.ts` (calcul, vente, droits, instantané, revalidation Maître), 12 mutations toutes
  détectées ; à l'écran sur un stockage neuf (fiche, caisse, changement de client, caisse simplifiée, vente enregistrée à
  4 500 au lieu de 5 000, anglais).
- Limites : devis et bons de service restent au prix de détail ; la marque ne se lit pas sur le ticket ; jamais essayé sur
  deux appareils physiques.
## 2026-12-12 — Gaz : ticket imprimé et frais de livraison

**Décision** : une vente de gaz a un ticket propre (lignes, vides reprises, consigne hors total) réimprimable, et une
livraison peut porter des frais facultatifs, encaissés avec la vente à la validation.

- **Migration 40** : `gas_deliveries.delivery_fee` (REAL, 0). Les anciennes commandes valent 0 : total et espèces
  inchangés.
- **`createSale({ deliveryFee })`** (SalesService) : TTC, validé par `assertValidAmount`, ajouté au total APRÈS la remise.
  Les contrôles de remise, de crédit et d'approbation restent sur les articles ; la TVA des articles ne change pas (les
  frais n'ont pas de taux) ; les points de fidélité se gagnent sur les articles seulement. L'audit `create_sale` porte
  `deliveryFee` quand il est > 0.
- **Livraison** : `createDelivery({ deliveryFee })` stocke les frais ; `completeDelivery` les passe à `createSale`. Les
  espèces du livreur = gaz + frais (+ consigne) si payé en espèces ; à crédit, seule la consigne. `recoverDelivery`
  recalcule à partir du total de la vente (qui les contient déjà).
- **Ticket** : `GasReceiptService.ts` (cœur) lit frais, vides reprises (mouvements `exchange`) et consigne
  (`deposit_sale`) de la vente ; `gasReceiptNotes` produit les lignes imprimées. `ReceiptData.notes` (printer) les
  affiche sous le paiement, sur ESC/POS comme en PDF. `apps/web/src/features/gas/gasReceipt.ts` assemble le ticket
  depuis la base (la ligne « Frais de livraison » entre dans le sous-total). Boutons Imprimer / PDF sur Vente gaz après
  une vente, et Ticket / Imprimer sur les livraisons livrées.
- **i18n** : clés `gas.receipt.*` et `gas.deliveries.deliveryFee` / `gas.deliveries.receipt`, FR et EN.
- **Preuves** : `GasReceipt.test.ts` (10 tests : sans frais inchangé, espèces, crédit, frais invalides, extras du ticket,
  vente sans gaz, notes, createSale avec frais, points de fidélité, refus négatif). Mutations : 5 testées, 4 détectées
  (total sans frais, espèces du livreur sans frais, consigne ignorée sur le ticket, points gagnés sur les frais). Une
  mutation n'est pas détectée et sans effet atteignable : le filtre `movementType = deposit_sale` sur les mouvements de
  consigne d'une vente (seul type possible pour une vente, donc filtre redondant).
- **Vérification** : `pnpm exec turbo run build test` vert (core : 77 fichiers de test). `pnpm lint` du web vert.
  `tsc --noEmit` du core signale deux erreurs préexistantes dans `Losses.test.ts` et `VatPayments.test.ts` (non touchés).
- **Limites** : frais sans TVA (pas de taux saisi) ; le ticket d'une vente gaz ne passe pas par le ticket de l'historique
  des ventes (PDF `SalesHistoryPage`) : il est réimprimé depuis les pages gaz seulement ; le ticket n'affiche pas la
  mention « livraison » ni l'adresse ; un appareil relié ne voit pas les frais avant la fusion (gaz = Maître seulement, donc
  sans effet aujourd'hui) ; aucun essai sur matériel réel.


## 2026-12-12 — Quincaillerie : devis au même prix que la vente

- Un devis en quincaillerie applique les prix de la vente : prix de gros selon la quantité, prix de gros sans minimum
  pour un client professionnel, prix d'un conditionnement quand la ligne contient un nombre entier de cartons. Le calcul
  n'est pas dupliqué : `quoteUnitPrices` (QuotesService) appelle `getAuthorizedUnitPrices`, donc la règle
  `registerPriceRule` de `modules/quincaillerie`, la même que `createSale`. Le devis ne va jamais au-dessus du prix
  demandé. Sans règle (autres activités), le prix est inchangé.
- `createQuote` enregistre les prix ainsi calculés (le cœur reste l'autorité, l'écran ne fait que les montrer).
- Écran des devis : le panier affiche les prix calculés par le cœur (`quoteUnitPrices`), et suit le client choisi.
- Conversion en vente : `convertQuoteToSale` garde les prix du devis. La vente rejoue la même règle sur les mêmes lignes
  (même total par variante, même client) : pas de responsable tant qu'elle autorise les prix. Si le prix de gros change
  entre-temps et que le devis est au-dessous, la vente demande un responsable, comme pour tout prix hors règle.
- **Bons de service non traités** : leurs lignes sont des saisies libres (description, prix, tarif de pressing), sans lien
  avec le catalogue. Une ligne n'a donc pas de prix de référence à appliquer. Il faudrait un choix d'article dans le
  formulaire et un lien `variantId` (la colonne existe, `service_order_items.variant_id`, jamais renseignée) : décision
  produit à prendre avant.
- Migration : aucune (id 41 non utilisé).
- Preuves : `QuotePrices.test.ts` (5 tests : gros au professionnel, seuil du passant, carton, plafond au prix demandé,
  conversion sans responsable). Mutations détectées : règle ignorée (4 tests échouent), plafond retiré (1 test échoue).
- Limites : écran des devis non vérifié dans le navigateur (essai global après fusion) ; l'enregistrement d'un devis
  ne demande aucun droit de prix (le devis n'engage pas d'argent).


## 2026-12-12 — Supermarché : étiquettes de rayon (planche A4)

**Quoi** : nouvel onglet « Étiquettes » du module supermarché. Une planche A4 (3 × 8, même grille que les étiquettes
produit) par sélection de produits, ou pour ceux dont le prix a changé depuis une date. Chaque étiquette porte le
nom (2 lignes au plus), le prix TTC de la variante, l'unité, le code-barres s'il existe, et, si une démarque est
active, le prix d'origine barré et le prix démarqué. Bouton « Fermer » (retour à l'accueil).

**Choix** :
- Aucune migration : rien de nouveau en base, lecture seule (`listShelfLabelCandidates`).
- Code-barres : seulement celui qui existe. Contrairement aux étiquettes produit (`ensureVariantBarcode`), on n'en
  crée pas, pour ne pas écrire dans le catalogue en imprimant.
- Démarque active = `supermarket_markdowns` dont la promotion est en cours à la date du jour (la plus forte remise).
- « Prix changé depuis » : lit le journal d'audit (`update_product`, champ `salePrice` dans `metadata.changes`), donc
  seul le prix de vente du produit compte. Un changement de `priceOverride` n'est pas journalisé : il n'apparaît pas.
  Un changement de nom seul n'est pas signalé (testé).
- Droit d'onglet `manage_products`, comme la balance ; aucune écriture, donc pas de `assertMasterOnly`.
- Le code-barres est lu tel quel : EAN-13 si 13 chiffres (et clé valide), sinon CODE128 ; un code illisible sort sans image.

**Vérifié** : `ShelfLabels.test.ts` (7 tests : prix TTC et surcharge de prix, code-barres présent/absent, démarque active
vs expirée, changement de prix vs changement de nom seul, date future, variante désactivée, calculs purs). Mutations
testées : ignorer la péremption de la promotion, flaguer tout changement du produit, ignorer `priceOverride` : chacune
fait échouer au moins un test (restauré ensuite). `turbo run build test` : vert (4 tâches) au premier passage (core : 631 tests) ; `tsc` web vert.
Au run suivant, des suites `core` sans rapport (`BalanceComplete`, `VatPayments`, `WorkerPairing`, `PinSecurity`)
tombaient en échec de façon variable (probablement délais sous charge, non tranché) ; isolément elles passent. À surveiller.

**Non vérifié** : le rendu réel du PDF dans le navigateur (non lancé, pour économiser) et l'impression sur papier
autocollant ; la mise en page (taille du texte, chevauchement du barré) est à regarder sur une vraie planche.

**Laissé de côté** : pas de quantité par produit (un exemplaire par produit), pas de tri par emplacement, pas de
traçabilité des changements de `priceOverride` (il faudrait les journaliser dans ProductsService / variantes).


## 2026-12-12 — Pressing : pièces perdues ou abîmées et dédommagement

**Ce qui a été fait** : déclaration d'une pièce perdue ou abîmée (type, description obligatoire, date du jour au plus, dédommagement
facultatif plafonné au prix de la pièce, mode espèces / carte / mobile money obligatoire si dédommagement > 0). Table
`service_order_incidents` (migration 43). Une pièce perdue sort de `listServiceOrderReminders` et ne peut plus changer de statut
(refus dans `updateServiceOrderItemStatus`) ; une seule déclaration « perdue » par pièce. Le dédommagement crée un paiement
`service_order_compensation` : déclaré par `registerPaymentKind` (tiroir -1, trésorerie « out »), il sort du tiroir s'il est en espèces
et de la trésorerie ; il n'est PAS une vente ni une baisse de chiffre d'affaires, et entre dans `getIncomeStatement` comme une charge
(`netIncome`; la trésorerie et le résultat baissent du même montant, donc `equityGap` reste nul par construction : **non testé directement sur un dédommagement**, seulement via `BalanceComplete`, qui passe sans dédommagement). Droit `manage_service_incidents` (Admin, Propriétaire, Gérant).
Écran : bouton « Pièces perdues ou abîmées » sur la page Tickets de service, panneau avec liste des incidents et formulaire, bouton Fermer.

**Vérifié** : `ServiceIncidents.test.ts` (11 tests : déclaration, refus, relances, tiroir espèces, carte, compte de résultat) ;
mutations (relance non exclue, tiroir ignoré, charge oubliée, paiement non créé, garde de statut, droit, doublon, plafond) : toutes
détectées par au moins un test, fichiers restaurés. `integrity.test.ts` : exception TEMPORAIRE pour les ids 40–42 (réservés à
d'autres sessions, pas encore fusionnées) ; à retirer dès qu'elles sont dans `MIGRATIONS`.

**Limites assumées** : le compte de résultat ne montre pas de ligne dédiée « dédommagements » (la charge est dans le résultat net) ;
le journal SYSCOHADA ne porte pas encore ce dédommagement ; un ticket dont une pièce est perdue ne se clôt pas tant que cette pièce
n'est pas réglée (pas de statut « perdue » sur la pièce, seulement la déclaration) ; pas d'approbation d'un responsable pour le
dédommagement (à décider) ; déclarations non répliquées (Maître seulement).


## 2026-12-12 — Nouvelle activité : dépôt de boissons / buvette (consignes de casiers et bouteilles)

**Fait** : activité `boissons` (profil + registre web, 4 onglets), module `packages/core/src/modules/boissons/`,
migration 44 (types d'emballages, fiches produits, vides, consignes), vente au casier ou à la bouteille sur un stock en
bouteilles, retour client, remboursement, achat avec vides rendues, bilan, dossier comptable, pack de catégories FR/EN.

**Décisions** (logique métier) :
- Les vides et les consignes se comptent par **type d'emballage**, pas par produit : plusieurs boissons partagent la même
  bouteille ou le même casier (différence avec le gaz, qui compte par modèle).
- Une bouteille bue sur place et une vide rendue en échange sont le même fait : elle reste au magasin.
- Consigne = client obligatoire ; la consigne n'est jamais à crédit (espèces).
- Retour rendu à la consigne moyenne versée ; au remboursement, jamais plus que ce que le client détient encore.
- Gaz non généralisé : ses grands livres sont par produit et ses écrans propres ; le refactorer aurait risqué de casser
  l'existant pour peu de code partagé. Seuls les points d'extension du cœur sont réutilisés.
- Retours et mouvements de vides : droit `manage_stock`, comme le gaz (un caissier sans ce droit ne peut pas rendre une
  consigne).

**Migration** : les ids 40 à 43 sont réservés à d'autres chantiers en parallèle ; `integrity.test.ts` les tolère
absents (**exception temporaire à retirer après fusion**, et remettre les migrations dans l'ordre des ids).

**Vérifié** : `Boissons.test.ts` (parcours sur vraie base SQLite), vérification par mutation, `turbo run build test`.
**Pas vu** : aucun écran ouvert dans le navigateur (essai global prévu après les fusions) ; rien testé sur deux appareils.

**Laissé de côté** : consigne versée au fournisseur, promotions et ticket dédié sur l'écran boissons, emballages pour une
vente faite depuis l'écran Ventes normal, plusieurs variantes d'un même produit.

**À vérifier à part (gaz, lu dans le code, non testé)** : le remboursement d'une vente gaz avec consigne ne tient pas
compte d'un retour de bouteille enregistré avant : la consigne pourrait être rendue deux fois.


## 2026-12-12 — Boulangerie : commandes spéciales (gâteaux)

Onglet « Commandes spéciales » : client, description, date et heure de retrait, prix convenu, acompte, solde à la remise,
annulation, liste par date avec alerte (aujourd'hui / en retard), ticket (imprimante ou PDF). **Migration 45**
(`bakery_orders`, `business_settings.bakery_order_variant_id`).

- **L'acompte n'est pas une vente** : paiement `bakery_order_deposit` (tiroir et trésorerie, `registerPaymentKind`), dette au
  bilan (`registerBalanceLiability`), écriture au journal de trésorerie (caisse / Clients) et feuille au dossier comptable.
- **Remise** = `createSale` du prix entier sous un article interne sans stock (« Commande spéciale », créé à la première
  commande, masqué de la grille de caisse). Deux points d'extension neutres nouveaux : `registerSalePrepayment` (argent déjà
  encaissé, relu dans la transaction de la vente : seul le solde est encaissé) et `registerTreasuryEntries`
  (`journalExtensions.ts`).
- **Annulation** : choix explicite, rien de coché d'avance. **Rendre** l'acompte : droit `manage_refunds`, plafond de
  remboursement et PIN d'un responsable comme pour un remboursement. **Conserver** : vente du montant de l'acompte, sans
  TVA ni client (pas de points), sans argent nouveau.
- Décisions prises seul : acompte facultatif ; un seul acompte par commande ; solde en espèces, carte ou Mobile Money (pas
  à crédit) ; la commande reste modifiable (description, date, heure, prix jamais sous l'acompte) ; instantané réseau : les
  appareils reliés consultent les commandes, seul le Maître écrit.
- **À confirmer avec un comptable** : l'acompte conservé traité sans TVA et en « ventes » (pas en produit divers 758) ;
  les acomptes passent au compte Clients (411) et non au 4191.
- Limites : les ingrédients d'un gâteau sur commande ne sortent pas du stock (coût nul dans les marges) ; le résumé du jour
  compte la vente entière le jour de la remise alors que seul le solde est encaissé ; la feuille des ventes du dossier
  comptable n'a pas de mode de paiement pour une vente entièrement couverte par l'acompte ; pas de ticket dédié à la remise.
- Preuves : `BakeryOrders.test.ts` (17 cas) ; 25 mutations, toutes détectées (une avait d'abord survécu : le test du droit
  de rembourser a été resserré). **Rien vu à l'écran** (essai global prévu après les fusions) : page, ticket imprimé/PDF,
  réimpression d'une vente avec acompte, anglais.
- **Migrations 40 à 44 réservées à d'autres branches** : exception TEMPORAIRE dans `integrity.test.ts`, à retirer après les
  fusions.


## 2026-12-12 — Pharmacie : molécule, ordonnances, registre

**Déjà là** (pack pharmacie) : DCI, dosage, forme, laboratoire et « sur ordonnance » sur le produit, référence et
prescripteur sur la vente, bouton « équivalents » dans le panier, détail des boîtes, traçabilité de lot.

**Ajouté** (module `packages/core/src/modules/pharmacie/`, migration 46) :
- recherche par molécule à la vente (grille, caisse simplifiée, liste du mode formulaire) avec la liste des produits
  correspondants, leur dosage, forme, laboratoire, prix et stock ;
- équivalents (même DCI et même dosage) détaillés **par présentation**, avec le stock de la surface de vente et celui de la
  réserve — avant, boîtes, plaquettes et réserve étaient additionnées en un seul chiffre et « Ajouter » pouvait échouer ;
- ordonnance complète obligatoire (prescripteur, patient, date non future) pour tout produit « sur ordonnance » ; la
  référence devient facultative. Le contrôle est un `registerSaleHook` du module : il vaut pour toute vente et annule tout ;
- onglet « Ordonnances » : registre par jour de vente et boutique, recherche, quantités remboursées.

**Choix** : l'application n'affirme rien de médical et ne substitue rien (elle liste, le pharmacien choisit) ; le nom du
patient n'est ni dans le journal d'audit ni sur le ticket ; patient et date sont des colonnes de `sales`, donc répliqués
avec la vente comme le prescripteur.

**Vérifié** : `modules/pharmacie/Pharmacy.test.ts` (13 tests), mutations tuées sauf le seuil de 3 lettres de
`searchByMolecule` (doublon volontaire de `matchesMolecule`, qui évite une lecture). `turbo run build test`. **Pas vu dans
le navigateur.**

**Laissé de côté** : assurance et tiers payant ; renouvellements, quantité prescrite contre délivrée ; correction d'une
ordonnance après la vente ; impression/export du registre ; un devis contenant un produit sur ordonnance ne se convertit
toujours pas (il n'a nulle part où saisir l'ordonnance) ; la caisse simplifiée renvoie toujours vers la caisse normale.
L'exception de trou de migration 40-45 dans `integrity.test.ts` est temporaire.


## 2026-12-12 — Restaurant : plan de salle, transfert, fusion, addition partagée

- **Migration 47** : `restaurant_tables` (nom, zone, par boutique), `restaurant_orders.merged_into_id` et `shares_left`.
  Les ids 40 à 46 sont réservés à des branches parallèles : exception TEMPORAIRE dans `integrity.test.ts`, à retirer
  quand elles seront fusionnées.
- **Grille** par zone avec état libre / occupée / en cuisine ; la saisie libre reste (« Hors plan »).
- **Transfert** vers une table libre ; **fusion** qui déplace toutes les lignes (l'ancienne commande est `merged`).
- **Addition partagée** : chaque encaissement est une vente (`createSale`), par plats ou en parts égales. Décision : une
  part égale est remplie au montant exact en coupant une seule ligne (fraction de plat), plutôt que de couper toutes les
  lignes au prorata (écarts d'arrondi). La part payée devient une commande `paid` à part.
- **Effets hors module** : contrôle de stock de `createSale` toléré à 1e-9 près (sinon « 1 soda en trois » refuse la
  dernière part) ; tickets ESC/POS et PDF arrondissent la quantité à trois décimales.
- **Limites** : les rapports comptent les fractions telles quelles ; le ticket d'une part affiche des fractions de plat ;
  pas de ticket d'addition avant paiement ni d'impression automatique de la part ; pas de client ni de crédit sur une
  part ; tables hors instantané et sauvegardées avec la base (un appareil relié ne gère pas la salle). Écran non essayé
  dans le navigateur (essai global prévu après les fusions).


## 2026-12-12 — Activité « Habillement / chaussures »

- **Fait** : activité `habillement` (profil + registre web, stock obligatoire, pack de départ) ; article en grille
  tailles × couleurs (stock et code-barres par case, étiquettes par case) ; vue du stock en grille ; échange d'article
  avec différence encaissée ou rendue. Aucune migration (l'id 48 réservé n'est pas utilisé).
- **Constat de départ** : les variantes du cœur existaient sans écran de taille/couleur ; la caisse, les achats et les
  devis prenaient la première variante d'un produit, et les listes affichaient le JSON brut des attributs. Corrigé
  (choix par case, nom « M / Rouge »), sans effet pour les produits sans taille ni couleur. La suggestion de
  réapprovisionnement et le lecteur de bon de livraison demandent de choisir la case au lieu de l'ajouter d'office.
- **Décisions** : échange = remboursement + vente par les services du cœur, sans transaction imbriquée, précédé d'un essai
  à blanc de la vente ; pas atomique dans le cas rare où la vente réelle échoue après l'essai (erreur explicite). Le
  remboursement et la vente passent tous deux par le tiroir, le client ne voit que la différence.
- **Vérifié** : `Habillement.test.ts` (18 tests, mutations), build et tests du monorepo.
- **Pas vu** : aucun écran essayé dans le navigateur (essai global prévu après les fusions) ; pas d'essai sur deux appareils.


## 2026-12-12 — Essai à l'écran des chantiers PR 25 à 33

**Vu** (navigateur intégré, `http://<activite>.localhost:5201`) :
- Migration d'une base créée par `bb2b49a` avec données (ventes, crédit, remboursement, ticket de service, dépense,
  livraison gaz, commande restaurant) : bilan, ventes et stock identiques, schéma à 47.
- Gaz : vente consignée, ticket PDF, livraison avec frais, remise du livreur, retour de bouteille, remboursement.
- Quincaillerie : carton et prix de gros, devis au prix pro, PDF, conversion en vente ; bilan à écart nul.
- Supermarché : démarque, planche d'étiquettes PDF (rendu vérifié), « prix changé depuis », Fermer.
- Pressing : pièce perdue avec dédommagement (plafond respecté), pièce abîmée sans, statut d'une perdue bloqué,
  tiroir et bilan justes.
- Dépôt de boissons : les quatre onglets, vente (casier + bouteilles, consigne), retour de consigne, remboursement,
  réception avec vides.
- Commandes de gâteaux : bon de commande PDF, acompte rendu ou conservé, remise, réimpression ; tiroir et bilan justes.
- Pharmacie : recherche par molécule dans les trois modes (le mode Simple filtre les tuiles), équivalents,
  ordonnance exigée, date future refusée, registre et sa recherche.
- Restaurant : tables par zone (doublon et suppression d'une table occupée refusés), transfert, fusion, addition en
  parts égales (refusée tant que tout n'est pas en cuisine) et par plats ; ventes, ingrédients et bilan justes.
- Habillement : article en grille avec stock et codes-barres, choix de la case à la caisse, échange d'une taille
  (motif exigé, stock et bilan justes).
- Mobile (375 px) : menus des neuf activités essayées sans débordement horizontal ; partage d'addition contrôlé à l'œil.
- Anglais : mêmes menus ; il ne reste en français que des données saisies ou enregistrées (noms d'articles, notes de
  mouvement, article « Commande spéciale »), des noms de pays et les catégories de dépense de départ.
- « Pas d'écran sans sortie » : les panneaux et modales ouverts pendant l'essai ont un Annuler ou un Fermer.

**Corrigé** (test + mutation) :
- Compte de résultat : les dédommagements clients n'apparaissaient pas parmi les charges.
- Gaz : la bouteille et le client restaient choisis après une vente (double enregistrement possible). Vu à l'écran
  seulement (pas de test d'interface dans le web).
- Remboursement : une vente à deux lignes du même article (casier + bouteilles) remettait le stock deux fois.
- Gaz : la consigne était rendue deux fois (retour de bouteille puis remboursement). Une mutation survit (calcul des
  bouteilles échangées), sur un cas que les écrans ne produisent pas.
- Compte de résultat : les frais de livraison manquaient au chiffre d'affaires (écart au bilan du même montant).
  Instantané des lectures comptables recapturé. La base d'essai gaz garde l'ancienne double consigne : aucune
  correction rétroactive des données existantes n'est faite.

`pnpm exec turbo run build test --force` : vert après les corrections.

**PAS vu** : largeur mobile et anglais des panneaux, modales et formulaires ouverts depuis les menus (sauf ceux cités),
impression sur une vraie imprimante, appareils Tauri/Android, mode réseau (Maître / appareil relié).

**Relevé, non corrigé** : dans Suivi (pressing), une pièce perdue n'est pas signalée ; les étiquettes de rayon n'affichent
pas la devise ; les catégories de dépense de départ restent en français en anglais.

## 2026-12-12 — Activité « Téléphonie / électronique » (migration 48)

Numéros de série / IMEI (réception, vente, remboursement), garantie par produit avec recherche, atelier de réparation (voir
CLAUDE.md). Changements neutres du cœur : les crochets de vente reçoivent `extensions[id]` ; `receivePurchase` accepte
`extensions`. 33 tests Vitest, 35 mutations toutes détectées. Aucun écran vu dans le navigateur.

Décisions prises seul, à confirmer : pas de second IMEI (double SIM) ; réception sans numéros tolérée (bloquée à la vente) ;
acompte conservé = recette sans TVA ; réparation gratuite close sans vente.

## 2026-12-12 — Module « Salon de coiffure / beauté »

Activité `salon` (voir CLAUDE.md, modules d'activité). Migration **49**.

Décisions prises sans le propriétaire :
- Les employés sont une liste propre au salon, pas les comptes utilisateurs (une coiffeuse n'a pas forcément de code).
- Commission sur le prix réellement payé (TTC, remises déduites), sur les prestations seulement.
- Versement enregistré comme dépense « Salaires », jamais plus que le dû, tous versements déduits.
- Comptabilisée au versement : la commission acquise non versée n'est ni au bilan ni au résultat.

Ajouts neutres au cœur : `createProductInTransaction`, `insertExpenseInTransaction`, `registerExpenseLock`, vente
répliquée sans mouvement de stock acceptée pour les articles sans stock.

Preuves : `Salon.test.ts` (18 tests), 23 mutations toutes détectées. `turbo run build` vert ; `turbo run build test` :
un seul échec, délai de 5 s dépassé sous charge par `BalanceComplete.test.ts`, qui passe seul.

`integrity.test.ts` : id 48 ajouté TEMPORAIREMENT aux ids inutilisés (session parallèle), à retirer à la fusion.

Non fait : aucun écran vu dans un navigateur.


## 2026-12-12 — Activité « Boucherie / poissonnerie »

- **Fait** : activité `boucherie` (profil, stock obligatoire, registre web, pack de départ au kg) ; écran Découpe (pièce pesée,
  morceaux pesés, perte affichée, reprise de la dernière découpe) ; écran Fraîcheur (dates limites, bilan du jour, périmés et
  invendus) ; balance du supermarché réutilisée ; saisie du poids dans le panier. Migration 50.
- **Décisions** : coût réparti sur les morceaux au prorata de leur valeur de vente, APRÈS avoir sorti la part de la perte à son
  coût de lot (la perte est une charge, pas noyée dans le coût des morceaux, comme demandé) ; un morceau ne dépasse pas la date
  limite de la pièce ; on ne découpe pas un lot périmé ; une perte de découpe suit le seuil d'approbation « stock » comme toute
  perte (seuil par défaut 0 : un employé sans droit d'approbation doit appeler un responsable à chaque découpe avec perte, sauf
  seuil relevé dans Paramètres) ; la production de la boulangerie n'est pas réutilisée telle quelle (plusieurs entrées vers un
  produit, ici l'inverse) mais ses briques le sont (FEFO, lots au coût, dates, invendus, mouvements du jour).
- **Cœur touché** : `consumeStockFefo` accepte `movementType: "loss"` ; `getDayMovementTotals` extrait de `getEndOfDay`.
- **Vérifié** : `Butcher.test.ts` (mutations : répartition, perte, date, périmés, approbation, poids, unité, relais, bilan du
  jour), build et tests du monorepo. `integrity.test.ts` : 48 et 49 ajoutés TEMPORAIREMENT aux ids inutilisés (chantiers
  parallèles), à retirer après leur fusion.
- **Pas vu** : aucun écran essayé dans le navigateur ; pas d'essai avec une vraie balance ni sur deux appareils.

## 2026-12-12 — Module garage / mécanique

- Activité `garage` : véhicules par client, ordres de réparation, acompte, facturation par la vente normale (voir CLAUDE.md).
- Migration 51. `integrity.test.ts` accepte TEMPORAIREMENT le trou 48-50 (réservés à d'autres sessions) : à retirer à la fusion.
- Tests : `Garage.test.ts` (19), vérifiés par mutation. Suite core : 749/749 avec `--testTimeout=60000` ; au délai par défaut
  (5 s), des tests de bilan existants dépassent parfois le délai sur cette machine chargée.
- Non vu : aucun écran essayé dans le navigateur, ni PDF ni ticket imprimés, ni deux appareils.

## 2026-12-13 — Essai à l'écran des activités PR 36 à 39 (téléphonie, salon, boucherie, garage)

Une installation neuve par activité (`http://<activité>.localhost:5202`, navigateur intégré), sur `main` à `d2ddb9d`.

**Corrigé** :
- Fenêtre de remboursement : « Remettre en stock » était proposé sur une réparation (atelier, main-d'œuvre, prestation),
  avec l'indication du restaurant sur les ingrédients. Seul un module qui sait rendre quelque chose le propose
  (`givesBack`, `getNothingToRestockVariants`). Tests `Repairs` et `RestaurantRefund`, vérifiés par mutation.
- Boucherie, Fraîcheur : un double clic sur « Sortir » enregistrait deux pertes. Boutons désactivés pendant l'écriture.
  Écran seulement (pas de test d'interface dans le projet) : revu à l'écran, une seule perte.

**Vu, sans défaut** :
- Migration d'une base créée à `5269602` avec des données (schéma 47 → 51) : bilan, résultat, trésorerie, journaux, ventes
  et stock identiques ; écart du bilan nul. Comparé par les services, l'écran Bilan de cette base n'a pas été regardé.
- Téléphonie (IMEI à la réception et à la vente, garantie, atelier), salon (prestations, rendez-vous, commissions),
  boucherie (découpe, poids et étiquette de balance saisie au clavier, périmés), garage (véhicules, devis, acompte,
  facturation, stock insuffisant, annulation avec acompte rendu ou conservé) ; remboursement des ventes de ces modules ;
  écart du bilan nul.
- 375 px et anglais : pages et panneaux des quatre activités, sans débordement ni texte français oublié (hors données
  saisies ; « Prestation atelier » est enregistré dans la langue de sa création). Chaque panneau ouvert a sa sortie.

**PAS vu** : impression de tickets et contenu des PDF / Excel, vraie balance et vraie caméra, deux appareils (mode réseau),
Tauri / Android, panier au poids en 375 px.

**Relevé, non corrigé** (hors de ces quatre modules ou choix du propriétaire) :
- Boulangerie, fin de journée : « Retirer » / « Tout sortir » n'ont pas de garde contre le double clic (même défaut que
  la boucherie, à vérifier).
- Achats : le champ « Ajouter un article » garde le nom du produit après l'enregistrement.
- Historique des ventes : une vente entièrement remboursée reste « Payée » (ou « Partielle » si elle était à crédit).
- Remboursement d'une vente avec remise sur la facture : montants à centimes en francs CFA (ex. 4 642,85).

## 2026-12-13 — Boulangerie : double clic à la fin de journée

« Sortir les invendus » et « Tout sortir » restaient actifs pendant l'enregistrement : trois clics rapides sortaient trois
fois les invendus (reproduit à l'écran : reste 10, puis -20). Les deux boutons sont désactivés le temps de l'écriture, comme
à la boucherie. Vérifié à l'écran après correction (reste 10, trois clics, reste 0). Pas de test automatique : le projet n'a
pas de test d'interface.

## 2026-12-13 — Remboursements arrondis à la devise

**Décision du propriétaire** : en francs CFA, un remboursement ne porte plus de centimes (une remise sur la facture ou une
quantité décimale donnait par exemple 4 642,85).

- `planRefundAmounts` (`domain/money.ts`) arrondit aux décimales de la devise (au franc en XOF/XAF, au centime sinon). Il
  est partagé entre `createRefund` et la fenêtre de remboursement : le montant affiché est celui qui est rendu.
- L'arrondi porte sur le **cumul** remboursé de la vente : des retours un par un ne rendent jamais plus que ce qui a été
  payé. Quand tout est rendu, on rend exactement le reste, frais de livraison exclus.
- La TVA du remboursement n'est pas arrondie au franc (inchangé), ni les totaux de vente.
- Un ancien remboursement au centime reste tel quel ; le dernier retour de la vente solde l'écart, centimes compris.
- **Preuves** : `RefundRounding.test.ts` (5 tests), quatre mutations détectées. `AccountingTotals.test.ts` attend désormais
  97 et 100 F au lieu de 96,67 et 99,67. À l'écran : montant affiché puis remboursement d'une vente sans remise ; le cas
  avec remise n'a été couvert que par les tests.

## 2026-12-13 — Perte de découpe tolérée, commissions en dette, invendus au coût du lot

**Décisions du propriétaire** :
- une découpe ne demande un responsable que si la perte dépasse un pourcentage réglable de la pièce (10 % au départ) ET le
  seuil d'approbation stock (migration 52, réglage visible en activité boucherie) ;
- une commission de salon est une charge quand elle est gagnée et une dette au bilan jusqu'au versement ;
- le seuil d'approbation d'une perte (dont les invendus) se calcule au coût des lots sortis, plus au prix d'achat de la fiche.

**Effets à connaître** : les résultats des périodes passées d'un salon changent (la charge remonte à la date de la
prestation). Les commissions gagnées et non versées apparaissent au bilan, y compris les anciennes. Le compte 422 du
journal est fixe (non modifiable dans les réglages SYSCOHADA) : à faire confirmer par le comptable. La tolérance
s'applique à chaque découpe : plusieurs petites découpes restent chacune sous le seuil.

**Aussi corrigé** : le champ « Ajouter un article » (achats, devis, ventes, échange) gardait le nom du dernier article
(`SearchableSelect`) ; une vente entièrement remboursée affiche « Remboursée » dans l'historique.

**Preuves** : 827 tests core verts, sept mutations détectées. À l'écran : champ d'ajout sur Achats, statut « Remboursée »,
affichage du réglage. La découpe, les commissions et le seuil des invendus n'ont été vérifiés que par les tests.

## 2026-12-13 — Limites restaurant, boulangerie, boucherie

- Restaurant : sous-fiches avec rendement (migration 53), développées jusqu'aux matières premières (coût et sorties).
- Boulangerie : tailles par recette (migration 54) ; plan corrigé des fêtes et des invendus, stock périmé ignoré.
- Boucherie : annulation d'une découpe (mouvements inverses, perte reprise) et perte habituelle par pièce (migration 55).
- Pharmacie (tiers payant) : d'abord proposé au propriétaire, puis codé (entrée suivante).
- Preuves : tests par mutation détectés sur les trois chantiers. Les tests du cœur passent avec un délai allongé (842) ;
  avec le délai de 5 s, quelques-uns dépassaient sur la machine chargée.
- Vu à l'écran : Recettes (tailles) et plan suggéré. Non vus : boucherie, restaurant, anglais, mobile.

## 2026-12-13 — Pharmacie : tiers payant ; découpe annulée hors des Contrôles

- Décision du propriétaire sur la proposition : un taux par organisme, part assureur sur le prix de vente, un seul
  organisme par vente, nom du patient et matricule enregistrés, rejet tranché au cas par cas. Migration 56.
- Vente entière en recette ; la part assureur est une créance d'actif. Elle couvre la vente comme un acompte : la
  collecte (`SalePrepayment.collect`) reçoit désormais les lignes et la remise de la vente.
- Remboursement : avant ce chantier il aurait rendu en espèces une part que le patient n'avait jamais payée.
- Contrôles et résumé du jour : la perte d'une découpe annulée disparaît du jour où elle avait été saisie (le compte de
  résultat, lui, la reprend à la date de l'annulation, comme avant).
- Preuves : `Insurance.test.ts` (16 tests), 26 mutations toutes détectées ; `turbo run build test` vert (cœur 859).
  Piège : une passe de mutations coupée par son délai laisse le fichier muté, vérifier avant de continuer.
- Vu à l'écran : organisme, vente avec prise en charge, rejet, règlement, liste des règlements, bilan, liste en anglais et
  en mobile. Non vus : bordereau PDF / Excel (téléchargements), produits pris en charge, annulation d'un règlement, ticket
  réimprimé, remboursement d'une vente assurée.
- Non fait, constaté en passant : au journal des ventes, l'avoir d'une vente à crédit crédite la trésorerie pour son
  montant entier alors que la créance a été réduite (antérieur, hors périmètre).

## 2026-12-13 — Limites des modules métier : salon

- Encaissement d'un rendez-vous : promotions en cours (cochées d'avance, décochables) et points de fidélité, avec les
  règles de la caisse (`priceCheckout`, partagé entre l'écran et `checkoutAppointment`). Demander plus de points que
  possible est refusé, jamais réduit en silence. La commission porte sur le montant payé.
- Ticket depuis Rendez-vous. Le constructeur de ticket de l'historique est devenu commun (`buildSaleReceiptData`), avec un
  point d'extension neutre `registerReceiptExtras`. Au passage : une vente entièrement à crédit réimprimée depuis
  l'historique n'affiche plus son total comme « payé ».
- **Preuves** : 2 tests, quatre mutations détectées. Rien vu à l'écran.

## 2026-12-13 — Limites des modules métier : habillement

- Prix par taille saisi sur Tailles et couleurs (à la création et en complétant un article) ; la caisse, le choix de
  case et les étiquettes l'affichent ; la tuile d'un article en grille montre le prix de l'article.
- Ticket (PDF ou imprimante) depuis l'échange ; la reprise et la différence y figurent, aussi à la réimpression.
- **Preuves** : 3 tests, cinq mutations détectées. Rien vu à l'écran.

## 2026-12-13 — Limites des modules métier : gaz

Le ticket gaz existait déjà. Seul manque constaté : la réimpression depuis l'historique des ventes perdait les frais de
livraison et les mentions vides / consigne. `GasReceiptService` s'enregistre désormais par `registerReceiptExtras("gaz")` ;
Vente gaz et Livraisons utilisent le même `buildSaleReceiptData` (`gasReceipt.ts` supprimé). Vérifié par test (mutation
sur la ligne de frais attrapée) ; pas vérifié à l'écran.

## 2026-12-13 — Limites des modules métier : boissons (ticket)

Ticket commun depuis Vente boissons et l'historique des ventes : consigne encaissée à part et emballages rendus, relus
dans les grands livres (`registerReceiptExtras("boissons")`). Testé (mutation attrapée), pas vérifié à l'écran. Restent
ouverts, en attente d'une décision du propriétaire : emballages suivis depuis l'écran Ventes normal, consigne fournisseur.

## 2026-12-13 — Limites des modules métier : garage

Remise sur la facture (approbations de la caisse, jamais sous l'acompte) et pièces prises en réserve (migration 53,
`SaleItemInput.locationId` neutre ; le remboursement rend chaque lot à son emplacement). Testé, pas vérifié à l'écran.

## 2026-12-13 — Boissons : consigne depuis l'écran Ventes

Décision du propriétaire : consigne encaissée par défaut et client obligatoire, sauf « bu sur place / rendu » coché. Le
module passe d'une extension à un crochet de vente (toute vente de l'activité, sauf appareil relié) ; point d'extension
web neutre `SalePanel`. Un devis converti sans client est donc refusé s'il contient une boisson consignée.

## 2026-12-13 — Boissons : consigne fournisseur

Décision du propriétaire : payée à part à la réception, suivie par fournisseur, hors facture et hors charges, récupérée
quand on rend les vides. Migration 54 ; point d'extension neutre `registerBalanceAsset` (actif du bilan, écran et exports).
Les consignes CLIENTS n'ont toujours pas d'écriture au journal de trésorerie SYSCOHADA (manque d'avant ce chantier).

## 2026-12-13 — Téléphonie : double IMEI et ticket de dépôt

Second IMEI en colonne `serial2` (migration 55), saisi « IMEI1 + IMEI2 » partout où un numéro s'entre. Ticket de dépôt
d'atelier (ESC/POS et PDF) depuis l'écran Atelier.

## 2026-12-13 — Téléphonie : pièces de l'atelier

Décision du propriétaire : pièces comprises dans le devis, sorties du stock à la remise, seul leur coût compte.
Migration 56. Choix fait ici : une réparation gratuite passe ses pièces en perte ; une pièce manquante refuse la remise.

## 2026-12-13 — Quincaillerie : carton sur devis et bons de service

Devis : on choisit un carton, la trace suit jusqu'à la vente (migration 57). Bons de service (décision du propriétaire) :
choisir un article ou un carton préremplit libellé et prix, aucun mouvement de stock.

## 2026-12-13 — Mode réseau : partage des remboursements, règlements, caisse, achats, tickets et inventaires

**Fait**, un commit par étape : deux sens de réplication (l'appareil relié envoie une opération que le Maître rejoue avec
le même code ; le Maître renvoie l'état des documents, fusionnés par `sync_id`). Règles, choix à confirmer et migrations
(53 à 57) dans [REPLICATION.md](REPLICATION.md). Gardes `assertMasterOnly` retirées seulement après un test à deux
appareils (`sync/*Replication.test.ts`, banc `test/twoDevices.ts`).

**Au passage** : une dépense en espèces faite sur un appareil relié n'entrait pas dans le tiroir du Maître (paiement sans
`receivedBy`) ; corrigé avec l'étape caisse.

**Pièges** : ces services n'ouvrent pas de transaction au rejeu (`withTransaction` n'est pas réentrante) ; sur un appareil
relié, pas de demande « à valider ensuite » locale (le Maître crée la sienne) ; dans le banc de test, couper le réseau
n'empêche pas la diffusion d'une action faite via `on(master)` : utiliser `read` pour une action que le relié ne voit pas.

**Pas fait** : devis et points ; remboursements gaz/boissons/téléphonie et pertes du pressing sur un relié ; aucun essai
sur deux appareils physiques (journée hors connexion, horloges décalées, gestes simultanés) ; rien vu dans le navigateur.


### 2026-12-13 — Avoir FNE au remboursement

**Source** : « Procédure d'interfaçage des entreprises par API », DGI, mai 2025 (26 pages). Le site de la DGI ne répondait
pas ; lecture de la copie `FNE-procedure-api.pdf` du dépôt tiers
[PRODESTIC/fne-sdk-php](https://github.com/PRODESTIC/fne-sdk-php) — à comparer avec l'exemplaire officiel. Une
communication DGI du 14/09/2026 (citée par des sites tiers, non lue) imposerait des mises à jour du format au
29/10/2026 : à vérifier avant la production.

**Fait** : migration **53** (`sales.fne_invoice_id`, `sale_items.fne_item_id`, `refunds.fne_*`) ; la certification d'une
vente conserve `invoice.id` et les `invoice.items[].id` (rapprochés par désignation, quantité et prix) ; `createRefund` met
l'avoir en attente si la vente est soumise à la FNE ; la file (déplacée dans `core/fne/fneProcessor.ts`, un seul passage à
la fois) l'envoie après la facture. Pas d'idempotence côté DGI, donc : 4xx = réessayé ; réponse perdue / 5xx / 408 /
fermeture pendant l'envoi = « incertain », jamais renvoyé seul. Écran : Paramètres → FNE liste les avoirs à traiter
(renvoyer, ou saisir le numéro d'un avoir établi sur la plateforme) ; l'historique des ventes affiche leur état.
Tests : `fneCreditNotes.test.ts`.

**Prix hors taxe (commit suivant, défaut corrigé)** : `buildFneInvoicePayload` envoyait le prix TTC dans `amount`, que la
DGI définit comme le « Prix unitaire HT » et auquel elle ajoute la TVA : chaque facture certifiée aurait été majorée de la
taxe (18 %). L'exemple officiel le confirme (30×20 000 et 20×12 000, remises 10 % + 10 % = 680 400 HT ; + 172 260 de taxes
= 852 660). Un taux autre que 18, 9 ou 0 % est désormais refusé. **Les factures déjà certifiées en production, s'il y en a,
sont à vérifier.** À confirmer en bac à sable : l'arrondi de la DGI, et que le total certifié égale le total de la vente.

**Limites** : les ventes certifiées avant cette version n'ont pas les identifiants (avoir à la main) ; la certification
des VENTES réessaie encore après une réponse perdue (risque de doublon, non corrigé) ; pas d'impression du numéro
d'avoir ; jamais essayé contre la DGI ni à l'écran avec une vraie clé.

### 2026-12-13 — Chiffrement de la base au repos : étude seulement

[ETUDE-CHIFFREMENT-BASE.md](ETUDE-CHIFFREMENT-BASE.md). Recommandation : d'abord le chiffrement du disque du système et un
mot de passe de sauvegarde ; chiffrement dans l'application (SQLite3 Multiple Ciphers, clé de secours, conversion sur une
copie vérifiée) seulement après un prototype prouvant la compatibilité avec le VFS OPFS SAH-pool, non documentée. Aucun
code, aucune donnée convertie, rien téléchargé en dehors de la documentation. En attente du propriétaire.

**Décision du propriétaire (même jour)** : chiffrement du disque (BitLocker, Android) et mot de passe de sauvegarde
seulement ; pas de chiffrement dans l'application, pas de prototype, aucun téléchargement.

## 2026-12-13 — Fusion des quatre chantiers (métiers, synchronisation, avoir FNE)

- Migrations renumérotées à la fusion : 53-56 cuisine/boucherie/pharmacie, 57-61 commerces et ateliers, 62-66
  synchronisation, 67 avoir FNE. Une base de test qui a tourné sur une branche seule peut avoir des ids décalés.
- Ticket de réimpression : la part de l'assureur passe par `saleReceipt.ts`, comme les autres mentions.
- **Croisement corrigé** : en pharmacie, un appareil relié ne connaît pas la part de l'assureur et aurait rendu au
  client plus que ce qu'il avait payé. Les remboursements y sont désormais réservés au Maître (comme gaz, boissons,
  téléphonie), même sans tiers payant configuré.
- Les statuts FNE ne voyagent pas entre appareils : chaque avoir est certifié par l'appareil qui a certifié la facture.

## 2026-12-14 — Essai à l'écran après la PR 44, et guides Word avec de nouvelles captures

**Comment** : navigateur intégré, une base neuve par métier (`essai-*.localhost`), données factices.

**Essayé** : restaurant, boulangerie, boucherie, pharmacie avec tiers payant, salon, habillement, gaz, boissons, garage,
téléphonie, quincaillerie, supermarché, pressing, et les écrans communs (ventes, achats, historique, caisse,
comptabilité, créances, dettes, dépenses, rapports, contrôles, inventaire, réglages). Sondage en anglais et à 375 px :
pas de débordement, pas de clé non traduite, pas de mot français repéré.

**Corrigé** :
- Remboursement d'une vente assurée ou à crédit : la fenêtre annonce ce qu'il faut réellement rendre
  (`previewRefundSplit`, testé) ; colonnes du bordereau PDF de l'assureur ; petits défauts de mise en page (restaurant,
  boulangerie, achats).
- Gaz et consignes : libellés visibles sur les champs préremplis ; « même article au prix payé » mieux expliqué
  (habillement).
- Garage : une pièce prise en réserve n'est plus annoncée « En rayon ».
- Supermarché : l'essai d'étiquette de balance précise l'unité.
- Pressing : une pièce déclarée perdue est marquée dans le suivi et son statut n'est plus proposé à la modification.

**Guides** : texte mis à jour pour les nouveautés, captures 01 à 10 refaites, trois nouvelles (tiers payant, plan de
salle, atelier). Rendus par Word en PDF et relus page par page (utilisateur 18 pages, technicien 15). Le sommaire
déborde de une ou deux lignes sur une page à part, comme avant.

**Vu, non corrigé** :
- Téléphonie : la remise d'une réparation ne propose pas de ticket (il est dans l'historique des ventes).
- La page Stock liste à 0 les articles sans stock (plats, « Prestation atelier », « Réparation »).
- Pressing : « Ventes du jour » et Rapports → Ventes restent à 0 (les tickets sont en Comptabilité et dans l'onglet
  « Tickets de service » des rapports).
- « 4 unité » sans pluriel ; formats de date mélangés (2026-12-14 et 14/12/2027).
- Le bouton à icône qui retire une ligne de ticket pressing n'a pas de nom accessible.

**Pas vu** : imprimante (USB, Bluetooth), lecture de code-barres à la caméra, FNE avec une vraie clé, synchronisation
entre deux appareils, applications Android et de bureau, Google Drive.

## 2026-12-13 — FNE : certification des ventes corrigée

**Source** : même « Procédure d'interfaçage » (mai 2025) que pour l'avoir, relue en texte (annexe 1 : modes de paiement,
types de client). Elle ne prévoit ni idempotence, ni recherche de facture, ni champ pour des frais.

**Corrigé** :
- Réponse perdue : la vente passe « incertain » au lieu d'être renvoyée ; décision dans Paramètres → FNE (renvoyer après
  vérification, ou saisir le numéro). Migration **68** : les ventes restées « failed » deviennent « incertaines » (l'ancien
  code ne distinguait pas un refus d'une réponse perdue).
- La mise en file est faite DANS la transaction de la vente.
- Frais de livraison ajoutés (ligne à part, sans TVA), mode de paiement réel, B2B avec NCC (nouveau champ client), noms
  des articles. Succès sans numéro de facture = « incertain ».
- Mode réseau : le code ne certifiait pas deux fois (une vente relayée est écrite par `applyRemoteEvents`, pas par
  `createSale`), mais c'est l'appareil relié qui certifiait, et le Maître l'ignorait : un remboursement sur le Maître ne
  donnait alors aucun avoir. Désormais seul le Maître certifie.

**Choix à confirmer par le propriétaire / la DGI** : livraison en TVAC ; « à terme » dès qu'une part reste due (même un
acompte versé) ou qu'un assureur paie ; acompte antérieur sans paiement à la vente = « espèces » ; 0 % = TVAC (jamais TVAD).

**Vérifié** : `fneSales.test.ts` (dont deux appareils) ; `turbo run build test` ; à l'écran, avec une adresse FNE locale
injoignable : vente « incertaine », saisie du numéro, champ NCC.

**Limites** : sans internet alors que l'appareil se croit en ligne, chaque passage (5 min) rend une vente « incertaine » à
traiter à la main ; les ventes déjà en file sur un appareil relié avant cette version ne seront plus envoyées ; l'arrondi de
la DGI et l'égalité des totaux restent à vérifier en bac à sable ; « Tester la connexion » envoie une vraie facture factice
(à ne pas faire en production).

## 2026-12-14 — Trois défauts avant le test réel

- **Journal des ventes** : l'avoir d'une vente à crédit créditait la trésorerie du total rendu en marchandise. Seuls les
  paiements `refund` réellement enregistrés y vont désormais ; le reste solde la créance (compte Clients).
- **« Tester la connexion » FNE** : certifie une facture factice, donc réservé à l'environnement de test ; en
  production le bouton est désactivé avec l'explication (l'API DGI n'a pas d'appel sans effet).
- **Clé FNE** : ne part plus vers les appareils reliés (seul le Maître certifie), et celle qu'ils avaient déjà est effacée
  au prochain rafraîchissement.

### 2026-12-14 — Audit sécurité et logique métier

Rapport complet : [AUDIT.md](AUDIT.md) (constats, questions au propriétaire, ce qui n'a pas été examiné).

**Corrigé**, chaque problème reproduit avant correction :
- stock sorti deux fois par un double envoi (transfert, perte, rebut des périmés, ouverture de boîte) : solde relu
  dans la transaction ;
- « montant payé » supérieur au total encaissé tel quel (vente, ticket) : plafonné ; achat trop payé refusé ;
- correction d'une dépense avec un montant négatif ; dépense et ligne de trésorerie désormais dans une transaction ;
- « gérer les utilisateurs » permettait de prendre le compte Admin (mot de passe, PIN, désactivation, prise de session) ;
- l'adresse d'alerte partait dans l'instantané vers les appareils reliés.

**Pas fait** : rien n'a été essayé à l'écran ni sur deux appareils ; les données déjà faussées ne sont pas réparées ;
les points qui relèvent d'un choix (code de jumelage à renouveler, plafonds, permissions du logiciel de bureau…) sont
laissés en questions.

### 2026-12-14 — Nouveau code de jumelage (suite de l'audit)

Demande du propriétaire. Bouton « Nouveau code de jumelage » chez le Maître, fait d'office à la révocation. La commande
Rust `network_set_credentials` change le code sans redémarrer l'écoute et coupe les connexions. **Piège évité** : un
simple changement de code aurait empêché un appareil révoqué (avis perdu en route) d'apprendre qu'il doit s'effacer ; le
Maître garde les 5 derniers codes, acceptés uniquement d'un appareil révoqué. L'écran de l'appareil relié garde la
saisie manuelle affichée pendant les tentatives automatiques.

Vérifié : build, tests, `cargo test --lib` (20), et le bouton dans le navigateur avec un serveur Rust simulé. **Pas
essayé** : deux vrais appareils, la révocation et la saisie côté appareil relié à l'écran.

Ensuite : **révoquer un appareil non connecté**. Le Maître mémorise les appareils qui se connectent (`knownDevices`,
table d'état de synchro, sondes exclues) et les liste avec un bouton « Révoquer ». Essayé dans le navigateur avec un
appareil simulé (connexion, départ, liste, révocation, changement de code). Un appareil relié avant cette version
n'apparaît qu'après une nouvelle connexion.


### 2026-12-14 — Personnes autorisées par appareil relié

Demande du propriétaire, suite aux points 2 et 3 de l'audit. Sur le Maître, bouton « Employés » par appareil. Le Maître
refuse les événements au nom d'une personne non cochée (et son déverrouillage par PIN) et retire ses empreintes de
l'instantané. Défaut : comptes d'administration exclus ; seuls les écarts au défaut sont enregistrés, un nouvel employé
est donc autorisé d'office. Approuver avec un PIN sur le téléphone d'un employé reste possible. **Trouvé en route** :
l'identifiant d'appareil circule en clair dans le hello, un téléphone pouvait prendre celui d'un autre ; le Maître remet
désormais un secret par appareil, exigé dès qu'il a été prouvé une fois (tolère l'ancienne application jusque-là).
Effet à la mise à jour : sur les appareils déjà reliés, les comptes d'administration cessent de fonctionner tant qu'on ne
les coche pas.

Vérifié : build et tests verts (dont `DeviceAccess.test.ts`, qui échoue si l'on retire un contrôle), panneau essayé dans
le navigateur avec un serveur et un appareil simulés. **Pas essayé** : deux vrais appareils, la connexion côté appareil
relié. Limite : deux personnes cochées sur le même téléphone ne sont pas distinguées.

## 2026-12-14 — Avoir à crédit au journal des ventes : vérification

Le défaut signalé (contrepartie de l'avoir toute en trésorerie) était **déjà corrigé** par « Trois défauts avant le test
réel » ci-dessus ; aucun code de service changé. Tests ajoutés à `SyscohadaRefund.test.ts` : surplus rendu par carte,
créance réglée en partie puis marchandise rendue (compte Clients soldé, rien de l'avoir au journal de trésorerie), ancien
avoir rendu en entier avant que `createRefund` n'entame la créance (la caisse garde la sortie réelle). Vérifié par
mutation : l'ancien code et quatre autres altérations font échouer les tests (part assureur : `Insurance.test.ts`).

**Limite (lue dans le code, non testée ; corrigée ensuite pour les avoirs par la réplication du paiement des avoirs du Maître)** : les paiements de ventes et d'avoirs du Maître ne sont pas transmis à un appareil
relié (`sync/documents.ts`) ; sur celui-ci, le journal SYSCOHADA porte donc ces pièces au compte Clients.

### 2026-12-14 — Module Mobile Money

Choisi par le propriétaire parmi les métiers manquants. Choix : module ajoutable à toute activité (le Mobile Money se fait
souvent à côté d'une boutique) plutôt qu'un métier exclusif ; commissions saisies quand l'opérateur les verse (aucun barème
supposé) ; solde électronique refusé sous zéro. Détail dans CLAUDE.md. Vérifié : build, 956 tests (12 nouveaux), et à
l'écran installation, ouverture de caisse, compte, solde de départ, dépôt, annulation, compte de résultat, bilan, largeur
téléphone. **Pas essayé** : retrait et contrôle du solde à l'écran (couverts par les tests), exports PDF/Excel ouverts,
vrai commerçant, appareil relié. Comptes SYSCOHADA à faire valider. **Trouvé en route** : la base de test du navigateur
intégré (`localhost:5173`) s'ouvre en `SQLITE_CORRUPT` ; non touchée, cause non recherchée.

### 2026-12-16 — Gaz : trois trous de contrôle corrigés

Trouvés en comparant le code au cahier des charges du dépôt de gaz fourni par le propriétaire.
1. Une bouteille vendue par l'écran Ventes, la caisse simplifiée ou un devis converti ne bougeait ni les vides ni les
   consignes. La vente gaz est devenue un **crochet** (comme boissons) : sans saisie, échange (recharge simple) ; panneau
   « Bouteilles de gaz » pour dire combien sont gardées avec consigne (une vente peut mêler les deux).
2. Vente gaz, retour de consigne et remise d'un livreur se faisaient sans caisse ouverte (argent hors du montant attendu).
   L'écran demande désormais l'ouverture.
3. L'achat de bouteilles neuves n'avait qu'un « coût unitaire » : la consigne gonflait le coût du gaz. Grand livre
   `gas_supplier_deposit_movements` (migration 70), payée à part à la réception, créance au bilan, journal de trésorerie ;
   récupérée seulement sur un rendu définitif (un échange la laisse chez le fournisseur).

Vérifié : build et tests verts (7 nouveaux), et à l'écran avec un dépôt d'essai (`gaz-test.localhost`) : réception avec
consigne, refus sans client, vente mixte, refus sans caisse, rendu au fournisseur, panneau en caisse simplifiée. **Pas
essayé à l'écran** : garde de caisse des consignes et des livraisons, largeur téléphone, ticket. Limites : un appareil
relié qui vend une bouteille par l'écran Ventes ne bouge toujours rien ; annuler un achat ne reprend pas la consigne.
**Corrigé ensuite** : quand le livreur était la personne en caisse (aucun livreur désigné, ou lui-même), les espèces
d'une livraison comptaient au tiroir à la validation puis une seconde fois à la remise. `registerDrawerExclusion`
(neutre, `paymentKinds.ts`) écarte du tiroir la vente et la consigne d'une livraison : elles n'entrent qu'à la remise.
Reproduit par un test avant correction. Les caisses déjà clôturées gardent leur montant attendu enregistré.


### 2026-12-15 — Paiements des avoirs du Maître sur l'appareil relié

Défaut signalé, jamais testé, **vérifié par un test à deux appareils** (`MasterPaymentsReplication.test.ts`). Les
paiements des **ventes** du Maître arrivaient déjà sur l'appareil relié (l'événement de vente les porte) : cette moitié
du défaut n'existait pas. Seuls ceux des **avoirs** manquaient : un remboursement fait sur le Maître restait sans ligne
`payments` chez l'appareil relié, dont le journal des ventes SYSCOHADA logeait alors l'avoir au compte 411 Clients au
lieu de la trésorerie. Correction : les documents (`documents.ts`) transmettent désormais `refundPayments`. **Piège
évité** : un remboursement fait sur l'appareil relié y a déjà SA ligne de paiement (autre `sync_id` que celle créée par le
Maître en le rejouant) ; `matchLocal` la reprend au lieu d'en ajouter une seconde (sinon l'argent rendu serait compté
deux fois, tiroir compris). Le test échoue si l'on retire cette reprise.

### 2026-12-16 — Conditionnements en boutique et au supermarché

Le mécanisme de la quincaillerie (carton, pack, rouleau ; prix de gros) est ouvert à la boutique et au supermarché
(`sellsPacks`, `pricing.ts`) : onglet « Cartons et gros », tuiles en caisse, scan du code-barres du carton, achat et
devis au carton. Aucune migration : mêmes tables, déjà dans l'instantané. La marque « client professionnel » reste
propre à la quincaillerie.

Deux défauts trouvés en ouvrant le mécanisme, corrigés avec leurs tests (`Detail.test.ts`) :
- un carton en **promotion**, sur un produit dont le prix de gros est plus bas que le carton, était refusé comme remise
  hors promotion (la promotion était mesurée sur le prix de gros) ; la quincaillerie ne proposant pas les promotions,
  cela ne se voyait pas ;
- un produit pouvait reprendre le **code-barres d'un carton** (la caisse lisant d'abord les produits, elle aurait vendu
  une pièce) : `registerBarcodeCheck` (`barcodeExtensions.ts`).

Affichage : hors quincaillerie, le panier montrait les unités (48) au lieu des cartons (1).

Essayé à l'écran en boutique (création du carton, vente, stock 200 → 152, lecture du code-barres). Pas essayé à
l'écran : supermarché, achat au carton, deux appareils. Non fait : affichage du stock en cartons ; les cartons créés
auparavant comme produits séparés (« déconditionnement ») ne sont pas convertis.

### 2026-12-16 — Gaz : parc de bouteilles, défectueuses et comptage du soir

Suite du cahier des charges du dépôt de gaz. Bouteilles défectueuses suivies à part (photo obligatoire), parc total par
modèle, comptage du soir à l'aveugle avec historique et alerte sur les manques (migration 71). Détail dans CLAUDE.md.
Choix : le comptage ne corrige jamais le stock ; une défectueuse n'est pas une perte tant que le fournisseur l'échange.
Vérifié : build et tests verts (6 nouveaux), et à l'écran avec un dépôt d'essai : déclaration d'une fuite avec photo,
comptage avec un manque, historique, largeur téléphone. **Pas essayé à l'écran** : échange chez le fournisseur et
annulation d'une déclaration (couverts par les tests), prise de photo sur un vrai téléphone, envoi de l'alerte. La photo
est une vignette de 400 px ; sur ordinateur, on peut choisir un fichier existant.
**Restent** du cahier des charges : troc inter-marques et prêt de bouteille, tournées des livreurs, paie.

## 2026-12-16 — Gaz, lot 1 : troc entre marques et bouteilles prêtées

Règles validées par l'utilisateur : troc à contenance égale, supplément fixe par bouteille sur la fiche du modèle rendu,
modèle refusable ; prêt par tout vendeur, client obligatoire, sans plafond ni échéance ; fin de prêt par retour d'une vide
ou paiement de la consigne. Détail dans `CLAUDE.md` (section Gaz), migration 72, tests `GasTrocAndLoan.test.ts`.

- Le supplément est dans le prix unitaire plutôt qu'en paiement à part : c'est de la recette, avec TVA et FNE. Contrepartie :
  une vente en troc négociée sous « catalogue + supplément » est refusée, même avec l'accord d'un responsable (utiliser une
  remise).
- Vérifié à l'écran (navigateur intégré, base d'essai effacée ensuite) : troc, prêt, retour, paiement de la consigne, page
  Bouteilles, comptage, panneau de la page Ventes, anglais et largeur téléphone.
- Non fait : troc et prêt sur les livraisons (lot 2), troc depuis l'écran Ventes, impression réelle du ticket, mentions de
  prêt dans le dossier comptable. Un prêt soldé par une vide avant le remboursement de la vente ne la rend pas au client.

## 2026-12-17 — Gaz, lot 2 : tournées des livreurs, commissions, troc et prêt en livraison

Règles validées par l'utilisateur : commission = montant par bouteille **et** % des frais de livraison (réglables par
livreur) ; PIN = celui du compte (6 à 8 chiffres, pas 4) ; un livreur ne repart pas tant que sa tournée n'est pas clôturée
(clôture forcée par un responsable, motif) ; chargement libre, écart tracé sans retenue. Détail dans `CLAUDE.md` (section
Gaz), migration 73, tests `GasTours.test.ts` (13).

- Choix : les bouteilles chargées restent dans le stock de la surface (réservées « à bord ») au lieu d'un sous-entrepôt
  virtuel : la vente d'une livraison les sort sans rien de spécial, et une tournée annulée ne laisse aucun stock à remettre.
- Choix : l'écart de clôture n'ajuste ni le stock ni les vides (le comptage du soir le relève) ; la commission n'est pas
  retranchée des espèces remises, elle se verse à part (dépense « Salaires », dette 422).
- Vérifié à l'écran (navigateur intégré) : barème, départ avec PIN faux puis bon, deux livraisons dont un prêt, ouverture
  de caisse exigée au retour, clôture avec un manque d'une vide, historique, anglais, largeur téléphone. Build et tests verts.
- Non fait à l'écran : versement et annulation d'une commission, clôture forcée, troc en livraison (couverts par les tests),
  impression d'un bon de sortie (cahier : ticket Bluetooth, hors lot). Base d'essai restée dans le navigateur intégré
  (origine localhost:5173) : à effacer si gênante. Reste au plan : lots 3 (caisse), 4 (paie), 5 (audits).

## 2026-12-17 — Gaz, lot 3 : caisse et trésorerie

Branche `feat/gaz-caisse-tresorerie`, créée à partir de `feat/gaz-tournees` (PR 54 pas encore fusionnée : la migration 74 suit la 73).
Règles validées avec l'utilisateur : deux caisses en **vue calculée** (pas deux comptes réels) ; Wave / Orange Money / MTN MoMo =
**opérateur + référence** (4 à 6 caractères) obligatoires sur le paiement ; versement tiroir → coffre/banque avec retrait possible,
motif à l'annulation, droit de responsable ; photo du justificatif au-delà d'un seuil réglable, plafond = approbations existantes.
Détail dans `CLAUDE.md` (section Gaz, « Caisse et trésorerie »), tests `GasTreasury.test.ts` (8).

- Choix : l'opérateur et la référence sont dans une table du module (`gas_mobile_payments`) plutôt qu'en colonnes de `payments` :
  ni changement de la synchro ni du cœur ; seuls `SaleExtensionContext.amountPaid` et `SalePanelProps.paymentMethod` sont ajoutés.
- Choix : les versements ne touchent pas la trésorerie (l'argent reste à l'entreprise), seulement le tiroir : le bilan n'a donc pas
  de ligne « coffre » à ajouter.
- Non fait : OTP à distance, provision des charges fixes, rattachement des dépenses à un véhicule, bon de sortie imprimable.

## 2026-12-17 — Gaz, lot 4 : paie

Branche `feat/gaz-paie`, créée depuis `origin/main` (lots 1 à 3 fusionnés). Règles validées avec l'utilisateur (toutes la proposition
recommandée) : droit explicite **`manage_payroll`** ; avance plafonnée à un % du salaire de base (50 % par défaut, réglable),
au-delà par un responsable ; retenue d'un manque **proposée, jamais automatique**, par tranches d'au plus 1/3 du net, reste reporté ;
primes manuelles, commissions de livraison affichées sans être ajoutées ; pas de CNPS ; provision en lecture seule.
Détail dans `CLAUDE.md` (section Gaz, « Paie »), migration 75, tests `GasPayroll.test.ts` (8, données fictives).

- Choix : pas d'accrual des salaires (contrairement aux commissions) : la charge « Salaires » naît des sorties d'argent (avances, puis
  net de la fiche), ce qui évite un compte de dette de plus pour des salaires payés dans le mois.
- Choix : la dépense créée porte une note sans le nom de l'employé et l'audit ne garde que des identifiants.
- Non fait : cotisations sociales, fiche de paie imprimable/PDF, congés. Reste au plan : lot 5 (audits et indicateurs).

## 2026-12-17 — Gaz, lot 5 : audits et indicateurs

Branche `feat/gaz-audits`, créée depuis `origin/main` (lots 1 à 4 fusionnés). Règles posées à l'utilisateur, une proposition chacune, toutes
acceptées : seuils du cahier réglables (carburant 150 par bouteille, marque lente à 30 jours de stock, relance à 48 h) ; jour / semaine
lundi → dimanche (due dès le lundi) / mois civil (dû dès le 1er suivant), « en retard » sans rien bloquer ; relance à 48 h = écran + alerte
unique chez le propriétaire (file d'alertes existante) + message WhatsApp préparé, rien d'automatique vers le client ; écran réservé à
`approve_actions` (aucun nouveau droit), chiffres de paie avec `manage_payroll` seulement. Détail dans `CLAUDE.md` (section Gaz,
« Audits et indicateurs »), migration 76, tests `GasAudit.test.ts` (14).

- Choix : tout est calculé, rien n'est dupliqué ; deux tables seulement pour les actions humaines (validation d'un contrôle, relance faite).
  Valider un contrôle qui porte des écarts exige une note : c'est la trace de « perte acceptée » ou « retenue décidée » du cahier ; la retenue
  elle-même reste dans Paie (proposée depuis le comptage).
- Choix : carburant = catégories de dépense dont le nom contient carburant / essence / gasoil, faute de rattachement à un véhicule.
- Piège vu à l'essai : la relance « faite » se met en veille à partir de l'heure de la relance, pas de l'âge du prêt ; en test, antidater le prêt.
- Essai navigateur : serveur Vite sur `[::1]:5180` (le port 5173 de `127.0.0.1` sert une autre application), compte d'essai aux valeurs de
  `seed.ts`, données semées par la console ; FR, EN, largeur téléphone (le tableau des prêts a été remplacé par des lignes empilées).
  Base d'essai restée dans le navigateur intégré (origine `[::1]:5180`).
- Non fait : rattachement des dépenses à un véhicule, envoi aux gérants, remboursements retranchés des ventes de rotation. C'était le dernier
  lot du plan gaz ; restent à décider : chaîne de hachage, Telegram / WhatsApp, imprimante Bluetooth, multi-site propre au gaz.


## 2026-12-22 — Matériaux de construction : payé aujourd'hui, enlevé en plusieurs fois

Branche `feat/materiaux-enlevements`, créée depuis `feat/gaz-audits` (PR 57 pas encore fusionnée : la migration 76 est la sienne, celle-ci
est la 77). Détail dans `CLAUDE.md` (« Matériaux de construction »), tests `Materiaux.test.ts`.

- Choix : le stock sort à la vente (pas à l'enlèvement) : marges, coûts et contrôle « pas deux fois le même sac » restent ceux du cœur ;
  le prix est à payer côté inventaire, qui affiche les quantités vendues à ne pas compter.
- Choix : au remboursement, le non enlevé est annulé en premier ; sans la saisie « rapporté par le client », une marchandise rapportée
  alors qu'il reste à enlever réduirait à tort le reste dû.
- Essai navigateur (FR) : activité, vente avec 7 sur 10 différés, enlèvement de 4, fenêtre de remboursement, inventaire. Anglais, largeur
  téléphone, impression ESC/POS et PDF du bon non essayés à l'écran.
- Non fait : vente avant arrivage du stock, saisie depuis un devis, prix au carton/à la tonne (onglet de la quincaillerie).

## 2026-12-22 — Location de matériel (chaises, bâches, sonorisation, vaisselle)

Nouvelle activité `location`, migration 78. Détail dans `CLAUDE.md` (« Location de matériel »), tests `Location.test.ts`.

- Choix (faits sans validation préalable, à revoir avec un loueur) : le matériel reste dans le stock et la disponibilité se calcule
  par date ; la location est facturée à la sortie et non à la réservation ; pénalité = % du tarif du jour par pièce rendue et par
  jour de retard (100 % par défaut), le manquant n'est payé qu'au prix de remplacement ; cassé = sorti du stock ; pénalité, casse et
  avance conservée sans TVA ; un responsable pour baisser le tarif, la pénalité ou la casse.
- Essai navigateur (FR, base vierge `location.localhost:5173`) : installation, fiche, réservation de 50 chaises avec avance, sortie,
  retour 47 / 1 cassé / 2 manquants, clôture (12 000 F retenus, 13 000 F rendus), historique et stock (197). Non essayés à l'écran :
  retard, annulation, anglais, téléphone, inventaire, impression.
- Non fait : livraison, bon de sortie avant départ, réparation d'un article cassé, calendrier visuel, mode réseau.

## 2026-12-22 — Couture / tailleur

Branche `feat/couture`, créée depuis `feat/materiaux-enlevements` (migration 77), celle-ci est la 85 (auberge 79, lavage auto 80, grossiste 81, élevage 82, gaz 83 et contrôles du lavage 84, fusionnés avant). Détail dans `CLAUDE.md`
(« Couture / tailleur »), tests `Couture.test.ts`.

- Choix : le tissu de l'atelier sort à la livraison (comme les pièces du garage) ; la paie du tailleur est une charge quand la pièce est prête.
- Piège : les registres du bilan sont indexés par identifiant de module ; la paie enregistrée sous `couture` écrasait les acomptes.
- Attention à la fusion : la location de matériel a pris la 78 ; les branches auberge, élevage, grossiste et lavage auto ont une migration 77. Les numéros doivent rester
  uniques et sans trou (`integrity.test.ts`) : renuméroter à chaque fusion.
- Essai navigateur (FR) : base neuve, tailleur, commande, mesures, acompte, pièce prête, livraison, versement, compte de résultat, bilan.
  Vente du tissu de l'atelier (couverte par les tests), photo, annulation, ticket PDF, WhatsApp et anglais non essayés à l'écran ;
  largeur téléphone vue seulement sur le haut du formulaire.

## 2026-12-22 — Métier Auberge / petit hôtel

- Nouveau module `auberge` (branche `feat/auberge`, migration 77) : chambres, séjours à la nuit ou au passage, consommations sur la note, avances, registre des clients. Détails dans CLAUDE.md.
- Vérifié : tests du monorepo (core : 1029), compilation, et un parcours dans le navigateur (chambre, séjour, consommation, encaissement, registre).
- **Numéro de migration** : d'autres branches métier ouvertes le même jour prennent aussi le 77 ; la dernière fusionnée doit renuméroter (le test d'intégrité exige des identifiants sans trou).
- Non fait : réservations à l'avance, appareil relié, taxe de séjour, test sur appareil réel.

Fusion de `main` : la migration de l'auberge passe de 77 à 79 (77 matériaux, 78 location).

## 2026-12-22 — Métier « Lavage auto »

**Fait** : activité `lavage`, onglet « File des véhicules » (migration 80), prestations / laveurs / commissions repris du
salon (mêmes tables et écrans). Encaissement des prestations réservées sorti dans `salon/serviceCheckout.ts`, partagé
entre rendez-vous et véhicule ; `SalonCheckoutPanel` ne dépend plus du rendez-vous. Détail dans `CLAUDE.md`.

**Vérifié** : build complet ; `WashQueue.test.ts` (7). Suite `core` : seuls 4 fichiers à deux appareils échouaient en
suite complète (délai de 5 s dépassé, machine chargée), ils passent relancés seuls. Essai navigateur sur base vide :
installation, laveur, prestation, entrée d'un véhicule, caisse, encaissement, commission de 30 %, largeur téléphone.

**À savoir** : branche partie de `feat/gaz-audits` (PR 57). D'autres métiers sont construits en parallèle : chaque
fusion impose de renuméroter les migrations en double (ici **80**, après matériaux 77, location 78 et auberge 79 ; les numéros doivent se
suivre, `integrity.test.ts`). Non essayé à l'écran : remboursement, versement de commission, anglais.

## 2026-12-22 — Métier Grossiste / demi-gros

**Décisions de l'utilisateur** : commission réglable (sur l'encaissé ou sur la vente), facture en retard = accord d'un responsable,
tournées avec commandes ET vente en route.

**Fait** (détail dans CLAUDE.md) : activité `grossiste`, encours clients, commandes, tournées, commerciaux et commissions,
migration 81. Branche `feat/grossiste`, partie de `feat/gaz-audits`, dans le worktree `.claude/worktrees/grossiste`
(d'autres métiers étaient en cours dans le dépôt principal).

**Vérifié** : `Grossiste.test.ts` (9 tests) ; suite core 1028 sur 1029 avec des délais allongés (machine chargée : 18 échecs
par dépassement de 5 s sinon), le seul échec étant un numéro de migration sauté, corrigé puis retesté ; build complet ;
parcours à l'écran : installation, commande, tournée, livraison, ouverture de caisse, retour avec un manque, commission.
Non joués à l'écran : vente en route, approbation pour retard, versement d'une commission.

**À la fusion** : `main` avait pris 77 (matériaux), 78 (location), 79 (auberge) et 80 (lavage auto) ; la migration du grossiste est devenue la 81.

**Laissé de côté** : appareil relié, PIN du livreur, tarif de gros et cartons, chargement depuis la réserve.

## 2026-12-23 — Vente au poids et au volume en boutique et supermarché

La quantité se saisit directement dans le panier (comme en quincaillerie et boucherie) : 2,5 kg de riz, 1,5 litre d'huile.
En boutique et supermarché, un article dont l'unité est « unité » et une ligne « carton » n'acceptent qu'un nombre entier.
Trouvé à l'écran : `useBarcodeScanner` bloque les caractères tapés à moins de 50 ms d'intervalle (pris pour une douchette),
et « 2,5 » tapé vite devenait 25. La virgule et le point ne sont plus bloqués. Limites : un chiffre tapé à moins de 50 ms
peut encore être avalé ; la caisse simplifiée garde les boutons − / +.
Vérifié à l'écran en boutique (2,5 kg à 800 F = 2 000 F, stock 100 → 97,5). Non vérifié à l'écran : supermarché, refus
d'une fraction sur un article à l'unité.
## 2026-12-22 — Élevage de volailles

Branche `feat/elevage-volailles` (copie de travail séparée, partie de `feat/gaz-audits` : d'autres sessions codaient en même temps
dans le dossier principal). Demande : « Bandes, mortalité, aliment, ponte, coût de revient ». Détail dans `CLAUDE.md`
(« Élevage de volailles »), tests `Poultry.test.ts` (8, bilan équilibré à chaque étape).

- Choix : les intrants passent par le stock et les achats existants, donc aucun nouveau flux d'argent ; le coût en cours est un actif.
- Choix (à confirmer par un éleveur) : l'élevage d'avant la ponte n'est pas amorti sur les œufs, il part avec les poules à la réforme.
- Migration 82 (77 à 81 pris par matériaux, location, auberge, lavage auto et grossiste, fusionnés avant) ; les branches encore ouvertes devront renuméroter après 81.
- Tests complets : 12 échecs sous charge (délais de 5 s dépassés, plus le numéro de migration 80 corrigé en 77) ; les fichiers
  concernés rejoués seuls passent (40/40).
- Non fait : essai dans le navigateur (démarrage du serveur d'essai refusé).

## 2026-12-23 — Élevage de volailles : trois défauts et résultat par bande

Suite à la comparaison avec le processus d'un élevage (non validée par un éleveur).

- Dépense rattachée puis corrigée ou supprimée : le montant est maintenant relu dans Dépenses.
- Œufs : date limite sur les lots (21 jours proposés, choix à confirmer) ; stock en œufs et plateau = conditionnement de la
  quincaillerie, au lieu de plateaux fractionnés.
- Résultat par bande (ventes, marge, invendu, résultat à ce jour). Tests `PoultryResults.test.ts`.
- Essai navigateur (FR, base vierge) : installation, bande, aliment, ponte, plateau, vente de 4 plateaux, chiffres conformes,
  date limite du lot. Non essayés à l'écran : dépense rattachée, date dépassée à la caisse, clôture, soins, anglais, téléphone.
- Restent : pesées et indice de consommation, calendrier de vaccination, alertes, calibres, export d'une bande.

## 2026-12-23 — Gaz : contrôle de l'argent (5 manques du cahier des charges)

Règles choisies par le propriétaire du projet : retraits pour tous les métiers ; restriction du Gérant par un bouton ; journée
verrouillée à la validation du contrôle du jour ; clôture avec billets (facultatif) et totaux mobiles (obligatoires).
Fait : retraits du propriétaire, bouton « Restreindre le Gérant », verrou de journée et réouverture, alertes sur dépense
supprimée ou modifiée, clôture de caisse détaillée (migration 83 ; les 80 à 82 sont prises par le lavage auto, le grossiste et l'élevage).
Vérifié : `pnpm exec turbo run build test` (1055 tests du cœur) ; dans le navigateur (activité gaz) : ouverture et clôture de
caisse, retrait et bilan, validation, dépense refusée, restriction du Gérant, réouverture en anglais à la largeur téléphone.
Pas fait : compte 104 non validé par un comptable ; retraits absents du dossier comptable Excel ; la clôture depuis Mobile
Money demande les totaux mais n'affiche pas leur récapitulatif ; une dépense saisie sur un appareil relié est acceptée par le
Maître même si sa journée est validée (`applyExpenseCreated` ne contrôle pas le verrou).

## 2026-12-23 — Lavage auto : contrôles d'argent

Après comparaison du déroulé d'une station avec le code : un lavage terminé s'annulait sans motif, une prestation se
remplaçait sans trace, un paiement d'avance sortait le véhicule de la file, et le patron n'avait pas de vue de la journée.
Corrigé (migration 84, détail dans `CLAUDE.md`).

- Vérifié : build, suite `core` (1088 après fusion de `main`), essai navigateur en administrateur sur base vide (annulation motivée, paiement
  d'avance, bilan du jour). Non essayé à l'écran : vue d'un vendeur sans `approve_actions`, téléphone, anglais.
- Non fait : reçu de dépôt et dégâts à l'arrivée, message « véhicule prêt », plusieurs laveurs, tarifs par gabarit.

## 2026-12-23 — Couture : reçu, mesures à la commande, essayage, commandes non retirées

Branche `feat/couture-suivi`, au-dessus de `feat/couture`, migration 86. Détail dans `CLAUDE.md` (« Couture / tailleur »).

- Choix (à revoir avec un tailleur) : essayage par commande et non par vêtement ; « non retirée » à 7 jours fixes.
- Essai navigateur (FR) : commande avec nouveau client et mesures, essayage du jour, acompte, reçu PDF (contenu relu),
  commande prête et filtre « À retirer » ; anglais sur la liste ; largeur téléphone sur la saisie des mesures. Non essayés à
  l'écran : « Non retirée » (7 jours, couvert par les tests), envoi WhatsApp, impression sur une vraie imprimante.
- Constaté : un passage de la suite complète, lancée avec les autres paquets, a fait échouer 9 tests de synchro
  (`RefundReplication`, `SettlementReplication`) ; les mêmes passent seuls et la suite du cœur relancée passe en entier.

## 2026-12-23 — Gaz : trois corrections anti-fraude (dépenses, carburant, stock bas)

Fait : au dépôt de gaz une dépense s'annule au lieu d'être supprimée (contre-passation négative datée du jour, migration
87), y compris quand on annule une commission de livreur, une avance ou une fiche de paie ; alerte « dépense annulée » ;
catégorie « Carburant » (l'indicateur carburant ne reconnaît que le nom) ; alerte de stock bas des bouteilles au
propriétaire, une fois par passage sous le seuil (elle n'existait pas : seulement un envoi WhatsApp manuel depuis Stock).
Choix à connaître : les espèces annulées reviennent au tiroir de qui avait saisi la dépense, pas de qui annule.
Pas fait : salon, lavage et grossiste gardent la suppression (hors dépôt de gaz) ; une dépense venue d'un appareil relié
et annulée sur le Maître n'est pas renvoyée à cet appareil.

### 2026-12-14 — Premier essai réel Maître + téléphone : deux causes d'échec (0.1.8)

**Coupure juste après la connexion.** L'effet « redémarrer le Maître au lancement » (`NetworkProvider`) se déclenchait aussi
après un démarrage À LA MAIN (qui enregistre « tournait ») : `start()` était rappelé, un second écouteur de
`network:master-event` s'ajoutait, relisait le hello comme une trame chiffrée et coupait la connexion, juste après
l'instantané. Corrigé des deux côtés (décision prise une fois au lancement ; `start()` sans effet si déjà en écoute).
Reproduit avec un client de test parlant le protocole 2 contre le Maître installé (défi → helloAck → instantané →
coupure à 70 ms).

**Pare-feu Windows.** Aucune règle pour l'exécutable du MSI (les règles existantes visaient l'ancienne installation par
utilisateur) : la découverte mDNS passait, pas le port 51823. Les installateurs ajoutent la règle (sous-réseau local
seulement) : `src-tauri/windows/firewall.wxs` et `firewall-hooks.nsh` (NSIS demande une élévation).

Aussi : le message « Maître introuvable » d'une recherche restait affiché après un nouvel essai ; la saisie manuelle
donnait 51820 en exemple au lieu de 51823. Non corrigé : « Rechercher le Maître » sur Android n'a pas été vérifié.

## 2026-12-23 — Grossiste, lot 1 : inventaire en tournée, dettes encaissées en route, échéances

Trois manques qui faussaient des chiffres : le comptage d'inventaire signalait comme manquante la marchandise partie en
camion ; une ancienne dette encaissée par le livreur, saisie dans Créances, entrait aussitôt dans un tiroir ; le délai du
client ne servait qu'à l'écran grossiste (Créances et relances ignoraient ce retard). Corrigés : ligne « à bord » au
comptage, « Encaisser une dette » dans une tournée (migration 88), `dueDate` posée sur les créances. Les créances créées
avant n'ont pas d'échéance et n'ont pas été reprises.

## 2026-12-23 — Matériaux : quantité saisie au panier, duplicata du bon, libellés du journal

Trois manques trouvés en confrontant le module au métier. La quantité se tape au panier (150 sacs, 7,5 t) comme en quincaillerie et boucherie. Un passage enregistré se réimprime (ticket ou PDF) depuis « Passages » : mention « DUPLICATA », quantités du passage, reste à enlever au jour de la réimpression. Les actions d’enlèvement et d’annulation ont un libellé dans le journal.

Vérifié : build ; 125 fichiers de tests du cœur (lancés seuls, avec un délai allongé : le passage groupé échoue quand la machine est chargée) ; dans le navigateur en français : saisie 150,5, vente à enlever, enlèvement de 50,5, PDF duplicata, journal. Non essayé : anglais, largeur téléphone, impression sur imprimante.

Constaté, non traité : de nombreuses actions d’autres métiers n’ont pas non plus de libellé dans le journal (`ACTION_LABELS`, JournalsPage).

### 2026-12-23 — Auberge : stock des notes ouvertes et registre

**Constaté à la relecture** : un article porté sur une note restait vendable ailleurs (départ bloqué) ; l'inventaire le comptait
manquant ; le registre affichait le montant sans la remise et ne cherchait que dans les 200 derniers séjours.

**Fait** : crochet de vente `auberge` qui refuse d'emporter ce qui est sur une note ; mention à l'inventaire ; registre sur le
montant de la vente, recherche sur tous les séjours. Branche `fix/auberge-stock-registre`.

**Vérifié** : build ; tests core 1060/1060 (délais allongés : en parallèle du reste, la machine dépasse les 5 s) ; à l'écran sur
une base neuve : vente de 3 refusée avec 8 sur 10 sur la note, mention à l'inventaire, 16 500 F au registre après 1 500 F de remise.

**Laissé de côté** : transferts et pertes d'un article porté sur une note ; vente depuis un appareil relié.

## 2026-12-24 — Journal des actions : la colonne « Détails » est lisible

Elle affichait les métadonnées brutes (`variantId: 1, approvedBy: null`). `formatAuditDetails` (core) donne une ligne par
information : libellés FR/EN, noms à la place des identifiants, codes traduits, montants formatés, avant/après et droits
ajoutés ou retirés ; les valeurs vides sont omises. Affichage seulement : rien n’est réécrit dans `audit_log`, et la recherche
porte toujours sur le texte stocké. Un test relève dans les types toutes les clés écrites par `logAction` et exige leur libellé.

Vérifié : build, tests, et le journal dans le navigateur (six actions, FR et EN). Les autres formes de détails ne sont couvertes
que par les tests. Restent « n° X » : employés du salon, tailleurs, commerciaux et lignes de documents.

## 2026-12-25 — Douze thèmes au choix dans l’apparence

Onze palettes en plus du défaut, chacune en clair et en nuit, choisies par une grille d’aperçus. Pas de migration : un thème
remplit les réglages d’apparence existants. Sur les fonds teintés clairs, le jaune d’alerte est assombri (#854d0e).

Vérifié : build web, contrastes calculés par script (texte, texte discret, couleur, statuts), tests des libellés du journal,
et dans le navigateur sur une base neuve (grille, enregistrement, nuit, rechargement, Plein soleil, retour à Ticket).
Non essayé : anglais à l’écran, largeur téléphone, application installée.

## 2026-12-25 — Navigation sur téléphone et tablette

Audit : la ligne d’onglets prenait jusqu’à 83 % de la hauteur d’un téléphone couché (gaz), le défilement passait d’un écran
à l’autre, Retour ne remontait rien, le menu du téléphone ignorait le clavier. Corrigé : bouton menu sous 1024 px (plusieurs
colonnes sur tablette, lignes de 44 px), barre du compte repliée au téléphone, historique des écrans, retour en haut,
initiales du commerce découpées sur les espaces.

Vérifié : build web ; dans le navigateur à 375, 768, 812 × 375 et 1280 px : menu, Échap, appui à côté, Retour et Suivant,
défilement. Non essayé : le bouton Retour sur un appareil Android (ni compilation Kotlin), l’application installée.
Retour change d’écran même si une fenêtre est ouverte dessus : elle se ferme avec l’écran.

## 2026-12-26 — Gaz : comptes mobiles, clôture Wave juste, journée verrouillée, vides entre boutiques

**Constaté** (audit contre le cahier) : une vente de 6 500 avec 10 000 de consigne payée par Wave attendait 6 500 à la
clôture (fausse alerte) ; les dettes, consignes et remboursements mobiles n'étaient dans aucun total et sans opérateur ;
Wave / OM / MoMo n'avaient pas de solde ; une journée validée laissait passer ventes et remboursements ; pas de transfert
de vides entre boutiques.

**Fait** : soldes calculés depuis les paiements (migration 98, voir `CLAUDE.md`), compte demandé à chaque paiement mobile,
solde constaté, retrait / dépôt avec la caisse, tableau de bord ; total attendu = argent reçu ; vente et remboursement
refusés après la validation du jour ; transfert de vides. Un test d'audit existant vendait après validation : il rouvre
maintenant la journée.

**Décisions** : on ne stocke que le compte de chaque paiement, jamais un solde ; un solde négatif n'est pas bloqué (tant que
le solde du téléphone n'a pas été saisi, il part de zéro) ; le PIN livreur reste à 6 à 8 chiffres (le cahier dit 4 : choix
de sécurité conservé).

**Laissé de côté** : transfert de vides sans état « en transit » ni réception par PIN ; les anciens paiements mobiles hors
vente apparaissent « sans compte » ; un devis payé par mobile reste refusé au dépôt de gaz (pas de saisie sur cet écran) ;
une écriture ancienne modifiée après un solde constaté ne le change pas.

## 2026-12-27 — Gaz : prise en main inspirée de GazPro (lot 1)

- Demande : adapter l'activité gaz à GazPro, l'application de l'utilisateur, « tout, lot par lot ».
- Vente gaz en tuiles de marques + panier + monnaie à rendre ; accueil à quatre tuiles ; menu « Au quotidien » ; couleur de marque (migration 99) ; réception mise directement au rayon.
- Essayé au navigateur (bureau et 375 px) : vente à deux modèles avec consigne, monnaie, réception, couleur, tuile « Fermer la journée » (mène à Ventes, où est « Fermer la caisse »). Non essayés à l'écran : troc, prêt, crédit et mobile money depuis le nouveau panier.
- Cinq tests de `GasAudit.test.ts` échouent le dimanche 2026-12-27, avec ou sans ce lot : ils dépendent de la date du jour (à corriger).
- Reste : lots 2 (clients), 3 (livraisons), 4 (pilotage).

## 2026-12-27 — Gaz : clients (lot 2 inspiré de GazPro)

Prix convenus par client, prix de gros par modèle, relances avec date promise, consignes de plus de 60 jours.
Migration 100 (dernier numéro réservé au gaz : les lots 3 et 4 devront prendre des numéros au-delà de ceux des autres
branches). Limites : voir CLAUDE.md, section Gaz.

## 2026-12-27 — Gaz : livraisons (lot 3 inspiré de GazPro)

Acompte à la commande, commandes regroupées par quartier, feuille de route imprimable. Migration 140 (au-delà des numéros
des autres branches ; `integrity.test.ts` déclare 101 à 139 réservés, à retirer après fusion). Limites : voir CLAUDE.md.

## 2026-12-27 — Gaz : pilotage (lot 4 inspiré de GazPro)

Vendeurs (objectifs, commissions), dettes saisies à la main, résultats, recherche, bon des vides, prix officiel.
Migration 141. Fin des quatre lots de l'adaptation GazPro. Limites : voir CLAUDE.md.

Correction : le contrôle hebdomadaire du gaz ignorait les livraisons du dernier jour de la semaine (horodatage ISO comparé à
des bornes au format SQL), et le contrôle du jour ne relevait jamais les tournées clôturées le jour même, ce qui faisait échouer 5 tests d'audit le dimanche.
## 2026-12-26 — Pressing : points de fidélité, TVA et prix saisis à la main

Audit métier. Trois défauts confirmés par test : les points d’un ticket étaient écrits comme ceux de la vente de même
numéro (rembourser la vente n°1 retirait 510 points au lieu de 10) ; annuler un ticket ne reprenait pas ses points ;
Rapports → TVA ignorait la TVA des tickets (0 au lieu de 7 627 pour 50 000 à 18 %), le bilan la comptait. Corrigé :
raisons `service_order` / `service_order_cancel` ; migration 89 pour les lignes déjà écrites (ticket reconnu par le journal
« ticket créé » de la même seconde, à défaut par le client), points repris à tort rendus, tickets déjà annulés repris ;
`getTaxCollected` avec les tickets, compte de résultat ajusté pour ne pas retirer deux fois. Synchro : rien à changer aux
événements (les points d’un ticket sont calculés par chaque appareil, le Maître fait foi par l’instantané des clients) ;
la migration passe sur chaque appareil.

Lecture du code : un prix saisi à la main était libre. Une ligne au nom d’un tarif actif est maintenant tenue à ce tarif, et
baisser un prix après la saisie demande l’approbation « remise ». Les autres saisies libres restent libres.

FNE : les tickets restent non certifiés (voir CLAUDE.md), signalé dans Paramètres → FNE. À décider avec le commerçant :
certifier au dépôt, au retrait ou au paiement complet.

Vérifié : `ServiceOrdersMoney.test.ts` (10 tests, chacun des correctifs retiré fait échouer), suite complète. Non vérifié :
écrans dans le navigateur, migration sur une vraie base de commerçant, deux appareils physiques. Constaté et non corrigé :
le rattrapage de `lifetime_loyalty_points` (`MIGRATION_SQL`, rejoué à chaque démarrage) redonne le cumul d’un client dont
tous les achats ont été remboursés.
## 2026-12-26 — Restaurant : périmés, annulations en cuisine, menus

Audit métier, deux défauts confirmés par test : la sortie des ingrédients d'un plat prenait le lot **périmé** en premier, sans
rien dire ; un caissier annulait une commande partie en cuisine sans motif ni responsable, et aucun ingrédient ne sortait.

Corrigé : lots frais d'abord, périmé seulement à défaut et signalé (ticket cuisine, journal, alerte), service jamais bloqué ;
motif obligatoire, `approve_actions` (ou code d'un responsable) après l'envoi, ingrédients sortis en perte `restaurant_cancel`.
Mêmes contrôles pour diminuer ou retirer une ligne envoyée. Ajouté : plat indisponible, serveur de la table, menus à
composition fixe, accompagnements proposés (offerts ou payants). Migrations 92 à 94.

Décisions : par défaut seuls Admin et Propriétaire ont `approve_actions`, le gérant doit recevoir ce droit pour approuver ;
tout ce qui est envoyé est considéré préparé (une erreur de saisie envoyée sort aussi en perte, à rattraper à
l'inventaire) ; l'accompagnement est un article ordinaire à son propre prix, pas un prix particulier au plat.

Vérifié : `RestaurantCorrections.test.ts` ; dans le navigateur sur l'application construite et une base neuve : import,
fiche avec accompagnement, plat indisponible, envoi en cuisine, caissier avec code faux puis bon (correction et annulation),
largeur 375 px, journal des actions, fiches en anglais. Non essayé : un menu et un ingrédient périmé à l'écran (couverts par
les tests), impression réelle, application installée.
## 2026-12-26 — Boulangerie : périmés, annulation de fournée, commandes spéciales, revendeurs

Constats d'audit vérifiés dans le code, puis corrigés (migrations 95 à 97).

- Une fournée sortait les ingrédients **périmés en premier**, sans le dire. Frais d'abord ; le périmé demande désormais un
  responsable, même sans seuil d'approbation réglé. Les autres appelants de `consumeStockFefo` ne changent pas.
- Une fournée faite ne s'annulait pas : annulation avec motif sur le modèle de la découpe, et « Corriger » (annuler puis
  replanifier). Refusée dès que le produit a été vendu, jeté ou déplacé.
- Commandes spéciales : ingrédients sortis à la remise (la marge n'est plus de 100 % quand ils sont saisis), acompte
  complémentaire, baisse de prix sous approbation (la hausse reste libre), motif d'annulation obligatoire. Le bilan lit les
  acomptes dans les paiements : un acompte ajouté après une date ne la modifie plus.
- Revendeurs : choix le plus simple — vente à crédit au prix revendeur (commission ou prix convenu), invendus repris =
  remboursement avec remise en stock, encaissement = règlements de créance. Pas de consignation (le pain est vendu à la
  livraison), pas de table de livraisons : ce sont les ventes du client.

Vérifié : `BakeryCorrections.test.ts` ; dans le navigateur (ordinateur et 375 px) : blocage puis accord sur le périmé,
annulation d'une fournée, commande avec ingrédient et acompte ajouté, livraison et invendus repris d'un revendeur.
Non essayé à l'écran : saisie du code d'un responsable par un employé, remise d'une commande, encaissement d'un revendeur,
anglais, appareil relié (couverts en partie par les tests seulement).
Pas fait : invendus repris non revendables mis en perte automatiquement (passer par Fin de journée) ; ingrédients d'un
gâteau annulé après fabrication ; bon de livraison propre aux revendeurs.
## 2026-12-26 — Pharmacie : cinq corrections après l'audit métier

Constats vérifiés dans le code, tous confirmés (dérogation PIN sur les périmés ; remise en stock cochée ; aucune validité
ni suivi des quantités ; péremption exigée seulement si la fiche était « suivie », et jamais par le service à l'entrée
manuelle ; pas de registre). Migration 101. Détail des règles dans CLAUDE.md, section Pharmacie.

Décisions prises (à confirmer par l'utilisateur) : en pharmacie **aucun** produit périmé ne se vend (parapharmacie
comprise) ; tout produit est un médicament sauf case « pas un médicament » ; une ordonnance trop ancienne ou dépassée est
refusée sans dérogation.

À confirmer par un pharmacien, rien n'étant inventé : durée de validité d'une ordonnance (vide par défaut), règles de
renouvellement, liste des stupéfiants (cochée produit par produit), mentions et forme légales du registre (pièce d'identité
de l'acquéreur, numéro d'ordre, adresse… non saisies), durée de conservation.

Limites : entrées sans date déjà en stock toujours vendables ; l'import CSV ne pose pas le stock d'un médicament (message
par ligne) ; surplus d'inventaire sans date ; le Maître ne recontrôle pas les ventes d'un appareil relié ; la même
ordonnance écrite avec un autre nom de prescripteur passe pour une autre.
## 2026-12-26 — Supermarché et boucherie : balance sur caisse reliée, offres par quantité, abattage

Trois manques d'un audit métier, vérifiés dans le code avant correction.

- **Caisse reliée et balance** : `supermarket_plu` et `supermarket_shelf_rules` manquaient à l'instantané. Ajoutés, et
  **réécrits en bloc** (`REWRITTEN_TABLES`) : deux codes PLU échangés sur le Maître heurtaient l'unicité avec une mise à jour
  ligne à ligne. Preuve : `sync/SupermarketReplication.test.ts` (les 3 tests échouent sans la correction).
- **« 3 pour 2 » / N pour un prix** (migration 104) : il n'existait que le prix de gros. La remise est contrôlée par le
  service (et revalidée par le Maître), les termes gardés sur la ligne vendue. Choix pour le remboursement : on rend ce qui
  a été payé moins le prix, à l'offre, de ce qui est gardé, et non un prorata (un « 3 pour 2 » puis un retour aurait laissé
  deux articles à 1,33 pièce). Tests : `modules/supermarche/Offers.test.ts`.
- **Abattage** (migration 105) : la découpe exigeait la même unité et comptait l'écart de poids en perte. Le mode abattage
  réutilise la découpe (historique, annulation). Attention : il sort la quantité d'ANIMAUX, pas le poids obtenu — la
  première version faisait l'inverse, le test de coût l'a vu. Aucune règle sanitaire. Tests : `boucherie/Slaughter.test.ts`.

Non fait : les promotions (démarques comprises) ne sont toujours **pas** dans l'instantané — une caisse reliée vend au prix
plein pendant une démarque. Pas d'offre multi-articles.

## 2026-12-26 — Promotions et démarques sur caisse reliée

`promotions`, `promotion_products` et `supermarket_markdowns` manquaient à l'instantané : une caisse reliée vendait au plein
tarif. Ajoutées (la troisième sert aux étiquettes de rayon : prix barré). Les deux dernières sont réécrites en bloc et
**vidées avant** d'aligner les autres tables : avec les clés étrangères actives, supprimer une promotion sur le Maître
échouait chez le relié tant que ses produits y étaient.

Vérifié : `sync/PromotionReplication.test.ts` (vente d'un caissier avec promotion produit et facture acceptée par le Maître,
puis suspension et suppression) ; ses deux tests échouent sans la correction, le second aussi sans la suppression préalable.
Non essayé : deux appareils physiques.

Limite, non changée : le Maître revalide avec les promotions du jour de réception. Une vente hors ligne synchronisée après
la fin (ou la suspension) de la promotion est refusée dès que la remise dépasse le seuil d'approbation (0 par défaut).
## 2026-12-26 — Grossiste : cartons et gros, manquant des livreurs, bon de livraison

Trois manques d'un audit métier. Le grossiste rejoint `sellsPacks` (cartons et prix de gros de la quincaillerie) ; les
commandes, tournées et ventes en route les proposent (`priceGrossisteLines`). Une remise incomplète devient une dette du
livreur (migration 107, manques passés repris), sortie de la trésorerie et portée à l'actif. Bon de livraison imprimable
ou en PDF sur les commandes en attente. `packages/printer` a désormais des tests. `integrity.test.ts` accepte le trou
89-106, réservé à des branches parallèles : à resserrer après fusion.

Vérifié : tests à deux cas par correction, qui échouent quand on retire le carton/gros ou l'écriture de la dette ; dans le
navigateur sur une base neuve : commande au carton, PDF du bon, tournée, livraison, retour avec manque, remboursement,
375 px, anglais, carte carton à la caisse. Non essayé : imprimante réelle, application installée, la migration sur une base
qui avait déjà des remises incomplètes.
## 2026-12-26 — Garage : contrôles d'argent, pièces retenues, mécanicien, garantie et entretien

Suite de l'audit métier (branche `claude/garage-corrections-73ffaf`). Migrations 110 à 112 (89 à 109 réservées à d'autres
branches, déclarées dans `integrity.test.ts` : à nettoyer à la fusion).

- Main-d'œuvre et lignes : après le début des travaux, retrait ou baisse = `approve_actions` + motif + audit (modèle lavage).
  Motif obligatoire à toute annulation.
- Pièces : retenues dès le devis accepté (choix : un devis seul ne bloque rien) ; à l'annulation, les pièces posées sortent en
  perte. La saisie propose la quantité entière quand les travaux ont commencé, 0 sinon.
- Mécanicien et commissions : réutilisation des tables et de l'écran du salon, main-d'œuvre seulement.
- Garantie et rappel d'entretien : champs à la facturation et sur la fiche véhicule ; message WhatsApp préparé.
- Les ordres déjà « en cours » ou « terminés » sont considérés commencés (migration 110).

Essayé dans le navigateur (dont largeur téléphone) : devis, refus sans motif, facture avec garantie et rappel, annulation
avec pièces posées, rappels, commissions. Non essayé : impression thermique, envoi WhatsApp réel, appareil relié.
## 2026-12-26 — Téléphonie : devis, annulation, rachats d’occasion, garantie et techniciens

Constats de l’audit, vérifiés dans le code : un vendeur baissait un devis sans accord ; l’annulation ne demandait aucun motif ;
les pièces ne sortant qu’à la remise, une annulation laissait en stock des pièces déjà montées ; ni rachat d’occasion, ni
relance, ni garantie sur réparation, ni technicien. Tout est ajouté (migrations 113 à 115, détail dans CLAUDE.md).

Choix à revoir si besoin : toute baisse d’un devis donné demande l’accord « remise », sans seuil ; la commission porte sur le
prix moins les pièces (au salon : sur le montant payé) ; l’identité exigée au rachat (nom, numéro de pièce) est un choix
produit, aucune règle légale n’a été recherchée ni affirmée.

Vérifié : build et 134 fichiers de tests ; chaque correction désactivée une à une fait échouer `Corrections.test.ts`. Dans le
navigateur, compte Admin : suivi IMEI, rachat en reprise, technicien, réparation (devis baissé, prêt, remise avec garantie),
caisse avec « Reprise à déduire » ; nouvelles pages à 375 px sans débordement. Non essayé à l’écran : la demande d’accord d’un
vendeur (couverte par les tests), la vente avec reprise jusqu’au bout, l’annulation avec pièces, le versement d’une
commission, le message WhatsApp, l’anglais.
## 2026-12-26 — Location de matériel : modification, avance, frais, contrat, réparation

Quatre manques vérifiés dans le code, corrigés (branche `claude/location-corrections-75a18d`, migrations 116 et 117 ; 118 non
utilisée ; 89 à 115 déclarées réservées dans `integrity.test.ts`).
- Réservation modifiable (`updateBooking`) et avance ajoutable ensuite (`addBookingAdvance`). Le trop-perçu est rendu si le total baisse.
  Le passif des avances au bilan vient désormais des paiements datés : lire la fiche aurait changé les bilans passés.
- Frais de livraison et d'installation, vendus au départ.
- Contrat A4 et bon de sortie ; pièce d'identité facultative, imprimée sur le contrat seulement, absente du ticket et de l'audit.
- « À réparer » au retour : reste au stock, indisponible (toutes dates) jusqu'à « réparé » ou « irréparable ». Choix prudent : une
  date de retour d'atelier n'est pas connue.
- `packages/printer` a des tests (même ajout de vitest que la branche grossiste).
- Essayé dans le navigateur (base neuve, FR et EN, 375 px). Pas essayé : impression sur une vraie imprimante, lecture visuelle
  des PDF (seulement leur génération et le contenu des lignes).
## 2026-12-26 — Mobile Money : identité au retrait, crédit et forfaits, alertes

Trois manques de l'audit métier. **Identité** : nom et pièce d'identité sur dépôt et retrait, facultatifs ; un réglage de la
page (droit `supervise_mobile_money`) les rend obligatoires au **retrait** seulement. La pièce n'est ni à l'audit, ni dans le
dossier comptable ; à l'écran, elle n'est montrée qu'au superviseur. Aucun seuil légal (rien n'a été vérifié).
**Crédit et forfaits** : compte « crédit » tenu en valeur faciale (`kind = airtime`), acheté au prix payé, vendu en espèces ;
coût au coût moyen pondéré figé sur la vente (`value_delta`). Seule la **marge** entre dans le résultat (autres revenus) : le
prix des ventes n'est pas compté en chiffre d'affaires ni dans les marges de Rapports. Comptes 3112 / 7073 **non validés par
un comptable**. Un achat de crédit déjà vendu ou contrôlé ne s'annule plus. **Alertes** : solde bas (seuil par compte, qui
n'était qu'un badge) et caisse basse (nouveau seuil), une par passage, dans la file du propriétaire. Migration 119.

Vérifié : tests du module, essai dans le navigateur (base neuve ; bureau, 375 px, anglais). Non essayé : envoi réel d'une
alerte, application installée. Limites : vente de crédit en espèces seulement, pas de catalogue de forfaits ni de ticket,
caisse basse détectée toutes les 60 s application ouverte ; hors activité « Point Mobile Money », seules les caisses de
personnes ayant saisi une opération depuis l'ouverture sont surveillées.
## 2026-12-26 — Boutique : dépôt-vente fournisseur

Manque confirmé dans le code (aucune trace de dépôt-vente). Ajouté comme module de l'activité boutique
(`packages/core/src/modules/consignment`, onglet « Dépôt-vente », migrations 122-124 ; 89-121 réservés à d'autres
branches dans `integrity.test.ts`).

Décisions : la marchandise confiée est un lot ordinaire `DV-<ligne>` au prix convenu, et le dû se recalcule depuis le
reste réel de ces lots (aucun crochet de vente, de remboursement ou de perte à tenir à jour). Une marchandise perdue ou
manquante est due : le commerçant en répond. Le stock confié n'est pas à l'actif (nouveau point d'extension neutre
`registerNotOwnedBatches`), le solde est une dette au bilan ; les achats ne passent au journal qu'à la sortie de la
marchandise.

Preuves : `Consignment.test.ts` (réception, vente après transfert, remboursement avec et sans remise en stock,
règlement et tiroir, annulation, retour des invendus, perte, trop-payé, journaux, refus hors boutique / appareil relié),
écart de capitaux propres nul à chaque étape.

Pas fait : bon de dépôt imprimé, commission en pourcentage, réplication vers un appareil relié, choix du lot à la vente.

## 2026-12-26 — Volailles : calibres d'œufs, calendrier de soins, pesées et indice de consommation

Trois manques de l'audit, vérifiés dans le code : un seul produit œuf par bande, aucun calendrier, aucune pesée.

- **Calibres** : un produit par calibre ; un ramassage écrit une saisie par calibre (lots `VL-<saisie>` inchangés, le
  résultat par bande n'a pas changé), annulées ensemble. Coût réparti par la valeur de vente ; au nombre d'œufs si un
  calibre n'a pas de prix à l'unité (vendu au plateau seulement), sinon il ne porterait aucun coût.
- **Calendrier** : saisi par l'éleveur, aucun protocole vétérinaire dans l'application. Badge à l'écran et alerte la veille.
- **Pesées et indice** : définitions écrites sous les chiffres à l'écran. Pas de poids de poussin supposé, pas d'indice tant
  qu'un aliment n'a pas son poids. La migration 127 reprend le poids des aliments déjà comptés en kg.
- Migrations 125 à 127 (89 à 124 réservées à d'autres branches, déclarées dans `integrity.test.ts`).

Vérifié : `PoultryTracking.test.ts` (12 tests), build, et dans le navigateur (bande, deux calibres, aliment en sac,
ramassage, pesée, vaccin en retard, poids complété après coup), bureau et 375 px, FR et EN (liste). Non essayé : envoi réel
d'une alerte, reprise de la migration 127 sur une vraie base, application installée.
## 2026-12-26 — Boissons / buvette : casier panaché, prix frais, tables et ardoises

Trois manques d'un audit métier, confirmés dans le code avant correction.
- **Casier panaché** : un casier ne pouvait porter qu'une boisson (la consigne de casier était comptée par variante). Nouveau
  groupe `mixed` dans la vente ; `PriceRule` reçoit désormais le conditionnement de la ligne (`PriceLine.pack`), pour
  n'accorder le prix casier qu'à des casiers entiers.
- **Prix frais / ambiant** : migration 128. La trace « Frais » a une contenance de 1 : le remboursement ne compte un casier
  que si la contenance dépasse 1.
- **Tables et ardoises** : migration 129. Encaissement par `createSale`, annulations avec motif et responsable.
- Ticket : une part de conditionnement non entière s'imprime en unités (`saleReceipt.ts`).
- `integrity.test.ts` : 89 à 127 déclarés comme réservés (branches parallèles ; 130 non utilisé) ; à la fusion, ne garder que les vrais
  trous et trier `MIGRATIONS` par id.
- Preuves : `BoissonsBuvette.test.ts` (parcours sur base SQLite) ; écrans essayés dans le navigateur, bureau et 375 px.
- Non fait : partage d'addition, transfert de table, panaché / frais sur l'écran Ventes normal, essai sur un appareil
  physique.
## 2026-12-26 — Habillement : avoirs et délai d'échange

Deux manques confirmés dans le code : au retour on ne pouvait rendre que de l'argent, et un retour n'avait aucune limite de
temps. **Avoirs** (migration 131) : rendus au remboursement ou à l'échange, dépensés à la caisse, dette au bilan et non
chiffre d'affaires, compte 4198 (à faire valider par un comptable). La part payée par avoir ne redevient jamais de l'argent.
**Délai** (migration 132, désactivé par défaut) : au-delà, accord d'un responsable ; il vaut aussi pour le remboursement
simple, sinon il suffisait de l'éviter par Historique des ventes. Points d'extension neutres ajoutés : `registerRefundDeadline`,
données d'écran pour `registerRefundPayer`, `onCovered` sur le panneau de vente. Les remboursements d'un commerce
d'habillement se font désormais sur le Maître. Migrations 89 à 130 réservées à d'autres branches (`integrity.test.ts`).

Vérifié : tests (`HabillementVouchers.test.ts`), build, et dans le navigateur sur une base neuve à 375 px et en bureau (vente,
remboursement en avoir avec message de délai, bon, paiement par avoir, échange), FR et un passage en anglais. Non essayé :
impression sur imprimante, accord par PIN d'un second compte à l'écran, application installée.
## 2026-12-26 — Salon et lavage : produits consommés par prestation, rappel de rendez-vous

Deux manques relevés par l'audit métier, vérifiés dans le code : une prestation n'avait aucun lien avec le stock (la
marge d'une coloration ignorait la teinture) et rien ne permettait de rappeler un rendez-vous.

- **Produits consommés** (migration 134, `SalonConsumables.ts`) : fiche par prestation, sortie à chaque vente, coût dans
  les marges, non bloquant, pas de retour au remboursement. Même principe que les fiches du restaurant. Le lavage en
  profite (mêmes prestations) ; sans fiche, rien ne change. Pour une vente d'appareil relié (permise, contrairement aux
  plats), nouveau point d'extension neutre `registerRelayedSaleHook` : le Maître sort les produits en l'appliquant.
- **Rappel** (migration 135) : liste « à préparer » et bouton sur la carte ; WhatsApp prérempli, jamais envoyé seul ; noté
  seulement si le numéro est utilisable.
- Les migrations 89 à 133 sont réservées à d'autres branches (`integrity.test.ts`).
- Non fait : pas de consommation variable à l'encaissement (quantité fixe par prestation), pas d'alerte avant vente quand
  un produit manque, rappel non automatique, et les ventes d'avant la fiche gardent un coût sans produits.

## 2026-12-26 — Lavage auto : plusieurs laveurs, tarifs par gabarit, Nᵉ lavage offert

Les trois manques de l'audit métier, vérifiés dans le code : un seul `staff_id` par ticket, un seul prix par prestation,
aucune fidélité.

- **Laveurs** (migration 137) : partage égal ou parts saisies (100 % au total) ; chacun son taux sur sa part.
  `recordCommission` (salon) prend désormais une liste de laveurs ; le salon passe une part unique, sans changement.
- **Gabarits** (migration 138) : chaque tarif est une variante de la prestation, pour que caisse, contrôle des prix,
  commissions, marges et remboursements marchent sans code propre.
- **Fidélité** (migration 139) : compte recalculé, jamais stocké ; point de départ = dernier numéro de vente à
  l'activation (l'horodatage à la seconde comptait des lavages antérieurs).
- Choix à confirmer par le commerçant : le laveur garde sa commission sur un lavage offert ; c'est la prestation la plus
  chère qui est offerte.

Vérifié : `WashExtensions.test.ts` (12 tests) ; par mutation, retirer le partage, le tarif par gabarit ou la fidélité fait
échouer 4, 6 et 2 tests. Navigateur sur base neuve : tarifs, partage 60/40, lavage offert encaissé à 0, commissions,
français et anglais, largeur téléphone. Non essayé : application installée, impression sur une vraie imprimante.
Non fait : l'écran Ventes ne propose que le prix de base et n'offre pas le lavage ; pas d'écran pour suivre le compteur d'un
véhicule hors de la file.
## 2026-12-27 — Couture : livraison partielle, avance au tailleur, tissu coupé

Trois constats d'audit, vérifiés dans le code. **Livraison partielle** (migration 142) : une vente par livraison
(`couture_deliveries`), acompte imputé au prorata de la valeur livrée ; les commandes déjà vendues sont reprises par la
migration. **Avance au tailleur** (migration 145) : même versement qu'une paie, sans plafond au dû ; le solde négatif se
rembourse avec les pièces suivantes, et devient une créance au bilan. **Tissu coupé** : à l'annulation d'une commande dont
une pièce a quitté « à couper », la quantité coupée est demandée et sort en perte. (Numéros changés à la fusion : 140 et 141 appartiennent au gaz.)

Vérifié : tests couture (chaque correction retirée les fait échouer), build, types ; dans le navigateur sur une base neuve :
avance, commande, acompte, livraison d'un vêtement et de 3 m, annulation avec 3 m coupés (stock 20 → 14), tailleur
(avance 3 000, paie 4 000, reste dû 1 000) ; panneau d'annulation en largeur téléphone. Non essayé : anglais à l'écran,
impression du ticket et du reçu, application installée. Limites : les avances n'ont pas de plafond propre ; le tissu n'est
toujours pas réservé à la commande ; rembourser la vente d'une livraison ne rouvre pas la commande.
## 2026-12-27 — Auberge : réservations, passage en nuitée, départ tardif, taxe de séjour, registre

Quatre manques de l'audit métier, vérifiés dans le code avant correction (aucune réservation ; `updateStay` ne changeait pas
la formule ; ni heure de départ ni export). Migrations 143 (réglages, `tourist_tax` / `late_fee` des séjours) et 144
(`auberge_bookings`). 89 à 142 déclarés réservés dans `integrity.test.ts` : à nettoyer après la fusion.
Détail des règles : section Auberge de `CLAUDE.md`.

**Choix faits, à valider** : la nuitée remplace le passage (pas de cumul) ; supplément de départ tardif en montant fixe ;
taxe par personne et par nuit, comptée dans les ventes et reversée en dépense ; arrivée en retard = nuits restantes
seulement ; un passage est permis sur une chambre réservée le soir (mention sur la carte).

**Preuves** : `AubergeBookings.test.ts` (9 tests) ; en cassant chacune des six protections (double réservation, passage,
départ tardif, taxe, dette des avances, export), au moins un test échoue. Essai dans le navigateur (bureau, 375 px, FR et
EN) : réglages, réservation avec avance, refus d'un doublon, arrivée, passage en nuitée, encaissement, export.
Le supplément de départ tardif n'a pas été essayé à l'écran (il faut un client arrivé la veille) : couvert par les tests.

**Limites** : Maître seulement (tables hors instantané) ; pas de réservation de passage ; pas d'annulation automatique des
non-venus ; pas de reçu imprimé de réservation ; les remboursements ne diminuent pas le total de taxe du dossier comptable.
**Non vérifié** : montant et règles de la taxe de séjour, exigences du registre de police.
## 2026-12-27 — Matériaux : frais de camion et commandes avant arrivage

- **Constats vérifiés** : un enlèvement n'avait aucun montant ; `createSale` refuse une quantité supérieure au stock, donc
  aucune vente avant arrivage.
- **Frais de camion** (migration 146) : par passage, encaissés par une vente à part (article interne sans stock), passage écrit
  dans la transaction de cette vente. Un passage facturé ne s'annule qu'après remboursement de la vente.
- **Commandes avant arrivage** (migration 147, onglet « Commandes ») : avance hors chiffre d'affaires et hors stock, vente à
  la réception (« Servir »). Choix : ne pas vendre « à découvert » (stock négatif), ce qui fausserait lots, coûts et
  inventaire. Reçu imprimable ou PDF.
- `integrity.test.ts` : 89 à 145 déclarés réservés à d'autres branches.
- **Essayé** dans le navigateur (ordinateur et 375 px) : commande avec avance, entrée de stock, service, enlèvement avec frais.
  L'arrivage a été simulé par une entrée de stock manuelle, pas par la page Achats. Non essayé : impression sur imprimante,
  annulation d'une commande à l'écran, interface en anglais, appareil relié.
- **Limites** : stock non réservé, pas de service partiel, pas de correction d'une commande, pas de frais de camion à la caisse.
### 2026-12-23 — Plafonds personnels (suite de l'audit)

`auth/limitRules.ts` : modifier un plafond (création ou édition d'un compte) est refusé si c'est le sien (sauf droit
d'approbation générale) ou s'il est plus large que celui de la personne qui le donne (vide = seuil général des réglages,
ou illimité sans seuil). Qui détient le droit d'approuver le domaine n'est pas borné par son propre seuil. Une valeur
renvoyée inchangée par l'écran ne compte pas. Sans identifiant de l'auteur (`updatedBy`), le contrôle « le sien » ne
peut pas se faire (l'écran le fournit). Les tests du cœur passent avec un délai allongé : la machine était chargée.

### 2026-12-24 — Google Drive : plus de sauvegarde en clair (suite de l'audit)

`runGoogleDriveBackup` refuse tout envoi sans mot de passe de sauvegarde (avant toute demande de jeton). Le
planificateur ne tente rien et met une alerte dans la file (une seule fois) ; Paramètres affiche pourquoi et désactive
le bouton. Un commerce qui envoyait en clair voit donc ses envois suspendus jusqu'au choix d'un mot de passe. Les
sauvegardes locales et téléchargées restent chiffrées seulement si un mot de passe existe. Vérifié dans le navigateur
(bouton désactivé sans mot de passe, activé ensuite) ; aucun appel à Google.

### 2026-12-24 — Permissions de l'application de bureau (suite de l'audit)

`capabilities/default.json` : `opener:allow-open-path` limité à `**/*WariBox*` / `**/*waribox*` en `.exe`/`.msi` (l'écran
refuse le même nom avec un message clair) ; HTTP natif : `https://**` et seulement `http://54.247.95.108` (bac à sable
FNE) ; `opener:default` → `allow-default-urls`, `process:default` retiré. Une adresse FNE de production en `http://`
serait donc bloquée. Motifs vérifiés avec les bibliothèques de correspondance de Tauri (test temporaire, retiré) et
`cargo check` ; la fausse application Tauri ne démarre pas dans les tests sous Windows. Non essayé dans une application
installée (mise à jour, FNE).

### 2026-12-28 — Mise à jour installée sans effet

Signalé : la mise à jour passe mais l'ancienne version reste, sauf après désinstallation. Deux causes probables : le
service worker (`registerType: "prompt"`) continuait de servir l'ancien JavaScript dans l'application installée ;
plusieurs installeurs différents portaient le même numéro (0.1.8). Correctif côté web seulement (voir « Mises à jour »
dans CLAUDE.md), version 0.1.10. Le correctif du 28/08, annulé le jour même (« cassait le fichier de mise à jour »),
recréait la fenêtre en Rust : ce chemin n'est pas repris.

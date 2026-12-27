# Audit sécurité et logique métier — 2026-12-14

Code examiné : `main` au commit `9a4521b` (après la PR 46). Audit fait par lecture du code et par des essais sur une
vraie base SQLite en mémoire. Rien n'a été essayé sur deux appareils physiques, et aucun service externe n'a été appelé.

**Comment lire** : « confirmé par essai » = le problème a été reproduit ; « lu dans le code » = certain à la lecture,
sans essai ; « supposé » = à vérifier.

Rappel de la limite déjà assumée : tout le contrôle d'accès est sur l'appareil. Il protège contre l'erreur et contre
un employé qui utilise l'écran, pas contre quelqu'un qui ouvre la console du navigateur ou lit le disque. Les constats
ci-dessous ne répètent pas ce point.

## 1. Corrigé (un commit et un test par sujet)

| Gravité | Problème (confirmé par essai) | Correction | Test |
|---|---|---|---|
| Élevée | Une personne à qui l'on a seulement confié « gérer les utilisateurs » pouvait changer le mot de passe et les PIN de l'Admin, le désactiver, ou ouvrir une session à sa place | Il faut détenir soi-même les pouvoirs du compte visé (`auth/AuthService.ts`, `assertCanManageAccount`) | `auth/AccountProtection.test.ts` |
| Élevée | Double clic (ou deux envois rapprochés) sur un transfert, une perte, le rebut des périmés ou l'ouverture d'une boîte : le stock sortait deux fois et passait sous zéro | Solde relu dans la transaction (`services/StockService.ts`) | `services/StockDoubleSubmit.test.ts` |
| Élevée | Vente de 1 000 avec « montant payé » 10 000 (la somme tendue) : 10 000 entraient en caisse et en trésorerie. Même chose sur un ticket de service | Jamais plus encaissé que le total, y compris pour une vente venue d'un appareil relié | `services/Overpayment.test.ts` |
| Moyenne | Achat de 500 « payé » 5 000 accepté | Refusé avec un message | idem |
| Moyenne | La correction d'une dépense acceptait un montant négatif ou nul ; dépense et trésorerie n'étaient pas écrites ensemble | Contrôle du montant et transaction (`services/ExpensesService.ts`) | `services/ExpenseUpdate.test.ts` |
| Faible | L'adresse d'alerte (elle contient un secret) partait vers les appareils reliés | Retirée de l'instantané (`sync/snapshot.ts`) | `sync/SnapshotSecrets.test.ts` |

Ce qui a déjà été enregistré avant la correction n'est **pas** réparé : un stock négatif ou une caisse gonflée existants
restent à corriger à la main (inventaire, clôture de caisse).

Non couvert par la correction des trop-payés : quand une part est déjà couverte (acompte, assureur), le montant n'est pas
plafonné au cœur ; le tiers payant le refuse lui-même, les écrans d'acompte n'envoient pas de montant libre.

## 2. À décider par le propriétaire

Du plus grave au moins grave.

1. **Un téléphone volé garde le code de jumelage** (élevée) — **corrigé** à la demande du propriétaire : bouton
   « Nouveau code de jumelage », fait d'office à la révocation. Les anciens codes ne servent plus qu'à dire à un
   appareil révoqué de s'effacer (`network.rs`, `hello_accepted`). Les autres appareils rescannent le QR. Un appareil
   qui n'est plus connecté se révoque aussi (liste des appareils reliés, mémorisée à partir de cette version : un
   appareil relié avant n'y figure qu'après s'être reconnecté). Pas essayé sur deux appareils.
2. **Un appareil relié est cru sur parole quant à la personne** (élevée, lu dans le code). Le Maître prend les droits de
   la personne nommée dans le message (`sync/workerApproval.ts:52`). Un appareil jumelé et modifié peut se dire
   « Propriétaire » et se passer d'approbation. Le seul vrai secret est le code de jumelage.
   *Proposition : ne jumeler que des appareils de confiance ; une preuve par personne serait un chantier.*
   **Corrigé ensuite** : personnes autorisées par appareil et secret propre à l'appareil (`sync/deviceAccess.ts`). Reste :
   deux personnes autorisées sur le même téléphone ne sont pas distinguées.
3. **Les mots de passe (empreintes) partent sur les appareils reliés** (moyenne, lu dans le code). C'est nécessaire pour
   se connecter hors ligne, mais un appareil volé permet de les essayer à loisir. Les PIN, eux, ne partent pas.
   *Proposition : mots de passe longs pour l'Admin et le Propriétaire.*
   **Réduit ensuite** : seules les empreintes des personnes autorisées sur l'appareil lui sont envoyées.
4. **Permissions du logiciel de bureau très larges** (moyenne, lu dans le code) : ouvrir n'importe quel fichier (`**`) et
   n'importe quelle adresse web (`apps/desktop/src-tauri/capabilities/default.json`). Une faille dans l'interface aurait
   plus de portée que nécessaire. *Proposition : limiter aux dossiers et sites réellement utilisés, puis essayer
   l'installation de mise à jour et l'ouverture des documents sur le vrai logiciel.*
5. **Qui gère les utilisateurs peut relever ses propres plafonds** (moyenne, lu dans le code) : remise, remboursement,
   crédit, approbation (`auth/AuthService.ts:453-462`). *Choix : réserver les plafonds à qui détient le droit
   d'approuver ?*
4. **Permissions du logiciel de bureau très larges** (moyenne) — **resserrées** : ouverture limitée aux installeurs
   nommés « WariBox » (`.exe`, `.msi`) ; `http://` limité au bac à sable FNE ; redémarrage et « montrer dans le dossier »
   retirés. `https://` reste ouvert (adresses FNE et d'alerte choisies par le commerçant).
5. **Qui gère les utilisateurs pouvait relever ses propres plafonds** (moyenne) — **corrigé** : on ne change pas les
   siens (sauf l'approbation générale), et on n'en accorde pas de plus larges que les siens ; qui peut approuver un
   domaine règle librement ses seuils (`auth/limitRules.ts`, `LimitRules.test.ts`).
6. **Le Propriétaire peut prendre le compte Admin** (faible). Conservé tel quel : seul le droit de lire le journal
   d'audit les distingue, et le Propriétaire doit pouvoir réinitialiser l'Admin. Conséquence : il peut ainsi lire ce
   journal.
7. **Points de fidélité dépensés non rendus au remboursement** (faible, lu dans le code). Seuls les points gagnés sont
   repris (`services/RefundsService.ts`, vers la ligne 450).
8. **Réception incomplète d'une commande** (faible, lu dans le code) : la dette au fournisseur n'est pas réduite
   automatiquement, l'écart est seulement signalé (`services/PurchasesService.ts:466`). Est-ce voulu ?
9. **Sauvegardes sans mot de passe** (déjà connu) : elles contiennent la clé FNE et les empreintes des mots de passe et
   PIN. **Google Drive corrigé** : sans mot de passe, plus aucun envoi (bouton désactivé, envoi automatique suspendu, alerte). Les fichiers locaux et téléchargés restent en clair si aucun mot de passe n'est choisi.

Détails mineurs, lus dans le code : le mode de paiement d'un règlement de créance ou d'un remboursement rejoué n'est pas
vérifié (`services/CreditsService.ts:143`) ; une approbation et un refus envoyés en même temps sur une demande de dépense
pourraient laisser la dépense avec une demande « refusée » (`services/ApprovalRequestsService.ts:210` ; deux
approbations, elles, ne créent pas de doublon grâce à l'index unique).

## 3. Vérifié sans problème trouvé

- **Comptabilité** : sur un scénario mêlé (achat à crédit, vente à crédit, retours partiel et total, remise sur facture,
  dépense supprimée, ticket annulé, règlements client et fournisseur), l'écart du bilan est resté à 0 et les journaux
  SYSCOHADA équilibrés à chaque étape. Ce scénario n'a pas été ajouté aux tests (les tests existants couvrent le bilan).
- **Remboursements, annulations de commandes** (garage, boulangerie, téléphonie, pressing), règlements de dettes et de
  créances, versements de TVA, commissions, assureurs : l'état est relu dans la transaction.
- **Réseau** : chiffrement des échanges, preuve du code de jumelage, limites de connexions du serveur Rust (lu en partie).
- **Injections** : pas de SQL construit à la main hors des tests, pas de HTML injecté dans l'interface, l'export Excel
  écrit du texte et jamais des formules.
- **Dépendances** : `pnpm audit --prod` ne signale rien.

## 4. Non examiné

- FNE (envoi, avoirs, reprise), Google Drive et sauvegarde locale, restauration d'une sauvegarde, fonctions d'IA.
- Imprimantes ESC/POS et PDF, scan par caméra, application Android, mises à jour du logiciel de bureau, la CLI de
  maintenance.
- Les commandes Rust hors `network.rs`.
- Les écrans : aucun essai dans le navigateur pendant l'audit (seul le bouton ajouté ensuite l'a été). Les droits affichés ou masqués n'ont pas été comparés aux droits
  contrôlés par les services.
- Les modules métier n'ont pas été relus ligne à ligne : seulement les annulations, remises et règlements. Le calcul des
  marges, la TVA au-delà du scénario ci-dessus, le multi-boutique et la concurrence entre Maître et appareil relié
  (stock vendu des deux côtés) n'ont pas été revus.
- Supposé, non essayé : une écriture lancée hors transaction pendant qu'une transaction est ouverte passe par la même
  connexion (`packages/database/src/client.ts`, `withTransaction`) et serait annulée avec elle en cas d'échec.

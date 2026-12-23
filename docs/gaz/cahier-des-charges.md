# Dépôt de gaz : logique métier fournie

je vais te donner la logique metier des metier deja implementé pour que tu verifies si cela est possible dans l'appli: 
on commence par le magasin de gaz : 

<pasted_content id="b493">
La particularité majeure du business du gaz butane en Côte d'Ivoire est que **vous gérez deux actifs distincts en même temps pour un même produit** :

1. **Le contenant (la bouteille / l'emballage)** : un actif immobilisé ou consigné (appartient au marketeur, détenu par vous ou le client).
2. **Le contenu (le gaz)** : le produit consommable vendu.

Pour concevoir une application de gestion fiable (anti-coulage et anti-erreur de caisse), toute votre architecture de base de données et vos règles métier doivent séparer **le mouvement de la bouteille vide** et **le mouvement de la bouteille pleine**.

---

### 1. Modélisation des Entités de Base (Catalogue)

Un produit dans votre système est défini par la combinaison : **Marque + Format** (ex. *Petro Ivoire B6*, *Oryx B12*, *Total B12*, *Simgaz B6*).

Pour chaque référence (`Produit`), vous devez suivre **3 compteurs de stock physiques** en permanence :

* **Stock Plein ($S_{plein}$)** : Bouteilles pleines prêtes à la vente.
* **Stock Vide ($S_{vide}$)** : Bouteilles vides en attente d'échange chez le fournisseur.
* **Stock Défectueux / Fuite ($S_{hs}$)** : Bouteilles pleines ou vides présentant une fuite ou une valve cassée (à retourner au fournisseur pour échange standard sans perte financière).

> **L'Invariant Fondamental (Règle d'or de contrôle) :**
> À tout instant (hors nouvel achat de consigne ou perte/vol), le **Parc Total d'Emballages** d'une marque/format est constant :
> 
> $$\text{Parc Total} = S_{plein} + S_{vide} + S_{hs}$$
> 
> 
> 
> Si ce total baisse sans sortie de consigne payée, il y a eu un vol ou un oubli de récupération d'emballage vide lors d'une vente.

---

### 2. Le Cycle d'Approvisionnement (Entrées de Stock)

L'approvisionnement auprès d'un grossiste ou d'un camion de distribution (Marketer) se décline en trois scénarios métier :

#### Cas A : Le Rechargement (Échange standard — 90 % des opérations)

* **Logique :** Vous rendez $N$ bouteilles vides et vous recevez $N$ bouteilles pleines.
* **Impact Stock :**
* $S_{vide} \leftarrow S_{vide} - N$
* $S_{plein} \leftarrow S_{plein} + N$
* $\text{Parc Total}$ reste inchangé.


* **Impact Financier :** Vous payez uniquement le **prix du gaz (recharge gros)** $\times N$.

#### Cas B : L'Extension de Parc (Achat avec consigne)

* **Logique :** Vous n'avez pas assez de bouteilles vides pour couvrir votre commande, vous achetez donc $N$ nouvelles bouteilles pleines.
* **Impact Stock :**
* $S_{plein} \leftarrow S_{plein} + N$
* $\text{Parc Total} \leftarrow \text{Parc Total} + N$


* **Impact Financier :** Vous payez $(\text{Prix Recharge Gros} + \text{Prix Consigne Gros}) \times N$.

#### Cas C : Le Retour de Bouteilles Défectueuses (Avoir / Échange)

* **Logique :** Vous rendez $N$ bouteilles défectueuses ($S_{hs}$) au camion fournisseur.
* **Impact Stock :** $S_{hs} \leftarrow S_{hs} - N$, et $S_{plein} \leftarrow S_{plein} + N$ (si échangées immédiatement contre des pleines) ou création d'un **Bon d'Avoir Fournisseur**.

---

### 3. Le Cycle de Vente (Sorties de Stock)

En magasin à Abidjan, les clients (ménages, maquis, revendeurs/tricycles) effectuent **4 types de transactions** :

| Type de Vente | Ce que le client apporte | Ce que le client paie | Mouvement Stock Plein ($S_{plein}$) | Mouvement Stock Vide ($S_{vide}$) | Impact Parc Total |
| --- | --- | --- | --- | --- | --- |
| **1. Recharge simple** | 1 bouteille vide (même marque/format) | Prix du gaz seul | $-1$ | $+1$ | $0$ |
| **2. Vente avec consigne** | Rien (nouveau client) | Prix du gaz + Prix de la consigne | $-1$ | $0$ | $-1$ |
| **3. Troc / Échange inter-marques** | 1 bouteille vide d'une **autre** marque | Prix du gaz (+ frais d'échange éventuels) | $-1$ (Marque A) | $+1$ (Marque B) | $-1$ (Marque A)<br>

<br>$+1$ (Marque B) |
| **4. Vente à crédit / Prêt d'emballage** | Rien (client connu / maquis) | Gaz payé ou à crédit (consigne due) | $-1$ | $0$ (Créance emballage $+1$) | $-1$ |

*Note sur le cas 3 (Troc inter-marques) :* Très fréquent à Abidjan quand une marque est en pénurie. Le commerçant accepte une bouteille vide *Total* pour vendre une pleine *Oryx*. Votre application doit gérer cette conversion de parc pour éviter de bloquer la vente tout en alertant sur le déséquilibre des parcs.

---

### 4. Gestion des Livraisons (Tricycles / Livreurs)

Si vous travaillez avec des livreurs (tricycles ou motos) qui partent faire des tournées dans le quartier :

1. **Bon de Sortie Tournée :** Le livreur prend $X$ bouteilles pleines (ex: 10 B6 Petro, 5 B12 Oryx). Le système bascule ce stock dans un sous-entrepôt virtuel `Stock_En_Cours_Livraison`.
2. **Retour de Tournée (Clôture) :** À son retour, le système exige l'équilibre exact pour chaque référence :

$$\text{Pleines sorties} = \text{Pleines invendues} + \text{Vides ramenées (recharges)} + \text{Consignes encaissées}$$


3. **Calcul de caisse livreur :** Le montant attendu en espèces/Mobile Money est calculé automatiquement :

$$\text{Cash Attendu} = (\text{Vides ramenées} \times \text{Prix Gaz}) + (\text{Consignes} \times [\text{Prix Gaz} + \text{Consigne}]) - \text{Commissions Livreur}$$



---

### 5. Gestion Financière et Trésorerie (Séparation des Caisses)

Une erreur classique dans ce métier est de mélanger l'argent de la vente du gaz et l'argent des consignes. Votre application doit maintenir **deux soldes comptables distincts** :

1. **La Caisse Roulement (Fonds de réapprovisionnement) :**
* Contient le **coût d'achat gros** des bouteilles vendues + **l'argent des consignes encaissées**.
* *Règle métier :* Cet argent est intouchable pour les dépenses courantes. Il sert exclusivement à racheter du gaz plein ou des bouteilles vides pour reconstituer le parc.


2. **La Caisse Marge (Bénéfice brut) :**
* Contient uniquement $(\text{Prix Vente Détail} - \text{Prix Achat Gros}) \times \text{Quantité vendue}$.
* C'est sur cette caisse que sont imputées les charges (loyer, salaire du gérant, carburant tricycle, gardiennage) et le bénéfice net.



---

### 6. Clôture Journalière et Audit (Inventaire Physique)

À la fermeture du magasin chaque soir, le gérant effectue un comptage physique rapide (les bouteilles sont empilées par rangées, cela prend 5 minutes) et saisit dans l'application :

* Nombre réel de pleines par référence.
* Nombre réel de vides par référence.
* Montant réel en caisse (Espèces + Wave / Orange Money / MTN MoMo).

L'application compare le **Stock Théorique** au **Stock Physique** et génère un rapport d'écart :

* **Écart sur Pleines :** Risque de vol de gaz ou vente non enregistrée.
* **Écart sur Vides :** Oubli de récupérer la bouteille vide d'un client (perte sèche de la valeur de la consigne, soit 10 000 à 20 000 FCFA par bouteille).
* **Écart de Caisse :** Erreur de rendu monnaie ou vente à crédit non notée.
</pasted_content id="b493">

<pasted_content id="b493">
Pour intégrer la comptabilité complète, la gestion des ressources humaines (salaires, primes, acomptes), les charges d'exploitation et les audits multi-périodes (hebdomadaire et mensuel), l'architecture de l'application doit passer d'un simple outil de caisse/stock à un **ERP métier complet** structuré autour d'un **Grand Livre simplifié** et d'une **séparation stricte des flux**.

Voici l'extension détaillée de la logique métier à intégrer dans votre conception.

---

### 1. Architecture Comptable (Le Plan Comptable Simplifié)

Pour éviter les confusions entre trésorerie et rentabilité réelle, chaque mouvement d'argent dans l'application doit être rattaché à une **catégorie comptable** et à un **compte de trésorerie** (Caisse Espèces Magasin, Wave, Orange Money, MTN MoMo, Coffre/Banque).

#### A. Les Comptes de Trésorerie (Où se trouve l'argent ?)

* **Caisse Opérationnelle (Magasin)** : Reçoit les ventes quotidiennes et paie les petites dépenses courantes (carburant tricycle, eau, sachets).
* **Comptes Mobile Money (Wave / OM / MoMo)** : Reçoivent les paiements clients dématérialisés et servent souvent à payer les fournisseurs ou les salaires.
* **Coffre-Fort / Banque (Réserve)** : Reçoit les versements sécurisés de fin de journée/semaine pour accumuler le capital d'approvisionnement et les provisions de charges fixes.

#### B. Typologie des Dépenses (Charges d'Exploitation vs Immobilisations)

L'application doit classer chaque sortie d'argent non liée à l'achat de gaz en 4 familles :

1. **Charges Fixes Mensuelles (Provisionnées)** : Loyer du magasin, abonnement électricité (CIE), eau (SODECI), sécurité/gardiennage, taxes communales (ODP / patente forfaitaire).
2. **Charges Variables Opérationnelles** : Carburant et entretien des tricycles, frais de transfert Mobile Money, consommables (joints, détendeurs, tuyaux si vendus en accessoires), communication téléphonique.
3. **Masse Salariale & Personnel** : Salaires de base, primes de rendement/livraison, acomptes sur salaire, cotisations sociales (CNPS le cas échéant).
4. **Prélèvements Exploitant / Dividendes** : Tout retrait personnel effectué par le propriétaire (doit être isolé des charges du magasin pour ne pas fausser le calcul de rentabilité).

---

### 2. Gestion du Personnel et de la Paie (RH)

Dans un dépôt de gaz à Abidjan, les employés (gérant de point de vente, livreurs tricycles, gardien) ont souvent des rémunérations mixtes et demandent fréquemment des avances en cours de mois.

* **Fiche Employé :** Salaire fixe mensuel + Règle de prime variable (ex. : *50 FCFA par bouteille livrée* ou *prime de caisse sans écart en fin de mois*).
* **Gestion des Acomptes / Avances :** Lorsqu'un employé prend 5 000 FCFA ou 10 000 FCFA en milieu de mois, le gérant enregistre une sortie `Type: Acompte_Salaire` liée à l'ID de l'employé. Ce montant est automatiquement déduit de son net à payer en fin de mois.
* **Imputation des Écarts (Règle Anti-Coulage) :** Si un audit de caisse ou d'emballage révèle un manquant injustifié imputable à un employé ou un livreur, le système permet de convertir cet écart en **retenue sur salaire/prime**, garantissant que le parc d'emballages ne fonde jamais.
* **Fiche de Paie Simplifiée :** Générée automatiquement en fin de mois :

$$\text{Net à Payer} = \text{Salaire Base} + \text{Primes Livraison/Objectif} - \text{Acomptes} - \text{Retenues Écarts}$$



---

### 3. Le Mécanisme de Provisionnement (Anticiper les Charges Fixes)

C'est la fonctionnalité clé qui empêche la faillite silencieuse : si vous gagnez 15 000 FCFA de marge par jour, vous ne pouvez pas tout dépenser, car le loyer et les salaires tombent le 30 du mois.

* **Règle de Provision Quotidienne :** L'application calcule le total de vos charges fixes mensuelles (ex. : Loyer 100 000 + Salaires 180 000 + Électricité/Taxes 20 000 = **300 000 FCFA/mois**, soit **10 000 FCFA/jour** sur 30 jours).
* **Répartition automatique de la Marge Brute du jour :**
1. **Part Approvisionnement (Caisse Roulement)** : Coût gros du gaz vendu + Consignes encaissées (Intouchable).
2. **Part Provision Charges Fixes** : Les premiers 10 000 FCFA de marge brute du jour sont bloqués virtuellement dans un sous-compte `Provision_Charges_Mensuelles`.
3. **Bénéfice Net Réel du Jour** : Uniquement ce qui reste après déduction du coût du gaz et de la provision des charges.



---

### 4. Les Trois Niveaux d'Audit et de Clôture

Votre application doit imposer une discipline de contrôle en entonnoir : **Quotidien $\rightarrow$ Hebdomadaire $\rightarrow$ Mensuel**.

| Niveau d'Audit | Fréquence | Objectif Métier | Contrôles Effectués par le Système |
| --- | --- | --- | --- |
| **1. Clôture Journalière** | Chaque soir | Vérifier l'intégrité physique immédiate | • Comptage physique Pleines vs Vides vs Défectueuses.<br>

<br>• Réconciliation Caisse (Espèces + Wave/OM) vs Ventes du jour.<br>

<br>• Clôture de toutes les tournées livreurs. |
| **2. Audit Hebdomadaire** | Chaque dimanche / lundi matin | Contrôler la rotation et la trésorerie | • **Rapprochement Fournisseurs :** Vérifier les bons de livraison reçus dans la semaine vs paiements effectués.<br>

<br>• **Analyse des Trocs inter-marques :** Identifier si une marque accumule trop de vides sans rotation.<br>

<br>• **Contrôle des Dépenses Variables :** Audit des tickets de carburant tricycle et petites dépenses de caisse.<br>

<br>• **Transfert Coffre/Banque :** Vérification que les excédents de la semaine ont bien été sécurisés hors de la caisse du magasin. |
| **3. Clôture & Bilan Mensuel** | Dernier jour du mois | Établir le Compte de Résultat et la Paie | • **Inventaire Général Certifié :** Validation du Parc Total d'emballages (valorisation financière du parc).<br>

<br>• **Génération de la Paie :** Calcul des salaires nets, primes et soldes d'acomptes.<br>

<br>• **Paiement des Charges Fixes :** Imputation réelle du loyer, factures CIE/SODECI et taxes face aux provisions accumulées.<br>

<br>• **Compte de Résultat (P&L) :** Calcul du Chiffre d'Affaires, Marge Brute, Total Charges et Résultat Net Réel du mois. |

---

### 5. Indicateurs Clés (KPI) du Tableau de Bord Direction

Pour piloter le magasin (à distance ou sur place), l'écran d'accueil administrateur doit afficher en temps réel :

1. **Valeur Totale du Parc d'Emballages** : $(\text{Total Bouteilles Pleines} + \text{Vides} + \text{HS}) \times \text{Prix Consigne Unitaire}$. (Permet de vérifier que votre capital matériel est intact).
2. **Taux de Couverture des Charges Fixes** : Pourcentage des charges du mois déjà couvert par la marge accumulée depuis le 1er du mois (ex. : *85 % couvert au 20 du mois*).
3. **Indice de Rotation par Marque** : Nombre de jours moyens pour écouler un lot de bouteilles (permet d'ajuster les commandes et d'éviter d'immobiliser du cash sur une marque qui tourne lentement).
4. **Résultat Net Prévisionnel / Réalisé** : Marge brute totale moins l'ensemble des charges engagées sur la période.
</pasted_content id="b493">

<pasted_content id="b493">
Dans la gestion d'un dépôt de gaz à Abidjan, les fraudes et pertes financières suivent des schémas très précis : vente de recharges non enregistrées ("ventes au noir"), substitution de bouteilles saines par des défectueuses, détournement de l'argent des consignes ou gonflement des dépenses de carburant tricycle.

Pour bloquer ces failles dans votre application, le contrôle anti-fraude doit combiner **des verrous logiciels (règles système inflexibles)** et **des protocoles physiques asymétriques** (où l'opérateur saisit les chiffres à l'aveugle).

Voici l'architecture complète du module anti-fraude à implémenter.

---

### 1. Les Règles d'Architecture Système (Immuabilité & Traçabilité)

1. **Journal d'Audit Inaltérable (Append-Only Audit Log) :**
* **Interdiction stricte de suppression (`DELETE`) ou de modification silencieuse (`UPDATE`)** sur les tables `ventes`, `mouvements_stock`, `depenses` et `clotures`.
* Si un gérant fait une erreur de saisie sur une vente, il doit créer une **écriture d'annulation (Avoir/Extourne)** motivée par un motif obligatoire. Chaque annulation déclenche une notification push/Telegram immédiate vers votre téléphone (Profil Administrateur).


2. **Séparation des Rôles (RBAC strict) :**
* **Gérant (Caissier) :** Saisit les ventes, les sorties livreurs, les dépenses courantes et les comptages du soir. **Il n'a jamais accès à la modification des stocks théoriques ni à l'historique des jours clôturés.**
* **Administrateur (Propriétaire) :** Seul habilité à valider les écarts d'audit, modifier les prix unitaires, approuver les paiements fournisseurs majeurs et débloquer une journée verrouillée.


3. **Horodatage et Anti-Antidatage :**
* Toutes les transactions utilisent l'horloge du serveur (et non celle du téléphone/PC du gérant) pour empêcher l'insertion rétroactive de fausses dépenses.



---

### 2. Les 5 Mécanismes Anti-Fraude Opérationnels

#### A. La Clôture à l'Aveugle (Blind Count)

C'est le mécanisme le plus efficace contre le vol de stock et de caisse.

* **Le piège classique :** Si l'écran affiche *"Stock théorique : 42 B12"*, le gérant qui en a volé ou oublié une va simplement taper `42` sans compter.
* **La règle système :** Lors de la clôture journalière, **l'application masque totalement les stocks théoriques et le montant attendu en caisse**.
* **Le flux :** Le gérant compte physiquement les bouteilles et l'argent, puis saisit les quantités brutes. Ce n'est qu'après validation définitive que l'application révèle la comparaison (`Théorique vs Physique`) et verrouille la journée.

#### B. Le Verrouillage de l'Invariant d'Emballage

Pour empêcher le gérant de vendre une bouteille pleine avec consigne (ex. : 18 000 FCFA) et de la déclarer comme une simple recharge (ex. : 5 200 FCFA) en empochant la différence :

* **Contrôle mathématique :** Si le gérant déclare 20 recharges simples dans la journée, il **doit** obligatoirement avoir 20 bouteilles vides supplémentaires le soir. S'il a encaissé le prix de la consigne en cachette, il lui manquera physiquement la bouteille vide à la clôture.
* **Alerte critique :** Tout écart négatif sur le `Parc Total` (Pleines + Vides + Défectueuses) est immédiatement classé en **Alerte Rouge (Perte d'Actif)** et valorisé au prix fort de la consigne.

#### C. Le Contrôle des Bouteilles Défectueuses (Fuites)

* **La fraude :** Un employé ou un livreur récupère une bouteille vide hors d'usage à l'extérieur, la glisse dans le stock en déclarant une "fuite", et sort une bouteille pleine saine.
* **La parade logicielle :**
* Déclarer une bouteille comme défectueuse ($S_{hs}$) exige la **prise d'une photo obligatoire** directement depuis l'application (pas d'import depuis la galerie) montrant la valve/fuite et le numéro de série ou le marquage du marketeur.
* La bouteille défectueuse reste comptabilisée dans le parc jusqu'à ce que le camion fournisseur la reprenne physiquement (validation croisée avec le bon d'échange fournisseur).



#### D. Le Verrouillage des Tournées Livreurs (Tricycles)

* **Règle d'isolation :** Tant qu'un livreur n'a pas clôturé sa tournée précédente (retour des invendus + vides + cash), le système bloque l'ouverture d'un nouveau bon de sortie à son nom.
* **Validation par code PIN / Signature :** Au départ et au retour, le gérant saisit les quantités et le livreur valide sur l'écran avec son **code PIN personnel à 4 chiffres** (ou empreinte). Aucun des deux ne peut ensuite nier les quantités sorties ou rentrées.

#### E. Plafonnement et Preuves des Dépenses Courantes

* **Plafond de caisse :** Le gérant ne peut pas enregistrer une dépense de caisse supérieure à un seuil configurable (ex. : *5 000 FCFA*) sans validation à distance par code OTP/notification de l'administrateur.
* **Justificatif obligatoire :** Toute dépense (carburant tricycle, réparation, achat de joints) exige une photo du reçu ou du compteur kilométrique/jauge, et est rattachée à un véhicule ou un employé précis pour détecter les consommations anormales lors de l'audit hebdomadaire.

---

### 3. Tableau de Détection des Fraudes et Réponses Système

| Scénario de Fraude Terrain | Symptôme dans les Données | Mécanisme de Blocage / Détection |
| --- | --- | --- |
| **Vente non enregistrée** (le gérant garde l'argent) | Stock Plein réel < Théorique, mais Stock Vide réel > Théorique | Clôture à l'aveugle : le surplus de vides trahit immédiatement la vente cachée. |
| **Détournement de consigne** (vendu avec consigne, déclaré en recharge) | Stock Plein OK, mais Stock Vide réel < Théorique | Baisse du `Parc Total` d'emballages $\rightarrow$ Alerte Rouge immédiate. |
| **Troc inter-marques abusif** (échange d'une marque chère contre une marque faible) | Déséquilibre entre les parcs par marque | Règle d'autorisation : bloquer les trocs sur certaines marques ou exiger un supplément tarifaire automatique. |
| **Manipulation de caisse Mobile Money** | Le client paie sur le Wave perso du gérant au lieu du compte marchand | Rapprochement obligatoire des IDs de transaction Wave/OM lors de la clôture du soir. |
| **Gonflement des frais tricycles** | Dépenses carburant disproportionnées par rapport aux bouteilles livrées | Ratio automatique `Coût Carburant / Bouteille Livrée` dans l'audit hebdomadaire avec alerte si dépassement du seuil (ex. : > 150 FCFA/bouteille). |

---

### 4. Fonctionnement en Mode Hors-Ligne (Anti-Sabotage Réseau)

À Abidjan, les coupures internet ou la désactivation volontaire des données mobiles par un employé pour contourner un contrôle peuvent arriver :

* **Horodatage cryptographique local :** Chaque transaction hors-ligne est signée localement avec un compteur séquentiel incrémental (`Tx_001`, `Tx_002`, `Tx_003`...). Si un enregistrement est supprimé de la base locale avant la synchronisation, le serveur détecte un trou dans la séquence (`Tx_001` $\rightarrow$ `Tx_003`) et lève une alerte de falsification de base de données.
</pasted_content id="b493">

<pasted_content id="b493">
Voici le cahier des charges détaillé couvrant les **briques 1 à 4** (cas limites métier, architecture technique offline-first, intégrations locales et UX terrain) pour finaliser la conception de votre application.

---

### 1. Spécifications des Cas Limites Métier (Edge Cases Terrain)

#### A. Gestion des Crédits Clients (Maquis, Restaurants, Revendeurs)

Le système distingue deux types de dettes sur la fiche client (`Client_Pro`) :

* **Dette Financière (Crédit Gaz / Accessoires) :** Le client prend la marchandise et règle à échéance (fin de semaine ou fin de mois).
* *Règle de blocage :* Plafond d'encours configurable par client (ex. : max *50 000 FCFA*). Au-delà, l'application bloque toute nouvelle vente à crédit sans code de dérogation du propriétaire.


* **Dette Matière (Prêt d'Emballage / Consigne Différée) :** Un maquis prend $N$ bouteilles pleines sans rendre de vides immédiatement.
* *Impact Stock :* $S_{plein} \leftarrow S_{plein} - N$, et le compteur `Emballages_Prêtés_Client` augmente de $+N$.
* *Suivi :* Le parc global reste justifié (`Parc Total = Stock Magasin + Emballages Prêtés Clients`). Le système génère un rappel automatique après 48h si les vides ne sont pas restituées.



#### B. Catalogue Accessoires & Services (Marge Libre)

Contrairement aux recharges de gaz dont le prix est homologué par l'État, les accessoires suivent une gestion commerciale classique (`Stock Simple` sans consigne ni retour vide) :

* **Articles :** Détendeurs (basse pression/sécurité), tuyaux flexibles (au mètre), colliers de serrage, joints caoutchouc, brûleurs/réchauds.
* **Prestation de livraison :** Frais de course tricycle facturés au client (ex. : *300 FCFA* ou *500 FCFA*), ventilés automatiquement entre la part livreur et la marge magasin.

#### C. Architecture Multi-Dépôts / Kiosques Relais

Si vous exploitez un dépôt principal et un ou plusieurs kiosques de quartier :

* **Entité `Site / Point_de_Vente` :** Chaque table (`stocks`, `ventes`, `caisses`, `clotures`) porte une clé `site_id`.
* **Flux de Transfert Inter-Sites (Bon de Transfert) :**
1. Le dépôt principal émet un transfert de 30 B6 pleines vers le Kiosque B (stock passe en transit).
2. Le gérant du Kiosque B valide la réception physique avec son code PIN (stock crédité sur le Kiosque B).
3. À l'inverse, le Kiosque B renvoie ses bouteilles vides vers le dépôt principal avant le passage du camion fournisseur.



---

### 2. Architecture Technique & Synchronisation Hors-Ligne (Offline-First)

L'application doit fonctionner à 100 % sans connexion internet et se synchroniser dès qu'un signal 3G/4G ou Wi-Fi est détecté.

* **Base de Données Locale (Client) :**
* **Mobile / Tablette (Android) :** `SQLite` (avec chiffrement SQLCipher pour empêcher la lecture ou modification directe du fichier `.db` par un employé).
* **Navigateur / PC (PWA) :** `IndexedDB` couplé à un `Service Worker` pour la mise en cache complète de l'interface.


* **Moteur de Synchronisation (Sync Engine) :**
* **Identifiants Universels (UUIDv4) :** Toutes les lignes créées hors-ligne génèrent un UUID côté client pour éviter toute collision d'ID lors de la remontée vers le serveur.
* **Chaînage Cryptographique Local (Anti-Falsification) :** Chaque transaction locale enregistre le hash de la transaction précédente (`hash_n = SHA256(données_n + hash_n-1)`). Si un employé tente de supprimer une ligne en local avant la synchronisation, la chaîne est brisée et le serveur déclenche une alerte critique.
* **Stratégie de Résolution de Conflits :** Les ventes et mouvements de stock fonctionnent en mode **ajout uniquement (Event Sourcing / Delta)** : le serveur additionne les mouvements plutôt que d'écraser les soldes, éliminant tout risque d'écrasement entre deux terminaux.


* **Sauvegardes :** Export automatique chiffré de la base locale vers un dossier local sécurisé et vers le stockage cloud après chaque clôture journalière.

---

### 3. Intégrations Externes (Écosystème Côte d'Ivoire)

| Intégration | Mécanisme Technique | Usage Métier |
| --- | --- | --- |
| **Bot Telegram / API WhatsApp** | Webhooks / Bot API déclenchés par le serveur après synchronisation | • Envoi du **rapport PDF/texte de clôture** chaque soir à 21h.<br>

<br>• **Alertes instantanées :** Annulation de vente, écart de clôture à l'aveugle, dépassement du plafond de dépense.<br>

<br>• **Alerte Réapprovisionnement :** Notification dès qu'une marque passe sous le seuil critique (ex. : moins de 10 B12 pleines). |
| **Mobile Money (Wave / OM / MoMo)** | Saisie obligatoire des 4 à 6 derniers caractères de l'ID de transaction SMS/App | • Lors d'une vente payée par Mobile Money, le gérant renseigne la référence reçue.<br>

<br>• À la clôture, le système groupe le total attendu par opérateur (`Total Wave`, `Total OM`, `Total MoMo`) pour faciliter le pointage rapide sur le téléphone marchand. |
| **Imprimante Thermique Bluetooth (58mm/80mm)** | Protocole ESC/POS via Bluetooth Low Energy (BLE) | • Impression instantanée des **Bons de Sortie Livreur** (signés avant départ).<br>

<br>• Impression des **reçus clients** pour les maquis/restaurants et des bons de crédit. |

---

### 4. Spécifications UX & Écrans Clés (Ergonomie Terrain)

L'interface est scindée en **deux modes étanches** selon le profil connecté :

#### Mode 1 : Interface Gérant (Tablette ou Smartphone en Magasin)

Conçue pour la vitesse d'exécution aux heures de pointe (17h–20h) et l'absence d'erreur :

1. **Écran "Vente Rapide" (Écran par défaut) :**
* Grille de tuiles visuelles avec les couleurs et logos des marques (*Oryx B6*, *Oryx B12*, *Petro B6*, *Petro B12*, *Total B12*, *Simgaz B6*).
* **1 clic** sur la tuile = *Recharge simple (1 pleine sortie + 1 vide entrée)*.
* **Appui long ou bouton "+ Options"** = Bascule vers *Vente avec consigne*, *Troc inter-marques* ou *Crédit client*.
* Sélecteur de paiement en bas d'écran : `Espèces` (par défaut) | `Wave` | `Orange Money` | `MTN MoMo`.


2. **Écran "Tournées Livreurs" :**
* Liste des livreurs actifs avec badge de statut (`En magasin` / `En tournée`).
* Bouton `Nouveau Départ` (sélection des quantités + validation par **PIN 4 chiffres du livreur**).
* Bouton `Retour Tournée` (saisie des pleines restantes + vides ramenées + calcul automatique du cash à verser).


3. **Écran "Dépenses & Acomptes" :**
* Boutons rapides : `Carburant Tricycle`, `Acompte Employé`, `Frais Divers`.
* Ouverture directe de l'appareil photo pour joindre le justificatif et demande de code OTP administrateur si le montant dépasse le plafond autorisé.


4. **Écran "Clôture du Soir (À l'Aveugle)" :**
* Formulaire épuré affichant uniquement les noms des produits et deux champs vides : `[ Nombre Pleines ]` et `[ Nombre Vides ]`, suivis du comptage billets/pièces et soldes Mobile Money. Aucun chiffre théorique n'est visible avant validation.



#### Mode 2 : Interface Propriétaire / Administrateur (Mobile & Web)

Conçue pour le pilotage financier et le contrôle à distance :

1. **Cockpit de Direction :**
* Cartes KPI en temps réel : *Cash disponible par compte*, *Marge brute du jour vs Provision charges fixes*, *Valeur totale du parc d'emballages*, *Alertes actives*.


2. **Centre d'Audit & Réconciliation :**
* Vue comparative des clôtures journalières, hebdomadaires et mensuelles avec mise en évidence en rouge des écarts de stock ou de caisse et bouton d'imputation (perte acceptée ou retenue sur salaire/prime).


3. **Module Comptabilité & Paie :**
* Suivi de la jauge de couverture des charges fixes du mois, génération des fiches de paie en 1 clic en fin de mois et édition du Compte de Résultat (P&L).
</pasted_content id="b493">


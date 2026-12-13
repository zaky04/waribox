# Chiffrement de la base au repos — étude et recommandation

13 décembre 2026. **Rien n'est codé ni converti.**

> **Décision du propriétaire (13 décembre 2026)** : on s'en tient au **chiffrement du disque** (BitLocker ou chiffrement
> de l'appareil sur Windows, chiffrement d'Android) et au **mot de passe de sauvegarde** (point 1). Pas de chiffrement
> dans l'application, pas de prototype, aucun téléchargement. La suite du document reste comme référence si la question
> revient.

## Aujourd'hui

- La base est un fichier SQLite **en clair** dans le stockage privé du navigateur ou de la WebView (OPFS, VFS
  « SAH-pool », [sahpool-worker.js](../packages/database/src/sahpool-worker.js)). Qui copie le profil ou démonte le
  disque peut la lire : ventes, clients, empreintes des mots de passe et des PIN, clé API FNE.
- Les sauvegardes sont chiffrables (mot de passe facultatif, format `WBXBKP1`).
- Le mode réseau chiffre déjà les échanges (protocole 2).

## Ce que le chiffrement protège, et ce qu'il ne protège pas

Il protège un **appareil volé ou perdu éteint**, ou un fichier copié. Il ne protège pas contre quelqu'un qui utilise
l'application déjà ouverte, ni contre un logiciel malveillant dans la même session. Il ne couvre pas ce qui est hors de la
base : mot de passe des sauvegardes, jeton réseau et clé IA (dans `localStorage`), tickets PDF et exports enregistrés,
sauvegardes faites sans mot de passe.

## Recommandation

### 1. Tout de suite, sans risque pour les données

- Activer le **chiffrement du disque** du système : BitLocker ou « chiffrement de l'appareil » sur Windows (à vérifier
  poste par poste : toutes les machines ne l'ont pas), verrouillage d'écran sur Android (le stockage y est chiffré par
  défaut sur les appareils récents). Cela couvre le vol d'un appareil éteint, sans conversion ni nouveau mot de passe.
- Définir un **mot de passe de sauvegarde** dans WariBox.

Pour un petit commerce, c'est le meilleur rapport protection / risque. Le chiffrement dans l'application n'ajoute que la
protection contre la copie du fichier depuis une session Windows ouverte ou un disque non chiffré.

### 2. Si le chiffrement dans l'application est voulu : SQLite3 Multiple Ciphers, après un prototype

| Option | Verdict |
|---|---|
| **SQLite3 Multiple Ciphers** (MIT), version WASM officielle | **Retenue sous condition** : chiffre chaque page, le reste de l'application ne change pas |
| Écrire notre propre VFS chiffrant | Écartée : cryptographie et reprise après panne maison |
| Chiffrer le fichier entier, travailler en mémoire | Écartée : perte des écritures en cas de coupure de courant |
| Chiffrer certaines colonnes | Écartée : casse les sommes, filtres et index |

Faits vérifiés (dépôt [utelle/SQLite3MultipleCiphers](https://github.com/utelle/SQLite3MultipleCiphers), version 2.8.0 du
10/12/2026) : bundle WASM précompilé `sqlite3mc-2.8.0-sqlite-3.54.1-wasm.zip` (806 Ko), pas de paquet npm officiel ;
chiffrement par défaut ChaCha20-Poly1305 ; `PRAGMA rekey` chiffre une base existante ; les versions 2.6.0 à 2.7.1 ont une
faille corrigée en 2.8.0.

**Non prouvé, et décisif** : le fonctionnement avec notre VFS OPFS « SAH-pool ». La documentation n'en parle pas. Des
anomalies sur ce couple ont été signalées puis fermées à l'automne 2026 (tickets #293 et #302 ; le projet Evolu en
décrit d'autres sur la 2.2.4 et a fini par écrire sa propre couche). D'où le prototype obligatoire, sur des données
factices :

1. ouvrir, écrire, relire avec et sans la bonne clé, dans Chrome, la WebView Windows et un Android réel ;
2. couper le worker en pleine transaction, et vérifier que la reprise (journal) est saine ;
3. exporter, importer, restaurer ;
4. mesurer les rapports sur 20 000 ventes.

Un échec à l'un de ces points = on s'en tient au point 1.

Coût à accepter : remplacer le paquet officiel `@sqlite.org/sqlite-wasm` par un binaire tiers (version figée, somme
SHA-256 vérifiée, mises à jour suivies à la main ; `pnpm audit` ne le verra pas).

## La clé et le mot de passe perdu

Une **clé aléatoire** chiffre la base ; elle est elle-même enveloppée deux fois : par un **mot de passe de la boutique**
et par une **clé de secours** affichée à l'activation (à imprimer, ressaisie pour confirmer). Changer le mot de passe ne
rechiffre pas la base. Mot de passe **et** clé de secours perdus = base illisible ; seule une sauvegarde restaurerait.

| Où vit la clé | Protège d'un fichier copié | Saisie au démarrage | Plateformes |
|---|---|---|---|
| Mot de passe saisi (recommandé) | Oui | Oui, une fois par lancement | Toutes |
| Coffre du système (DPAPI, Android Keystore) | Oui, sauf depuis la même session | Non | Tauri seulement (code Rust à écrire) |
| Stockée par l'application | **Non** | Non | À ne pas faire |

Conséquence pratique du mot de passe : après un redémarrage, personne ne vend tant qu'il n'est pas saisi, et un Maître
verrouillé ne sert pas les appareils reliés.

## Sauvegardes : elles restent indépendantes

L'export produit aujourd'hui les octets du fichier ; sur une base chiffrée ils seraient chiffrés avec la clé de
l'appareil, donc inutilisables ailleurs et non vérifiables. L'export devra **déchiffrer en mémoire**, puis appliquer le
chiffrement de sauvegarde actuel ; l'import devra **rechiffrer**. Le mot de passe de sauvegarde (gardé sur l'appareil)
doit rester **différent** de celui de la base. Activer le chiffrement exigera un mot de passe de sauvegarde.

## Conversion d'une base existante, sans perte possible

Jamais de chiffrement sur place.

1. Sauvegarde vérifiée (restauration testée) **et** enregistrée hors de l'application.
2. Copie de la base dans un second fichier ; chiffrement de **la copie**.
3. Fermeture, réouverture avec la clé, `integrity_check`, comparaison table par table (nombre de lignes et contenu).
4. Bascule : l'application note quel fichier est le bon. Une coupure à n'importe quelle étape laisse l'original intact
   et utilisé.
5. L'original en clair est conservé plusieurs lancements réussis, puis supprimé **sur confirmation** (tant qu'il est là,
   la protection n'est pas acquise, et l'écran doit le dire).

Le retour en arrière (déchiffrer) suit la même procédure. Le chiffrement est **facultatif, désactivé par défaut**.

## Mode réseau

Aucun changement de protocole : les appareils échangent des données, pas des fichiers, déjà chiffrées en transit. Le
réglage, le mot de passe et la clé de secours sont propres à chaque appareil. Un appareil relié en a autant besoin que le
Maître (il contient le catalogue et les empreintes de mots de passe).

## À faire sur chaque appareil

- Windows : vérifier que BitLocker ou « chiffrement de l'appareil » est actif, et garder la clé de récupération hors de
  la machine.
- Android : verrouillage d'écran actif.
- WariBox : définir un mot de passe de sauvegarde, et le noter en lieu sûr (perdu = sauvegardes irrécupérables).

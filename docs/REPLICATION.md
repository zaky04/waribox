# Réplication Maître / Appareil relié — plan et règles

## Qui fait foi

Le **Maître**. Un appareil relié n'écrit jamais dans la base du Maître : il lui envoie une **opération**, que le Maître
**rejoue avec le même code** que s'il l'avait faite lui-même (mêmes contrôles, mêmes droits, mêmes seuils).

## Les deux sens

1. **Appareil relié → Maître : des opérations** (`refund.created`, `creditRepayment.created`…). L'appareil applique
   d'abord l'opération chez lui (hors connexion compris), la met en file, l'envoie. Le Maître la rejoue ou la refuse
   (liste « Événements refusés », avec le motif).
2. **Maître → appareils reliés : un état des documents** (section `documents` de l'instantané) : ventes récentes,
   remboursements, créances, dettes et, au fil des étapes, caisses, achats, tickets, inventaires. Fusion par identité
   universelle (`sync_id`). Les écritures faites sur le Maître n'ont donc **rien à émettre** : elles partent avec le
   prochain état (vérifié chaque minute).

Les opérations reçues d'un **autre** appareil relié ne sont pas rejouées : elles déclenchent une demande d'état.

## Idempotence

Chaque document porte un `sync_id` créé par l'appareil d'origine. Une opération dont le `sync_id` existe déjà est ignorée
(renvoi après un accusé perdu). Fusionner deux fois le même état ne change rien.

## Conflits

- Premier arrivé chez le Maître, premier servi. Deux appareils hors connexion qui règlent la même créance ou rendent le
  même article : le second est **refusé** s'il dépasse ce qui reste.
- Une opération qui a déjà fait circuler de l'argent est refusée si le Maître arrive à un **autre montant** (remboursement
  d'une vente à crédit réglée entre-temps) : on ne corrige pas en silence ce qu'un caissier a donné.
- Un refus ne défait pas l'écriture locale (l'argent a physiquement bougé) : elle reste visible sur l'appareil, avec le
  motif, et les soldes sont réalignés sur ceux du Maître.
- L'alignement (stock et documents) n'a lieu que si l'appareil n'a plus rien en attente d'envoi.

## Choix faits (à confirmer par le propriétaire)

- Un appareil relié voit les **60 derniers jours** et tout ce qui est encore ouvert (créances, dettes, caisses, tickets,
  commandes fournisseur).
- Activités à registres propres liés à la vente (gaz, dépôt de boissons, téléphonie, et pharmacie à cause de la part de l'assureur) : **remboursement sur le Maître**,
  et pas d'emballages ni de numéros de série saisis à l'achat sur un appareil relié.
- **Caisse** : une seule caisse ouverte par personne et par boutique sur tout le réseau (une seconde ouverture est
  ignorée, sa clôture ferme celle du Maître) ; le montant attendu est recalculé par le Maître jusqu'à l'heure de clôture.
- **Achat** saisi sans réception contrôlée alors que le Maître l'exige désormais : refusé. Deux réceptions de la même
  commande : la première arrivée l'emporte.
- **Ticket de service** : numéro suffixé sur l'appareil relié (`TCK-…-A1B`), pour que les étiquettes imprimées ne
  croisent pas celles du Maître ; refusé si le Maître calcule un autre total (majoration express modifiée). Un tarif
  modifié entre-temps passe si la personne a le droit de vendre sous le tarif (le prix promis au client est gardé).
  Pertes et dégâts : sur le Maître.
- **Inventaire** : envoyé à la clôture seulement ; refusé en entier si le stock d'un produit compté a bougé sur le Maître
  sans que l'appareil le sache, ou si un inventaire y est ouvert au même emplacement (recompter).
- **Devis et points de fidélité : non partagés.** Un devis ne touche ni l'argent ni le stock avant sa conversion, qui
  crée une vente répliquée ; l'ajustement manuel de points reste un geste du Maître.

## Étapes

1. Socle des documents + remboursements (migration 53).
2. Règlements de créances clients et de dettes fournisseurs.
3. Sessions de caisse (migration 54).
4. Achats et réceptions (migration 55).
5. Tickets de service (migration 56).
6. Inventaires (migration 57).

Une garde `assertMasterOnly` n'est retirée qu'une fois la réplication de l'opération prouvée par un test à deux appareils.

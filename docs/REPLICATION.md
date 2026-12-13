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

- Un appareil relié voit les ventes des **60 derniers jours** (plus celles qui ont une créance ouverte).
- Activités à registres propres liés à la vente (gaz, dépôt de boissons, téléphonie) : **remboursement sur le Maître**.

## Étapes

1. Socle des documents + remboursements.
2. Règlements de créances clients et de dettes fournisseurs.
3. Sessions de caisse.
4. Achats et réceptions.
5. Tickets de service.
6. Inventaires, puis devis et points si raisonnable.

Une garde `assertMasterOnly` n'est retirée qu'une fois la réplication de l'opération prouvée par un test à deux appareils.

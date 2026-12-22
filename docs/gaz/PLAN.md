# Dépôt de gaz : plan de la suite (2026-12-16)

Besoin détaillé : [cahier-des-charges.md](cahier-des-charges.md). Ne lire que les passages du lot en cours.

## Déjà fait (dans `main`, ne pas refaire)

Bouteilles suivies depuis toute vente (échange ou consigne), caisse exigée, consigne fournisseur, double comptage des
livraisons corrigé, parc total, défectueuses avec photo, comptage du soir à l'aveugle avec alerte.
Voir la section « Gaz » de `CLAUDE.md`.

## Lots restants, un par session et par pull request, dans cet ordre

1. **Troc entre marques et prêt de bouteille.** Vente où le client rend la vide d'une autre marque ; bouteille prêtée
   ou laissée à crédit, suivie par client jusqu'au retour. Les deux entrent dans le parc total et le comptage.
2. **Tournées des livreurs.** Sortie à plusieurs commandes, chargement et retour de bouteilles, PIN du livreur,
   commissions. Base : `GasDeliveryService.ts`.
3. **Caisse et trésorerie.** Deux caisses (fonds de roulement et marge), Wave / Orange Money / MTN MoMo séparés avec
   référence de transaction, versements au coffre ou à la banque, photo et plafond des dépenses. Regarder d'abord
   le module Mobile Money et les dépenses existantes.
4. **Paie.** Salaires, avances, primes, retenues (dont bouteilles manquantes), provisions.
5. **Audits et indicateurs.** Contrôles quotidiens, hebdomadaires et mensuels, indicateurs, relance à 48 h.

Chaque lot commence par vérifier ce que l'application fait déjà : ces lots viennent d'une analyse d'écarts, pas
d'une relecture du code lot par lot.

## À décider avant de développer (hors lots)

Chaîne de hachage, Telegram / WhatsApp, imprimante Bluetooth, multi-site propre au gaz.
Le chiffrement de la base (SQLCipher) a déjà été écarté (voir `CLAUDE.md`).

## Terminé quand

`pnpm exec turbo run build test` passe, l'écran est essayé dans le navigateur (aussi en largeur téléphone), textes FR
et EN, migration ajoutée dans `MIGRATIONS`, `CLAUDE.md` et `docs/JOURNAL.md` à jour.

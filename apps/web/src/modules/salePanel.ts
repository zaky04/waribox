// Panneau qu'un module ajoute à l'écran Ventes normal (ex. boissons : emballages consignés). L'écran ne connaît aucun
// métier : il rend le panneau déclaré par l'activité (registry.ts) et joint `data` à la vente sous l'identifiant du module.
export interface SalePanelProps {
  storeId: number;
  /** Mode de paiement choisi à l'écran (cash, card, mobile_money, credit). */
  paymentMethod?: string;
  /** Quantités du panier, en unité de base (une variante peut occuper plusieurs lignes). */
  lines: { variantId: number; quantity: number }[];
  /** Choix du client proposé dans le panneau quand l'écran n'en a pas (caisse simplifiée) ; sinon absent. */
  clientPicker?: { options: { value: string; label: string }[]; value: string; onChange: (value: string) => void };
  onChange: (data: unknown) => void;
  /** Montant que la saisie du panneau règle déjà (ex. avoir) : l'écran ne demande que le reste. */
  onCovered?: (amount: number) => void;
}

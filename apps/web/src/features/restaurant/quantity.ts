// Une addition partagée laisse des fractions de plat : deux décimales à l'écran.
export const formatQuantity = (quantity: number) => String(Math.round(quantity * 100) / 100);

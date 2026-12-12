// Outils des lectures bornées par une période (rapports, journaux comptables).

// Une liste de valeurs passée à `IN (...)` est découpée : SQLite limite le nombre de
// paramètres d'une requête, et une période d'un an peut compter des dizaines de
// milliers de ventes.
const IN_CHUNK = 500;
export async function inChunks<V, R>(values: V[], run: (chunk: V[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) out.push(...(await run(values.slice(i, i + IN_CHUNK))));
  return out;
}

// Remet des lignes dans l'ordre de saisie. Filtrées par un index (date, référence), elles arrivent dans l'ordre de
// cet index : or l'ordre de saisie fixe celui des écritures d'une même pièce, et le résultat (au dernier chiffre) des
// additions. Tri fait ici plutôt qu'en SQL, pour que SQLite ne préfère pas un parcours complet par identifiant.
export function byId<T extends { id: number }>(rows: T[]): T[] {
  return rows.sort((a, b) => a.id - b.id);
}

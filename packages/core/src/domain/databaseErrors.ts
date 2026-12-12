// La base locale (OPFS SAH-pool) n'admet qu'un onglet : un second reçoit une erreur technique du
// navigateur, à remplacer par une phrase qui dit quoi faire.
export function isDatabaseOpenElsewhere(message: string): boolean {
  return /another open Access Handle|NoModificationAllowedError/i.test(message);
}

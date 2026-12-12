import type { ScaleMode } from "@gestion-boutique/core";

// Préférence locale à l'appareil (comme le thème) : ce que la balance imprime dans l'étiquette, poids ou montant.
const KEY = "waribox-scale-mode";

export function getScaleMode(): ScaleMode {
  try {
    return localStorage.getItem(KEY) === "price" ? "price" : "weight";
  } catch {
    return "weight";
  }
}

export function setScaleMode(mode: ScaleMode): void {
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    // stockage indisponible : on garde le défaut
  }
}

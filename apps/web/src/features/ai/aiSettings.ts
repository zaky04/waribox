// Réglages de l'IA facultative (assistant et lecture de bon de livraison). Gardés sur CET appareil uniquement
// (localStorage, comme la langue ou le mot de passe de sauvegarde) : la clé API n'entre jamais dans la base, donc ni
// dans les sauvegardes, ni dans l'instantané envoyé aux appareils reliés, ni dans une copie de la base.
const STORAGE_KEY = "waribox-ai";

export const AI_MODELS = [
  { id: "claude-opus-5-5", labelKey: "ai.models.opus" },
  { id: "claude-sonnet-5-5", labelKey: "ai.models.sonnet" },
  { id: "claude-haiku-5-5", labelKey: "ai.models.haiku" },
] as const;

export interface AiSettings {
  enabled: boolean;
  apiKey: string;
  model: string;
}

const DEFAULTS: AiSettings = { enabled: false, apiKey: "", model: AI_MODELS[0].id };

export function loadAiSettings(): AiSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<AiSettings>;
    return {
      enabled: raw.enabled === true,
      apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
      model: AI_MODELS.some((m) => m.id === raw.model) ? (raw.model as string) : DEFAULTS.model,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveAiSettings(settings: AiSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // stockage indisponible : le réglage ne survit simplement pas au rechargement
  }
}

/** L'IA est utilisable : activée par le patron ET une clé saisie. */
export function isAiReady(settings: AiSettings): boolean {
  return settings.enabled && settings.apiKey.trim().length > 0;
}

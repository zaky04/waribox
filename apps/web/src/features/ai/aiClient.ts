import Anthropic from "@anthropic-ai/sdk";
import {
  ASSISTANT_SYSTEM_PROMPT,
  buildAssistantContext,
  buildAssistantUserMessage,
  sanitizeDeliveryLines,
  type DeliveryLine,
} from "@gestion-boutique/core";
import type { Database } from "@gestion-boutique/database";
import { t } from "@gestion-boutique/i18n";
import { isTauriRuntime } from "../settings/tauriRuntime";
import type { AiSettings } from "./aiSettings";

// Appels à Claude (facultatifs, déclenchés seulement par un clic de l'utilisateur). Aucun envoi en arrière-plan.
// - Assistant : reçoit UNIQUEMENT le résumé chiffré de packages/core/src/ai/assistantContext.ts (totaux et noms de
//   produits, jamais de client ni d'employé) et la question.
// - Bon de livraison : reçoit la photo du document, renvoie des lignes que l'utilisateur confirme une à une.
// La clé API est celle du commerçant, gardée sur l'appareil (aiSettings.ts).

function makeClient(settings: AiSettings): Anthropic {
  return new Anthropic({
    apiKey: settings.apiKey.trim(),
    // Appel direct depuis l'appareil du commerçant avec SA propre clé : c'est le principe de la fonction (pas de serveur).
    dangerouslyAllowBrowser: true,
    maxRetries: 1,
    // Sous Tauri, la requête passe par le plugin HTTP natif (pas de CORS ni de contenu mixte).
    ...(isTauriRuntime()
      ? {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
            return tauriFetch(input as string | URL | Request, init);
          },
        }
      : {}),
  });
}

/** Message lisible pour une erreur de l'API (jamais le texte brut de l'exception réseau). */
export function describeAiError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return t("ai.errors.auth");
  if (err instanceof Anthropic.RateLimitError) return t("ai.errors.rateLimit");
  if (err instanceof Anthropic.APIConnectionError) return t("ai.errors.network");
  if (err instanceof Anthropic.NotFoundError) return t("ai.errors.model");
  if (err instanceof Anthropic.APIError) return t("ai.errors.api", { status: err.status ?? "?" });
  return err instanceof Error ? err.message : String(err);
}

function textOf(response: Anthropic.Message): string {
  if (response.stop_reason === "refusal") throw new Error(t("ai.errors.refused"));
  return response.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** Vérifie que la clé et le modèle fonctionnent (une toute petite requête). */
export async function testAiConnection(settings: AiSettings): Promise<void> {
  const response = await makeClient(settings).messages.create({
    model: settings.model,
    max_tokens: 16,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "ok" }],
  });
  textOf(response);
}

/** Répond à une question du patron d'après le résumé chiffré de son commerce. */
export async function askAssistant(db: Database, settings: AiSettings, question: string, storeId?: number): Promise<string> {
  const context = await buildAssistantContext(db, new Date(), storeId);
  const response = await makeClient(settings).messages.create({
    model: settings.model,
    max_tokens: 1024,
    output_config: { effort: "low" },
    system: ASSISTANT_SYSTEM_PROMPT,
    messages: [{ role: "user", content: buildAssistantUserMessage(context, question) }],
  });
  return textOf(response) || t("ai.errors.empty");
}

const DELIVERY_SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          quantity: { type: "number" },
          unitCost: { anyOf: [{ type: "number" }, { type: "null" }] },
        },
        required: ["name", "quantity", "unitCost"],
        additionalProperties: false,
      },
    },
  },
  required: ["lines"],
  additionalProperties: false,
} as const;

const DELIVERY_PROMPT =
  "Voici la photo d'un bon de livraison ou d'une facture de fournisseur. Liste chaque ligne de PRODUIT : le nom tel qu'il est écrit, la quantité reçue, et le prix unitaire d'achat s'il est lisible (sinon null). Ignore les totaux, taxes, adresses et en-têtes. Si le document est illisible ou ne contient aucun produit, renvoie une liste vide.";

/** Lit les lignes d'un bon de livraison à partir d'une photo (JPEG en base64). Le résultat est à faire confirmer. */
export async function scanDeliveryNote(settings: AiSettings, jpegBase64: string): Promise<DeliveryLine[]> {
  const response = await makeClient(settings).messages.create({
    model: settings.model,
    max_tokens: 4000,
    output_config: { effort: "low", format: { type: "json_schema", schema: DELIVERY_SCHEMA as unknown as { [key: string]: unknown } } },
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpegBase64 } },
          { type: "text", text: DELIVERY_PROMPT },
        ],
      },
    ],
  });
  try {
    return sanitizeDeliveryLines(JSON.parse(textOf(response)));
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(t("ai.errors.unreadable"));
    throw err;
  }
}

import {
  FNE_SIGN_INVOICE_ENDPOINT,
  FNE_TEST_BASE_URL,
  FneApiError,
  fneRefundEndpoint,
  type FneApiErrorPayload,
  type FneCertificationResult,
  type FneInvoicePayload,
  type FneRefundBody,
  type FneSignResult,
} from "@gestion-boutique/core";
import { isTauriRuntime } from "../settings/tauriRuntime";

// Appel HTTP réel vers la FNE (Facture Normalisée Électronique, Côte
// d'Ivoire, DGI) — voir CLAUDE.md. `packages/core/src/fne/` ne construit que
// le payload (pur, testable) ; c'est ici, comme pour le mode réseau
// (apps/web/src/features/network vs packages/network), que le vrai `fetch`
// part.
//
// Sous Tauri (desktop ou Android), passe par `@tauri-apps/plugin-http` —
// requête HTTP native côté Rust, qui ignore CORS/le blocage de contenu mixte
// du WebView (le bac à sable DGI est en `http://` simple, pas HTTPS). Hors
// Tauri (PWA/navigateur), repli sur `fetch()` classique en best-effort :
// fonctionnera seulement si le navigateur ne bloque pas l'appel — pas de
// garantie, voir CLAUDE.md.
async function resolveFetch(): Promise<typeof fetch> {
  if (isTauriRuntime()) {
    const { fetch: tauriFetch } = await import("@tauri-apps/plugin-http");
    return tauriFetch as unknown as typeof fetch;
  }
  return fetch;
}

export { FneApiError };

export interface FneConnectionConfig {
  apiKey: string;
  baseUrl: string; // FNE_TEST_BASE_URL en environnement 'test', fneApiBaseUrl saisi par l'utilisateur en 'prod'
}

type FneResponse = Record<string, unknown> & Partial<FneApiErrorPayload>;

async function post(endpoint: string, body: unknown, config: FneConnectionConfig): Promise<{ data: FneResponse; status: number }> {
  const doFetch = await resolveFetch();
  const url = `${config.baseUrl.replace(/\/$/, "")}${endpoint}`;

  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new FneApiError(err instanceof Error ? err.message : "Connexion au serveur FNE impossible", null);
  }

  const data = (await response.json().catch(() => null)) as FneResponse | null;

  if (!response.ok) {
    throw new FneApiError(data?.message ?? `Erreur FNE (HTTP ${response.status})`, response.status);
  }
  if (!data) {
    throw new FneApiError("Réponse FNE invalide (JSON attendu)", response.status);
  }

  return { data, status: response.status };
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

function toResult(data: FneResponse): FneCertificationResult {
  return {
    ncc: text(data.ncc),
    reference: text(data.reference),
    token: text(data.token),
    warning: data.warning === true,
    balanceSticker: typeof data.balance_sticker === "number" ? data.balance_sticker : 0,
  };
}

/** Certifie une facture — lève `FneApiError` en cas d'échec (réseau, auth, validation). */
export async function certifyInvoice(payload: FneInvoicePayload, config: FneConnectionConfig): Promise<FneSignResult> {
  const { data, status } = await post(FNE_SIGN_INVOICE_ENDPOINT, payload, config);
  // Succès sans numéro de facture : on ne sait pas ce que la DGI a enregistré (« incertain »).
  if (!text(data.reference)) throw new FneApiError("Réponse FNE sans numéro de facture", status);
  const invoice = (data.invoice ?? {}) as { id?: unknown; items?: unknown };
  return {
    ...toResult(data),
    // Identifiants de la facture et de ses lignes : indispensables à un futur avoir.
    invoiceId: text(invoice.id) || null,
    items: (Array.isArray(invoice.items) ? (invoice.items as Array<Record<string, unknown>>) : []).map((i) => ({
      id: text(i.id),
      quantity: Number(i.quantity),
      amount: Number(i.amount),
      description: text(i.description),
    })),
  };
}

/** Certifie un avoir sur une facture déjà certifiée. */
export async function certifyRefund(invoiceId: string, body: FneRefundBody, config: FneConnectionConfig): Promise<FneCertificationResult> {
  const { data, status } = await post(fneRefundEndpoint(invoiceId), body, config);
  const result = toResult(data);
  // Succès sans numéro d'avoir : on ne sait pas ce que la DGI a enregistré.
  if (!result.reference) throw new FneApiError("Réponse FNE sans numéro d'avoir", status);
  return result;
}

/** URL effective selon l'environnement configuré — voir Paramètres. */
export function resolveFneBaseUrl(environment: "test" | "prod", prodBaseUrl: string | null): string {
  return environment === "prod" ? (prodBaseUrl ?? "") : FNE_TEST_BASE_URL;
}

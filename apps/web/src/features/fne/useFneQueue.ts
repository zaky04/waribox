import { onFneQueued, processFneQueue } from "@gestion-boutique/core";
import type { Database } from "@gestion-boutique/database";
import { schema } from "@gestion-boutique/database";
import { eq } from "drizzle-orm";
import { useEffect } from "react";
import { certifyInvoice, certifyRefund, resolveFneBaseUrl } from "./fneHttp";

// Traite la file d'attente FNE (ventes puis avoirs, voir core fne/fneProcessor.ts) sur CET appareil — monté une seule
// fois, comme UpdateBanner (voir App.tsx). Ne bloque jamais une vente ni un remboursement : tout tourne après coup.
export function useFneQueue(db: Database): void {
  useEffect(() => {
    const process = async () => {
      // Hors ligne, rien n'est tenté : un avoir envoyé sans réponse serait marqué « incertain ».
      if (navigator.onLine === false) return;
      const settings = await db.select().from(schema.businessSettings).where(eq(schema.businessSettings.id, 1)).get();
      if (!settings?.fneEnabled || !settings.fneApiKey) return;
      const baseUrl = resolveFneBaseUrl(settings.fneEnvironment === "prod" ? "prod" : "test", settings.fneApiBaseUrl);
      if (!baseUrl) return;
      const config = { apiKey: settings.fneApiKey, baseUrl };
      await processFneQueue(db, {
        sign: (payload) => certifyInvoice(payload, config),
        refund: (invoiceId, body) => certifyRefund(invoiceId, body, config),
      });
    };

    const handleOnline = () => void process();

    void process();
    const unsubscribe = onFneQueued(() => void process());
    window.addEventListener("online", handleOnline);
    const interval = setInterval(() => void process(), 5 * 60 * 1000);

    return () => {
      unsubscribe();
      window.removeEventListener("online", handleOnline);
      clearInterval(interval);
    };
  }, [db]);
}

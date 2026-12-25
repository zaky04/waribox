import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { NavTab } from "./Nav";

// Onglet courant, inscrit dans l'historique du navigateur : le bouton Retour
// (Android, navigateur) revient à l'écran précédent au lieu de quitter
// l'application. L'entrée porte l'utilisateur : après un changement de compte,
// Retour ne rouvre pas les écrans du précédent.
interface TabEntry {
  userId: number | undefined;
  tab: NavTab;
}

export function useTabHistory(userId: number | undefined): [NavTab, (next: NavTab) => void] {
  const [tab, setTab] = useState<NavTab>("dashboard");
  const current = useRef<NavTab>("dashboard");

  const show = useCallback((next: NavTab) => {
    current.current = next;
    setTab(next);
  }, []);

  const navigate = useCallback(
    (next: NavTab) => {
      if (next === current.current) return;
      window.history.pushState({ waribox: { userId, tab: next } satisfies TabEntry }, "");
      show(next);
    },
    [userId, show],
  );

  // Repart sur Accueil à chaque changement d'identité (connexion, prise de la
  // place d'un autre compte, retour au sien).
  useEffect(() => {
    window.history.scrollRestoration = "manual";
    window.history.replaceState({ waribox: { userId, tab: "dashboard" } satisfies TabEntry }, "");
    show("dashboard");

    const onPopState = (event: PopStateEvent) => {
      const entry = (event.state as { waribox?: TabEntry } | null)?.waribox;
      show(entry && entry.userId === userId ? entry.tab : "dashboard");
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [userId, show]);

  // Un nouvel écran s'ouvre en haut, pas au défilement du précédent.
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [tab]);

  return [tab, navigate];
}

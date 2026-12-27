import { defineConfig } from "vitest/config";

// Les parcours métier ouvrent chacun une vraie base SQLite : sur une machine chargée, le délai par défaut (5 s) expire,
// et un processus par cœur fait échouer Vitest sur son propre délai interne (« onTaskUpdate »).
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000, poolOptions: { forks: { maxForks: 4 } } } });

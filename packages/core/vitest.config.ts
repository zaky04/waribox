import { defineConfig } from "vitest/config";

// Les parcours métier ouvrent chacun une vraie base SQLite : sur une machine chargée, le délai par défaut (5 s) expire.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000 } });

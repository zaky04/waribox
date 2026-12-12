import type { CSSProperties } from "react";
import { primaryButtonStyle } from "../../components/sharedStyles";

export const secondaryButton: CSSProperties = {
  ...primaryButtonStyle,
  background: "transparent",
  border: "1px solid var(--color-border)",
  color: "var(--color-text)",
};

export const fieldStyle: CSSProperties = { flex: "1 1 140px", display: "flex", flexDirection: "column", fontSize: 13 };

export function ErrorText({ children }: { children: string | null }) {
  return children ? (
    <p role="alert" style={{ color: "var(--color-danger, #b00020)", margin: 0 }}>
      {children}
    </p>
  ) : null;
}

export const hintStyle: CSSProperties = { color: "var(--color-text-muted)", fontSize: 13 };

/** Entier positif ou nul saisi dans un champ (vide = 0). */
export const count = (value: string) => Math.max(0, Math.floor(Number(value) || 0));

export const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

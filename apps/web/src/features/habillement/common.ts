import { primaryButtonStyle } from "../../components/sharedStyles";

export const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
export const errorStyle = { color: "var(--color-danger, #b00020)" } as const;
export const okStyle = { color: "var(--color-success, #1b7f3b)" } as const;
export const thStyle = { padding: "6px 8px", textAlign: "center", borderBottom: "1px solid var(--color-border)", whiteSpace: "nowrap" } as const;
export const tdStyle = { padding: 4, textAlign: "center", verticalAlign: "top" } as const;
export const modalBackdrop = { position: "fixed", inset: 0, background: "rgba(0, 0, 0, 0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 } as const;

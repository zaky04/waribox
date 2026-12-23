import { inputStyle, primaryButtonStyle } from "../../components/sharedStyles";

export const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;
export const rowStyle = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" } as const;
export const fieldStyle = { flex: "1 1 130px", display: "flex", flexDirection: "column", gap: 2, fontSize: 13 } as const;
export const control = { ...inputStyle, marginTop: 0 } as const;
export const muted = { color: "var(--color-text-muted)", fontSize: 13 } as const;

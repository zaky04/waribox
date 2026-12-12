import { primaryButtonStyle } from "../../components/sharedStyles";

export const secondaryButton = { ...primaryButtonStyle, background: "transparent", border: "1px solid var(--color-border)", color: "var(--color-text)" } as const;

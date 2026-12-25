// Thèmes prédéfinis (Paramètres → Apparence). Aucune colonne propre : choisir un
// thème remplit les quatre réglages d'apparence existants (fond = clé du thème,
// couleur, forme, police), que l'on peut ensuite changer un par un. Sans import,
// pour pouvoir vérifier les contrastes avec Node seul.
//
// Le thème « Ticket » n'a pas de couleurs ici : c'est le défaut d'index.css.

export interface ThemeColors {
  bg: string;
  elevated: string;
  side: string;
  ticket: string;
  border: string;
  ruleStrong: string;
  dot: string;
  text: string;
  muted: string;
  accent: string;
}

export interface AppTheme {
  key: string;
  shape: "round" | "square" | null;
  font: "system" | "serif" | null;
  light: ThemeColors;
  // En mode nuit, `accent` (clair) remplace la couleur du thème et porte un texte encre.
  dark: ThemeColors;
}

function colors(list: string): ThemeColors {
  const [bg, elevated, side, ticket, border, ruleStrong, dot, text, muted, accent] = list.split(" ") as [string, string, string, string, string, string, string, string, string, string];
  return { bg, elevated, side, ticket, border, ruleStrong, dot, text, muted, accent };
}

// Ordre : fond, surface, menu, ticket, bordure, filet, pointillé, texte, texte discret, couleur.
export const APP_THEMES: AppTheme[] = [
  {
    key: "craie", shape: null, font: null,
    light: colors("#f7f7f5 #ffffff #eeeeec #ffffff #dcdcd8 #c4c4bf #d0d0cc #1a1a1a #575752 #26476b"),
    dark: colors("#141414 #1e1e1e #0e0e0e #252525 #383838 #575757 #484848 #f2f2f0 #a8a8a4 #8fb8e8"),
  },
  {
    key: "lagune", shape: "round", font: null,
    light: colors("#eaf3f2 #f8fcfb #deecea #ffffff #c5dcd9 #a3c4c0 #b5d1cd #102725 #45605d #0f6b64"),
    dark: colors("#0e1817 #152321 #0a1211 #1b2c2a #2c4441 #466865 #385451 #e6f4f2 #95b3af #5ecdc0"),
  },
  {
    key: "savane", shape: null, font: null,
    light: colors("#f6eedb #fcf7ea #eee3c8 #fffaf0 #dfcfa6 #c6b27f #d2c193 #2a2112 #62543a #7c540d"),
    dark: colors("#18140b #221d10 #110e07 #2a2414 #413820 #655834 #53482a #f5ecd6 #b4a785 #e5b95c"),
  },
  {
    key: "hibiscus", shape: "round", font: null,
    light: colors("#f9eef0 #fdf8f9 #f2e1e5 #ffffff #e6cbd1 #cfa5ae #dbb8c0 #2b1418 #6b4a51 #a3123f"),
    dark: colors("#190f11 #241619 #120a0c #2d1c20 #462c32 #6b464f #57383f #fae8eb #bd9aa1 #f78ca8"),
  },
  {
    key: "plein_soleil", shape: "square", font: "system",
    light: colors("#ffffff #ffffff #f2f2f2 #ffffff #000000 #000000 #555555 #000000 #222222 #0033a0"),
    dark: colors("#000000 #000000 #0d0d0d #000000 #ffffff #ffffff #aaaaaa #ffffff #e6e6e6 #ffd500"),
  },
  {
    key: "indigo", shape: null, font: null,
    light: colors("#eef0f8 #f9fafd #e2e5f3 #ffffff #cfd4ea #adb5da #bec5e3 #151a33 #4b5170 #3b3f9e"),
    dark: colors("#10111b #181a28 #0b0c14 #1f2132 #32354e #505479 #414564 #eaecf8 #9fa3c2 #a9adf5"),
  },
  {
    key: "laterite", shape: "square", font: null,
    light: colors("#f5e9e2 #fcf6f3 #eddcd2 #fffaf7 #ddc3b4 #c39f8c #d0b1a0 #2b160c #66483a #8f3b14"),
    dark: colors("#1a100b #251711 #120b07 #2e1d15 #472e22 #6d4936 #59392a #f8e9e1 #bc9d8e #f0956a"),
  },
  {
    key: "prune", shape: "round", font: null,
    light: colors("#f3eef7 #fbf9fd #eae2f1 #ffffff #d9cde5 #bca9d0 #cbbbdb #20142b #57486a #643f92"),
    dark: colors("#140f19 #1e1725 #0e0a12 #261d2f #3b2d49 #5b4671 #4b395c #f1e9f8 #ac9bbd #c3a2ec"),
  },
  {
    key: "foret", shape: null, font: null,
    light: colors("#edf2ea #f9fbf7 #e1e9dc #fdfefc #cbd8c4 #a9bd9e #bacbb1 #14241a #47594d #2a6248"),
    dark: colors("#0f150f #172017 #0a0f0a #1e291e #304130 #4c664c #3e533e #e9f2e7 #9db09b #86c9a2"),
  },
  {
    key: "ardoise", shape: "square", font: null,
    light: colors("#eceef0 #f8f9fa #e0e3e6 #fbfbfc #cfd3d8 #b0b6be #c0c5cc #1b2027 #4b535e #3f4c5e"),
    dark: colors("#111417 #1a1e22 #0c0e10 #21262b #353c44 #535d68 #444c55 #eceff2 #9ea7b2 #a9bbd1"),
  },
  {
    key: "cacao", shape: null, font: "serif",
    light: colors("#efe8df #faf6f0 #e5dace #fbf7f1 #d3c4b2 #b7a28a #c5b39e #271b10 #5d4c3c #6b4226"),
    dark: colors("#17110c #211912 #100b08 #2a2017 #403225 #63503c #524131 #f4eade #b3a08c #d8a67c"),
  },
];

export const DARK_THEME_ON_ACCENT = "#1d1b16";

export function findTheme(key: string | null): AppTheme | undefined {
  return APP_THEMES.find((theme) => theme.key === key);
}

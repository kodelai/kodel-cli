/** The pure part of the switch of the look (theme.tsx): the picks, their order and what each draws. */

export type Theme = "system" | "light" | "dark";
export type DrawnTheme = "light" | "dark";

export const THEME_KEY = "kodel.theme";
const ORDER: readonly Theme[] = ["system", "light", "dark"];
const LABEL: Record<Theme, string> = { system: "System", light: "Light", dark: "Dark" };

/** The pick a click of the switch moves to: system, light, dark, and round again. */
export function nextTheme(theme: Theme): Theme {
  return ORDER[(ORDER.indexOf(theme) + 1) % ORDER.length] ?? "system";
}

/** The look a pick draws, the system one resolved by whether the OS is dark. */
export function drawnTheme(theme: Theme, systemDark: boolean): DrawnTheme {
  if (theme === "system") return systemDark ? "dark" : "light";
  return theme;
}

/** A stored value read back: anything but light or dark (no value, an old or foreign one) is the system pick. */
export function parseTheme(raw: string | null | undefined): Theme {
  return raw === "light" || raw === "dark" ? raw : "system";
}

export function themeLabel(theme: Theme): string {
  return LABEL[theme];
}

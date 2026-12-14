import tokens from "../styles/muse-design-tokens.json";
import type { AccentColor, ThemeMode } from "../types/contracts";

const THEME_STORAGE_KEY = "muse_theme_mode";
const ACCENT_STORAGE_KEY = "muse_accent_color";

export const ACCENT_OPTIONS: Array<{
  id: AccentColor;
  label: string;
  swatch: string;
  lightBg: string;
  lightText: string;
  darkBg: string;
  darkText: string;
}> = (Object.keys(tokens.userBubbleAccents) as AccentColor[]).map((id) => ({
  id,
  ...tokens.userBubbleAccents[id],
}));

export function getStoredThemeMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") {
      return raw;
    }
  } catch {
    // ignore storage failures
  }
  return "light";
}

export function getStoredAccentColor(): AccentColor {
  try {
    const raw = localStorage.getItem(ACCENT_STORAGE_KEY) as AccentColor | null;
    if (raw && raw in tokens.userBubbleAccents) {
      return raw;
    }
  } catch {
    // ignore storage failures
  }
  return "terracotta";
}

export function resolveEffectiveDark(mode: ThemeMode): boolean {
  if (mode === "dark") return true;
  if (mode === "light") return false;
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );
}

export function applyMuseTheme(mode: ThemeMode, accent: AccentColor): boolean {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
    localStorage.setItem(ACCENT_STORAGE_KEY, accent);
  } catch {
    // ignore storage failures
  }

  const isDark = resolveEffectiveDark(mode);
  const root = document.documentElement;

  if (isDark) {
    root.classList.add("dark");
  } else {
    root.classList.remove("dark");
  }

  const palette = isDark ? tokens.dark : tokens.light;
  for (const [varName, value] of Object.entries(palette)) {
    root.style.setProperty(varName, value);
  }

  const accentSpec =
    tokens.userBubbleAccents[accent] ?? tokens.userBubbleAccents.terracotta;
  root.style.setProperty(
    "--chat-user-bubble-bg",
    isDark ? accentSpec.darkBg : accentSpec.lightBg
  );
  root.style.setProperty(
    "--chat-user-bubble-text",
    isDark ? accentSpec.darkText : accentSpec.lightText
  );

  return isDark;
}

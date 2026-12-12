/** @jsxImportSource preact */
/**
 * The light or dark look of the screens. The person's pick is kept in this browser (or window); "system" follows the
 * OS and is kept as no pick at all. The look is drawn as `data-theme` on the root element, which app.css keys on.
 */
import { useEffect, useState } from "preact/hooks";
import {
  drawnTheme,
  nextTheme,
  parseTheme,
  THEME_KEY,
  type Theme,
  themeLabel,
} from "./theme-model";

export { drawnTheme, nextTheme, type Theme } from "./theme-model";

const DARK_QUERY = "(prefers-color-scheme: dark)";

let pick: Theme = "system";
let media: MediaQueryList | undefined;
let started = false;
const listeners = new Set<(theme: Theme) => void>();

function readPick(): Theme {
  try {
    return parseTheme(localStorage.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

function writePick(theme: Theme): void {
  try {
    if (theme === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, theme);
  } catch {
    // A storage the page may not use keeps the pick for this page only.
  }
}

function draw(): void {
  document.documentElement.dataset.theme = drawnTheme(pick, media?.matches ?? false);
}

function changed(theme: Theme): void {
  pick = theme;
  draw();
  for (const listener of listeners) listener(theme);
}

/**
 * Draws the kept pick on the root element; call it before the first render, so the page never flashes the other look.
 * While the pick is system, the look follows the OS; a pick made in another tab of the same origin is followed too.
 */
export function initTheme(): void {
  if (started) return;
  started = true;
  pick = readPick();
  media = typeof matchMedia === "function" ? matchMedia(DARK_QUERY) : undefined;
  media?.addEventListener("change", draw);
  window.addEventListener("storage", (e) => {
    if (e.key === THEME_KEY || e.key === null) changed(readPick());
  });
  draw();
}

export function setTheme(theme: Theme): void {
  writePick(theme);
  changed(theme);
}

/** The current pick, kept in step with every other switch on the page. */
export function useTheme(): Theme {
  initTheme();
  const [theme, set] = useState(pick);
  useEffect(() => {
    listeners.add(set);
    set(pick);
    return () => {
      listeners.delete(set);
    };
  }, []);
  return theme;
}

function ThemeIcon(props: { theme: Theme }) {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width={2}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      {props.theme === "system" ? (
        <>
          <circle cx={12} cy={12} r={8} />
          <path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none" />
        </>
      ) : props.theme === "light" ? (
        <>
          <circle cx={12} cy={12} r={3.5} />
          <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4L7 17M17 7l1.4-1.4" />
        </>
      ) : (
        <path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z" />
      )}
    </svg>
  );
}

/** The quiet switch of the look: one click moves to the next pick. */
export function ThemeButton() {
  const theme = useTheme();
  const next = nextTheme(theme);
  return (
    <button
      type="button"
      id="ws-theme"
      class="ws-theme"
      data-theme-pick={theme}
      title={`Theme: ${themeLabel(theme)}. Click for ${themeLabel(next)}`}
      onClick={() => setTheme(next)}
    >
      <ThemeIcon theme={theme} />
      <span>{themeLabel(theme)}</span>
    </button>
  );
}

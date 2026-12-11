// Loaded before app.js so the palette is already on <html> by the time anything
// paints. Two values are in play and they are not the same one: the *preference*
// is what was chosen (auto, dark, light) and the *theme* is what that resolves to
// right now. Only the resolved value reaches the DOM, which is what keeps the
// stylesheet down to two palettes instead of three.

const KEY = "anifam.theme";
export const THEMES = ["auto", "dark", "light"];

const listeners = new Set();

let preference = localStorage.getItem(KEY);
if (!THEMES.includes(preference)) preference = "auto";

const system = window.matchMedia("(prefers-color-scheme: light)");

/** The chosen option: "auto", "dark" or "light". */
export const getTheme = () => preference;

/** What the choice currently resolves to: "dark" or "light". */
export const resolvedTheme = () => (preference === "auto" ? (system.matches ? "light" : "dark") : preference);

export function onThemeChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let paintedOnce = false;
function paint() {
  const theme = resolvedTheme();
  // Round 46: light->dark showed a pink wash frame — every surface
  // transitioned its background/colour at its own duration through
  // the tinted intermediate values. Suppress transitions for the
  // flip itself; the new palette lands in one frame.
  const root = document.documentElement;
  if (paintedOnce && root.dataset.theme !== theme) {
    root.classList.add("theme-switching");
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("theme-switching")));
  }
  paintedOnce = true;
  root.dataset.theme = theme;
  // The window behind the page is painted by the main process, so a light page
  // over a dark frame shows dark bands while the window is resized.
  window.desktop?.setTheme?.(theme);
  for (const fn of listeners) fn(theme);
}

export function setTheme(next) {
  if (!THEMES.includes(next) || next === preference) return;
  preference = next;
  localStorage.setItem(KEY, next);
  paint();
}

// While the choice is Auto the OS can flip underneath us, and the page has to
// follow it then and there rather than at the next start.
system.addEventListener("change", () => {
  if (preference === "auto") paint();
});

paint();

// Round 43: restore the sidebar collapse state in this same early
// module, before app.js loads, so a collapsed sidebar never flashes
// expanded on startup. The class lives on <html> for exactly this
// reason (MovieLinkBD keeps it on <body>, restored in app.js); app.js
// owns the toggle and writes the same key. Default is expanded —
// only an explicit stored "collapsed" collapses. The key is
// anifam.sidebar-state, not the stale anifam.sidebar an older build
// left behind, so that old value cannot override the new default.
try {
  if (localStorage.getItem("anifam.sidebar-state") === "collapsed") {
    document.documentElement.classList.add("sidebar-collapsed");
  }
} catch { /* ignore */ }

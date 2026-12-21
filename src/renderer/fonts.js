// App font picker (2026-12-21, user request): one chosen face for
// the whole app — dark, light and every theme preset alike.
// DM Sans is the default. Loaded before app.js (index.html) so the
// saved face is on <html> before anything paints; Settings owns
// the picker UI and calls setFont. The choice is kept on this
// computer in localStorage, like the theme and accent.
//
// Every face is bundled locally as woff2 (assets/fonts/, @font-face
// in styles.css) — no CDN, works offline. --app-font is the single
// variable the stylesheets read (body, player menu, settings,
// PiP, subtitle cue), so one setProperty re-skins all of it.

const KEY = "anifam.font";

export const FONTS = [
  { id: "dm-sans", name: "DM Sans", family: '"DM Sans"', desc: "Default · clean and friendly" },
  { id: "inter", name: "Inter", family: '"Inter"', desc: "Sharp and neutral, Aeri-style" },
  { id: "plus-jakarta-sans", name: "Plus Jakarta Sans", family: '"Plus Jakarta Sans"', desc: "Modern with a premium feel" },
  { id: "manrope", name: "Manrope", family: '"Manrope"', desc: "Soft, rounded and calm" },
  { id: "outfit", name: "Outfit", family: '"Outfit"', desc: "Geometric and bold" },
  { id: "poppins", name: "Poppins", family: '"Poppins"', desc: "Round and playful" },
  { id: "sora", name: "Sora", family: '"Sora"', desc: "Futuristic and distinct" },
  { id: "space-grotesk", name: "Space Grotesk", family: '"Space Grotesk"', desc: "Techy with a sharp edge" },
];

export const DEFAULT_FONT = "dm-sans";

const byId = (id) => FONTS.find((f) => f.id === id) || FONTS[0];

let current = DEFAULT_FONT;
try {
  const saved = localStorage.getItem(KEY);
  if (FONTS.some((f) => f.id === saved)) current = saved;
} catch { /* ignore */ }

export const getFont = () => current;
export const fontFamily = (id) => `${byId(id).family}, "DM Sans", "Segoe UI", system-ui, sans-serif`;

function paint() {
  const root = document.documentElement;
  root.style.setProperty("--app-font", fontFamily(current));
  root.dataset.font = current;
}

export function setFont(id) {
  if (!FONTS.some((f) => f.id === id)) return;
  current = id;
  try { localStorage.setItem(KEY, id); } catch { /* ignore */ }
  paint();
}

paint();

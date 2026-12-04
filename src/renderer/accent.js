// Dynamic theme tint — the real ytm-rs v0.4.0 app's own mechanism, as
// sampled off the running build (round 4, 2026-12-02): the app is
// near-black when nothing plays, and the blurred now-playing cover tints
// the WHOLE page when something plays (its "Animated background").
// AniFam does the same with an anime's poster: when an anime page opens,
// the poster's dominant colour tints the whole page (background, cards,
// glass sidebar + top bar), not just the chrome. Every other page (Home,
// My List, Genres, …) uses the default tint below — the static base
// #0c0a0e, which computes back to no wash at all, so a fresh home reads
// near-black like the real app with nothing playing. The last poster's
// tint is kept in localStorage, so the page keeps its colour across a
// restart — the real app keeps the last cover's tint the same way.
//
// Round 6: the tint is now the real mechanism, not just a colour wash.
// ytm-rs never picks a colour from the cover at all — the blurred cover
// IMAGE itself is the page background (CoverStatic: blurred, no motion,
// dim ~0.5, saturation x1.35, scale ~1.12, 1.4s crossfade on change; see
// THEME_ANALYSIS_R6.md). So there is a blurred-poster backdrop layer
// behind the whole app (setBackdrop), following the current hero / detail /
// playing anime, and the flat wash below is now fed by the poster's REAL
// dominant colour: `samplePoster` asks the Rust `poster_palette` command
// first (Rust fetches the bytes, so CORS cannot taint it), falling back to
// the canvas path and then to the per-title palette.
//
// Rules, from apple-design › liquid-glass.md:
// - Liquid Glass has no inherent colour; it takes colour from content behind
//   it. Colour is applied sparingly, to the functional layer only.
// - dark-mode.md: colours must stay legible (4.5:1 for body text). The tint
//   is therefore a wash behind the glass, never a text colour — labels stay
//   the theme's monochrome ink, and the tint is darkened/desaturated so the
//   sidebar text keeps contrast.
// - Light theme gets the SAME tint, but only as a soft pastel wash (a few
//   percent mixed into the white surfaces), so cards stay white-ish and dark
//   text keeps its contrast. Light is no longer "untouched white" — the user
//   asked on 2026-11-28 for light to be judged and fixed the same way.

import { assetUrl } from "./api.js";
import { onThemeChange, resolvedTheme } from "./theme.js";

const KEY = "anifam.accent";

// Round 22 item 14: the accent proper (--accent & friends in styles.css)
// can follow the poster tint, stay AniFam red, or be a colour the user
// picked. `currentTint` mirrors the last setTint() so poster mode can
// re-derive the accent the moment a new poster lands.
const MODE_KEY = "anifam.accent-mode";
const CUSTOM_KEY = "anifam.accent-custom";
const ACCENT_MODES = ["poster", "red", "custom"];
let currentTint = null;

// Default page tint (no anime open): the static base #0c0a0e (round 4,
// the real app's nothing-playing colour). At 24% it mixes back to the
// static bases, so the page shows no wash at all — the app reads
// near-black, exactly like ytm-rs with nothing playing. It only feeds
// the light-theme pastel wash and the download dialog's fallback until
// a real poster colour replaces it on a detail page.
export const DEFAULT_TINT = "#0c0a0e";

// Hardcoded fallbacks for the titles in the user's screenshot, used when the
// poster can't be sampled (CORS, offline, no poster). Keyed by a normalised
// title so the real API titles hit them too.
const FALLBACKS = [
  [/cyberpunk/i, "#ff2e4d"],
  [/one piece/i, "#e63329"],
  [/bleach/i, "#7b2ff7"],
  [/dragon ball/i, "#ff7a00"],
  [/black clover/i, "#2fbf71"],
  [/tantei|shindeiru/i, "#8ecae6"],
  [/exiled heavy knight/i, "#c9a227"],
  [/returner'?s magic/i, "#2f6fb2"],
  [/demon slayer/i, "#c1121f"],
  [/jujutsu/i, "#6a4c93"],
  [/attack on titan/i, "#8b5a2b"],
  [/naruto/i, "#ff6b35"],
  [/death note/i, "#1f1f1f"],
];

function normalise(title) {
  return (title || "").toLowerCase();
}

export function fallbackColour(anime) {
  const hay = `${normalise(anime?.title)} ${normalise(anime?.title_romaji)}`;
  for (const [re, colour] of FALLBACKS) if (re.test(hay)) return colour;
  // Deterministic hash fallback: same title, same tint, every time.
  // Returned as hex (not hsl) so setTint can always derive --tint-rgb.
  let h = 0;
  for (const ch of hay || "anifam") h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hues = [350, 20, 265, 210, 160, 45];
  const [r, g, b] = hslToRgb(hues[h % hues.length], 0.72, 0.52);
  return rgbToHex(r, g, b);
}

function hslToRgb(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

/** Parse a #rrggbb or hsl(h s% l%) colour into [r, g, b]; null if neither. */
function parseColour(colour) {
  const hex = colour.match(/#(..)(..)(..)/);
  if (hex) return [parseInt(hex[1], 16), parseInt(hex[2], 16), parseInt(hex[3], 16)];
  const hsl = colour.match(/hsl\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%\s*\)/i);
  if (hsl) return hslToRgb(+hsl[1], +hsl[2] / 100, +hsl[3] / 100);
  return null;
}

function rgbToHex(r, g, b) {
  const p = (v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0");
  return `#${p(r)}${p(g)}${p(b)}`;
}

// Median-cut-lite: sample a 24x24 canvas, bucket vivid pixels, take the
// biggest bucket's mean. Near-black / near-white / grey pixels are ignored so
// a dark poster doesn't just return black.
export function dominantFromImage(img) {
  const canvas = document.createElement("canvas");
  const W = 24;
  const H = 32;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, W, H);
  let data;
  try {
    data = ctx.getImageData(0, 0, W, H).data;
  } catch {
    return null; // CORS-tainted canvas: fall back to the palette map.
  }
  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max < 48 || min > 232) continue; // too dark / too washed out
    if (max - min < 28) continue; // grey
    const key = `${r >> 5},${g >> 5},${b >> 5}`;
    const slot = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    slot.n += 1;
    slot.r += r;
    slot.g += g;
    slot.b += b;
    buckets.set(key, slot);
  }
  if (!buckets.size) return null;
  const best = [...buckets.values()].sort((a, b) => b.n - a.n)[0];
  return rgbToHex(best.r / best.n, best.g / best.n, best.b / best.n);
}

export function samplePoster(url, anime) {
  return new Promise((resolve) => {
    const fallback = () => resolve(fallbackColour(anime));
    if (!url) return fallback();
    // Rust first: it fetches the poster bytes, so the cover host's missing
    // CORS headers cannot taint anything — this is the path that fixes
    // sampling for real. A slow or failed fetch falls through to the canvas
    // path, then to the per-title palette.
    rustPalette(url).then((colour) => {
      if (colour) return resolve(colour);
      const img = new Image();
      img.crossOrigin = "anonymous";
      const done = (c) => resolve(c || fallbackColour(anime));
      img.onload = () => done(dominantFromImage(img));
      img.onerror = () => done(null);
      img.src = url;
      setTimeout(() => done(null), 4000); // never block navigation on a slow poster
    });
  });
}

// Rust palette results, per poster URL — a hero that rotates back to a slide
// it already showed must not re-fetch its poster. Failures are cached too
// (null), so a host that blocks the fetch is not retried every 7 seconds.
const paletteCache = new Map();

function rustPalette(url) {
  if (paletteCache.has(url)) return Promise.resolve(paletteCache.get(url));
  const invoke = window.desktop?.posterPalette;
  if (typeof invoke !== "function") return Promise.resolve(null);
  // The Rust fetch has its own 15s timeout; never let the tint wait that
  // long — the backdrop is already showing the poster, so a slow palette
  // just means the flat wash follows a little later (or not at all).
  const done = invoke(url)
    .then((p) => (p && typeof p.dominant === "string" ? p.dominant : null))
    .catch(() => null);
  return Promise.race([
    done,
    new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
  ]).then((colour) => {
    paletteCache.set(url, colour);
    return colour;
  });
}

/* ------------------------- blurred-poster backdrop ------------------------ */

// Two stacked layers crossfade like the hero carousel (ytm-rs's 1.4s
// crossfade on art change). A CSS background-image has no CORS problem —
// only canvas readback is tainted — so the backdrop shows the poster's real
// colours even where sampling fails. The layers sit behind #app (see
// styles-glass.css); #app's own gradient is translucent over them and uses
// the same colours as the backdrop's base, so the no-poster look is exactly
// the round-4/5 static gradient.
const BG_KEY = `${KEY}.bg`;
let bgEl = null;
let bgFront = 0;
let bgCurrent = "";

function ensureBackdrop() {
  if (bgEl) return bgEl;
  bgEl = document.createElement("div");
  bgEl.id = "bg-art";
  bgEl.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 2; i++) {
    const layer = document.createElement("div");
    layer.className = "bg-layer";
    bgEl.append(layer);
  }
  const scrim = document.createElement("div");
  scrim.id = "bg-scrim";
  bgEl.append(scrim);
  document.body.prepend(bgEl);
  return bgEl;
}

export function setBackdrop(url) {
  if (!url || url === bgCurrent) return;
  bgCurrent = url;
  const el = ensureBackdrop();
  const layers = el.querySelectorAll(".bg-layer");
  const back = layers[1 - bgFront];
  back.style.backgroundImage = `url("${url.replace(/"/g, "%22")}")`;
  back.classList.add("on");
  layers[bgFront].classList.remove("on");
  bgFront = 1 - bgFront;
  try {
    localStorage.setItem(BG_KEY, url);
  } catch {
    /* private mode — the backdrop just won't survive a restart */
  }
}

export function clearBackdrop() {
  bgCurrent = "";
  if (!bgEl) return;
  bgEl.querySelectorAll(".bg-layer").forEach((l) => l.classList.remove("on"));
  try {
    localStorage.removeItem(BG_KEY);
  } catch {
    /* ignore */
  }
}

/** Paint the tint. Works in both themes now: dark gets the full wash,
 *  light gets the same hue as a soft pastel wash (see styles-glass.css,
 *  which mixes --tint into --bg/--card at different strengths per theme). */
export function setTint(colour) {
  const root = document.documentElement;
  currentTint = colour || null;
  if (!colour) {
    root.style.removeProperty("--tint");
    root.style.removeProperty("--tint-rgb");
    root.removeAttribute("data-tinted");
    applyAccent();
    return;
  }
  root.style.setProperty("--tint", colour);
  // --tint-rgb feeds every color-mix in the theme; it must be derived for
  // every colour form setTint accepts (#rrggbb and hsl(...), the latter
  // from hash fallbacks and older stored values), or the wash silently
  // stays on the previous tint. (Round 4: an hsl fallback left
  // --tint-rgb on the default, so non-FALLBACKS titles never tinted.)
  const rgb = parseColour(colour);
  if (rgb) root.style.setProperty("--tint-rgb", rgb.join(" "));
  root.setAttribute("data-tinted", "1");
  try {
    localStorage.setItem(KEY, colour);
  } catch {
    /* private mode — tint just won't survive a restart */
  }
  // Poster mode: the accent follows the tint, so a new poster recolours
  // buttons/chips/focus rings along with the wash.
  applyAccent();
}

export function clearTint() {
  const root = document.documentElement;
  currentTint = null;
  root.style.removeProperty("--tint");
  root.style.removeProperty("--tint-rgb");
  root.removeAttribute("data-tinted");
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
  applyAccent();
}

/** The default page tint: Home, My List and every page with no anime open. */
export function applyDefaultTint() {
  themeSeq++;
  clearBackdrop();
  setTint(DEFAULT_TINT);
}

// A slow palette fetch for slide N must not overwrite slide N+1's tint when
// the hero has already rotated on (or the user has navigated away).
let themeSeq = 0;

/** Called from the anime detail view with the loaded anime object. */
export async function applyAnimeAccent(anime) {
  if (!anime) return applyDefaultTint();
  const seq = ++themeSeq;
  // The backdrop is the poster itself (resolved the same way the hero and
  // the detail poster resolve it); the palette follows async below.
  const url = assetUrl(anime.poster || anime.banner || "");
  setBackdrop(url);
  const colour = await samplePoster(url, anime);
  if (seq !== themeSeq) return;
  setTint(colour);
}

// Re-apply the stored tint after a theme flip (theme.js paints first).
// Returns true when a stored tint existed, so the caller can fall back to
// the default tint instead of leaving the page untinted.
export function reapplyStoredTint() {
  try {
    const colour = localStorage.getItem(KEY);
    if (colour) {
      setTint(colour);
      const bg = localStorage.getItem(BG_KEY);
      if (bg) setBackdrop(bg);
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/* --------------------- Round 22: accent colour modes --------------------- */
// The accent vars live in styles.css (dark --accent #ff3048, light deepened
// to #d92b31 because the bright red is only ~3.3:1 on white). They are
// overridden here as inline custom properties on <html>, which win over
// the stylesheet; removing the inline values restores the exact defaults,
// so "red" mode (and every existing user who never picks anything) sees
// zero visual change. Modes:
//   "red"    AniFam default, today's behaviour.
//   "poster" accent derived from the current poster tint; the default
//            near-black tint (Home, no anime open) falls back to red
//            rather than painting a black accent.
//   "custom" a colour the user picked in Settings.
// Derivation mirrors the stylesheet's own light-theme deepening: in the
// light theme the colour is darkened until it clears ~4.5:1 on white
// (accent-soft is used as text), in the dark theme it is lightened until
// it clears ~4:1 on the near-black page.

const ACCENT_VARS = ["--accent", "--accent-soft", "--accent-dim", "--accent-edge"];
const DEFAULT_CUSTOM = "#ff3048";

function store(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode — the choice just won't survive a restart */
  }
}

function stored(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** "poster" | "red" | "custom" — "red" until the user picks otherwise. */
export function getAccentMode() {
  const mode = stored(MODE_KEY);
  return ACCENT_MODES.includes(mode) ? mode : "red";
}

/** The user's picked colour as #rrggbb (AniFam red until they pick one). */
export function getCustomAccent() {
  const colour = stored(CUSTOM_KEY);
  return /^#[0-9a-f]{6}$/i.test(colour || "") ? colour.toLowerCase() : DEFAULT_CUSTOM;
}

/** Pick a mode; pass `colour` (#rrggbb) when the pick is a swatch/custom. */
export function setAccentMode(mode, colour) {
  if (!ACCENT_MODES.includes(mode)) return;
  if (/^#[0-9a-f]{6}$/i.test(colour || "")) store(CUSTOM_KEY, colour.toLowerCase());
  store(MODE_KEY, mode);
  applyAccent();
}

function luminance([r, g, b]) {
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const mix = (rgb, target, t) => rgb.map((v, i) => v + (target[i] - v) * t);
const rgba = ([r, g, b], a) =>
  `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;

// A tint can drive the accent only when it actually carries a hue: the
// default near-black, a near-white poster, or a grey (Death Note's
// fallback) would paint a dead accent, so those fall back to red.
function usableAccentSource(colour) {
  if (!colour || colour.toLowerCase() === DEFAULT_TINT) return null;
  const rgb = parseColour(colour);
  if (!rgb) return null;
  const max = Math.max(...rgb);
  const min = Math.min(...rgb);
  if (max < 56 || min > 232 || max - min < 24) return null;
  return rgb;
}

function deriveAccentVars(rgb, theme) {
  let accent = rgb;
  if (theme === "light") {
    // Darken toward black until text-ish uses clear 4.5:1 on white —
    // the same move the stylesheet makes from #ff3048 to #d92b31.
    for (let i = 0; i < 40 && contrast(accent, [255, 255, 255]) < 4.5; i++) {
      accent = mix(accent, [0, 0, 0], 0.07);
    }
    const soft = mix(accent, [0, 0, 0], 0.12);
    return {
      "--accent": rgbToHex(...accent),
      "--accent-soft": rgbToHex(...soft),
      "--accent-dim": rgba(accent, 0.1),
      "--accent-edge": rgba(accent, 0.45),
    };
  }
  // Dark: lift colours that would sink into the near-black page
  // (a deep violet poster, say) until they read at ~4:1.
  for (let i = 0; i < 40 && contrast(accent, [12, 10, 14]) < 4; i++) {
    accent = mix(accent, [255, 255, 255], 0.07);
  }
  const hex = rgbToHex(...accent);
  return {
    "--accent": hex,
    "--accent-soft": hex,
    // Muted selection wash: the colour sunk into the dark base, like the
    // stylesheet's grey-mauve --accent-dim but carrying the hue.
    "--accent-dim": `color-mix(in srgb, ${hex} 24%, #141014)`,
    "--accent-edge": rgba(accent, 0.35),
  };
}

/** Paint (or clear) the inline accent vars for the current mode/theme. */
export function applyAccent() {
  const root = document.documentElement;
  const mode = getAccentMode();
  let source = null;
  if (mode === "custom") source = usableAccentSource(getCustomAccent()) || parseColour(getCustomAccent());
  else if (mode === "poster") source = usableAccentSource(currentTint || stored(KEY));
  if (!source) {
    // Red mode, or poster mode with no usable tint: no inline vars, so
    // the stylesheet defaults stand exactly as before this round.
    for (const name of ACCENT_VARS) root.style.removeProperty(name);
    root.removeAttribute("data-accent-mode");
    return;
  }
  const vars = deriveAccentVars(source, resolvedTheme());
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
  root.setAttribute("data-accent-mode", mode);
}

// theme.js imports nothing, so listening here cannot cycle. The accent is
// theme-derived (light deepens, dark lifts), so a flip re-derives it.
// This module loads in <head> before app.js, so applying once here also
// means a returning custom/poster user never flashes AniFam red.
onThemeChange(() => applyAccent());
applyAccent();

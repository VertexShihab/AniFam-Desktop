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
let currentMeta = null; // { brightness, colour } of the current poster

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

// ytm-rs art::analyse, mirrored: vivid pixels (max > 0.45, score =
// sat^2 * (1-|max-0.75|) * smoothstep(0.45,0.6,max) > 0.05) are bucketed
// into 12 hue sectors; the strongest 3-bin group covering >= 1.5% of the
// poster wins, its score-weighted mean is lifted (max channel -> 220,
// gain cap 3.5) and washed toward white until luma >= 90. Greyscale
// posters get a neutral accent (210 dark / 140 pale); colourful-but-dull
// posters get their mean lifted gently and faded toward neutral.
// `data` is RGBA pixels of a 64x64 centre-square crop, like the sleeve.
export function analysePixels(data) {
  const smoothstep = (a, b, x) => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  const lift = (c, cap) => {
    const max = Math.max(c[0], c[1], c[2], 1);
    const k = Math.min(cap, Math.max(1, 220 / max));
    return c.map((v) => Math.min(255, Math.trunc(v * k)));
  };
  const sum = [0, 0, 0];
  const bins = Array.from({ length: 12 }, () => [0, 0, 0, 0, 0]);
  let n = 0, chroma = 0, bucketN = 0, brightness = 0;
  for (let i = 0; i < data.length; i += 4) {
    const rgb = [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
    sum[0] += rgb[0]; sum[1] += rgb[1]; sum[2] += rgb[2];
    n += 1;
    brightness += 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
    const max = Math.max(...rgb), min = Math.min(...rgb);
    chroma += max - min;
    if (max <= 0.45) continue;
    const sat = (max - min) / max;
    const score = sat * sat * (1 - Math.abs(max - 0.75)) * smoothstep(0.45, 0.6, max);
    if (score <= 0.05) continue;
    const d = max - min;
    let h;
    if (max === rgb[0]) h = (((rgb[1] - rgb[2]) / d) % 6 + 6) % 6;
    else if (max === rgb[1]) h = (rgb[2] - rgb[0]) / d + 2;
    else h = (rgb[0] - rgb[1]) / d + 4;
    const bin = bins[Math.min(11, Math.trunc(h / 6 * 12))];
    bin[0] += rgb[0] * score; bin[1] += rgb[1] * score; bin[2] += rgb[2] * score;
    bin[3] += score; bin[4] += 1;
    bucketN += 1;
  }
  const mean = sum.map((v) => v / n);
  const raw = Math.min(1, Math.max(0, chroma / n + bucketN / n * 0.35));
  const colour = smoothstep(0.05, 0.26, raw);
  const luma = 0.299 * mean[0] + 0.587 * mean[1] + 0.114 * mean[2];
  const neutral = luma > 0.6 ? 140 : 210;
  const group = (i) => {
    const g = [0, 0, 0, 0, 0];
    for (const d of [11, 0, 1]) {
      const bin = bins[(i + d) % 12];
      for (let c = 0; c < 5; c++) g[c] += bin[c];
    }
    return g;
  };
  let vivid = null;
  for (let i = 0; i < 12; i++) {
    const g = group(i);
    if (bins[i][3] * 4 < g[3] || g[4] / n < 0.015) continue;
    if (!vivid || g[3] > vivid[3]) vivid = g;
  }
  let accent;
  if (vivid) {
    accent = lift([vivid[0] / vivid[3] * 255, vivid[1] / vivid[3] * 255, vivid[2] / vivid[3] * 255], 3.5);
  } else if (colour <= 0) {
    accent = [neutral, neutral, neutral];
  } else {
    accent = lift(mean.map((v) => v * 255), 3.0);
    const keep = Math.min(1, colour * 2);
    if (keep < 1) accent = accent.map((v) => Math.trunc(neutral + (v - neutral) * keep));
  }
  // readable(): wash toward white until luma >= 90.
  const al = 0.299 * accent[0] + 0.587 * accent[1] + 0.114 * accent[2];
  const t = Math.min(1, Math.max(0, (90 - al) / (255 - al)));
  accent = accent.map((v) => Math.trunc(v + (255 - v) * t));
  const hex = rgbToHex(...accent);
  return { accent: hex, dominant: hex, colours: [hex], brightness: brightness / Math.max(1, n), colour };
}

// Canvas path (Rust unavailable): centre-square crop to 64x64, same math.
// Returns the palette object, or null when the canvas is CORS-tainted.
export function dominantFromImage(img) {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
  if (!side) return null;
  ctx.drawImage(img, ((img.naturalWidth || img.width) - side) / 2, ((img.naturalHeight || img.height) - side) / 2, side, side, 0, 0, 64, 64);
  try {
    return analysePixels(ctx.getImageData(0, 0, 64, 64).data);
  } catch {
    return null; // CORS-tainted canvas: fall back to the palette map.
  }
}

// ytm-rs readable_dim: bright art is darkened so shown brightness eases
// toward a 0.3 cap (knee 0.2); the shade gradient takes ~a third off, so
// shown = brightness * dim * (1 - 0.335). Returns the page dim to use.
export function pageDimFor(brightness) {
  const dim = 0.5;
  if (!Number.isFinite(brightness)) return dim;
  const shown = brightness * dim * (1 - 0.335);
  if (shown <= 0.2) return dim;
  const room = 0.3 - 0.2;
  const eased = 0.2 + room * (1 - Math.exp(-(shown - 0.2) / room));
  return dim * (eased / shown);
}

// Full palette for the theme: { accent, brightness, colour }.
export function samplePosterMeta(url, anime) {
  return new Promise((resolve) => {
    const fallback = () => resolve({ accent: fallbackColour(anime), brightness: null, colour: null });
    if (!url) return fallback();
    // Rust first: it fetches the poster bytes, so the cover host's missing
    // CORS headers cannot taint anything. A slow or failed fetch falls
    // through to the canvas path, then to the per-title palette.
    rustPalette(url).then((palette) => {
      if (palette) return resolve(palette);
      const img = new Image();
      img.crossOrigin = "anonymous";
      let done = false;
      const finish = (p) => { if (!done) { done = true; resolve(p || { accent: fallbackColour(anime), brightness: null, colour: null }); } };
      img.onload = () => finish(dominantFromImage(img));
      img.onerror = () => finish(null);
      img.src = url;
      setTimeout(() => finish(null), 4000); // never block navigation on a slow poster
    });
  });
}

// Hex-only form, kept for the player's ambient halo.
export function samplePoster(url, anime) {
  return samplePosterMeta(url, anime).then((p) => p.accent);
}

// Rust palette results, per poster URL — a hero that rotates back to a slide
// it already showed must not re-fetch its poster. Failures are cached too
// (null), so a host that blocks the fetch is not retried every 7 seconds.
const paletteCache = new Map();

function rustPalette(url) {
  if (paletteCache.has(url)) return Promise.resolve(paletteCache.get(url));
  const invoke = window.desktop?.posterPalette;
  if (typeof invoke !== "function") return Promise.resolve(null);
  const done = invoke(url)
    .then((p) => (p && typeof (p.accent || p.dominant) === "string"
      ? { accent: p.accent || p.dominant, brightness: p.brightness ?? null, colour: p.colour ?? null }
      : null))
    .catch(() => null);
  return Promise.race([
    done,
    new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
  ]).then((palette) => {
    paletteCache.set(url, palette);
    return palette;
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

/** Paint the tint. Works in both themes: dark gets the full wash,
 *  light gets the same hue as a soft pastel wash (v2.3.36 light,
 *  ported back in round 95; see styles-glass.css, which mixes --tint
 *  into --bg/--card at different strengths per theme). */
export function setTint(colour, meta) {
  const root = document.documentElement;
  currentTint = colour || null;
  currentMeta = meta || null;
  if (!colour) {
    root.style.removeProperty("--tint");
    root.style.removeProperty("--tint-rgb");
    root.style.removeProperty("--bg-dim");
    root.removeAttribute("data-tinted");
    applyAccent();
    return;
  }
  // Bright posters dim further (ytm-rs readable_dim), so white text keeps
  // its contrast over the backdrop; unknown brightness keeps dim 0.5.
  root.style.setProperty("--bg-dim", String(pageDimFor(meta?.brightness)));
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
    if (meta && Number.isFinite(meta.brightness)) localStorage.setItem(`${KEY}.meta`, JSON.stringify(meta));
    else localStorage.removeItem(`${KEY}.meta`);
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
  currentMeta = null;
  root.style.removeProperty("--tint");
  root.style.removeProperty("--tint-rgb");
  root.style.removeProperty("--bg-dim");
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
  // Round 46: the tint lagged the hero slide by the palette fetch
  // (0.5-1s). Paint a synchronous tint in the same frame as the
  // slide — the cached palette when this poster was sampled before,
  // otherwise the per-title fallback colour — then let the sampled
  // palette refine it when it lands.
  const cached = paletteCache.get(url);
  if (cached) setTint(cached.accent, cached);
  else setTint(fallbackColour(anime));
  const palette = await samplePosterMeta(url, anime);
  if (seq !== themeSeq) return;
  setTint(palette.accent, palette);
}

// Re-apply the stored tint after a theme flip (theme.js paints first).
// Returns true when a stored tint existed, so the caller can fall back to
// the default tint instead of leaving the page untinted.
export function reapplyStoredTint() {
  try {
    const colour = localStorage.getItem(KEY);
    if (colour) {
      let meta = null;
      try { meta = JSON.parse(localStorage.getItem(`${KEY}.meta`) || "null"); } catch { meta = null; }
      setTint(colour, meta);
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
// so "red" mode sees zero visual change. Modes:
//   "poster" accent derived from the current poster tint — the default
//            in both themes since R41 (light restored in R48); the
//            default near-black tint (no anime open) falls back to red
//            rather than painting a black accent.
//   "red"    AniFam red everywhere (explicit pick).
//   "custom" a colour the user picked in Settings.
// Derivation: in the light theme the colour is darkened until it clears
// ~4.5:1 on white (accent-soft is used as text, pre-R41 rule); in the
// dark theme the ytm-rs-derived accent stands as sampled.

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

/** "poster" | "red" | "custom" — "poster" until picked, in BOTH themes.
 *  History: pre-R41 the tint wash always followed the poster (pastel in
 *  light) but the accent defaulted to AniFam red, poster being opt-in;
 *  R41/v2.3.30 made poster the accent default in both themes; R47's
 *  light revert put light back to red-by-default. Round 48 (user,
 *  2026-12-12: "ager update a to chilo? oita dekhe back ano") restores
 *  poster detection as the light default on top of the R47 light look:
 *  an unpicked mode reads as "poster" again, the light derivation below
 *  stays the pre-R41 one (hue gate + darken to 4.5:1), and an explicit
 *  pick (stored red/custom/poster) is honoured in both themes. Dark is
 *  unchanged — its unpicked default was already "poster". */
export function getAccentMode() {
  const mode = stored(MODE_KEY);
  return ACCENT_MODES.includes(mode) ? mode : "poster";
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

// The poster accent drives the theme as ytm-rs derived it — including a
// neutral grey from a greyscale poster (ytm-rs never invents a hue).
// Only the idle default tint has no accent: that state is RED.
// Round 47: light keeps the pre-R41 rule — a tint drives the accent
// only when it carries a hue; near-black/near-white/grey fall back to
// red. The hue check runs only for light; dark keeps ytm-rs behaviour.
function usableAccentSource(colour, theme) {
  if (!colour || colour.toLowerCase() === DEFAULT_TINT) return null;
  const rgb = parseColour(colour);
  if (!rgb) return null;
  if (theme === "light") {
    const max = Math.max(...rgb);
    const min = Math.min(...rgb);
    if (max < 56 || min > 232 || max - min < 24) return null;
  }
  return rgb;
}

function deriveAccentVars(rgb, theme) {
  if (theme === "light") {
    // Round 47, pre-R41 derivation: darken toward black until text-ish
    // uses clear 4.5:1 on white — the same move the stylesheet makes
    // from #ff3048 to #d92b31. Soft is one step deeper again.
    let accent = rgb;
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
  // Dark: the accent stands as ytm-rs derived it (lifted + readable
  // luma >= 90 already); no extra contrast lift.
  const hex = rgbToHex(...rgb);
  return {
    "--accent": hex,
    "--accent-soft": hex,
    "--accent-dim": rgba(rgb, 0.18),
    "--accent-edge": rgba(rgb, 0.35),
  };
}

/** Paint (or clear) the inline accent vars for the current mode/theme. */
export function applyAccent() {
  const root = document.documentElement;
  const mode = getAccentMode();
  const theme = resolvedTheme();
  let source = null;
  if (mode === "custom") source = usableAccentSource(getCustomAccent(), theme) || parseColour(getCustomAccent());
  else if (mode === "poster") source = usableAccentSource(currentTint || stored(KEY), theme);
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

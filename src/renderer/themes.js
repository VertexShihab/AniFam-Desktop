// Curated theme presets (round 80, feature 1) — the marketplace-
// style gallery in Settings > Appearance. A preset is one tap for
// a whole look, built only from the mechanisms the app already
// has, so nothing about the poster system changes:
//
//   - the accent goes through accent.js exactly like a swatch pick
//     (setAccentMode("custom", colour)), which derives the light-
//     theme deepening and persists mode + colour itself;
//   - the background tint is the surface tokens (--bg/--bg-2/
//     --card/--raised) set as inline vars on <html>, the same way
//     accent.js paints --accent. Dark stays near-black in every
//     preset (the ytm-rs rule: colour is a wash, never a flood),
//     light stays near-white pastel, so text contrast is the
//     stock theme's in both. The player and detail hero pin their
//     own tokens on their subtrees and are untouched, and the
//     blurred-poster backdrop still plays over the tint.
//   - "Poster (default)" is the reset card: accent back to
//     following the poster, inline surface vars removed, the
//     exact stock look. It is also what a fresh install reads as.
//
// The applied preset id persists in anifam.theme-preset. The
// accent half reapplies at boot through accent.js; the surface
// vars reapply here at module load and on every theme flip
// (dark/light carry different values). store.js imports this
// module for its side effect because store.js is boot-loaded by
// app.js while settings.js is lazy — without that, a preset's
// background would only return once Settings first opened.
// Picking an accent by hand (chip/swatch/custom in Settings)
// clears the preset: the gallery then shows nothing applied
// rather than claiming a look the user has already changed.

import { getAccentMode, getCustomAccent, setAccentMode } from "./accent.js";
import { onThemeChange, resolvedTheme } from "./theme.js";

const KEY = "anifam.theme-preset";
const SURFACE_VARS = ["--bg", "--bg-2", "--card", "--raised"];

// dark/light surface sets per preset. Values sit one step off the
// stock tokens (dark --bg #0c0a0e / --card #1c1820, light --bg
// #f6f4f8 / --card #fcfbfd) toward the accent hue.
export const THEME_PRESETS = [
  {
    id: "poster",
    name: "Poster (default)",
    desc: "Accent and tint follow the anime you're viewing.",
    accent: null, // poster mode, no pinned colour, no surface vars
    dark: null,
    light: null,
    swatches: ["#0c0a0e", "#1c1820", "#8191dc", "#f6f4f8"],
  },
  {
    id: "crimson",
    name: "Crimson Noir",
    desc: "AniFam red over a warm near-black plum.",
    accent: "#ff3048",
    dark: { "--bg": "#0e0a0c", "--bg-2": "#160f13", "--card": "#1f161b", "--raised": "#2a1d24" },
    light: { "--bg": "#f8f3f5", "--bg-2": "#f0e6ea", "--card": "#fdfafb", "--raised": "#f3e9ed" },
    swatches: ["#0e0a0c", "#1f161b", "#ff3048", "#f8f3f5"],
  },
  {
    id: "violet",
    name: "Violet Dusk",
    desc: "Deep violet surfaces, bright violet accent.",
    accent: "#8b5cf6",
    dark: { "--bg": "#0b0a12", "--bg-2": "#120f1d", "--card": "#1a1628", "--raised": "#241d36" },
    light: { "--bg": "#f5f3fa", "--bg-2": "#ebe7f5", "--card": "#fcfbfe", "--raised": "#efeaf8" },
    swatches: ["#0b0a12", "#1a1628", "#8b5cf6", "#f5f3fa"],
  },
  {
    id: "ocean",
    name: "Deep Ocean",
    desc: "Blue-black depths with a clear-sky accent.",
    accent: "#2f9bff",
    dark: { "--bg": "#080d12", "--bg-2": "#0d141d", "--card": "#141e29", "--raised": "#1c2938" },
    light: { "--bg": "#f2f6fa", "--bg-2": "#e6eef6", "--card": "#fbfdff", "--raised": "#eaf1f8" },
    swatches: ["#080d12", "#141e29", "#2f9bff", "#f2f6fa"],
  },
  {
    id: "emerald",
    name: "Emerald Night",
    desc: "Forest-dark surfaces, fresh green accent.",
    accent: "#2fbf71",
    dark: { "--bg": "#08100c", "--bg-2": "#0d1711", "--card": "#14211a", "--raised": "#1c2d23" },
    light: { "--bg": "#f2f7f3", "--bg-2": "#e6f0e8", "--card": "#fbfdfb", "--raised": "#eaf3ec" },
    swatches: ["#08100c", "#14211a", "#2fbf71", "#f2f7f3"],
  },
  {
    id: "amber",
    name: "Amber Ember",
    desc: "Warm charcoal and a glowing amber accent.",
    accent: "#f5a301",
    dark: { "--bg": "#100c07", "--bg-2": "#181209", "--card": "#211a10", "--raised": "#2d2317" },
    light: { "--bg": "#f9f5ee", "--bg-2": "#f1e9da", "--card": "#fdfaf4", "--raised": "#f4ecdd" },
    swatches: ["#100c07", "#211a10", "#f5a301", "#f9f5ee"],
  },
  {
    id: "sakura",
    name: "Sakura",
    desc: "Soft pink accent over plum-dark surfaces.",
    accent: "#ff4da6",
    dark: { "--bg": "#100a0e", "--bg-2": "#180f16", "--card": "#22161f", "--raised": "#2e1e2a" },
    light: { "--bg": "#faf3f7", "--bg-2": "#f4e6ef", "--card": "#fefafc", "--raised": "#f7ebf2" },
    swatches: ["#100a0e", "#22161f", "#ff4da6", "#faf3f7"],
  },
  // Aeri-inspired colour presets (round 97): Aeri ships 30 theme
  // presets, most of them lyrics/player looks; the ones with a
  // real colour identity are ported here from their actual
  // assets/themes/presets/*.json accent + background.solid values.
  {
    id: "apple-music",
    name: "Apple Music",
    desc: "Apple Music pink-red over true black, from Aeri.",
    accent: "#fa586a",
    dark: { "--bg": "#000000", "--bg-2": "#0d0d0f", "--card": "#161618", "--raised": "#202023" },
    light: { "--bg": "#fbf7f8", "--bg-2": "#f3e8ea", "--card": "#ffffff", "--raised": "#f6ecee" },
    swatches: ["#000000", "#161618", "#fa586a", "#fbf7f8"],
  },
  {
    id: "appletify",
    name: "AppleTify",
    desc: "Apple Music meets Spotify: #fa243c on pure black.",
    accent: "#fa243c",
    dark: { "--bg": "#000000", "--bg-2": "#0a0a0a", "--card": "#141414", "--raised": "#1e1e1e" },
    light: { "--bg": "#faf7f7", "--bg-2": "#f2e7e8", "--card": "#ffffff", "--raised": "#f5ebec" },
    swatches: ["#000000", "#141414", "#fa243c", "#faf7f7"],
  },
  {
    id: "darky",
    name: "Darky",
    desc: "True-black frosted glass, Apple-style, from Aeri.",
    accent: "#fa586a",
    dark: { "--bg": "#000000", "--bg-2": "#08080a", "--card": "#101013", "--raised": "#19191d" },
    light: { "--bg": "#f7f7f8", "--bg-2": "#ebebee", "--card": "#ffffff", "--raised": "#f0f0f3" },
    swatches: ["#000000", "#101013", "#fa586a", "#f7f7f8"],
  },
  {
    id: "clarity",
    name: "Clarity",
    desc: "Clean glass with Spotify green, from Aeri.",
    accent: "#1db954",
    dark: { "--bg": "#0a0f0c", "--bg-2": "#101712", "--card": "#17211a", "--raised": "#202d24" },
    light: { "--bg": "#f3f8f4", "--bg-2": "#e4f0e7", "--card": "#fbfefc", "--raised": "#e9f4ec" },
    swatches: ["#0a0f0c", "#17211a", "#1db954", "#f3f8f4"],
  },
  {
    id: "fluent",
    name: "Fluent",
    desc: "Windows 11 Fluent surfaces #202020 / #f3f3f3.",
    accent: "#4cc2ff",
    dark: { "--bg": "#202020", "--bg-2": "#272727", "--card": "#2c2c2c", "--raised": "#383838" },
    light: { "--bg": "#f3f3f3", "--bg-2": "#e9e9e9", "--card": "#fbfbfb", "--raised": "#efefef" },
    swatches: ["#202020", "#2c2c2c", "#4cc2ff", "#f3f3f3"],
  },
  {
    id: "material3",
    name: "Material 3",
    desc: "Warm dark Material palette, peach accent, from Aeri.",
    accent: "#ffb4a9",
    dark: { "--bg": "#1a1110", "--bg-2": "#241816", "--card": "#2e201d", "--raised": "#3b2a26" },
    light: { "--bg": "#fdf6f4", "--bg-2": "#f7e8e3", "--card": "#fffaf8", "--raised": "#faede8" },
    swatches: ["#1a1110", "#2e201d", "#ffb4a9", "#fdf6f4"],
  },
  {
    id: "lyric-glow",
    name: "Lyric Glow",
    desc: "Dark stage #09090b with ice-blue glow, from Aeri.",
    accent: "#67d9ff",
    dark: { "--bg": "#09090b", "--bg-2": "#101014", "--card": "#17171d", "--raised": "#21212a" },
    light: { "--bg": "#f4f8fb", "--bg-2": "#e5eff6", "--card": "#fcfdfe", "--raised": "#eaf2f8" },
    swatches: ["#09090b", "#17171d", "#67d9ff", "#f4f8fb"],
  },
  {
    id: "graphite",
    name: "Graphite Mono",
    desc: "Neutral greys, no hue anywhere.",
    accent: "#c9c4d4",
    dark: { "--bg": "#0a0a0b", "--bg-2": "#121214", "--card": "#1a1a1d", "--raised": "#242428" },
    light: { "--bg": "#f5f5f6", "--bg-2": "#ececee", "--card": "#fcfcfd", "--raised": "#efeff1" },
    swatches: ["#0a0a0b", "#1a1a1d", "#c9c4d4", "#f5f5f6"],
  },
];

const byId = (id) => THEME_PRESETS.find((p) => p.id === id) || null;

function storedId() {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function storeId(id) {
  try {
    if (id) localStorage.setItem(KEY, id);
    else localStorage.removeItem(KEY);
  } catch {
    /* private mode — the preset just won't survive a restart */
  }
}

/** Paint (or clear) the inline surface vars for a preset in the
 *  currently resolved theme. Poster / no preset clears them, so
 *  the stylesheet tokens stand exactly as stock. */
function paintSurfaces(preset) {
  const root = document.documentElement;
  const vars = preset?.[resolvedTheme()] || null;
  for (const name of SURFACE_VARS) {
    if (vars?.[name]) root.style.setProperty(name, vars[name]);
    else root.style.removeProperty(name);
  }
  if (preset && preset.id !== "poster") root.dataset.themePreset = preset.id;
  else delete root.dataset.themePreset;
}

/** The preset the gallery should mark Applied, or null when the
 *  accent has been hand-picked since (the stored preset no longer
 *  describes the look). An untouched install reads as Poster. */
export function getAppliedPresetId() {
  const id = storedId();
  const preset = byId(id);
  if (!preset) return getAccentMode() === "poster" ? "poster" : null;
  if (preset.id === "poster") return getAccentMode() === "poster" ? "poster" : null;
  return getAccentMode() === "custom" && getCustomAccent() === preset.accent ? preset.id : null;
}

/** Apply a preset instantly and persist it. Poster resets to the
 *  stock poster-following look. */
export function applyThemePreset(id) {
  const preset = byId(id);
  if (!preset) return false;
  storeId(preset.id === "poster" ? null : preset.id);
  if (preset.id === "poster") setAccentMode("poster");
  else setAccentMode("custom", preset.accent);
  paintSurfaces(preset);
  return true;
}

/** Drop the preset without touching the accent — what a manual
 *  accent pick does, so surfaces return to stock while the
 *  hand-picked accent stands. */
export function clearThemePreset() {
  storeId(null);
  paintSurfaces(null);
}

// Boot + theme flips. Guarded so the preset table stays importable
// outside a DOM (node tests); in the app this runs once at load
// via store.js, before app.js paints a page.
if (typeof document !== "undefined") {
  // Only a preset that still describes the accent paints its
  // surfaces; a stale stored id (accent hand-picked elsewhere)
  // leaves the stock tokens standing.
  paintSurfaces(byId(getAppliedPresetId()));
  onThemeChange(() => paintSurfaces(byId(getAppliedPresetId())));
}

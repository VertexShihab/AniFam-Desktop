// Settings — a popup sheet over the app (#/settings), reached from
// the sidebar gear, the way ytm-rs does it (settings_sheet in
// ui/pages.rs, ~/workspace/ytm-rs-local). The page behind stays
// mounted and dimmed under a 0.45 scrim; a scrim click, the header
// X or Esc closes the sheet and returns to that page as it was.
// app.js owns the route and the backdrop; this module owns the sheet
// and announces the close ("anifam:settings-closed") so the router
// can restore the hash it came from.
//
// Geometry follows ytm-rs, one size down at the user's word: sheet
// centred, max 1020×760 (ytm-rs: 1180×860), 32px side margins and
// 20px at the bottom, sliding up 14px while fading in
// over 0.16s. ytm-rs clears its 44px title bar; AniFam's top bar is
// 56px (--topbar-h) and stays usable over the sheet — window
// controls, drag, search — so the sheet's room starts under it.
// Inside:
//   - a 236px category column on the left (glass 0.03 + hairline):
//     search box on top, then categories under group headings
//     (Watching / Look / App, after ytm-rs's Listening / Look /
//     Accounts / App), 32px rows, the selected row's icon in the
//     accent;
//   - a 56px header over the right pane: "Settings › Category" and
//     the close X at the right;
//   - one centred column (max 760px) of sections: a bold 17px heading
//     above a card of rows, rows split by hairlines, title and
//     description on the left, the control on the right. Only this
//     pane scrolls; the page behind never moves.
//   - search filters rows across every category at once, the way
//     ytm-rs does: every word must appear in the row, its section or
//     its category, and the section heading then names the category
//     on its right.
//   - under 860px wide the sheet fills the width under the top bar
//     and the categories become a page of their own, as in ytm-rs:
//     search + category list first, picking one opens its page with
//     a back chevron in the header.
// Colours, type and motion stay AniFam's: the poster accent in dark,
// the Glass Pill surfaces in light, Inter throughout, no emoji.

import { getAccentMode, getCustomAccent, setAccentMode } from "./accent.js";
import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, toast } from "./dom.js";
import { icon } from "./icons.js";
import { openSignIn } from "./modal.js";
import * as store from "./store.js";
import * as theme from "./theme.js";
import { THEME_PRESETS, applyThemePreset, clearThemePreset, getAppliedPresetId } from "./themes.js";
import { FONTS, DEFAULT_FONT, getFont, setFont, fontFamily } from "./fonts.js";
import { parseListImport, serializeListCsv, serializeListJson } from "./listio.js";
import { paintAppVersion, manualCheckForUpdates, appVersion } from "./updater.js";
import { buildLogReport, diagnosticsCounts, logFileName } from "./diagnostics.js";

/* Family mode (family.js): on by default, hides hentai/erotica
   titles from the catalogue; R/R+ action stays. Only an explicit
   off in this toggle disables it. */
import { FAMILY_MODE_KEY, isFamilyMode } from "./family.js";

// Where the user left Settings, kept across repaints (a failed account
// save, the auth refresh landing) so neither resets their place.
let activeTab = "playback";
let query = "";
// Set while the sheet is open, so a failed save can repaint it in
// place without a navigation.
let repaint = null;
// The sheet's overlay root while it is on screen (null when closed),
// and whether its close animation is already running.
let overlay = null;
let closing = false;
let closeTimer = 0;
// Narrow windows (<860px, ytm-rs's SETTINGS_NARROW): the categories
// are a page of their own and this says whether one is open. A fresh
// open in a narrow window starts back at the list.
let narrowPage = false;
const narrowMq = window.matchMedia("(max-width: 859px)");
// A setting changed that the page behind the sheet would show
// differently (family mode, episode order, a backup import, a full
// reset). The router re-renders the backdrop on close only then;
// everything else applies live or on the next play, so closing
// normally returns to the backdrop exactly as it was left.
let backdropDirty = false;
// Focus goes back where it was (usually the sidebar gear) on close.
let returnFocus = null;
// Account patches sent but not yet answered. The body rebuilds on
// every search keystroke and tab switch, so a toggle flipped a moment
// ago must still read as flipped before the server replies.
let pendingSettings = {};
// The backup card's last result line, kept across body rebuilds.
let backupStatus = null;
// The My List export/import row's last result line, same idea.
let listStatus = null;
// The Export logs row's last result line, same idea.
let logStatus = null;

const GROUPS = [
  ["Watching", [
    ["playback", "Playback", "playOutline"],
    ["subtitles", "Subtitles", "subtitles"],
    ["content", "Content", "shield"],
  ]],
  ["Look", [
    ["appearance", "Appearance", "droplet"],
    // Appearance's two big galleries live on their own pages under
    // it (user 2026-12-21: not everything crammed into Appearance) —
    // indented sub-rows in the nav, current pick shown beside them.
    ["themes", "Theme presets", "gridView", "sub"],
    ["fonts", "Font", "edit", "sub"],
  ]],
  ["App", [
    ["general", "General", "gear"],
    ["data", "My data", "download"],
    ["shortcuts", "Shortcuts", "keyboard"],
    ["about", "About", "info"],
  ]],
];
const TAB_LABEL = Object.fromEntries(GROUPS.flatMap(([, tabs]) => tabs.map(([id, label]) => [id, label])));
const TAB_ICON = Object.fromEntries(GROUPS.flatMap(([, tabs]) => tabs.map(([id, , ico]) => [id, ico])));
// One plain line per page, shown under its title in the column —
// what this page controls, before any card. No marketing copy.
const TAB_DESC = {
  playback: "Autoplay, quality, speed and how the picture fills the player.",
  subtitles: "Language and how subtitle text looks, with a live preview.",
  content: "What shows up in the catalogue on this computer.",
  appearance: "Theme, accent colour and motion. Applied the moment you pick it.",
  themes: "Curated looks that set accent and background tint together.",
  fonts: "One font for the whole app, in every theme.",
  general: "Sidebar, episode order and how AniFam behaves on Windows.",
  data: "Backups and your list, kept on this computer.",
  shortcuts: "Keyboard shortcuts for the app and the player.",
  about: "Version, updates and diagnostics for this install.",
};

/* ------------------------------- row pieces ------------------------------- */

// One settings row. `hay` is what search matches against: the title
// and description, plus any extra words the control itself carries
// (option names, "colour" for a swatch row, and so on). The section
// and category names are added by the search, as in ytm-rs.
function row(title, desc, control, { search = "", stack = false } = {}) {
  const node = el(
    "div",
    { class: "stg-row" + (stack ? " stack" : "") },
    el("span", { class: "pf-sw-text" }, el("b", {}, title), desc ? el("em", {}, desc) : null),
    el("div", { class: "stg-ctl" }, control)
  );
  return { node, hay: `${title} ${desc || ""} ${search}` };
}

// The ytm-rs switch: 44×26 pill, 20px knob, accent when on. It keeps
// the pf-sw class so gamepad navigation still reaches it by its label.
function toggleControl(checked, onChange, label) {
  const input = el("input", { type: "checkbox", "aria-label": label });
  input.checked = checked;
  input.onchange = () => onChange(input.checked);
  return el("label", { class: "pf-sw stg-sw" }, input, el("span", { class: "track" }));
}

const toggleRow = (title, desc, checked, onChange, opts) => {
  const control = toggleControl(checked, onChange, title);
  const r = row(title, desc, control, opts);
  // The whole row is the target, not just the 44px switch — but a
  // click on the switch itself must toggle once, not twice.
  r.node.classList.add("stg-row-toggle");
  r.node.addEventListener("click", (e) => {
    if (e.target.closest(".stg-sw")) return;
    const input = control.querySelector("input");
    input.checked = !input.checked;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  return r;
};

// A native select in this window opens its list and loses it again
// before the pointer can land on an option, so the choice is drawn
// here instead: one button, one small menu, and the same
// toggle-closed behaviour as every other panel in the app. Sized and
// shaped after ytm-rs's dropdown (36px, 10px radius, glass fill).
function dropdown(options, current, onPick, label) {
  const text = el("span");
  const chev = el("span", { class: "pf-dd-chev", html: icon("chevronDown", 14) });
  const btn = el(
    "button",
    { class: "pf-dd-btn stg-dd-btn", type: "button", "aria-haspopup": "listbox", "aria-expanded": "false", "aria-label": label },
    text,
    chev
  );
  const menu = el("div", { class: "pf-dd-menu stg-dd-menu", role: "listbox", hidden: "" });
  const wrap = el("div", { class: "pf-dd" }, btn, menu);
  let value = current;

  const items = options.map(([v, t]) =>
    el(
      "button",
      { class: "pf-dd-item", type: "button", role: "option", "data-value": v },
      el("span", {}, t),
      el("span", { class: "pf-dd-ok", html: icon("check", 14) })
    )
  );
  menu.append(...items);

  function mark() {
    text.textContent = (options.find(([v]) => v === value) || options[0])[1];
    for (const item of items) {
      const on = item.dataset.value === value;
      item.classList.toggle("on", on);
      item.setAttribute("aria-selected", on ? "true" : "false");
    }
    btn.setAttribute("aria-expanded", menu.hidden ? "false" : "true");
    wrap.dataset.open = menu.hidden ? "false" : "true";
  }
  const close = () => { menu.hidden = true; mark(); };
  btn.onclick = () => { menu.hidden = !menu.hidden; mark(); };
  for (const item of items) {
    item.onclick = () => {
      const next = item.dataset.value;
      close();
      if (next !== value) {
        value = next;
        mark();
        onPick(next);
      }
    };
  }

  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === "Escape" && !menu.hidden) { e.stopPropagation(); close(); btn.focus(); } };
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", onKey, true);
  // The body is rebuilt on tab switches and search keystrokes, so a
  // listener that outlived its row would keep calling into detached
  // nodes.
  const observer = new MutationObserver(() => {
    if (!wrap.isConnected) {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", onKey, true);
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  mark();
  return wrap;
}

// One choice out of a few short ones, sharing a recessed track.
function segmented(options, current, onPick, label) {
  const seg = el("div", { class: "pf-seg stg-seg", role: "group", "aria-label": label });
  let value = current;
  const chips = options.map(([v, t]) => {
    const chip = el("button", {
      class: "pf-seg-btn",
      type: "button",
      onclick: () => {
        if (v === value) return;
        value = v;
        mark();
        onPick(v);
      },
    }, t);
    chip.dataset.value = v;
    return chip;
  });
  function mark() {
    for (const chip of chips) {
      const on = chip.dataset.value === value;
      chip.classList.toggle("on", on);
      chip.setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  seg.append(...chips);
  mark();
  return seg;
}

/* --------------------------- device preferences --------------------------- */
/* Player preferences live in the exact object the player reads
   (anifam.player.prefs), so a change here applies to the next episode
   played and works for guests. The player re-reads them on open(). */
const PLAYER_PREFS_KEY = "anifam.player.prefs";

function playerPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PLAYER_PREFS_KEY)) || {};
  } catch {
    return {};
  }
}

function savePlayerPref(key, value) {
  try {
    localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify({ ...playerPrefs(), [key]: value }));
  } catch { /* a full quota is not worth interrupting settings for */ }
}

const setLocal = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch { /* ignore */ }
};

/* -------------------------------- sections -------------------------------- */
// Each builder returns the tab's sections: { title, note, rows }.
// Rows are built fresh on every body render, reading current state,
// so search keystrokes and tab switches can never show stale values.

function playbackSections(user, signedIn) {
  const accountRows = [];
  if (signedIn) {
    const settings = { ...(user?.settings || {}), ...pendingSettings };
    const save = async (patch) => {
      Object.assign(pendingSettings, patch);
      try {
        const res = await api.updateSettings(patch);
        if (res) {
          for (const k of Object.keys(patch)) delete pendingSettings[k];
          auth.applyUser({ ...(auth.getUser() || {}), settings: res });
        }
      } catch (e) {
        for (const k of Object.keys(patch)) delete pendingSettings[k];
        toast(e?.message || "Could not save that setting");
        repaint?.();
      }
    };
    const accountToggle = (key, label, hint) =>
      toggleRow(label, hint, !!settings[key], (on) => save({ [key]: on }));
    accountRows.push(
      accountToggle("auto_play", "Auto play", "Start the episode the moment the player opens."),
      accountToggle("auto_next", "Auto next episode", "Roll straight into the next episode when one ends."),
      accountToggle("auto_skip", "Auto skip intro and outro", "Jump past the opening and ending when timestamps exist."),
      row(
        "Preferred audio",
        "Which track the player opens with.",
        dropdown(
          [["sub", "Subtitled"], ["dub", "Dubbed"]],
          settings.preferred_track === "dub" ? "dub" : "sub",
          (next) => save({ preferred_track: next }),
          "Preferred audio"
        ),
        { search: "subtitled dubbed sub dub track language" }
      )
    );
  } else {
    accountRows.push(
      row(
        "Playback settings",
        "Sign in to change playback settings — your audio and autoplay choices travel with your account.",
        el("button", { class: "btn primary", type: "button", onclick: () => openSignIn() }, "Sign in"),
        { search: "sign in account auto play auto next skip audio subtitled dubbed" }
      )
    );
  }

  // The same values the player's own menu writes (player.js SPEEDS /
  // ASPECTS), surfaced here so they can be set without opening an
  // episode first.
  const prefs = playerPrefs();
  const speeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  const speed = speeds.includes(prefs.speed) ? prefs.speed : 1;
  const aspects = [
    ["fit", "Fit Screen"],
    ["stretch", "Stretch"],
    ["crop", "Crop"],
    ["16:9", "16:9"],
    ["4:3", "4:3"],
    ["21:9", "21:9"],
  ];
  const aspect = aspects.some(([v]) => v === prefs.aspect) ? prefs.aspect : "fit";

  return [
    { title: signedIn ? "Your account" : "Playback", rows: accountRows },
    {
      title: "Player",
      rows: [
        row(
          "Default quality cap",
          "The highest quality Auto will use. A manual pick in the player can still go above it.",
          dropdown(
            [["auto", "Auto"], ["1080", "1080p"], ["720", "720p"], ["480", "480p"], ["360", "360p"]],
            [1080, 720, 480, 360].includes(prefs.qualityCap) ? String(prefs.qualityCap) : "auto",
            (next) => savePlayerPref("qualityCap", next === "auto" ? null : Number(next)),
            "Default quality cap"
          ),
          { search: "quality cap maximum resolution 1080 720 480 360 auto data" }
        ),
        row(
          "Playback speed",
          "The speed every episode starts at. The player can still change it mid-episode.",
          dropdown(
            speeds.map((s) => [String(s), s === 1 ? "Normal" : `${s}×`]),
            String(speed),
            (next) => savePlayerPref("speed", Number(next)),
            "Playback speed"
          ),
          { search: "speed rate faster slower normal" }
        ),
        row(
          "Aspect ratio",
          "How the picture fills the player. Only Crop cuts the picture.",
          dropdown(aspects, aspect, (next) => savePlayerPref("aspect", next), "Aspect ratio"),
          { search: "aspect ratio fit stretch crop screen picture" }
        ),
        toggleRow(
          "Volume normalization",
          "Keeps loud and quiet scenes at the same level.",
          prefs.volNorm === true,
          (on) => savePlayerPref("volNorm", on),
          { search: "sound audio loud quiet" }
        ),
        toggleRow(
          "Ambient glow",
          "Washes the edges of the picture in the colour of the scene.",
          prefs.ambient === true,
          (on) => savePlayerPref("ambient", on),
          { search: "ambient glow color colour edges" }
        ),
        toggleRow(
          "Thumbnail preview",
          "Shows a frame preview while you hover or drag on the seekbar.",
          prefs.seekPreview !== false,
          (on) => savePlayerPref("seekPreview", on),
          { search: "thumbnail preview seekbar hover frame" }
        ),
      ],
    },
  ];
}

function subtitleSections() {
  // The player's subtitle style object (player.js SUB_STYLE), same
  // options and defaults; the player applies it on the next episode.
  const prefs = playerPrefs();
  const style = { size: "m", color: "white", edge: "shadow", bg: "soft", ...(prefs.subStyle || {}) };
  const saveStyle = (patch) => { Object.assign(style, patch); savePlayerPref("subStyle", { ...style }); };
  const pos = Number.isFinite(Number(prefs.subPos)) && prefs.subPos != null
    ? Math.max(8, Math.min(92, Math.round(Number(prefs.subPos))))
    : 84;

  const colours = [
    ["white", "White", "#ffffff"],
    ["yellow", "Yellow", "#ffe14d"],
    ["cyan", "Cyan", "#7ee8ff"],
    ["green", "Green", "#a6f28f"],
  ];
  let paintPreviewRef = null;
  const swatches = el("div", { class: "stg-sub-swatches", role: "group", "aria-label": "Subtitle colour" });
  const paintSwatches = () => {
    for (const sw of swatches.children) {
      const on = sw.dataset.value === style.color;
      sw.classList.toggle("on", on);
      sw.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };
  for (const [value, label, hex] of colours) {
    const sw = el(
      "button",
      {
        class: "ac-sw stg-sub-sw",
        type: "button",
        title: label,
        "aria-label": `Subtitle colour ${label}`,
        style: `--sw:${hex}`,
        onclick: () => { style.color = value; saveStyle({ color: value }); paintSwatches(); paintPreviewRef?.(); },
      },
      el("span", { class: "ac-sw-ok", html: icon("check", 13) })
    );
    sw.dataset.value = value;
    swatches.append(sw);
  }
  paintSwatches();

  // Position stepper: the same 4% step and 8–92 range the player's
  // subtitle panel uses (SUB_POS_* in player.js).
  const posValue = el("span", { class: "stg-step-value", "aria-live": "polite" }, `${pos}%`);
  let currentPos = pos;
  const stepPos = (next) => {
    currentPos = Math.max(8, Math.min(92, next));
    posValue.textContent = `${currentPos}%`;
    savePlayerPref("subPos", currentPos);
    paintPreviewRef?.();
  };
  const stepper = el(
    "div",
    { class: "stg-stepper", role: "group", "aria-label": "Subtitle position" },
    el("button", { class: "stg-step-btn", type: "button", "aria-label": "Move subtitles up", onclick: () => stepPos(currentPos - 4) }, "−"),
    posValue,
    el("button", { class: "stg-step-btn", type: "button", "aria-label": "Move subtitles down", onclick: () => stepPos(currentPos + 4) }, "+")
  );

  // Live preview: a dark frame with one subtitle line wearing the
  // exact size / colour / outline / backdrop / position picked
  // below, so the style is judged here, not mid-episode. Values
  // mirror player.js's cue rendering (size scale, edge, bg).
  const previewLine = el("span", { class: "stg-sub-preview-line" }, "The journey begins at dawn.");
  const previewFrame = el(
    "div",
    { class: "stg-sub-preview", "aria-hidden": "true" },
    el("span", { class: "stg-sub-preview-tag" }, "Preview"),
    previewLine
  );
  const paintPreview = () => {
    const hex = (colours.find(([v]) => v === style.color) || colours[0])[2];
    const scale = { s: 0.82, m: 1, l: 1.22, xl: 1.48 }[style.size] || 1;
    previewLine.style.color = hex;
    previewLine.style.fontSize = `${Math.round(17 * scale)}px`;
    previewLine.style.textShadow =
      style.edge === "shadow"
        ? "0 1px 3px rgba(0,0,0,.9), 0 0 8px rgba(0,0,0,.65)"
        : style.edge === "outline"
          ? "-1px 0 0 #000, 1px 0 0 #000, 0 -1px 0 #000, 0 1px 0 #000"
          : "none";
    previewLine.style.background =
      style.bg === "solid" ? "rgba(0,0,0,.88)" : style.bg === "soft" ? "rgba(0,0,0,.55)" : "transparent";
    previewLine.style.bottom = `${Math.max(4, 100 - currentPos)}%`;
  };
  // Every style control repaints the preview as it saves.
  const saveStylePaint = (patch) => { saveStyle(patch); paintPreview(); };
  paintPreviewRef = paintPreview;
  paintPreview();
  const previewRow = {
    node: el("div", { class: "stg-row stack stg-sub-preview-row" },
      el("div", { class: "stg-ctl" }, previewFrame)),
    hay: "subtitle preview sample look",
  };

  return [
    {
      title: "Language",
      rows: [
        row(
          "Default language",
          "Which subtitle track an episode opens with, when that language is available.",
          dropdown(
            [["", "Last used"], ["off", "Off"], ["en", "English"], ["es", "Spanish"], ["pt", "Portuguese"], ["fr", "French"], ["de", "German"], ["it", "Italian"], ["ru", "Russian"], ["ar", "Arabic"], ["hi", "Hindi"], ["bn", "Bengali"], ["id", "Indonesian"], ["vi", "Vietnamese"], ["th", "Thai"], ["ja", "Japanese"], ["ko", "Korean"], ["zh", "Chinese"]],
            typeof prefs.subDefaultLang === "string" ? prefs.subDefaultLang : "",
            (next) => savePlayerPref("subDefaultLang", next),
            "Subtitle default language"
          ),
          { search: "subtitle default language english off last used track" }
        ),
      ],
    },
    {
      title: "Style",
      note: "Delay stays per anime, in the player's subtitle panel.",
      rows: [
        previewRow,
        row(
          "Size",
          "How large the subtitle text is.",
          segmented([["s", "S"], ["m", "M"], ["l", "L"], ["xl", "XL"]], style.size, (v) => saveStylePaint({ size: v }), "Subtitle size"),
          { search: "subtitle size text large small" }
        ),
        row("Colour", "The colour of the subtitle text.", swatches, {
          search: "subtitle colour color white yellow cyan green",
        }),
        row(
          "Outline",
          "What separates the text from the picture behind it.",
          segmented([["off", "None"], ["shadow", "Shadow"], ["outline", "Outline"]], style.edge, (v) => saveStylePaint({ edge: v }), "Subtitle outline"),
          { search: "subtitle outline shadow edge" }
        ),
        row(
          "Backdrop",
          "A box behind the subtitle line.",
          segmented([["off", "Off"], ["soft", "Box"], ["solid", "Solid"]], style.bg, (v) => saveStylePaint({ bg: v }), "Subtitle backdrop"),
          { search: "subtitle backdrop background box" }
        ),
        row(
          "Position",
          "How far down the frame the subtitle line sits.",
          stepper,
          { search: "subtitle position height up down" }
        ),
      ],
    },
  ];
}

function contentSections() {
  return [
    {
      title: "Catalogue",
      note: "Applies to Home, search, genres and direct play on this computer.",
      rows: [
        toggleRow(
          "Family mode",
          "On by default. Hides hentai and erotica titles and blocks their direct play; action and other 18+ titles stay.",
          isFamilyMode(),
          (on) => { setLocal(FAMILY_MODE_KEY, on ? "1" : "0"); backdropDirty = true; },
          { search: "family mode kids children safe filter content" }
        ),
      ],
    },
  ];
}

function appearanceSections(part = "appearance") {
  const themeRow = row(
    "Theme",
    "Auto follows your Windows setting.",
    segmented(
      [["auto", "Auto"], ["dark", "Dark"], ["light", "Light"]],
      theme.getTheme(),
      (v) => theme.setTheme(v),
      "Theme"
    ),
    { search: "theme auto dark light appearance" }
  );

  /* Accent colour: two mode chips (poster tint follows the anime on
     screen and is the default in both themes; AniFam red pins the
     classic colour) plus a swatch row — picking any swatch or the
     custom colour pins that colour as the accent. Everything applies
     instantly via accent.js inline vars and is kept in localStorage,
     so guests get it too. */
  const PRESETS = [
    ["#ff3048", "Red"],
    ["#ff7a00", "Orange"],
    ["#f5b301", "Amber"],
    ["#2fbf71", "Green"],
    ["#12b5a5", "Teal"],
    ["#2f7bff", "Blue"],
    ["#7b2ff7", "Violet"],
    ["#ff4da6", "Pink"],
  ];
  const accentStatus = el("em", {});
  const modeChips = [
    ["poster", "Poster tint (auto)", "linear-gradient(135deg,#8191dc,#8b5cf6)"],
    ["red", "AniFam red", "#ff3048"],
  ].map(([mode, label, dot]) => {
    const chip = el(
      "button",
      { class: "ac-chip", type: "button", onclick: () => pickAccent(mode) },
      el("span", { class: "ac-dot", style: `background:${dot}` }),
      el("span", {}, label)
    );
    chip.dataset.mode = mode;
    return chip;
  });
  const swatches = PRESETS.map(([colour, label]) => {
    const sw = el(
      "button",
      {
        class: "ac-sw",
        type: "button",
        title: `${label} ${colour}`,
        "aria-label": `Accent colour ${label}`,
        style: `--sw:${colour}`,
        onclick: () => pickAccent("custom", colour),
      },
      el("span", { class: "ac-sw-ok", html: icon("check", 13) })
    );
    sw.dataset.colour = colour;
    return sw;
  });
  const customInput = el("input", {
    type: "color",
    class: "ac-custom-input",
    "aria-label": "Custom accent colour",
  });
  customInput.value = getCustomAccent();
  customInput.oninput = () => pickAccent("custom", customInput.value);
  const customSwatch = el(
    "label",
    { class: "ac-sw ac-custom", title: "Custom colour" },
    customInput,
    el("span", { class: "ac-sw-ok", html: icon("check", 13) }),
    el("span", { class: "ac-custom-ico", html: icon("droplet", 14) })
  );
  function markAccent() {
    const mode = getAccentMode();
    const custom = getCustomAccent();
    for (const chip of modeChips) {
      const on = chip.dataset.mode === mode;
      chip.classList.toggle("on", on);
      chip.setAttribute("aria-pressed", on ? "true" : "false");
    }
    let presetHit = false;
    for (const sw of swatches) {
      const on = mode === "custom" && sw.dataset.colour === custom;
      presetHit ||= on;
      sw.classList.toggle("on", on);
      sw.setAttribute("aria-pressed", on ? "true" : "false");
    }
    customSwatch.classList.toggle("on", mode === "custom" && !presetHit);
    customSwatch.style.setProperty("--sw", custom);
    if (customInput.value !== custom) customInput.value = custom;
    accentStatus.textContent =
      mode === "poster"
        ? "Following the poster of the anime you're viewing."
        : mode === "custom"
          ? `Pinned to ${custom}.`
          : "The classic AniFam red, everywhere.";
  }
  // Assigned by the preset gallery below; a hand-picked accent
  // clears any applied preset (surfaces back to stock) and the
  // gallery repaints so no card claims a look already changed.
  let markGallery = () => {};
  function pickAccent(mode, colour) {
    clearThemePreset();
    setAccentMode(mode, colour);
    markAccent();
    markGallery();
  }
  markAccent();

  const accentNode = el(
    "div",
    { class: "stg-row stack" },
    el("span", { class: "pf-sw-text" }, el("b", {}, "Accent colour"), accentStatus),
    el(
      "div",
      { class: "stg-ctl stg-accent" },
      el("div", { class: "ac-modes", role: "group", "aria-label": "Accent mode" }, ...modeChips),
      el(
        "div",
        { class: "ac-swatches", role: "group", "aria-label": "Accent colour presets" },
        ...swatches,
        customSwatch
      )
    )
  );
  const accentRow = {
    node: accentNode,
    hay: "Accent colour color poster tint auto anifam red custom preset",
  };

  /* Theme preset gallery (themes.js): marketplace-style cards,
     one tap applies accent + background tint together and
     persists. The preview is a miniature of the look — dark
     surface, accent pill, light chip — drawn from the preset's
     own colours, so it reads the same in both themes. Poster
     (default) is the reset back to the stock poster-following
     look. */
  const galleryCards = THEME_PRESETS.map((preset) => {
    const applyBtn = el("button", { class: "btn small thm-apply", type: "button" }, "Apply");
    const card = el(
      "div",
      { class: "thm-card", "data-preset": preset.id },
      el(
        "div",
        {
          class: "thm-preview",
          "aria-hidden": "true",
          style: preset.id === "poster"
            ? "background:linear-gradient(135deg,#17121f 0%,#1f161b 45%,#141e29 100%)"
            : `background:linear-gradient(135deg,${preset.dark["--bg"]} 0%,${preset.dark["--card"]} 100%)`,
        },
        el("span", { class: "thm-preview-bar" }),
        el("span", { class: "thm-preview-line wide" }),
        el("span", { class: "thm-preview-line" }),
        el(
          "span",
          {
            class: "thm-preview-pill",
            style: `background:${preset.accent || "#8191dc"}`,
          }
        ),
        el(
          "span",
          {
            class: "thm-preview-light",
            style: `background:${preset.light?.["--bg"] || "#f6f4f8"}`,
          },
          el("span", { style: `background:${preset.accent || "#8191dc"}` })
        )
      ),
      el(
        "div",
        { class: "thm-meta" },
        el("b", {}, preset.name),
        el("em", {}, preset.desc)
      ),
      el(
        "div",
        { class: "thm-foot" },
        el(
          "span",
          { class: "thm-swatches", "aria-hidden": "true" },
          ...preset.swatches.map((c) => el("span", { class: "thm-swatch", style: `background:${c}` }))
        ),
        applyBtn
      )
    );
    const apply = () => {
      applyThemePreset(preset.id);
      markAccent();
      markGallery();
      const v = document.querySelector('.stg-nav-row[data-tab="themes"] .stg-nav-value');
      if (v) v.textContent = preset.name.replace(" (default)", "");
    };
    applyBtn.onclick = apply;
    // The whole card is the tap target, marketplace-style; the
    // button stays for keyboard and screen-reader users.
    card.onclick = (e) => {
      if (e.target !== applyBtn) apply();
    };
    return { preset, card, applyBtn };
  });
  markGallery = () => {
    const applied = getAppliedPresetId();
    for (const { preset, card, applyBtn } of galleryCards) {
      const on = preset.id === applied;
      card.classList.toggle("on", on);
      applyBtn.disabled = on;
      applyBtn.classList.toggle("primary", on);
      applyBtn.textContent = on ? "Applied" : "Apply";
      applyBtn.setAttribute("aria-pressed", on ? "true" : "false");
      applyBtn.setAttribute(
        "aria-label",
        on ? `${preset.name} theme applied` : `Apply ${preset.name} theme`
      );
    }
  };
  markGallery();

  const galleryNode = el(
    "div",
    { class: "stg-row stack" },
    el(
      "span",
      { class: "pf-sw-text" },
      el("b", {}, "Curated presets"),
      el(
        "em",
        {},
        "One tap sets the accent and the background tint together, in dark and light. " +
          "Poster (default) hands the colour back to the anime you're viewing."
      )
    ),
    el(
      "div",
      { class: "stg-ctl" },
      el("div", { class: "thm-grid", role: "group", "aria-label": "Theme presets" },
        ...galleryCards.map(({ card }) => card))
    )
  );
  const galleryRow = {
    node: galleryNode,
    hay: `Theme presets marketplace gallery apply ${THEME_PRESETS.map((p) => p.name).join(" ")}`,
  };

  /* Font picker (fonts.js): one face for the whole app — dark,
     light and every theme preset. Each card previews in its own
     face; DM Sans is the default. Applies instantly, persisted. */
  const fontCards = FONTS.map((font) => {
    const applyBtn = el("button", { class: "btn small thm-apply", type: "button" }, "Apply");
    const card = el(
      "div",
      { class: "thm-card fnt-card", "data-font": font.id, style: `font-family:${fontFamily(font.id)}` },
      el("div", { class: "fnt-preview", "aria-hidden": "true" },
        el("span", { class: "fnt-aa" }, "Aa"),
        el("span", { class: "fnt-sample" }, "Continue Watching · EP 12")
      ),
      el("div", { class: "thm-meta" },
        el("b", {}, font.id === DEFAULT_FONT ? `${font.name} (default)` : font.name),
        el("em", {}, font.desc)
      ),
      el("div", { class: "thm-foot" }, el("span", {}), applyBtn)
    );
    const apply = () => {
      setFont(font.id);
      markFonts();
      const v = document.querySelector('.stg-nav-row[data-tab="fonts"] .stg-nav-value');
      if (v) v.textContent = font.name;
    };
    applyBtn.onclick = apply;
    card.onclick = (e) => { if (e.target !== applyBtn) apply(); };
    return { font, card, applyBtn };
  });
  function markFonts() {
    const applied = getFont();
    for (const { font, card, applyBtn } of fontCards) {
      const on = font.id === applied;
      card.classList.toggle("on", on);
      applyBtn.disabled = on;
      applyBtn.classList.toggle("primary", on);
      applyBtn.textContent = on ? "Applied" : "Apply";
      applyBtn.setAttribute("aria-pressed", on ? "true" : "false");
      applyBtn.setAttribute("aria-label", on ? `${font.name} font applied` : `Apply ${font.name} font`);
    }
  }
  markFonts();
  const fontNode = el(
    "div",
    { class: "stg-row stack" },
    el("span", { class: "pf-sw-text" },
      el("b", {}, "App font"),
      el("em", {}, "One font for the whole app, in dark, light and every theme. DM Sans is the default.")
    ),
    el("div", { class: "stg-ctl" },
      el("div", { class: "thm-grid", role: "group", "aria-label": "App font" },
        ...fontCards.map(({ card }) => card)))
  );
  const fontRow = {
    node: fontNode,
    hay: `Font typeface app font ${FONTS.map((f) => f.name).join(" ")}`,
  };

  // Jump rows on the Appearance page itself: the current pick and a
  // chevron into the sub-page, so the galleries are discoverable
  // without scrolling one long page.
  const jumpRow = (tab, title, value) => {
    const node = el(
      "button",
      {
        class: "stg-link-row",
        type: "button",
        onclick: () => document.querySelector(`.stg-nav-row[data-tab="${tab}"]`)?.click(),
      },
      el("span", { class: "pf-sw-text" }, el("b", {}, title)),
      el("span", { class: "stg-link-value" }, value),
      el("span", { class: "stg-link-chev", "aria-hidden": "true", html: icon("chevronRight", 15) })
    );
    return { node, hay: "customize look" };
  };
  const appliedPreset = THEME_PRESETS.find((p) => p.id === getAppliedPresetId());
  const appliedFont = FONTS.find((f) => f.id === getFont());

  const sections = {
    appearance: [
    {
      title: "Appearance",
      note: "Kept on this computer and applied the moment you pick it.",
      rows: [
        themeRow,
        accentRow,
        toggleRow(
          "Reduce motion",
          "Calmer transitions and no decorative movement.",
          document.body.classList.contains("reduce-motion"),
          (checked) => {
            document.body.classList.toggle("reduce-motion", checked);
            setLocal("anifam.reduce-motion", checked ? "1" : "0");
          },
          { search: "reduce motion animation transitions calm" }
        ),
      ],
    },
    {
      title: "Customize",
      rows: [
        jumpRow("themes", "Theme presets", appliedPreset?.name || "Poster (default)"),
        jumpRow("fonts", "Font", appliedFont?.name || "DM Sans"),
      ],
    },
    ],
    themes: [
    {
      title: "Theme presets",
      note: "Applies instantly in dark and light, and stays until you pick another.",
      rows: [galleryRow],
    },
    ],
    fonts: [
    {
      title: "Font",
      note: "One font for the whole app — every theme, the player and picture-in-picture.",
      rows: [fontRow],
    },
    ],
  };
  return sections[part] || sections.appearance;
}

/* Reset every device setting back to its default. Account, My List,
   watch progress and downloads are data, not settings, and stay. */
function resetRow() {
  const btn = el("button", { class: "btn", type: "button" }, "Reset all settings");
  let armed = false;
  btn.onclick = async () => {
    if (!armed) {
      armed = true;
      btn.textContent = "Reset everything?";
      btn.classList.add("danger");
      setTimeout(() => {
        if (!armed) return;
        armed = false;
        btn.textContent = "Reset all settings";
        btn.classList.remove("danger");
      }, 4000);
      return;
    }
    armed = false;
    const keys = [
      PLAYER_PREFS_KEY, FAMILY_MODE_KEY, "anifam.theme", "anifam.accent",
      "anifam.accent.meta", "anifam.accent.bg", "anifam.accent-mode",
      "anifam.accent-custom", "anifam.theme-preset", "anifam.font", "anifam.reduce-motion", "anifam.sidebar-state",
      "anifam.ep-sort", "anifam.start-with-windows", "anifam.close-to-tray",
    ];
    try {
      for (const k of keys) localStorage.removeItem(k);
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (k?.startsWith("anifam.subdelay.")) localStorage.removeItem(k);
      }
    } catch { /* ignore */ }
    try { await window.desktop?.setAutostart?.(false); } catch { /* ignore */ }
    try { await window.desktop?.setCloseToTray?.(false); } catch { /* ignore */ }
    document.body.classList.remove("reduce-motion");
    document.documentElement.classList.remove("sidebar-collapsed");
    theme.setTheme("auto");
    setFont(DEFAULT_FONT);
    clearThemePreset();
    setAccentMode("poster");
    backdropDirty = true;
    toast("Settings reset");
    repaint?.();
  };
  return row(
    "Reset all settings",
    "Back to defaults on this computer. Your account, list, progress and downloads stay.",
    btn,
    { search: "reset all settings defaults restore clear" }
  );
}

function generalSections() {
  const collapsed = document.documentElement.classList.contains("sidebar-collapsed");
  let episodeOrder = "asc";
  try {
    episodeOrder = localStorage.getItem("anifam.ep-sort") === "desc" ? "desc" : "asc";
  } catch { /* ignore */ }
  return [
    {
      title: "App",
      rows: [
        toggleRow(
          "Collapse sidebar",
          "Show the sidebar as an icon rail instead of labelled rows.",
          collapsed,
          (on) => {
            document.documentElement.classList.toggle("sidebar-collapsed", on);
            setLocal("anifam.sidebar-state", on ? "collapsed" : "expanded");
            // Keep the sidebar's own toggle painted to match, the
            // same three things app.js paints on its click.
            const btn = document.getElementById("sidebar-toggle");
            const ico = document.getElementById("sidebar-toggle-ico");
            if (ico) ico.innerHTML = icon(on ? "chevronRight" : "chevronLeft", 18);
            if (btn) {
              btn.title = on ? "Expand sidebar (Ctrl+B)" : "Collapse sidebar (Ctrl+B)";
              btn.setAttribute("aria-label", on ? "Expand sidebar" : "Collapse sidebar");
              btn.setAttribute("aria-expanded", String(!on));
              const label = btn.querySelector(".nav-label");
              if (label) label.textContent = on ? "Expand" : "Collapse";
            }
          },
          { search: "collapse sidebar rail navigation icons" }
        ),
        row(
          "Episode order",
          "Which end of the episode list an anime page opens with.",
          segmented(
            [["asc", "First first"], ["desc", "Latest first"]],
            episodeOrder,
            (v) => { setLocal("anifam.ep-sort", v); backdropDirty = true; },
            "Episode order"
          ),
          { search: "episode order sort latest first newest oldest list" }
        ),
      ],
    },
    {
      title: "Windows",
      rows: [
        toggleRow(
          "Start with Windows",
          "Open AniFam when you sign in to Windows.",
          localStorage.getItem("anifam.start-with-windows") === "1",
          async (on) => {
            setLocal("anifam.start-with-windows", on ? "1" : "0");
            try {
              await window.desktop?.setAutostart?.(on);
            } catch {
              setLocal("anifam.start-with-windows", on ? "0" : "1");
              toast("Could not change the Windows startup setting");
              repaint?.();
            }
          },
          { search: "start windows startup sign in boot autostart launch" }
        ),
        toggleRow(
          "Close to tray",
          "Closing the window keeps AniFam in the system tray instead of quitting.",
          localStorage.getItem("anifam.close-to-tray") === "1",
          async (on) => {
            setLocal("anifam.close-to-tray", on ? "1" : "0");
            try {
              await window.desktop?.setCloseToTray?.(on);
            } catch {
              setLocal("anifam.close-to-tray", on ? "0" : "1");
              toast("Could not change the tray setting");
              repaint?.();
            }
          },
          { search: "close tray system tray quit hide background" }
        ),
      ],
    },
    {
      title: "Reset",
      rows: [resetRow()],
    },
  ];
}

function dataSections(user, signedIn) {
  /* My List + watch progress live only on this PC, so they can be
     exported to a JSON backup and imported back. Export downloads
     the file; import reads one back through the file picker and
     merges it — existing entries always win, so an import can only
     add what is missing. */
  const status = el(
    "p",
    { class: "stg-note" },
    backupStatus || "Export before reinstalling — your list and progress do not travel with your account."
  );
  const setStatus = (text) => {
    backupStatus = text;
    status.textContent = text;
  };

  const doExport = () => {
    const data = store.exportBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const a = el("a", { href: url, download: `anifam-backup-${stamp}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    const nProgress = Object.keys(data.progress).length;
    setStatus(
      `Backup downloaded — ${data.list.length} list item${data.list.length === 1 ? "" : "s"}, ` +
      `${nProgress} progress ${nProgress === 1 ? "entry" : "entries"}.`
    );
  };

  const fileInput = el("input", { type: "file", accept: ".json,application/json", class: "bk-file", "aria-label": "Choose a backup file" });
  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const r = store.importBackup(data);
      const skipped = r.skippedList + r.skippedProgress;
      setStatus(
        `Imported ${r.addedList} new list item${r.addedList === 1 ? "" : "s"} and ` +
        `${r.addedProgress} progress ${r.addedProgress === 1 ? "entry" : "entries"}` +
        (skipped ? ` — ${skipped} already here, left untouched.` : ".")
      );
      backdropDirty = true;
      toast("Backup imported");
    } catch (e) {
      toast(e?.message || "Could not read that backup file");
    }
  };

  const backupNode = el(
    "div",
    { class: "stg-row stack" },
    el(
      "span",
      { class: "pf-sw-text" },
      el("b", {}, "List and progress"),
      el("em", {}, "Your list and watch progress live only on this PC. Export a backup file, and import it on this PC or another to get them back.")
    ),
    el(
      "div",
      { class: "stg-ctl" },
      el(
        "div",
        { class: "bk-row" },
        el("button", { class: "btn", type: "button", onclick: doExport }, "Export backup"),
        el("button", { class: "btn", type: "button", onclick: () => fileInput.click() }, "Import backup"),
        fileInput
      ),
      status
    )
  );

  /* My List on its own (listio.js): CSV for spreadsheets and
     other trackers, JSON list-only for AniFam-to-AniFam. This is
     the list saved on this PC — signed in, My List shows the
     account list from the server, which can differ from the
     local one, and imports land in the local list only. The row
     says so plainly instead of pretending the account is what
     moved. Import merges existing-wins: nothing already listed
     is deleted or overwritten. */
  const listStatusEl = el(
    "p",
    { class: "stg-note" },
    listStatus ||
      (signedIn
        ? "Exports the list saved on this PC. Your signed-in account list lives on the server and may differ; imports add to this PC's list only, not to your account."
        : "Just your list, without watch progress. Import merges — titles already listed stay untouched.")
  );
  const setListStatus = (text) => {
    listStatus = text;
    listStatusEl.textContent = text;
  };
  const downloadFile = (name, content, type) => {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  const stamp = () => new Date().toISOString().slice(0, 10);
  const doListExport = (format) => {
    const list = store.getList();
    if (format === "csv") {
      downloadFile(`anifam-my-list-${stamp()}.csv`, serializeListCsv(list), "text/csv;charset=utf-8");
    } else {
      downloadFile(
        `anifam-my-list-${stamp()}.json`,
        JSON.stringify(serializeListJson(list), null, 2),
        "application/json"
      );
    }
    setListStatus(
      list.length
        ? `My List ${format.toUpperCase()} downloaded — ${list.length} title${list.length === 1 ? "" : "s"} from this PC's list.`
        : `My List ${format.toUpperCase()} downloaded — this PC's list is empty, so the file has no titles.`
    );
  };

  const listFileInput = el("input", {
    type: "file",
    accept: ".csv,.json,text/csv,application/json",
    class: "bk-file",
    "aria-label": "Choose a My List CSV or JSON file",
  });
  listFileInput.onchange = async () => {
    const file = listFileInput.files?.[0];
    listFileInput.value = "";
    if (!file) return;
    try {
      const parsed = parseListImport(await file.text(), file.name);
      const r = store.mergeImportedList(parsed.items);
      const skipped = r.skipped + parsed.invalid;
      setListStatus(
        `Imported ${r.added} new title${r.added === 1 ? "" : "s"} into this PC's list` +
          (skipped ? ` — ${skipped} already here or invalid, left untouched.` : ".") +
          (parsed.source === "backup"
            ? " That was a full backup file, so only its list was imported; use Import backup above for progress too."
            : "") +
          (signedIn ? " Your account list was not changed." : "")
      );
      backdropDirty = true;
      toast("My List imported");
    } catch (e) {
      toast(e?.message || "Could not read that list file");
    }
  };

  const listNode = el(
    "div",
    { class: "stg-row stack" },
    el(
      "span",
      { class: "pf-sw-text" },
      el("b", {}, "Export / import"),
      el(
        "em",
        {},
        "Export just your list as CSV (for spreadsheets and other trackers) or JSON, " +
          "and import a CSV or JSON list back. A full backup file works here too — its list part is imported."
      )
    ),
    el(
      "div",
      { class: "stg-ctl" },
      el(
        "div",
        { class: "bk-row" },
        el("button", { class: "btn", type: "button", onclick: () => doListExport("csv") }, "Export CSV"),
        el("button", { class: "btn", type: "button", onclick: () => doListExport("json") }, "Export JSON"),
        el("button", { class: "btn", type: "button", onclick: () => listFileInput.click() }, "Import list"),
        listFileInput
      ),
      listStatusEl
    )
  );

  /* Catalogue cache (speed round): home/browse/title copies kept on
     this PC so pages paint instantly and cold start shows content.
     Bounded (40 entries); clearing only costs one fresh load. */
  const cacheStatus = el("p", { class: "stg-note" }, "");
  const cacheNode = el(
    "div",
    { class: "stg-row stack" },
    el(
      "span",
      { class: "pf-sw-text" },
      el("b", {}, "Page cache"),
      el("em", {}, "Home, browse and title pages are kept on this PC so they open instantly. Clear it if a page ever looks out of date.")
    ),
    el(
      "div",
      { class: "stg-ctl" },
      el(
        "div",
        { class: "bk-row" },
        el(
          "button",
          {
            class: "btn",
            type: "button",
            onclick: () => {
              api.clearCache();
              cacheStatus.textContent = "Page cache cleared — pages will load fresh next visit.";
              backdropDirty = true;
            },
          },
          "Clear page cache"
        )
      ),
      cacheStatus
    )
  );

  return [
    {
      title: "Backup",
      rows: [
        { node: backupNode, hay: "Backup export import my list watch progress data file json restore" },
      ],
    },
    {
      title: "My List",
      rows: [
        {
          node: listNode,
          hay: "My List export import csv json spreadsheet tracker titles file merge",
        },
      ],
    },
    {
      title: "Cache",
      rows: [
        { node: cacheNode, hay: "Cache clear page cache storage fresh reload catalogue" },
      ],
    },
  ];
}

function shortcutSections() {
  // The player's own keys guide (player.js KEYS_GUIDE) plus the app's
  // own shortcuts, listed here so they can be found without opening
  // an episode. Read-only: the keys themselves are fixed.
  const appKeys = [
    ["Ctrl+K", "Search anime"],
    ["Ctrl+1 – Ctrl+7", "Home · Genres · Community · My List · History · Downloads · Profile"],
    ["Ctrl+,", "Settings"],
    ["Ctrl+B", "Collapse · expand sidebar"],
    ["Ctrl+D", "Dark · light theme"],
    ["Ctrl+R", "Reload page"],
    ["Ctrl+W", "Close dialog · Settings · mini player / back from watch page"],
    ["Esc", "Close dialog · Settings · menu · player"],
  ];
  const playerKeys = [
    ["Space / K", "Play · pause"],
    ["← →", "Back · forward 10s"],
    ["↑ ↓", "Volume"],
    ["M", "Mute"],
    ["A / Shift+A", "Aspect ratio — or the aspect button in the controls"],
    ["+ −", "Speed up · down"],
    ["C", "Subtitles"],
    ["G / H", "Subtitle delay −/+ 50ms"],
    ["N / P", "Next · previous episode"],
    ["F", "Fullscreen"],
    ["F11", "Window fullscreen"],
    ["I", "Picture-in-picture"],
  ];
  const keyRows = (list) =>
    list.map(([k, label]) =>
      row(label, null, el("kbd", { class: "stg-kbd" }, k), {
        search: `keyboard shortcut key ${k}`,
      })
    );
  return [
    { title: "App", grid: true, rows: keyRows(appKeys) },
    { title: "Player", grid: true, rows: keyRows(playerKeys) },
  ];
}

/* The settings state that rides along in an exported log — an
   allowlist, never raw storage: account identity, the token, the
   user record, list/progress and caches are not read here at all.
   diagnostics.js sanitises again on the way out. */
function diagnosticsSettings(user, signedIn) {
  const pick = (obj, keys) =>
    Object.fromEntries(keys.filter((k) => obj?.[k] !== undefined).map((k) => [k, obj[k]]));
  const stored = (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  let updateCheck = null;
  try {
    const c = JSON.parse(stored("anifam.update-check.v1") || "null");
    if (c) {
      updateCheck = {
        checkedAt: c.at ? new Date(c.at).toISOString() : null,
        failCount: c.failCount || 0,
        current: c.result?.current || null,
        latest: c.result?.latest || null,
        updateAvailable: !!c.result?.update_available,
        errorKind: c.result?.error_kind || null,
      };
    }
  } catch { /* a corrupt cache is not worth failing the export for */ }
  return {
    signedIn: !!signedIn,
    account: signedIn
      ? pick(user?.settings || {}, ["auto_play", "auto_next", "auto_skip", "preferred_track"])
      : null,
    player: pick(playerPrefs(), [
      "speed", "aspect", "qualityCap", "volNorm", "ambient", "seekPreview",
      "subStyle", "subPos", "subDefaultLang", "subLang", "volume", "muted",
    ]),
    theme: theme.getTheme(),
    resolvedTheme: theme.resolvedTheme(),
    accentMode: getAccentMode(),
    accentCustom: getCustomAccent(),
    themePreset: getAppliedPresetId(),
    font: getFont(),
    familyMode: isFamilyMode(),
    reduceMotion: document.body.classList.contains("reduce-motion"),
    sidebarCollapsed: document.documentElement.classList.contains("sidebar-collapsed"),
    episodeOrder: stored("anifam.ep-sort") === "desc" ? "desc" : "asc",
    startWithWindows: stored("anifam.start-with-windows") === "1",
    closeToTray: stored("anifam.close-to-tray") === "1",
    selectedMirror: stored("anifam.base"),
    updateCheck,
  };
}

/* Export logs: one plain-text diagnostics file (app version,
   OS/WebView, recent playback attempts with error codes, the app
   error ring buffer, and the allowlisted settings above) saved to
   Downloads so it can be sent as-is. No token, cookie or password
   is included and URL query strings are stripped — see
   diagnostics.js. Outside Tauri it falls back to a browser
   download, like the backup export. */
function exportLogsRow(user, signedIn) {
  const counts = diagnosticsCounts();
  const status = el(
    "p",
    { class: "stg-note" },
    logStatus ||
      `${counts.attempts} playback attempt${counts.attempts === 1 ? "" : "s"} and ` +
        `${counts.errors} error${counts.errors === 1 ? "" : "s"} recorded this session.`
  );
  const setStatus = (text) => {
    logStatus = text;
    status.textContent = text;
  };
  const btn = el("button", { class: "btn", type: "button" }, "Export logs");
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const native = (await window.desktop?.diagnosticsInfo?.().catch(() => null)) || null;
      const content = buildLogReport({
        settings: diagnosticsSettings(user, signedIn),
        native,
        appVersion: native?.app_version || (await appVersion().catch(() => null)),
      });
      const filename = logFileName();
      try {
        await window.desktop.saveLogFile(filename, content);
        setStatus(`Saved to Downloads as ${filename} — send that file with your report.`);
        toast("Logs saved to Downloads");
      } catch {
        // No Rust backend (or the save failed): hand the file over as
        // a download instead of losing the export.
        const blob = new Blob([content], { type: "text/plain" });
        const url = URL.createObjectURL(blob);
        const a = el("a", { href: url, download: filename });
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
        setStatus(`Downloaded ${filename} — send that file with your report.`);
        toast("Logs downloaded");
      }
    } catch (e) {
      toast(e?.message || "Could not export logs");
    } finally {
      btn.disabled = false;
      btn.textContent = "Export logs";
    }
  };
  const node = el(
    "div",
    { class: "stg-row stack" },
    el(
      "span",
      { class: "pf-sw-text" },
      el("b", {}, "Export logs"),
      el(
        "em",
        {},
        "Save a diagnostics file to send when something breaks — app version, " +
          "recent playback attempts and errors. No token, cookie or password is included."
      )
    ),
    el("div", { class: "stg-ctl" }, el("div", { class: "bk-row" }, btn), status)
  );
  return {
    node,
    hay: "Export logs diagnostics log file debug report error playback send support",
  };
}

function aboutSections(user, signedIn) {
  // The app's own mark and name lead the page, the way the sidebar
  // brand does — version beside it, painted from Rust on render.
  const brandNode = el(
    "div",
    { class: "stg-row stg-about-brand" },
    el("img", { class: "stg-about-mark", src: "logo-dark.png", alt: "" }),
    el(
      "span",
      { class: "pf-sw-text" },
      el("b", {}, "AniFam"),
      el("em", {}, "The Windows app for watching anime.")
    ),
    el("b", { class: "stg-value version-value" }, "…")
  );
  return [
    {
      title: "About",
      rows: [
        { node: brandNode, hay: "AniFam version build about app" },
        row(
          "Updates",
          "AniFam checks on launch; check again now if you just heard about a release.",
          el(
            "button",
            { class: "btn small", type: "button", onclick: (e) => manualCheckForUpdates(e.currentTarget) },
            "Check for updates"
          ),
          { search: "updates check version upgrade" }
        ),
      ],
    },
    {
      title: "Diagnostics",
      rows: [exportLogsRow(user, signedIn)],
    },
  ];
}

const BUILDERS = {
  playback: playbackSections,
  subtitles: subtitleSections,
  content: contentSections,
  appearance: () => appearanceSections("appearance"),
  themes: () => appearanceSections("themes"),
  fonts: () => appearanceSections("fonts"),
  general: generalSections,
  data: dataSections,
  shortcuts: shortcutSections,
  about: aboutSections,
};

/* --------------------------------- search --------------------------------- */
// ytm-rs's matching: every word must appear in the row's text or in
// its section/category name, as a substring (so a half-typed word
// still matches), with British and American spellings read as one.
const oneSpelling = (s) =>
  s.toLowerCase().replaceAll("centred", "centered").replaceAll("centre", "center").replaceAll("colour", "color");

function rowMatches(words, sectionTitle, tabLabel, hay) {
  const places = [sectionTitle, tabLabel, hay].map(oneSpelling);
  return words.every((w) => places.some((p) => p.includes(oneSpelling(w))));
}

function sectionNode(tabLabel, section, rows, searching) {
  const wrap = el("section", { class: "stg-section" });
  // The page's own name, above its first card, is already in the
  // header — ytm-rs skips the heading then and just leaves the space.
  if (searching || section.title !== tabLabel) {
    wrap.append(
      el(
        "div",
        { class: "stg-section-head" },
        el("h3", {}, section.title),
        searching && section.title !== tabLabel
          ? el("span", { class: "stg-section-tab" }, tabLabel)
          : null
      )
    );
  }
  const card = el("div", { class: "stg-card" + (section.grid ? " stg-card-grid" : "") });
  rows.forEach(({ node }, i) => {
    if (i > 0 && !section.grid) card.append(el("div", { class: "stg-divider", "aria-hidden": "true" }));
    card.append(node);
  });
  wrap.append(card);
  // The section's note sits under its card as footer text: above the
  // card it floated alone whenever the heading was skipped.
  if (section.note && !searching) {
    wrap.append(el("p", { class: "stg-section-note" }, section.note));
  }
  return wrap;
}

function renderBody(body, user, signedIn) {
  clear(body);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const column = el("div", { class: "stg-column" });
  let shown = 0;

  const tabs = searching ? GROUPS.flatMap(([, t]) => t.map(([id]) => id)) : [activeTab];
  for (const tab of tabs) {
    for (const section of BUILDERS[tab](user, signedIn)) {
      const rows = searching
        ? section.rows.filter((r) => rowMatches(words, section.title, TAB_LABEL[tab], r.hay))
        : section.rows;
      if (!rows.length) continue;
      shown += rows.length;
      column.append(sectionNode(TAB_LABEL[tab], section, rows, searching));
    }
  }

  if (!searching) {
    column.prepend(
      el(
        "div",
        { class: "stg-page-head" },
        el("span", { class: "stg-page-ico", "aria-hidden": "true", html: icon(TAB_ICON[activeTab], 20) }),
        el(
          "span",
          { class: "stg-page-text" },
          el("h2", {}, TAB_LABEL[activeTab]),
          el("p", {}, TAB_DESC[activeTab] || "")
        )
      )
    );
  } else if (shown > 0) {
    column.prepend(
      el("p", { class: "stg-search-count", "aria-live": "polite" },
        `${shown} setting${shown === 1 ? "" : "s"} match "${query.trim()}"`)
    );
  }
  if (searching && shown === 0) {
    column.append(
      el(
        "div",
        { class: "stg-empty" },
        el("span", { class: "stg-empty-ico", html: icon("search", 32) }),
        el("p", {}, `No settings match "${query.trim()}"`),
        el("span", { class: "stg-empty-hint" }, "Try a shorter word — \"theme\", \"speed\" or \"font\".")
      )
    );
  }
  body.append(column);
  // The About card shows the real build version.
  paintAppVersion();
}

/* --------------------------------- sheet ---------------------------------- */

// The current sheet's chrome painter, so a window resize across the
// narrow breakpoint can re-lay the sheet out without rebuilding it.
let paintChromeFn = null;

function renderSheet(user, signedIn) {
  const body = el("div", { class: "stg-body" });
  const crumbPage = el("span", { class: "stg-crumb-page" });
  const navRows = new Map();

  const backBtn = el("button", {
    class: "stg-head-btn stg-back",
    type: "button",
    title: "Back",
    "aria-label": "Back to settings categories",
    html: icon("chevronLeft", 18),
    onclick: () => {
      narrowPage = false;
      paintChrome();
    },
  });
  const closeBtn = el("button", {
    class: "stg-head-btn stg-close",
    type: "button",
    title: "Close",
    "aria-label": "Close settings",
    html: icon("close", 16),
    onclick: () => closeSettings(),
  });
  const head = el(
    "div",
    { class: "stg-head" },
    backBtn,
    el("span", { class: "stg-crumb-root" }, "Settings"),
    el("span", { class: "stg-crumb-chev", html: icon("chevronRight", 14) }),
    crumbPage,
    el("span", { class: "stg-head-flex", "aria-hidden": "true" }),
    closeBtn
  );

  const sheet = el(
    "section",
    {
      class: "stg stg-sheet",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Settings",
      tabindex: "-1",
    },
    head,
    body
  );

  // Round 67 scroll smoothness: while the sheet's own panes move,
  // .stg-scrolling (styles-settings.css) lightens the sheet's
  // backdrop blur, drops hover transitions and pointer-events on
  // the moving column — the same resting-design-unchanged pattern
  // body.is-scrolling uses for #view, which never fired here
  // because the sheet scrolls its own body, not the page. The
  // class drops 140ms after the last scroll event.
  let stgScrollTimer = 0;
  const onStgScroll = (e) => {
    // Belt and braces with overflow-x:hidden in styles-settings.css:
    // the panes scroll vertically only, so any sideways offset a
    // drag / horizontal wheel still manages is snapped back to 0
    // instead of leaving the column shifted off the sheet edge.
    const pane = e?.currentTarget;
    if (pane && pane.scrollLeft) pane.scrollLeft = 0;
    if (!sheet.classList.contains("stg-scrolling")) {
      sheet.classList.add("stg-scrolling");
    }
    clearTimeout(stgScrollTimer);
    stgScrollTimer = setTimeout(() => sheet.classList.remove("stg-scrolling"), 140);
  };
  body.addEventListener("scroll", onStgScroll, { passive: true });

  function paintChrome() {
    const searching = query.trim().length > 0;
    const narrow = narrowMq.matches;
    // ytm-rs's narrow header: the list (and a search from it) is
    // titled "Settings"; an open category page carries its own name
    // and the back chevron. Wide always shows the breadcrumb.
    sheet.dataset.mode = !narrow
      ? "wide"
      : searching
        ? "narrow-search"
        : narrowPage
          ? "narrow-page"
          : "narrow-list";
    crumbPage.textContent =
      narrow && !narrowPage
        ? "Settings"
        : searching
          ? "Search results"
          : activeTab === "themes" || activeTab === "fonts"
            ? `Appearance › ${TAB_LABEL[activeTab]}`
            : TAB_LABEL[activeTab];
    // Sub-row current picks (preset / font name) stay fresh after an
    // Apply on their pages.
    const presetName = THEME_PRESETS.find((p) => p.id === getAppliedPresetId())?.name;
    const fontName = FONTS.find((f) => f.id === getFont())?.name;
    for (const [id, node] of navRows) {
      const value = node.querySelector(".stg-nav-value");
      if (value) value.textContent = id === "themes" ? (presetName || "").replace(" (default)", "") : id === "fonts" ? fontName || "" : "";
    }
    backBtn.hidden = !(narrow && narrowPage && !searching);
    for (const [id, node] of navRows) {
      const on = !searching && id === activeTab;
      node.classList.toggle("on", on);
      node.setAttribute("aria-current", on ? "true" : "false");
    }
  }
  paintChromeFn = paintChrome;
  const paintBody = () => {
    paintChrome();
    renderBody(body, user, signedIn);
    body.scrollTop = 0;
    body.scrollLeft = 0;
  };

  // Search box, after ytm-rs: magnifier, clear button once there is
  // text, a "/" hint while empty and unfocused, Esc clears (and only
  // clears — the sheet's own Esc closes, one layer at a time).
  const searchInput = el("input", {
    class: "stg-search-input",
    type: "search",
    placeholder: "Search settings",
    "aria-label": "Search settings",
    autocomplete: "off",
    spellcheck: "false",
  });
  searchInput.value = query;
  const clearBtn = el(
    "button",
    {
      class: "stg-search-clear",
      type: "button",
      "aria-label": "Clear search",
      html: icon("close", 13),
      onclick: () => {
        query = "";
        searchInput.value = "";
        paintSearchBox();
        paintBody();
        searchInput.focus();
      },
    }
  );
  const slashHint = el("span", { class: "stg-search-key", "aria-hidden": "true" }, "/");
  const searchBox = el(
    "div",
    { class: "stg-search" },
    el("span", { class: "stg-search-ico", html: icon("search", 14) }),
    searchInput,
    slashHint,
    clearBtn
  );
  function paintSearchBox() {
    const has = searchInput.value.length > 0;
    clearBtn.hidden = !has;
    slashHint.hidden = has || document.activeElement === searchInput;
  }
  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    paintSearchBox();
    paintChrome();
    renderBody(body, user, signedIn);
  });
  searchInput.addEventListener("focus", paintSearchBox);
  searchInput.addEventListener("blur", paintSearchBox);
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && searchInput.value) {
      e.stopPropagation();
      query = "";
      searchInput.value = "";
      paintSearchBox();
      paintBody();
    }
  });
  // "/" goes to the search box, as on the web — unless the user is
  // already typing somewhere. In a narrow category page the search
  // box is not on screen, so the key stays a plain character there.
  const onSlash = (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!searchBox.offsetParent) return;
    const t = e.target;
    if (t instanceof HTMLElement && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    e.preventDefault();
    searchInput.focus();
  };
  document.addEventListener("keydown", onSlash);
  const observer = new MutationObserver(() => {
    if (!searchBox.isConnected) {
      document.removeEventListener("keydown", onSlash);
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  const nav = el("nav", { class: "stg-nav", "aria-label": "Settings categories" }, searchBox);
  const navScroll = el("div", { class: "stg-nav-scroll" });
  for (const [group, tabs] of GROUPS) {
    navScroll.append(el("div", { class: "stg-nav-group" }, group));
    for (const [id, label, ico, kind] of tabs) {
      const node = el(
        "button",
        {
          class: "stg-nav-row" + (kind === "sub" ? " sub" : ""),
          type: "button",
          "data-tab": id,
          onclick: () => {
            activeTab = id;
            if (query) {
              query = "";
              searchInput.value = "";
              paintSearchBox();
            }
            // Picking a category in a narrow window opens its page.
            narrowPage = true;
            paintBody();
          },
        },
        el("span", { class: "stg-nav-ico", html: icon(ico, kind === "sub" ? 14 : 16) }),
        el("span", { class: "stg-nav-label" }, label),
        kind === "sub" ? el("span", { class: "stg-nav-value" }) : null,
        el("span", { class: "stg-nav-chev", "aria-hidden": "true", html: icon("chevronRight", 14) })
      );
      navRows.set(id, node);
      navScroll.append(node);
    }
  }
  nav.append(navScroll);
  navScroll.addEventListener("scroll", onStgScroll, { passive: true });
  sheet.prepend(nav);

  paintSearchBox();
  paintChrome();
  renderBody(body, user, signedIn);
  return sheet;
}

function paintGear(on) {
  const btn = document.getElementById("settings-btn");
  if (!btn) return;
  btn.classList.toggle("stg-open", on);
  btn.setAttribute("aria-expanded", on ? "true" : "false");
}

// Esc closes the sheet — one layer at a time: a dropdown menu, the
// search text and the sign-in modal each take Esc first (their
// handlers run before this one or stop it outright; app.js owns the
// full layer order, sheet above the player). Tab
// cycles inside the sheet while focus is in it; the top bar stays
// reachable by pointer, as ytm-rs's title bar does.
function onSheetKey(e) {
  if (!overlay || closing) return;
  if (e.key === "Escape") {
    const modal = document.getElementById("modal-root");
    if (modal && !modal.hidden) return;
    e.preventDefault();
    closeSettings();
    return;
  }
  if (e.key !== "Tab") return;
  const sheet = overlay.querySelector(".stg-sheet");
  if (!sheet || !sheet.contains(document.activeElement)) return;
  const focusable = [
    ...sheet.querySelectorAll(
      'button:not([disabled]), input:not([disabled]):not([type="hidden"]):not([type="file"]), [href], select:not([disabled]), textarea:not([disabled])'
    ),
  ].filter((n) => n.getClientRects().length > 0);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === sheet)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

const onNarrowChange = () => paintChromeFn?.();

function teardownSheet() {
  clearTimeout(closeTimer);
  overlay?.remove();
  overlay = null;
  closing = false;
  repaint = null;
  paintChromeFn = null;
  backdropDirty = false;
  document.removeEventListener("keydown", onSheetKey);
  narrowMq.removeEventListener("change", onNarrowChange);
  document.body.classList.remove("settings-open");
  paintGear(false);
  if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  returnFocus = null;
}

export function isSettingsOpen() {
  return !!overlay && !closing;
}

export function closeSettings({ notify = true } = {}) {
  if (!overlay || closing) return;
  closing = true;
  const dirty = backdropDirty;
  overlay.classList.remove("open");
  overlay.classList.add("closing");
  paintGear(false);
  // The router restores the backdrop's hash at once, while the sheet
  // is still fading over it; the backdrop itself never left.
  if (notify) {
    window.dispatchEvent(
      new CustomEvent("anifam:settings-closed", { detail: { backdropDirty: dirty } })
    );
  }
  const reduce =
    document.body.classList.contains("reduce-motion") ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  closeTimer = setTimeout(teardownSheet, reduce ? 0 : 170);
}

export async function openSettings() {
  if (overlay && !closing) return;
  if (overlay && closing) {
    // Reopened mid-fade (gear clicked again): keep the sheet as it
    // stands instead of rebuilding it under the pointer.
    clearTimeout(closeTimer);
    closing = false;
    backdropDirty = false;
    overlay.classList.remove("closing");
    overlay.classList.add("open");
    document.body.classList.add("settings-open");
    paintGear(true);
    overlay.querySelector(".stg-sheet")?.focus({ preventScroll: true });
    return;
  }

  returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  backdropDirty = false;
  narrowPage = false;
  const signedIn = auth.isSignedIn();

  // The account in storage is enough to draw the whole sheet, so it
  // draws at once. Blocking the first paint on the refresh is what
  // left the profile screen on a spinner for as long as a quiet
  // mirror took to time out.
  let sheet = renderSheet(auth.getUser(), signedIn);
  const scrim = el("div", { class: "stg-scrim", "aria-hidden": "true" });
  scrim.addEventListener("click", () => closeSettings());
  overlay = el("div", { class: "stg-overlay" }, scrim, sheet);
  document.body.append(overlay);
  document.body.classList.add("settings-open");
  paintGear(true);
  document.addEventListener("keydown", onSheetKey);
  narrowMq.addEventListener("change", onNarrowChange);

  repaint = () => {
    if (!overlay || closing) return;
    // A repaint (auth refresh landing, a failed save, a reset)
    // rebuilds the sheet in place; the open animation does not
    // replay and a half-typed search keeps its focus and caret.
    const wasSearch = document.activeElement?.classList?.contains("stg-search-input");
    const caret = wasSearch ? document.activeElement.selectionStart : null;
    const next = renderSheet(auth.getUser(), auth.isSignedIn());
    sheet.replaceWith(next);
    sheet = next;
    if (wasSearch) {
      const input = sheet.querySelector(".stg-search-input");
      input?.focus({ preventScroll: true });
      if (input && caret != null) input.setSelectionRange(caret, caret);
    }
  };

  // Slide up 14px while fading in, 0.16s, as ytm-rs animates it.
  // The timeout is a floor under the animation: if rAF is throttled
  // (minimised window, busy first paint) the sheet must still appear
  // rather than sit invisible over a blocking scrim.
  const show = () => overlay?.classList.add("open");
  requestAnimationFrame(() => requestAnimationFrame(show));
  setTimeout(show, 60);
  sheet.focus({ preventScroll: true });

  if (!signedIn) return;
  const shown = JSON.stringify(auth.getUser() || null);
  await auth.refresh();
  // The round trip can outlive the visit; do not repaint a sheet the
  // user already closed, or one another route has replaced.
  if (!overlay || closing || !location.hash.startsWith("#/settings")) return;
  if (JSON.stringify(auth.getUser() || null) !== shown) repaint?.();
}

// Kept for the old page-route call shape; the sheet ignores the view
// it used to render into — the backdrop stays mounted behind it.
export async function settingsView() {
  return openSettings();
}

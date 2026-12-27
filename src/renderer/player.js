import { assetUrl, getEpisodes, play as apiPlay } from "./api.js";
import { samplePoster } from "./accent.js";
import { el } from "./dom.js";
import { openDownloadOptions } from "./downloads.js";
import { icon } from "./icons.js";
import { flushProgress, queueProgress } from "./library.js";
import { getProgress, saveProgress } from "./store.js";
import { attachReplayed } from "./replayed.js";
import { PartySync } from "./watchparty.js";
import {
  failPlayback,
  logError,
  markPlaybackPlaying,
  notePlayback,
  startPlaybackAttempt,
  updatePlaybackAttempt,
} from "./diagnostics.js";

const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(sec).padStart(2, "0");
};

const $ = (id) => document.getElementById(id);
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const PREFS_KEY = "anifam.player.prefs";

/* How long the pointer has to sit still before the chrome clears itself. Long
   enough not to blink away while someone is reading the title, short enough
   that the picture gets out of the way quickly. */
const IDLE_MS = 1800;

/* Round 34: how long a `waiting` (seek decode, brief stall) may last
   before the loading spinner paints. Seeks into already-buffered video
   still decode from the segment keyframe, so the spinner used to flash
   on every nudge; under this grace it never appears, over it a real
   stall still gets its spinner. */
const SPINNER_GRACE_MS = 400;

/* Sizes are in viewport height rather than percent: the player fills the window,
   so a cue keeps the same presence in a 720p window and on a 4K monitor. */
const SUB_SIZES = [
  ["s", "S", 1.9],
  ["m", "M", 2.4],
  ["l", "L", 3],
  ["xl", "XL", 3.7],
];
const SUB_COLORS = [
  ["white", "White", "#ffffff"],
  ["yellow", "Yellow", "#ffe14d"],
  ["cyan", "Cyan", "#7ee8ff"],
  ["green", "Green", "#a6f28f"],
];
const SUB_EDGES = [
  ["off", "None", "none"],
  ["shadow", "Shadow", "0 0.1em 0.24em rgba(0, 0, 0, 0.92)"],
  [
    "outline",
    "Outline",
    "-0.055em -0.055em 0 #000, 0.055em -0.055em 0 #000, -0.055em 0.055em 0 #000, 0.055em 0.055em 0 #000, 0 0 0.09em rgba(0, 0, 0, 0.8)",
  ],
];
const SUB_BGS = [
  ["off", "Off", "transparent"],
  ["soft", "Box", "rgba(0, 0, 0, 0.55)"],
  ["solid", "Solid", "#000"],
];
const SUB_STYLE = { size: "m", color: "white", edge: "shadow", bg: "soft" };

/* RVX (mpvRx) aspect modes, round 36 list trimmed round 45 at the
   user's word ("too many aspect ratios, keep only the important ones"):
   Fit Screen / Stretch / Crop, then the three preset ratios that cover
   real anime (16:9 standard, 4:3 classic, 21:9 ultrawide). Dropped:
   16:10, 32:9, 1:1, 2.35:1, 2.39:1 — a saved pref naming one of those
   migrates to Fit Screen (see the constructor). Only Crop may cut the
   picture; Fit and the presets keep the whole frame inside the player
   box (the preset box is the largest target-ratio box inside the shell,
   centred, picture stretched into it — VLC's aspect override), Stretch
   fills the box and may distort. The third value is the width-to-height
   number the CSS needs for a preset, null for the three box-filling
   modes. The old "auto" pref also migrates to "fit" (same picture). */
const ASPECTS = [
  ["fit", "Fit Screen", null],
  ["stretch", "Stretch", null],
  ["crop", "Crop", null],
  ["16:9", "16:9", 16 / 9],
  ["4:3", "4:3", 4 / 3],
  ["21:9", "21:9", 21 / 9],
];

/* Aspect button glyph (round 36): VertexTV Android's mAspect — screen
   frame with a diagonal resize arrow — on AniFam's 24px grid / 1.75
   stroke like MINI_SVG below (icons.js has no aspect entry). */
const ASPECT_SVG = (size) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8.5 15.5 15.5 8.5"/>` +
  `<path d="M11 8.5h4.5V13"/><path d="M13 15.5H8.5V11"/></svg>`;

/* Mini-player glyph (round 35): the picture-in-picture rect-in-rect the
   removed PiP button used to carry, now on the mini button itself — same
   24px grid / 1.75 stroke / round caps as icons.js (the set has no pip
   entry). Same paths as AniStation's pip icon. */
const MINI_SVG = (size) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<rect x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="12" width="8" height="5" rx="1" fill="currentColor" stroke="none"/></svg>`;

/* PiP-window glyph (feature 8): the mini rect-in-rect with an arrow
   leaving the frame — this one pops OUT of the app into its own
   always-on-top window, the mini card stays inside the page. Same
   24px grid / 1.75 stroke as MINI_SVG. */
const CINEMA_SVG = (size) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="6" width="20" height="12" rx="2"/></svg>`;
const PIP_SVG = (size) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<path d="M14 4h6v6"/><path d="M20 4l-7 7"/><path d="M19 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5"/>` +
  `<rect x="11" y="14" width="6" height="4" rx="1" fill="currentColor" stroke="none"/></svg>`;

/* Up next glyph (feature 8, mini card + PiP share it): list with play
   heads, same grid/stroke. pip.js carries its own copy. */
const UPNEXT_SVG = (size) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<path d="M11 6h10M11 12h10M11 18h10"/><path d="M4 4.5v5l4.5-2.5z" fill="currentColor" stroke="none"/>` +
  `<path d="M4 13.5v5l4.5-2.5z" fill="currentColor" stroke="none"/></svg>`;

/* Round 34: the CC toggle's filled/outline pair, copied from Himitsu
   Android's latest player (himitsu-push ccSvg/toggleRectSvg): one
   bounding box in both states so toggling never jumps size. On =
   filled white rect with a dark CC glyph; off = white outline with a
   white glyph. No underline, no accent colour. Himitsu renders it at
   23px beside a 21px gear; AniFam's cluster gear is 18px, so the
   same proportion lands at 20px here. */
const CC_SVG = (on) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">` +
  `<rect x="2.5" y="5" width="19" height="14" rx="3" ` +
  `fill="${on ? "#fff" : "none"}" stroke="#fff" stroke-width="1.9"/>` +
  `<path d="M10.2 10.2a2.3 2.3 0 1 0 0 3.6M17.2 10.2a2.3 2.3 0 1 0 0 3.6" ` +
  `fill="none" stroke="${on ? "#111" : "#fff"}" ` +
  `stroke-width="1.7" stroke-linecap="round"/></svg>`;

/* The same keys `_key` answers to, listed in the sheet so they can be found
   without hunting for them. F11 (round 40) is answered app-wide in app.js,
   not by `_key` — it is listed here because this is the only shortcuts
   list the app has, and it sits beside F so the two fullscreen layers
   (player vs whole window) read as distinct. */
const KEYS_GUIDE = () =>
  el(
    "div",
    { class: "pm-keys" },
    [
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
      ["T", "Cinema · Default view"],
      ["Esc", "Close menu · player"],
    ].flatMap(([k, t]) => [el("kbd", {}, k), el("span", {}, t)])
  );

// Cues default to the very bottom of the frame, where the control bar sits.
const SUB_POS_DEFAULT = 84;
const SUB_POS_MIN = 8;
const SUB_POS_MAX = 92;
const SUB_POS_STEP = 4;
const CUE_LINE = `line:${SUB_POS_DEFAULT}%`;
const clampSubPos = (v) =>
  isFinite(Number(v)) && v != null
    ? Math.max(SUB_POS_MIN, Math.min(SUB_POS_MAX, Math.round(Number(v))))
    : SUB_POS_DEFAULT;
const TIMING = /^\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s+-->/;

/** Lifts plain dialogue above the control bar, leaving author-placed signs alone. */
function liftCues(vtt) {
  return vtt
    .split("\n")
    .map((line) =>
      TIMING.test(line) && !/\b(?:line|position|region)\s*:/.test(line) ? `${line.trimEnd()} ${CUE_LINE}` : line
    )
    .join("\n");
}

/** Volume, speed and subtitle choice carry over between episodes and sessions. */
function prefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY)) || {};
  } catch {
    return {};
  }
}

function savePrefs(patch) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prefs(), ...patch }));
  } catch {
    /* a full quota is not worth interrupting playback for */
  }
}

/* Round 22: the same reduce-motion test app.js runs (its copy is not
   exported). Ambient colour changes snap instead of easing, and the
   countdown bar does not drain, when either switch is on. */
function reduceMotionOn() {
  return (
    document.body.classList.contains("reduce-motion") ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/* Subtitle delay (item 7): VLC's G/H step and cap. The offset is kept per
   anime, because a badly synced release is badly synced for every episode
   of that show and fine for the next one. */
const SUB_DELAY_STEP = 50;
const SUB_DELAY_CAP = 30000;
const subDelayKey = (animeId) => `anifam.subdelay.${animeId}`;

function storedSubDelay(animeId) {
  if (animeId == null) return 0;
  try {
    const ms = Number(localStorage.getItem(subDelayKey(animeId)));
    return isFinite(ms) ? Math.max(-SUB_DELAY_CAP, Math.min(SUB_DELAY_CAP, Math.round(ms))) : 0;
  } catch {
    return 0;
  }
}

/* Auto-next countdown (item 3): five seconds to change your mind. */
const NEXT_COUNTDOWN_MS = 5000;

/* Round 31: seekbar thumbnail preview. A second, muted, paused clone of
   the exact stream the main player is fed (_playUrl — proxy loopback
   normally, raw direct fallback, offline loopback unchanged) lives inside
   the seek tip and is seeked to the hover/drag position. Round 33 found
   the play response does carry a site storyboard on many episodes
   (sources[].sprite_vtt, see below) — rounds 31-32 missed it and this
   clone path is now the fallback for episodes without one; the
   safeguards below are what keep that cheap:
   - hover intent + seek throttle: the clone is only built / seeked after
     the pointer settles, and at most once per SEEK_PREVIEW_THROTTLE_MS;
   - the clone's own hls.js is pinned to the lowest-bitrate rendition
     (chosen by bitrate after the manifest, never assumed to be level 0),
     with a small buffer window, zero back-buffer and a hard byte cap;
   - autoStartLoad is off and loading starts at the hover time, so the
     clone never fetches from 0:00 just to show a frame at 12:00;
   - one seek in flight at a time, latest target wins, tiny moves are
     skipped, loading stops on mouseleave / hidden tab, and the clone is
     destroyed on source/episode switch, close, mini, PiP and cast.
   Any clone failure falls back silently to the time-only pill, sticky
   for that source generation so a broken route is not retried per hover.

   Round 32 (speed): the r31 clone paid, on the first hover, intent +
   master manifest + variant playlist + 2-3 segments (12s buffer goal)
   serially, then waited up to 700ms for a presented-frame callback that
   never fires for a hidden paused clone; every new position also
   fetched a wasted segment at the old position (startLoad before the
   seek), and revisits re-fetched everything. Measured on a simulated
   CDN (120ms/request, 12 Mbps): first frame 1.55s (360p floor) /
   2.83s (single 1080p), revisit 0.40s / 1.65s. Fixes, all measured in
   .verify-r32/:
   - the frame is revealed on `seeked` directly (no rVFC wait);
   - the clone is pre-warmed once playback is buffered (playlists only,
     ~1 KB) and loads the lowest variant playlist directly — the main
     player's manifest already named it — so a hover pays for one
     segment only; a direct-variant failure retries once via the master;
   - the buffer goal is tightened so one segment is fetched per seek,
     and the seek is issued before startLoad so no segment is fetched
     at the old position;
   - landed frames are snapshotted to a bounded 160x90 canvas cache
     (5s buckets): the nearest cached frame shows instantly while the
     exact frame loads, and a revisit within 2s fetches nothing;
   - intent/throttle drop to 50/80ms (0 intent while scrubbing), the
     warm clone is kept for the episode instead of destroyed after 20s
     idle (rebuilt if unused for 10 minutes, in case segment URLs are
     signed and stale), and clone loading defers while the main player
     is buffering so the preview never competes with playback. */
const SEEK_PREVIEW_INTENT_MS = 50;
const SEEK_PREVIEW_THROTTLE_MS = 80;
const SEEK_PREVIEW_MIN_MOVE_S = 0.75;
const SEEK_PREVIEW_SEEK_WATCHDOG_MS = 8000;
const SEEK_PREVIEW_STALE_MS = 10 * 60 * 1000;
const SEEK_PREVIEW_CACHE_BUCKET_S = 5;
const SEEK_PREVIEW_CACHE_MAX = 110; // 110 x 128x72 canvas ~= 4 MB RAM cap
const SEEK_PREVIEW_CACHE_NEAR_S = 12;
const SEEK_PREVIEW_CACHE_EXACT_S = 2;
const SEEK_PREVIEW_PREWARM_DELAY_MS = 3000;
const SEEK_PREVIEW_PREWARM_RETRY_MS = 2500;
const SEEK_PREVIEW_PREWARM_MAX_TRIES = 6;
const SEEK_PREVIEW_PREWARM_MIN_AHEAD_S = 8;
/* Round 32 storyboard: background pre-capture of coarse anchor frames
   into the same cache, on its own clone so it never fights the hover
   clone. Anchors are captured nearest-the-playhead first, one at a
   time, only while the main player is comfortably buffered and nobody
   is hovering/scrubbing. Each anchor fetches only the first bytes of
   its segment (Range-capped fragment loader; the anchor is snapped to
   a fragment start so the keyframe is in those bytes) — a full segment
   per anchor would cost tens of MB per episode. If partial fragments
   do not decode on a stream (or Range is ignored upstream), capture
   falls back to full segments and the hard budget cap below stops it
   early instead of burning bandwidth. Hover paints the nearest cached
   frame synchronously; the exact frame replaces it when it lands. */
const SEEK_PREVIEW_SB_BUDGET_BYTES = 8 * 1000 * 1000; // raised 4 MB -> 8 MB at user's word (2026-12-20)
const SEEK_PREVIEW_SB_BUCKETS_MIN = 40;
const SEEK_PREVIEW_SB_BUCKETS_MAX = 60;
const SEEK_PREVIEW_SB_ANCHOR_GAP_MS = 250;
const SEEK_PREVIEW_SB_MIN_AHEAD_S = 12;
const SEEK_PREVIEW_SB_SEEK_TIMEOUT_MS = 4000;
const SEEK_PREVIEW_SB_START_DELAY_MS = 6000;
/* Round 33: site storyboard. Live probing (2026-12-08) found the AniFam
   HLS source in the play response carries `sprite_vtt` + `thumb` fields
   the player never read: a WebVTT of 10s cues, each
   `sprite.jpg#xywh=<x>,<y>,160,90` into one JPEG sheet beside the master
   playlist (5 columns; a 28.5 min episode measured 170 cues, VTT
   10,575 B + sheet 500,728 B at 800x3060). Present on 5/8 sampled
   spotlight episode-1s (sub and dub), null on older titles (Naruto,
   Bleach ep1 — the files 404 beside those streams too), so coverage is
   per-episode and the local clone/storyboard above stays as fallback.
   When the field is present the sheet is prefetched once at playback
   start (low priority, toggle/reduce-motion gated, deferred while the
   main stream is starved) and hover/drag paints the cue crop
   synchronously — no clone seek, no local capture, no 8 MB budget.
   Local pre-warm/storyboard are suppressed while the site fetch is
   pending or ready, and start as before if it fails. The iframe backup
   servers (HD-1/2, Vidstream-1/2) expose no sprite field and are
   filtered out of playback entirely (kind !== "hls"), so they never
   reach this code. */
const SEEK_PREVIEW_SITE_DELAY_MS = 300;
const SEEK_PREVIEW_SITE_RETRY_MS = 1500;
const SEEK_PREVIEW_SITE_MAX_TRIES = 6;
const SEEK_PREVIEW_SITE_TIMEOUT_MS = 20000;
const SEEK_PREVIEW_SITE_MAX_CUES = 4000;
const SEEK_PREVIEW_SITE_MAX_IMAGES = 8;
/* Must match .seek-tip-frame's width in styles.css: the tip is clamped
   anticipating the frame, so it does not jump sideways when it appears. */
const SEEK_PREVIEW_FRAME_W = 160;

/** Parse a sprite/thumbnail WebVTT (round 33). Observed AniFam shape:
    10s cues whose payload is `sprite.jpg#xywh=x,y,160,90`, the image
    resolved against the VTT URL. Also accepts MM:SS.mmm timings, cue
    identifiers/settings, and payloads with no #xywh (whole image is
    the frame). Anything unparseable is skipped, never guessed. */
function parseSpriteVtt(text, baseUrl) {
  const stamp = (s) => {
    const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(s.trim());
    if (!m) return null;
    return (Number(m[1] || 0) * 3600) + (Number(m[2]) * 60) +
      Number(m[3]) + Number(m[4].padEnd(3, "0")) / 1000;
  };
  const cues = [];
  for (const block of String(text).replace(/\r\n?/g, "\n").split(/\n\n+/)) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const ti = lines.findIndex((l) => l.includes("-->"));
    if (ti < 0 || ti + 1 >= lines.length) continue;
    const [a, b] = lines[ti].split("-->");
    const start = stamp(a);
    const end = stamp((b || "").trim().split(/\s+/)[0]);
    const payload = lines[ti + 1];
    if (start == null || end == null || end <= start || !payload) continue;
    const hash = payload.indexOf("#");
    const ref = hash >= 0 ? payload.slice(0, hash) : payload;
    let x = 0;
    let y = 0;
    let w = 0;
    let h = 0;
    if (hash >= 0) {
      const m = /xywh=(\d+),(\d+),(\d+),(\d+)/.exec(payload.slice(hash));
      if (!m) continue; // a fragment we do not understand: skip the cue
      [x, y, w, h] = m.slice(1).map(Number);
      if (!w || !h) continue;
    }
    let img;
    try {
      img = new URL(ref, baseUrl).href;
    } catch {
      continue;
    }
    cues.push({ start, end, img, x, y, w, h });
    if (cues.length >= SEEK_PREVIEW_SITE_MAX_CUES) break;
  }
  cues.sort((p, q) => p.start - q.start);
  return cues;
}

/** Decode a fetched sheet. ImageBitmap where available (closeable,
    no object URL to leak); plain Image otherwise. */
async function decodeSpriteImage(blob) {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      /* fall through to the Image route */
    }
  }
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img._objectUrl = url;
  await new Promise((resolve, reject) => {
    img.onload = resolve;
    img.onerror = () => reject(new Error("site storyboard: sheet decode"));
    img.src = url;
  });
  return img;
}

/* The play response is what both the prefetch and the Next button need, and it
   is one signed URL with a short life, so a single entry is all that is kept.
   Prefetching the episode after this one turns Next from a round trip into a
   swap. */
const PLAY_CACHE_TTL = 5 * 60 * 1000;
const playCache = new Map();

async function fetchPlay(epId, track) {
  const key = `${epId}:${track}`;
  const hit = playCache.get(key);
  if (hit && Date.now() - hit.at < PLAY_CACHE_TTL) return hit.resp;
  const resp = await apiPlay(epId, track);
  playCache.clear();
  playCache.set(key, { at: Date.now(), resp });
  return resp;
}

// hls.js is 600 kB of parser that only the player ever uses, so it is fetched
// the first time an episode is opened instead of on every app start. open()
// kicks the fetch off before the play response is awaited, so the download
// and parse overlap that round trip instead of queuing behind it.
let hlsReady = null;
function loadHls() {
  if (!hlsReady) {
    hlsReady = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "vendor/hls.min.js";
      s.onload = () => resolve();
      s.onerror = () => {
        hlsReady = null;
        reject(new Error("no hls"));
      };
      document.head.append(s);
    });
  }
  return hlsReady;
}

/** Warm the hls.js fetch ahead of the first play (details-page hover or
    idle). Fire-and-forget: a failed prefetch just means open() retries. */
export function prefetchHls() {
  loadHls().catch(() => {});
}

export class Player {
  constructor(hooks = {}) {
    this.hooks = hooks;
    this.hls = null;
    this.ctx = null;
    // Generation counter: bumped on every open() and close(). Async loads
    // capture the generation they started in and bail if it moved — closing
    // the player mid-load must never let the late stream start audio/video
    // behind the page the user already went back to.
    this._gen = 0;
    // Diagnostics (Export logs): the current playback attempt's id,
    // and whether a source has been picked for it yet — a server or
    // track switch after that starts a fresh attempt.
    this._diagAttempt = null;
    this._diagSourced = false;
    this._diagEpId = null;
    this.sources = [];
    this.serverIndex = 0;
    this.levels = null;
    this.subTracks = [];
    this.subIndex = -1;
    this.skipMarkers = { intro: null, outro: null };
    // The neighbours the last play response named. They make Next/Prev work from
    // anywhere in the app, not just from a show's own page.
    this.adjacent = { next: null, prev: null };
    this.lastSaved = 0;
    this.speed = prefs().speed || 1;
    this.subOnIndex = 0;
    this.subStyle = { ...SUB_STYLE, ...(prefs().subStyle || {}) };
    // Round 36/45 migration: "auto", a ratio dropped in the round-45
    // trim (16:10, 32:9, 1:1, 2.35:1, 2.39:1) and anything unknown
    // become Fit Screen — the whole-frame picture. A saved key still in
    // ASPECTS carries over untouched; the migrated value is written back
    // so the dropped key does not linger in prefs.
    this.aspect = ASPECTS.some((a) => a[0] === prefs().aspect) ? prefs().aspect : "fit";
    if (prefs().aspect && prefs().aspect !== this.aspect) savePrefs({ aspect: this.aspect });
    this.party = null;
    this.menuOpen = false;
    this.miniMode = false;
    this.cinema = prefs().cinema === true;
    this.pipOn = false;
    // Feature 8: the always-on-top PiP window (pip.html). pipWindow is
    // true while that window owns playback and this player is suspended
    // behind its placeholder; _pipPending covers the handshake between
    // pip_open resolving and PiP's first READY report (first frame
    // there; only then does this player suspend, so a PiP still
    // loading — or one that fails to load — never silences the main
    // player). _pipLastState is PiP's freshest report — the resume
    // point if the window dies without returning.
    this.pipWindow = false;
    this._pipPending = false;
    this._pipPendingTimer = null;
    this._pipPendingSince = 0;
    this._pipLastState = null;
    this._pipQualityHeight = null;
    this._pipStartHeight = null;
    this._miniUpNextOpen = false;
    this.menuFocus = "speed";
    this.keysOpen = false;
    // Round 39: Subtitle style is a collapsible section like Keyboard
    // shortcuts; expanded by default (the concept), remembered for the
    // session on this instance.
    this.subStyleOpen = true;
    this._openSelect = null;
    // Round 15: Chromecast. `castDevices` is the last scan's result,
    // `castScanning` is true while a scan is running, `castActive` is the
    // name of the TV currently playing this episode (null when local),
    // and `castPaused` tracks the TV's play state while casting (the
    // local video is paused then, so it cannot answer for the icon).
    this.castDevices = [];
    this.castScanning = false;
    this.castActive = null;
    this.castPaused = false;
    this.scrubbing = false;
    this.pendingSeek = null;
    // Round 22 item 3: the auto-next countdown, while it is asking.
    // { advance, timer, endsAt, left } or null.
    this._countdown = null;
    // Subtitle position: where the dialogue line sits, percent of the
    // frame height (smaller = higher). Saved in prefs so it carries
    // across episodes and sessions.
    this.subPos = clampSubPos(prefs().subPos);
    // Round 22 item 7: subtitle delay for the anime now open, in ms.
    // Loaded per anime in open(); applied to cue times from originals.
    this.subDelayMs = 0;
    // Windowed cue shifting (see _applySubDelay): where the shifted
    // window is centred, and whether cues outside it still owe a shift.
    this._subDelayWindowT = null;
    this._subDelayDirty = false;
    // Seek-tip geometry cache + rAF paint coalescing (see _paintTip).
    this._trackRect = null;
    this._tipRaf = null;
    this._tipX = 0;
    this._scrubRaf = null;
    this._scrubT = 0;
    // Round 22 item 10: ambient glow. Off until asked for; the sampled
    // colour is smoothed toward each new frame average (_ambientRgb is
    // what is painted, floats so the easing does not quantise).
    this.ambient = prefs().ambient === true;
    this._ambientTimer = null;
    this._ambientCanvas = null;
    this._ambientCtx = null;
    this._ambientPainted = null;
    this._ambientRgb = null;
    this._ambientTainted = false;
    this._ambientPosterFor = null;
    // Round 22 item 17: volume normalization. The Web Audio graph is
    // built lazily on first enable (createMediaElementSource is one-way:
    // afterwards all audio routes through the graph), and toggling off
    // bypasses the compressor instead of tearing anything down.
    this.volNorm = prefs().volNorm === true;
    this._audio = null; // { ctx, source, comp, analyser, makeup }
    this._playUrl = null;
    this._usingMse = false;
    // Round 31: seekbar thumbnail preview (see the constants up top).
    // Default on, like the ambient pattern but opt-out: prefs.seekPreview
    // is only ever written as an explicit boolean by the settings toggle.
    this.seekPreview = prefs().seekPreview !== false;
    this._sp = null; // live clone session, or null
    this._spGen = 0; // bumped whenever the source identity changes
    this._spFailKey = null; // `${gen}:${url}` that failed; never retried
    this._spTimer = null; // intent/throttle timer
    this._spTarget = null; // latest hover/drag time, seconds
    this._spRatio = 0; // latest tip position, for re-clamping
    this._spHover = false;
    // Round 32: lowest variant from the main player's own manifest
    // ({ gen, url, height, bitrate }), the frame cache, and pre-warm
    // bookkeeping. The cache is per source generation and cleared on
    // invalidate / toggle-off; it outlives the clone (mini/PiP return
    // still shows instant frames).
    this._spVariant = null;
    this._spCache = new Map(); // bucket -> { t, canvas }
    this._spCanvasT = null; // time of the cached frame currently shown
    this._spPrewarmTimer = null;
    this._spPrewarmTries = 0;
    this._spRetriedGen = -1; // one fresh-clone retry per source gen
    this._spDirectFailedGen = -1; // direct variant failed; use master
    this._spForceMaster = false; // next clone build must use the master
    this._spLastTarget = null; // for hover direction / predictive fetch
    this._spDir = 0;
    // Storyboard pre-capture (own clone, own lifecycle; see constants).
    this._sb = null; // { hls, video, ready, directVariant, ... }
    this._sbQueue = []; // anchor times still to capture, priority first
    this._sbDone = new Set(); // anchor bucket indexes attempted this gen
    this._sbBytes = 0; // fragment bytes fetched this gen (budget)
    this._sbRunning = false;
    this._sbTimer = null;
    this._sbPartial = true; // Range-capped fragments until proven broken
    this._sbPartialFails = 0;
    this._sbGen = -1; // gen the queue/budget belong to
    this._sbBuckets = 0;
    this._sbStartedAt = 0;
    this._sbWarmMs = null; // ms from storyboard start to queue drained
    // Round 33: site storyboard (sprite_vtt) for the current source.
    // _siteSbUrl is what the play response named (null = none/offline);
    // _siteSb is the fetch state for this source generation:
    // { gen, state: "pending"|"ready"|"failed", cues, images, bytes }.
    this._siteSbUrl = null;
    this._siteSb = null;
    this._siteSbTimer = null;
    this._siteSbTries = 0;
    this._siteSbAbort = null;
    // Counters so verification can prove create/destroy/stop behaviour
    // without guessing from the outside.
    this._spStats = {
      created: 0, destroyed: 0, seeks: 0, frames: 0, failures: 0,
      stopLoads: 0, prewarms: 0, retries: 0, cacheShows: 0, cacheSkips: 0,
      sbCaptured: 0, sbFailed: 0, sbBytes: 0,
      siteShows: 0, siteBytes: 0, siteCues: 0, siteFailures: 0,
    };

    this.root = $("player-root");
    this.shell = this.root.querySelector(".player-shell");
    this.video = $("video");
    this.title = $("p-title");
    this.sub = $("p-sub");
    this.spinner = $("p-spinner");
    this.seek = $("p-seek");
    this.trackEl = $("p-track");
    this.fill = $("p-fill");
    this.buffer = $("p-buffer");
    this.thumb = $("p-thumb");
    this.tip = $("p-tip");
    // Round 31: the tip holds a thumbnail frame + a time span. Paints must
    // write the span, never tip.textContent (that would wipe the clone).
    // Built here if the markup predates the frame, so the two never drift.
    this.tipFrame = this.tip.querySelector(".seek-tip-frame");
    this.tipVideo = this.tip.querySelector(".seek-tip-video");
    this.tipTime = this.tip.querySelector(".seek-tip-time");
    if (!this.tipTime || !this.tipFrame || !this.tipVideo) {
      this.tipVideo = el("video", {
        class: "seek-tip-video", muted: true, playsinline: true,
        preload: "none", tabindex: "-1",
      });
      this.tipVideo.muted = true;
      this.tipFrame = el("span", { class: "seek-tip-frame", hidden: true }, this.tipVideo);
      this.tipTime = el("span", { class: "seek-tip-time" }, "0:00");
      this.tip.replaceChildren(this.tipFrame, this.tipTime);
    }
    // Round 32: cached-frame overlay inside the tip frame, above the
    // clone video. Built here (not in index.html) like the fallback
    // above, so markup and code cannot drift. 160x90 matches the card;
    // snapshots are drawn at this size, never full rendition size.
    this.tipCanvas = el("canvas", {
      class: "seek-tip-canvas", width: 160, height: 90, hidden: true,
    });
    this.tipFrame.append(this.tipCanvas);
    this.cur = $("p-cur");
    this.dur = $("p-dur");
    this.playBtn = $("p-play");
    this.skipBtn = $("p-skip");
    this.skipLabel = el("span", {});
    this.marksEl = $("p-marks");
    this.vol = $("p-vol");
    this.muteBtn = $("p-mute");
    this.menu = $("p-menu");
    this.partyBar = $("p-party");
    this.toastEl = $("p-toast");

    // Cue paint lives in its own sheet so a style change is one string write
    // rather than a class on every cue.
    // Most-replayed heatmap (feature 3): local-only, from this user's
    // own replays on this PC — see replayed.js. Lives inside the seek
    // track so storyboard hover/drag behaviour is untouched.
    this._replayed = attachReplayed({ trackEl: this.trackEl, seek: this.seek, video: this.video });

    this._cueStyle = document.createElement("style");
    document.head.append(this._cueStyle);

    this._wire();
    this._paintSubs();
    this._paintSubStyle();
    this._paintAspect();
    // Feature 8: PiP window state relay (Rust pip_report/pip_return).
    // Registered once for the player's life; every handler no-ops
    // unless this player handed playback to PiP.
    window.desktop?.onPipState?.((state) => this._onPipState(state));
    window.desktop?.onPipReturn?.((payload) => this._onPipReturn(payload));
    window.desktop?.onPipClosed?.((payload) => this._onPipReturn(payload));
    // Prewarm hidden PiP window (YouTube port) so first PiP click is instant.
    setTimeout(() => window.desktop?.pipPrewarm?.().catch(() => {}), 4000);
  }

  /* ------------------------------ wiring ------------------------------ */

  _wire() {
    const v = this.video;
    $("p-back").innerHTML = icon("chevronLeft", 18);
    // Slim title bar window controls (round 8): same commands as the main
    // topbar's min/max/close, same thin-line glyphs.
    $("p-win-min").innerHTML = icon("winMin", 12);
    $("p-win-max").innerHTML = icon("winMax", 11);
    $("p-win-close").innerHTML = icon("close", 12);
    $("p-win-min").onclick = () => window.desktop?.windowMinimize?.();
    // Round 10: in the player, maximising removes the title bar (row 1) —
    // only the player remains. The command returns the new state.
    $("p-win-max").onclick = async () => {
      const max = await window.desktop?.windowMaximize?.().catch(() => undefined);
      if (typeof max === "boolean") this.root.classList.toggle("win-max", max);
    };
    $("p-win-close").onclick = () => window.desktop?.windowClose?.();
    this.playBtn.innerHTML = icon("play", 17);
    $("p-back10").innerHTML = icon("rewind10", 22);
    $("p-fwd10").innerHTML = icon("forward10", 22);
    $("p-prev").innerHTML = icon("prev", 18);
    $("p-next").innerHTML = icon("next", 18);
    this.muteBtn.innerHTML = icon("volume", 18);
    $("p-dl").innerHTML = icon("download", 18);
    $("p-settings").innerHTML = icon("gear", 18);
    $("p-subs").innerHTML = CC_SVG(false);
    $("p-full").innerHTML = icon("fullscreen", 18);
    // Mini button (round 15; merged round 35): created here because
    // index.html is not this round's file — it joins the controls row
    // before Fullscreen, where the old minus-glyph mini button sat. The
    // separate PiP button that used to sit to its left is gone; its
    // rect-in-rect glyph moves onto this button (the dash read as window
    // minimise). PiP itself stays on the I key.
    this.miniBtn = el("button", { id: "p-mini", class: "pbtn", type: "button", title: "Mini player", "aria-label": "Mini player", html: MINI_SVG(18) });
    // Aspect button (round 36): one click cycles one RVX mode and toasts
    // its name — settings never opens. Round 39 removed the sheet's
    // Aspect row; this button and A / Shift+A are the way in now.
    // 2026-12-27 (Shihab): moved to the top-right cluster beside CC
    // (CC, Aspect, Cast, gear — appended with the cluster below);
    // created here like the mini button, index.html stays untouched.
    // _paintAspect keeps title/aria naming the live mode.
    this.aspectBtn = el("button", { id: "p-aspect", class: "pbtn", type: "button", title: "Aspect ratio (A)", "aria-label": "Aspect ratio", html: ASPECT_SVG(18), onclick: () => this._cycleAspect(1) });
    // PiP button (feature 8): pops playback out into the always-on-top
    // PiP window (pip.html) with CC/Cast/settings at its top and an Up
    // next panel. 2026-12-27 (Shihab): bottom-left cluster, right
    // after Volume.
    this.pipBtn = el("button", { id: "p-pip", class: "pbtn", type: "button", title: "Picture-in-picture — always on top (I)", "aria-label": "Picture in picture", html: PIP_SVG(18), onclick: () => this._togglePip() });
    this.cinemaBtn = el("button", { id: "p-cinema", class: "pbtn", type: "button", onclick: () => this._toggleCinema() });
    $("p-full").before(this.cinemaBtn, this.miniBtn);
    document.querySelector("#player-root .controls .vol-wrap").after(this.pipBtn);
    this._paintCinema();
    // Mini bar: the only chrome the floating card keeps. Built here for the
    // same reason — index.html is not this round's file. Feature 8 adds
    // Up next (list overlay in the card) and pop-out to the PiP window;
    // the bar itself is the card's drag handle (movable mini).
    this.miniPlayBtn = el("button", { id: "p-mini-play", class: "pbtn", type: "button", title: "Play/Pause (Space)", "aria-label": "Play or pause", html: icon("play", 17), onclick: () => this._toggle() });
    this.miniTitleEl = el("span", { id: "p-mini-title", class: "p-mini-title" });
    this.miniBar = el(
      "div",
      { id: "p-mini-bar", class: "p-mini-bar", title: "Drag to move" },
      this.miniPlayBtn,
      this.miniTitleEl,
      el("button", { id: "p-mini-upnext", class: "pbtn", type: "button", title: "Up next", "aria-label": "Up next", html: UPNEXT_SVG(17), onclick: () => this._toggleMiniUpNext() }),
      el("button", { id: "p-mini-pip", class: "pbtn", type: "button", title: "Picture-in-picture — always on top (I)", "aria-label": "Picture in picture", html: PIP_SVG(17), onclick: () => this._togglePip() }),
      el("button", { id: "p-mini-restore", class: "pbtn", type: "button", title: "Back to player", "aria-label": "Back to full player", html: icon("fullscreen", 18), onclick: () => this.exitMini() }),
      el("button", { id: "p-mini-close", class: "pbtn", type: "button", title: "Close player (Esc)", "aria-label": "Close player", html: icon("close", 16), onclick: () => this.close() })
    );
    this.miniBar.hidden = true;
    this.shell.append(this.miniBar);
    // Mini Up next overlay (feature 8): the next episodes over the card,
    // above the mini bar. Hidden outside mini by CSS.
    this.miniUpNextEl = el("div", { id: "p-mini-upnext-list", class: "p-mini-upnext", hidden: true });
    this.shell.append(this.miniUpNextEl);
    this._wireMiniDrag();
    $("p-cast").innerHTML = icon("cast", 18);
    // Round 16 item 2: the settings gear, Cast and the CC toggle move out
    // of the crowded bottom bar into a top-right cluster in row 2, over the
    // video where the source watermark sits. The nodes move, so their
    // listeners (wired below) move with them; index.html is untouched.
    this.topActions = el("div", { id: "p-top-actions", class: "player-top-actions" });
    this.topActions.append($("p-subs"), this.aspectBtn, $("p-cast"), $("p-settings"));
    $("p-party").after(this.topActions);
    this.skipBtn.replaceChildren(el("span", { html: icon("next", 16) }), this.skipLabel);

    // Round 22 item 10: the ambient glow layer. Built here because
    // index.html is not this round's file; it sits above the picture
    // (whose black background paints the letterbox bars) and below the
    // chrome — see styles-r22-player.css.
    this.ambientEl = el("div", { class: "p-ambient", "aria-hidden": "true" });
    this.video.after(this.ambientEl);
    // Round 46: the loading stage. Opening an episode used to be
    // ~11s of black with a faint spinner and 0:00/0:00. Now the
    // poster backdrop, title and a stage label ("Loading episode…"
    // -> "Buffering…") sit over the black until the first frame can
    // play; the spinner is clearly visible inside it. No fake
    // progress — the seekbar stays at 0 until real metadata lands.
    // Round 52: both together — the blurred backdrop stays, and a
    // sharp poster card (the app's own 2:3 card art, same radius /
    // hairline / shadow language as the details poster) sits centre
    // with title, episode and the spinner + stage label below it.
    // The spinner node itself moves into the status row while the
    // stage is up (one spinner, one on/off state — a second copy
    // would drift) and returns to its home slot when the stage
    // hides, so a post-playback stall still gets the centred one.
    this._spinnerHome = this.spinner.nextElementSibling;
    this.loadPoster = el("div", { class: "p-load-poster", "aria-hidden": "true" });
    // Fallback plate under the sharp art: a missing/dead poster URL
    // leaves the shaped plate with the title's initial, never a
    // broken-image glyph, and the stack keeps its height either way.
    this.loadArtInitial = el("span", { class: "p-load-art-initial" }, "A");
    this.loadArtImg = el("img", {
      class: "p-load-art-img", alt: "", "aria-hidden": "true",
      decoding: "async", draggable: "false",
    });
    this.loadArt = el("div", { class: "p-load-art", "aria-hidden": "true" },
      el("div", { class: "p-load-art-fallback" }, this.loadArtInitial, el("i", {})),
      this.loadArtImg);
    this._loadArtSrc = null;
    this._loadArtFailed = null;
    this.loadArtImg.addEventListener("load", () => {
      if (this.loadArtImg.getAttribute("src") === this._loadArtSrc) {
        this.loadArt.classList.add("has-art");
      }
    });
    this.loadArtImg.addEventListener("error", () => {
      if (this.loadArtImg.getAttribute("src") === this._loadArtSrc) {
        this._loadArtFailed = this._loadArtSrc;
        this.loadArt.classList.remove("has-art");
      }
    });
    this.loadTitle = el("div", { class: "p-load-title" });
    this.loadEp = el("div", { class: "p-load-ep" });
    this.loadStage = el("div", { class: "p-load-stage", role: "status" }, "Loading episode…");
    this.loadStatus = el("div", { class: "p-load-status" }, this.loadStage);
    // Round 49: the loading stage gets its own back button. The chrome
    // back in row 2 can be faded/hit-test-dead while a load is pending
    // (fullscreen idle, clean mode), leaving a long load with no visible
    // way out. This one sits in the exact slot the chrome back occupies
    // (see styles.css) and the chrome back hides while the stage is up,
    // so there is never a duplicate; when playback starts and the stage
    // hides, the normal chrome back takes over in the same place. Same
    // .p-back style — transparent, drop-shadow chevron, hover wash.
    this.loadBackBtn = el("button", {
      id: "p-load-back", class: "p-back p-load-back", type: "button",
      title: "Back (Esc)", "aria-label": "Back", html: icon("chevronLeft", 18),
    });
    this.loadEl = el("div", { class: "p-loading", hidden: true },
      this.loadPoster,
      this.loadBackBtn,
      el("div", { class: "p-load-card" },
        this.loadArt, this.loadTitle, this.loadEp, this.loadStatus));
    this.ambientEl.after(this.loadEl);
    this.root.classList.toggle("ambient-on", this.ambient);

    // Round 22 item 3: the auto-next countdown card. One element serves
    // the full player and the mini card (CSS compacts it there). It is
    // not chrome the idle timer owns — see the stylesheet.
    this.nextTitleEl = el("div", { class: "p-next-title" });
    this.nextCountEl = el("div", { class: "p-next-count", "aria-live": "polite" });
    this.nextBarEl = el("i", {});
    this.nextCard = el(
      "div",
      { id: "p-next-card", class: "p-next-card", role: "alertdialog", "aria-label": "Next episode" },
      el("div", { class: "p-next-kicker" }, "Up next"),
      this.nextTitleEl,
      this.nextCountEl,
      el("div", { class: "p-next-bar", "aria-hidden": "true" }, this.nextBarEl),
      el(
        "div",
        { class: "p-next-btns" },
        el(
          "button",
          { class: "p-next-btn", type: "button", onclick: () => this.cancelAutoNext() },
          "Cancel"
        ),
        el(
          "button",
          {
            class: "p-next-btn primary",
            type: "button",
            onclick: () => this._advanceAutoNext(),
          },
          "Play now"
        )
      )
    );
    this.nextCard.hidden = true;
    this.shell.append(this.nextCard);

    // The way out must answer on the FIRST press, not the first click.
    // A click can be swallowed while the chrome is waking or the stream is
    // still loading — the user reported exactly that: one click does nothing,
    // the second (a double-click) works. pointerdown fires before any of
    // that, so Back closes on press; the click stays as a fallback for
    // keyboards / assistive tech that synthesize clicks without pointerdown.
    const backBtn = $("p-back");
    backBtn.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      this.close();
    });
    backBtn.onclick = () => this.close();
    // Round 49: the loading-stage back answers on pointerdown exactly
    // like the chrome back. close() is the cancel: it bumps the
    // generation (every pending load step checks it), destroys hls.js,
    // pauses and empties the element, and clears the spinner/stage and
    // prefetch timers — so nothing can start playing after the close.
    this.loadBackBtn.addEventListener("pointerdown", (e) => {
      e.stopPropagation();
      this.close();
    });
    this.loadBackBtn.onclick = () => this.close();

    this.playBtn.onclick = () => this._toggle();
    $("p-back10").onclick = () => this.nudge(-10);
    $("p-fwd10").onclick = () => this.nudge(10);
    this.skipBtn.onclick = () => this._applySkip();
    $("p-prev").onclick = () => this.hooks.onPrev?.();
    $("p-next").onclick = () => this.hooks.onNext?.();
    $("p-full").onclick = () => {
      if (document.fullscreenElement) {
        this._leavingFullscreen = true;
        document.exitFullscreen();
      } else {
        this._wasFullscreen = true;
        this.root.requestFullscreen();
      }
    };
    this.muteBtn.onclick = () => {
      v.muted = !v.muted;
      this._paintMute();
      savePrefs({ muted: v.muted });
    };
    this.vol.oninput = () => {
      v.volume = this.vol.value / 100;
      v.muted = v.volume === 0;
      this._paintMute();
      savePrefs({ volume: v.volume, muted: v.muted });
    };

    const saved = prefs();
    if (typeof saved.volume === "number") {
      v.volume = saved.volume;
      this.vol.value = Math.round(v.volume * 100);
    }
    v.muted = !!saved.muted;
    this._paintMute();

    $("p-settings").onclick = () => this.toggleMenu("speed");
    // Round 16 item 2: CC is a direct toggle now, not a sheet opener — the
    // sheet keeps the track list for choosing a language.
    $("p-subs").onclick = () => this._toggleSubtitles();
    $("p-cast").onclick = () => this._onCastButton();
    $("p-dl").onclick = () => this._downloadCurrent();
    this.miniBtn.onclick = () => this.enterMini();

    // A paused frame keeps its chrome: the controls are the only way back to
    // playback with a mouse, and a hidden cursor over a still picture is a dead
    // end. Playing again hands the picture back to the idle timer.
    v.addEventListener("play", () => {
      // Pressing play on the ended frame means "watch this one again",
      // not "next": the countdown stands down and the episode resumes
      // (the element restarts it from the beginning itself).
      if (this._countdown) this._dismissCountdown();
      this._paintPlay();
      this._wake();
      this._ambientSync();
    });
    v.addEventListener("pause", () => {
      this._paintPlay();
      this._wake(true);
      this._ambientSync();
    });
    // Round 34: a seek fires `waiting` immediately even when the target
    // is already buffered — the element still has to decode from the
    // segment keyframe to the seek point, and on a downloaded (best
    // rendition) episode that measured 0.7-1.2s in the VM harness with
    // 33s buffered ahead and zero segment requests. Painting the
    // spinner on the first `waiting` made every ±5/10s nudge read as
    // "buffering/loading". The spinner now waits out a short grace
    // period: a seek or stall that recovers inside it never shows one,
    // a real stall still does. Initial load is unaffected — open()
    // shows the spinner directly.
    v.addEventListener("waiting", () => this._spinnerArm());
    v.addEventListener("playing", () => {
      this._hasPlayed = true;
      markPlaybackPlaying(this._diagAttempt);
      this._spinnerHide();
      this.shell.classList.remove("switching");
    });
    // Diagnostics: a media-element error (network/decode) is a real
    // playback failure with a code worth exporting. Src-not-supported
    // during source teardown/close is noise, so it is only noted.
    v.addEventListener("error", () => {
      if (this.root.hidden || !this._playUrl || !v.error) return;
      const { code, message } = v.error;
      if (code === 2 || code === 3) {
        failPlayback(this._diagAttempt, `media-error-${code}`, message || "Video element error");
      } else {
        notePlayback(this._diagAttempt, "media-error", { code, message: message || "" });
      }
    });
    v.addEventListener("canplay", () => { this._hasPlayed = true; this._spinnerHide(); });
    v.addEventListener("loadedmetadata", () => {
      this.dur.textContent = fmt(v.duration);
      this._paintMarks();
      const p = this.ctx && getProgress(this.ctx.epId);
      if (p && p.time > 5 && p.time < v.duration - 15) v.currentTime = p.time;
    });
    v.addEventListener("timeupdate", () => this._paintTime());
    v.addEventListener("progress", () => this._paintBuffer());
    v.addEventListener("ended", () => {
      this._save(true);
      this._ambientSync();
      // The shell decides what ending means: countdown, straight advance
      // (never, since round 22 — the countdown is the advance), staying
      // put when auto-next is off, or "last episode".
      this.hooks.onEnded?.();
    });
    // Seeking back from the ended frame is the other way of saying
    // "stay": cancel the countdown and resume this episode from there.
    v.addEventListener("seeking", () => {
      if (!this._countdown) return;
      if (v.duration && v.currentTime < v.duration - 0.25) {
        this._dismissCountdown();
        v.play().catch(() => this._autoplayBlocked());
      }
    });
    v.addEventListener("ratechange", () => {
      this.speed = v.playbackRate;
    });
    v.addEventListener("enterpictureinpicture", () => this._paintPip(true));
    v.addEventListener("leavepictureinpicture", () => this._paintPip(false));

    // While the settings sheet is up, the first click anywhere else only
    // dismisses it — otherwise picking a quality would also pause the episode.
    this.root.addEventListener(
      "click",
      (e) => {
        if (!this.menuOpen) return;
        if (this.menu.contains(e.target)) return;
        if (e.target.closest?.("#p-settings, #p-subs")) return;
        e.stopPropagation();
        e.preventDefault();
        this.closeMenu();
      },
      true
    );

    // The picture is the clean-view switch: one click drops every control, the
    // next brings them back. A paused frame has nothing to watch behind it, so
    // there a click resumes instead of hiding the only way to resume. A double
    // click still means fullscreen, so a single one waits to find out.
    let clickTimer = null;
    v.addEventListener("click", () => {
      // Mini: a click is play/pause, not the full player's hide-chrome
      // switch — the card has no chrome to hide and no fullscreen to enter.
      if (this.miniMode) {
        this._toggle();
        return;
      }
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        if (v.paused) {
          this._toggle();
          this._wake(true);
        } else if (this.root.classList.contains("idle")) {
          this._wake(true);
        } else {
          this._hideChrome();
        }
      }, 200);
    });
    v.addEventListener("dblclick", () => {
      clearTimeout(clickTimer);
      // Mini: a double-click restores the full player, it does not go
      // fullscreen — the card is for browsing, not for watching big.
      if (this.miniMode) {
        this.exitMini();
        return;
      }
      $("p-full").click();
    });

    // Right-click on the picture toggles the clean player: every control
    // (rows, seekbar, skip button) hides, and a second right-click brings
    // it all back. The browser context menu never appears in the player.
    // Separate from idle: moving the mouse does not wake clean mode (idle
    // only owns the `idle` class); turning clean off hands the picture
    // back to the normal idle rules, chrome up.
    v.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      // Mini has no clean mode: the card is already as small as it gets.
      if (this.miniMode) return;
      if (this.menuOpen && this._openSelect) {
        this._openSelect = null;
        this._paintMenu();
      } else if (this.menuOpen) this.closeMenu();
      const clean = this.root.classList.toggle("clean");
      if (!clean) this._wake(true);
    });

    // The tip paint is rAF-coalesced (see _queueTip): pointermove can
    // arrive far faster than frames, and each paint used to force a
    // synchronous layout through getBoundingClientRect.
    this.trackEl.addEventListener("mouseenter", () => {
      this._trackRect = this.trackEl.getBoundingClientRect();
      this._spHover = true;
    }, { passive: true });
    this.trackEl.addEventListener("mousemove", (e) => {
      if (!this.scrubbing) this._queueTip(e.clientX);
    }, { passive: true });
    this.trackEl.addEventListener("mouseleave", () => {
      this._cancelTip();
      this._spHover = false;
      if (!this.scrubbing) {
        this.tip.classList.remove("on");
        // Stop fetching preview segments the moment the pointer leaves;
        // the clone itself stays warm for the episode (round 32).
        this._spHoverEnd();
      }
    }, { passive: true });
    this.seek.addEventListener("pointerdown", () => this._beginScrub(), { passive: true });
    this.seek.addEventListener("input", () => this._queueScrub(this._seekValue()));
    this.seek.addEventListener("change", () => this._endScrub());
    this.seek.addEventListener("pointerup", () => this._endScrub());
    this.seek.addEventListener("pointercancel", () => this._endScrub());
    v.addEventListener("seeked", () => {
      if (this.pendingSeek != null) this._releaseSeek();
      // Cues around the new position owe the subtitle delay (windowed
      // shifting, see _applySubDelay).
      this._applySubDelay();
    });
    document.addEventListener("visibilitychange", () => {
      this._ambientSync();
      // A hidden tab previews nothing: stop the clone loading too.
      if (document.hidden) this._spHoverEnd();
    });

    // Idle cursor / control hiding. The pointer resting on the chrome itself
    // keeps it up — hiding the bar out from under the button being aimed at is
    // the one case where going quiet is worse than clutter.
    this._overChrome = false;
    // One idle timer, rescheduled from the last wake: mousemove used to
    // clear+recreate the timer (and re-walk closest()) on every event.
    // The hide still lands exactly IDLE_MS after the last movement —
    // the timer checks how long ago that was and waits out the rest.
    this._idle = null;
    this._lastWake = 0;
    this._wake = (hold) => {
      if (this.root.classList.contains("idle")) this.root.classList.remove("idle");
      this._lastWake = performance.now();
      if (this.miniMode || hold || this._overChrome) {
        // the floating card keeps its own bar; held/hovered chrome stays
        clearTimeout(this._idle);
        this._idle = null;
        return;
      }
      if (this._idle) return; // pending timer reschedules from _lastWake
      const tick = () => {
        const remain = IDLE_MS - (performance.now() - this._lastWake);
        if (remain > 0) {
          this._idle = setTimeout(tick, remain);
          return;
        }
        this._idle = null;
        if (!v.paused && !this.menuOpen && !this._overChrome) this.root.classList.add("idle");
      };
      this._idle = setTimeout(tick, IDLE_MS);
    };
    this._hideChrome = () => {
      clearTimeout(this._idle);
      this._idle = null;
      this.root.classList.add("idle");
    };
    let lastMoveTarget = null;
    this.root.addEventListener("mousemove", (e) => {
      // Whether the pointer is over chrome depends only on the target's
      // ancestor chain, which does not change under a resting target.
      if (e.target !== lastMoveTarget) {
        lastMoveTarget = e.target;
        this._overChrome = !!e.target.closest?.(".player-top, .player-sub, .player-bottom, #p-menu, #p-skip");
      }
      this._wake();
    }, { passive: true });
    // Any control click keeps the chrome up. The picture is not a control here —
// it decides for itself after its own delay, and waking on its click would
// cancel the hide it just asked for.
    this.root.addEventListener("click", (e) => {
      if (e.target !== v) this._wake();
    });

    // Capture phase, so the player's Escape is answered before any other
    // keydown handler on the page can swallow it (the search box and modal
    // handlers both listen for Escape too).
    document.addEventListener("keydown", (e) => this._key(e), true);
    // Volume normalization (item 17): an AudioContext built without a user
    // gesture starts suspended, and a suspended graph is silence — so a
    // remembered "on" only builds its graph at the first gesture inside
    // the player, and any later gesture resumes a context the OS parked.
    const audioGesture = () => {
      if (this.root.hidden) return;
      if (this._audio) {
        if (this._audio.ctx.state === "suspended") this._audio.ctx.resume().catch(() => {});
      } else if (this.volNorm) {
        this._buildAudioGraph();
      }
    };
    document.addEventListener("pointerdown", audioGesture, { capture: true, passive: true });
    document.addEventListener("keydown", audioGesture, true);
    document.addEventListener("fullscreenchange", () => {
      this._trackRect = null;
      this._spReclamp();
      this._paintFullscreen();
      this._onFullscreenChange();
      // Leaving fullscreen can land on a maximised window — re-read the
      // state so the title-bar rule stays right.
      this._syncMaximized();
    });
    this._paintFullscreen();

    // A window resize is the only signal that the OS maximised or restored
    // the window behind the player's back (Win+Up, drag to the top, or the
    // window was already maximised when the player opened) — re-read the
    // state, debounced, while the player is open.
    window.addEventListener("resize", () => {
      this._trackRect = null;
      this._spReclamp();
      if (this.root.hidden) return;
      clearTimeout(this._maxTimer);
      this._maxTimer = setTimeout(() => this._syncMaximized(), 150);
    }, { passive: true });

    // Watch page: the settings sheet also dismisses on a click in the
    // page below/right of the player, not only inside the player root.
    document.addEventListener("pointerdown", (e) => {
      if (!this.menuOpen || this.root.hidden || this.miniMode) return;
      if (this.root.contains(e.target)) return;
      this.closeMenu();
    }, true);
    this.menu.addEventListener("click", (e) => {
      if (e.target === this.menu) this.closeMenu();
      // A click elsewhere in the sheet closes an open dropdown box
      // (Speed/Quality/Audio/Server/subtitle language) without closing
      // the sheet itself. (MovieBox Variant A, c052ce2.)
      else if (this._openSelect && !e.target.closest?.(".pm-select")) {
        this._openSelect = null;
        this._paintMenu();
      }
    });
  }

  _key(e) {
    if (this.root.hidden) return;
    // Feature 8: while the PiP window owns playback this player is
    // suspended — transport keys must not act on the empty element.
    // I / Esc bring playback back; everything else is PiP's (or the
    // page being browsed under the placeholder).
    if (this.pipWindow) {
      if (e.code === "KeyI" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const t = e.target;
        if (!(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable))) {
          e.preventDefault();
          this._requestPipReturn();
        }
      }
      return;
    }
    // A dialog sits above the player; space and arrows belong to it, not the stream.
    if (!document.getElementById("modal-root").hidden) return;
    // Escape is answered BEFORE the input guard below: the seek slider is an
    // <input>, so a focused slider used to swallow Escape entirely and the
    // player would not close (user report, 2026-11-28).
    if (e.code === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Typing in a text field (the watch page's episode search, the
      // top-bar search) owns Escape — it must not close the player
      // from under the query. Range inputs (seek/volume) keep the
      // player meaning, as before.
      const t = e.target;
      if (
        t && (t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable ||
          (t.tagName === "INPUT" && t.type !== "range"))
      ) return;
      // The countdown is a question; Escape answers "stay", it does not
      // also leave the player (or the mini card) on the same press. A
      // sheet opened over the countdown still closes first.
      if (this.menuOpen) this.closeMenu();
      else if (this._countdown) this.cancelAutoNext();
      // Mini is an intermediate state: the first Escape restores the full
      // player, the next one closes it.
      else if (this.miniMode) this.exitMini();
      else if (this.cinema) this._toggleCinema();
      // In fullscreen Chromium eats the first Escape to exit fullscreen
      // and the page never sees it, so this branch only runs windowed —
      // and _onFullscreenChange() tells the user the next Escape closes.
      else if (!document.fullscreenElement) this.close();
      return;
    }
    // While the countdown asks, Space/Enter mean Play now — even with the
    // seek slider focused (it is an <input>, so this sits above the guard
    // below). A focused button on the card itself keeps its own meaning:
    // Enter on Cancel cancels.
    if (
      this._countdown &&
      (e.code === "Space" || e.code === "Enter" || e.code === "NumpadEnter") &&
      !e.ctrlKey && !e.metaKey && !e.altKey &&
      !this.nextCard.contains(e.target) &&
      e.target.tagName !== "TEXTAREA" && e.target.tagName !== "SELECT" &&
      !(e.target.tagName === "INPUT" && e.target.type !== "range")
    ) {
      e.preventDefault();
      this._advanceAutoNext();
      return;
    }
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA") return;
    // Ctrl and Alt combinations belong to the app and the window, not the stream.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.code) {
      case "Space":
      case "KeyK":
        e.preventDefault();
        this._toggle();
        break;
      case "ArrowRight":
      case "KeyL":
        e.preventDefault();
        this.nudge(10);
        break;
      case "ArrowLeft":
      case "KeyJ":
        e.preventDefault();
        this.nudge(-10);
        break;
      case "ArrowUp":
        e.preventDefault();
        this._volumeBy(0.05);
        break;
      case "ArrowDown":
        e.preventDefault();
        this._volumeBy(-0.05);
        break;
      case "KeyM":
        this.video.muted = !this.video.muted;
        this._paintMute();
        savePrefs({ muted: this.video.muted });
        break;
      case "KeyC":
        if (this.subTracks.length) this._selectSubtitle(this.subIndex >= 0 ? -1 : this.subOnIndex);
        break;
      // VLC's subtitle delay keys: G earlier, H later, 50ms a press.
      case "KeyG":
        this._setSubDelay(this.subDelayMs - SUB_DELAY_STEP, true);
        break;
      case "KeyH":
        this._setSubDelay(this.subDelayMs + SUB_DELAY_STEP, true);
        break;
      case "KeyA":
        this._cycleAspect(e.shiftKey ? -1 : 1);
        break;
      case "Equal":
      case "NumpadAdd":
        e.preventDefault();
        this._cycleSpeed(1);
        break;
      case "Minus":
      case "NumpadSubtract":
        e.preventDefault();
        this._cycleSpeed(-1);
        break;
      case "KeyN":
        this.hooks.onNext?.();
        break;
      case "KeyP":
        this.hooks.onPrev?.();
        break;
      case "KeyF":
        // Mini: F restores the full player first — a second F goes fullscreen.
        if (this.miniMode) this.exitMini();
        else $("p-full").click();
        break;
      case "KeyI":
        this._togglePip();
        break;
      case "KeyT":
        if (!this.miniMode) this._toggleCinema();
        break;
      // Escape is handled above, before the input guard (see _key top).
      case "BrowserBack":
        // Mouse side-button / keyboard back key: same way out as the ‹ chip.
        e.preventDefault();
        this.close();
        break;
    }
  }

  /** The window can be maximised outside the player's own button, so the
   *  title-bar rule is re-read from the window whenever the state may have
   *  changed — on open, on fullscreen changes, and on window resizes. */
  _syncMaximized() {
    window.desktop
      ?.windowIsMaximized?.()
      .then((m) => this.root.classList.toggle("win-max", !!m))
      .catch(() => {});
  }

  /** Fullscreen was left without the fullscreen button (i.e. by Escape or
   *  the system): the first Escape only exits fullscreen, so say so — the
   *  user reported Escape "not working" because nothing visibly happened
   *  on that first press. */
  _onFullscreenChange() {
    if (document.fullscreenElement) return;
    if (this.root.hidden || this._leavingFullscreen) {
      this._leavingFullscreen = false;
      return;
    }
    if (this._wasFullscreen) this._toast("Press Esc again to go back");
    this._wasFullscreen = false;
  }

  /* ------------------------------ state paint ------------------------------ */

  _toggle() {
    // While casting, the TV is the player: Space / the play button
    // pauses and resumes it instead of the (already paused) local video.
    if (this.castActive) {
      this._toggleCastPlayback();
      return;
    }
    const v = this.video;
    if (v.paused) v.play().catch(() => this._autoplayBlocked());
    else v.pause();
  }

  async _toggleCastPlayback() {
    try {
      if (this.castPaused) {
        await window.desktop?.castResume?.();
        this.castPaused = false;
        } else {
        await window.desktop?.castPause?.();
        this.castPaused = true;
        }
      this._paintPlay();
    } catch (e) {
      this._toast("Could not control the TV: " + (e?.message || e), 4000);
    }
  }

  /* Public playback controls for the media keys (item 13, mediakeys.js).
     They route exactly like the on-screen controls: casting talks to the
     TV, and play on the ended frame resumes this episode rather than
     accepting the countdown. */
  play() {
    if (this.root.hidden || this.pipWindow) return;
    if (this.castActive) {
      if (this.castPaused) this._toggleCastPlayback();
      return;
    }
    this.video.play().catch(() => this._autoplayBlocked());
  }

  pause() {
    if (this.root.hidden) return;
    // A media pause during the countdown answers "stay", like Cancel.
    if (this._countdown) this.cancelAutoNext();
    if (this.castActive) {
      if (!this.castPaused) this._toggleCastPlayback();
      return;
    }
    this.video.pause();
  }

  togglePlayback() {
    if (this.root.hidden || this.pipWindow) return;
    this._toggle();
  }

  /** Media stop: halt and rewind, but stay in the player — the metadata
      stays registered so Play picks the episode up again. Closing the
      player is what hands the keys back to other apps. */
  stopPlayback() {
    if (this.root.hidden) return;
    if (this._countdown) this.cancelAutoNext();
    if (this.castActive) {
      if (!this.castPaused) this._toggleCastPlayback();
      return;
    }
    this.video.pause();
    if (this.video.duration) this.video.currentTime = 0;
    this._wake(true);
  }

  seekTo(t) {
    if (this.root.hidden || !isFinite(t)) return;
    this.video.currentTime = Math.max(0, Math.min(this.video.duration || 0, t));
    this._applySubDelay();
  }

  /* Public surface for the gamepad (item 19): same actions as the keys
     and buttons, no new behaviour. */
  get isOpen() {
    return !this.root.hidden;
  }

  get isMini() {
    return this.miniMode;
  }

  /** Feature 8: the PiP window owns playback; this player is suspended. */
  get isPipWindow() {
    return this.pipWindow;
  }

  volumeBy(delta) {
    if (this.root.hidden || this.pipWindow) return;
    this._volumeBy(delta);
  }

  toggleFullscreen() {
    if (this.root.hidden || this.miniMode || this.pipWindow) return;
    if (document.fullscreenElement) {
      this._leavingFullscreen = true;
      document.exitFullscreen();
    } else {
      this._wasFullscreen = true;
      this.root.requestFullscreen();
    }
  }

  toggleSubtitles() {
    if (this.root.hidden || this.pipWindow) return;
    this._toggleSubtitles();
  }

  openSettings() {
    if (this.root.hidden || this.miniMode || this.pipWindow) return;
    this.toggleMenu("speed");
  }

  /* --------------------- auto-next countdown (item 3) --------------------- */

  /** Ask before rolling on. The shell (app.js) has already decided that
      auto-next is on and a next episode exists; `label` names it and
      `advance` is the same step the Next button takes. */
  showAutoNextCountdown(label, advance) {
    this._dismissCountdown();
    this.closeMenu();
    this.nextTitleEl.textContent = label || "Next episode";
    const state = { advance, endsAt: Date.now() + NEXT_COUNTDOWN_MS, left: 5, timer: null };
    this._countdown = state;
    this.nextCard.hidden = false;
    this.root.classList.add("countdown");
    this._paintCountdown();
    // Restart the draining bar from full.
    this.nextBarEl.classList.remove("run");
    void this.nextBarEl.offsetWidth;
    this.nextBarEl.classList.add("run");
    // Chrome up for the question; after that the paused frame keeps it
    // up on its own, and the card itself is exempt from idle-hide.
    this._wake(true);
    state.timer = setInterval(() => {
      if (this._countdown !== state) return;
      const left = Math.ceil((state.endsAt - Date.now()) / 1000);
      if (left <= 0) {
        this._advanceAutoNext();
        return;
      }
      if (left !== state.left) {
        state.left = left;
        this._paintCountdown();
      }
    }, 200);
  }

  _paintCountdown() {
    const left = this._countdown?.left ?? 5;
    this.nextCountEl.textContent = `Next episode in ${left}`;
  }

  /** Cancel/Esc: stay on the ended frame, chrome up. */
  cancelAutoNext() {
    if (!this._countdown) return;
    this._dismissCountdown();
    this._wake(true);
  }

  _advanceAutoNext() {
    const state = this._countdown;
    if (!state) return;
    this._dismissCountdown();
    state.advance?.();
  }

  _dismissCountdown() {
    if (!this._countdown) return;
    clearInterval(this._countdown.timer);
    this._countdown = null;
    this.nextCard.hidden = true;
    this.nextBarEl.classList.remove("run");
    this.root.classList.remove("countdown");
  }

  get countdownActive() {
    return !!this._countdown;
  }

  /* ----------------------- ambient glow (item 10) -----------------------
     Sample the playing frame into a 16x9 canvas twice a second, average
     it, and wash the edges of the picture in that colour. The stream
     arrives through the loopback proxy without a crossorigin attribute,
     so the canvas may be tainted; readback is wrapped and a taint falls
     back to the poster's colour (accent.js sampling, read-only) rather
     than risking playback by adding crossorigin to the element. */

  /* Round 39: volume normalization, ambient glow and thumbnail preview
     moved from this sheet to app Settings > Playback, writing the same
     prefs keys. The player instance outlives a settings visit, so open()
     re-reads those three and applies any change made there. VolNorm
     only flips the flag (the graph still builds on the first gesture,
     exactly like a remembered "on"); turning it off bypasses at once. */
  _syncMovedPrefs() {
    const p = prefs();
    if ((p.ambient === true) !== this.ambient) this._setAmbient(p.ambient === true);
    const vn = p.volNorm === true;
    if (vn !== this.volNorm) {
      this.volNorm = vn;
      if (!vn) this._routeAudio();
    }
    const sp = p.seekPreview !== false;
    if (sp !== this.seekPreview) this._setSeekPreview(sp);
  }

  _setAmbient(on) {
    this.ambient = !!on;
    savePrefs({ ambient: this.ambient });
    this.root.classList.toggle("ambient-on", this.ambient);
    if (this.ambient && this._ambientTainted) this._ambientPoster();
    this._ambientSync();
    if (this.menuOpen) this._paintMenu();
  }

  /** Sampling only runs while it can be seen: glow on, player open,
      playing locally, full size, window visible. */
  _ambientSync() {
    const run =
      this.ambient &&
      !this.root.hidden &&
      !this.miniMode &&
      !this.castActive &&
      !this.video.paused &&
      !document.hidden &&
      !this._ambientTainted;
    if (run && !this._ambientTimer) {
      this._sampleAmbient();
      this._ambientTimer = setInterval(() => this._sampleAmbient(), 1000);
    } else if (!run && this._ambientTimer) {
      clearInterval(this._ambientTimer);
      this._ambientTimer = null;
    }
  }

  _sampleAmbient() {
    const v = this.video;
    if (v.readyState < 2 || !v.videoWidth) return;
    if (!this._ambientCanvas) {
      this._ambientCanvas = document.createElement("canvas");
      this._ambientCanvas.width = 16;
      this._ambientCanvas.height = 9;
      this._ambientCtx = this._ambientCanvas.getContext("2d", { willReadFrequently: true });
    }
    const ctx = this._ambientCtx;
    if (!ctx) return;
    let data;
    try {
      ctx.drawImage(v, 0, 0, 16, 9);
      data = ctx.getImageData(0, 0, 16, 9).data;
    } catch {
      // Tainted canvas (no CORS on the media): stop trying the frame and
      // glow with the poster's colour instead.
      this._ambientTainted = true;
      this._ambientSync();
      this._ambientPoster();
      return;
    }
    let r = 0, g = 0, b = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      r += data[i];
      g += data[i + 1];
      b += data[i + 2];
    }
    this._paintAmbient([r / n, g / n, b / n]);
  }

  /** Poster-colour fallback, once per episode. */
  _ambientPoster() {
    const c = this.ctx;
    if (!c || this._ambientPosterFor === c.epId) return;
    this._ambientPosterFor = c.epId;
    const epId = c.epId;
    samplePoster(c.poster ? assetUrl(c.poster) : "", { title: c.animeTitle })
      .then((hex) => {
        if (this.ctx?.epId !== epId || !this.ambient) return;
        const m = /^#(..)(..)(..)$/.exec(hex || "");
        if (m) this._paintAmbient([parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)], true);
      })
      .catch(() => {});
  }

  _paintAmbient([r, g, b], snap = false) {
    // A straight frame average is muddy; push it away from grey a little
    // so the halo reads as the scene's colour, not its brightness.
    const grey = (r + g + b) / 3;
    const boost = (x) => Math.max(0, Math.min(255, grey + (x - grey) * 1.45));
    const target = [boost(r), boost(g), boost(b)];
    if (!this._ambientRgb || snap || reduceMotionOn()) {
      this._ambientRgb = target;
    } else {
      // Ease toward the new average: twice-a-second steps would flicker.
      this._ambientRgb = this._ambientRgb.map((x, i) => x + (target[i] - x) * 0.4);
    }
    const [pr, pg, pb] = this._ambientRgb.map((x) => Math.round(x));
    // The colour lives on the glow layer itself, not the root: a custom
    // property on #player-root invalidates style for the whole player
    // subtree on every sample, while the layer is its only consumer.
    // Same rounded colour as last sample (a static scene) writes nothing.
    const packed = (pr << 16) | (pg << 8) | pb;
    if (packed === this._ambientPainted) return;
    this._ambientPainted = packed;
    this.ambientEl.style.setProperty("--ambient-rgb", `${pr} ${pg} ${pb}`);
  }

  /* ------------------ volume normalization (item 17) ------------------
     A DynamicsCompressor on the element's audio path, so loud scenes
     come down toward quiet ones instead of the viewer riding the volume
     keys. video.volume stays the volume control (it acts upstream of
     the graph); the graph only shapes dynamics.

     The silence risk: createMediaElementSource on cross-origin media
     without CORS outputs zeroes. What actually plays here:
       - hls.js/MSE (the normal path, online and downloaded alike): the
         element's source is a same-origin blob: MediaSource fed by
         script, so the graph hears it. Allowed.
       - Native HLS with a same-origin/blob:/data:/asset:/tauri: URL:
         origin-clean. Allowed.
       - Native HLS with a cross-origin http(s) URL (the loopback proxy
         or a direct CDN URL, no crossorigin attribute): tainted, would
         be silent. Refused with a toast; the toggle reverts.
     The graph is built once, lazily, on first enable (or first gesture
     when "on" was remembered) and never torn down — off is a bypass. */

  _volNormAllowed() {
    if (this._audio) return true; // already routed; bypass is always safe
    if (this._usingMse) return true;
    const url = this._playUrl || this.video.currentSrc || "";
    if (!url) return false;
    if (/^(blob:|data:|asset:|tauri:)/i.test(url)) return true;
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch {
      return false;
    }
  }

  _setVolNorm(on) {
    if (on && !this._volNormAllowed()) {
      this._toast("Volume normalization isn't available for this stream", 4200);
      if (this.menuOpen) this._paintMenu();
      return;
    }
    this.volNorm = !!on;
    savePrefs({ volNorm: this.volNorm });
    if (this.volNorm && !this._buildAudioGraph()) {
      // No graph, no normalization: revert rather than leave a toggle
      // claiming an effect that is not happening.
      this.volNorm = false;
      savePrefs({ volNorm: false });
    } else if (!this.volNorm) {
      this._routeAudio();
    }
    if (this.castActive) {
      this._toast("Volume normalization applies to local playback", 3600);
    }
    if (this.menuOpen) this._paintMenu();
  }

  _buildAudioGraph() {
    if (this._audio) {
      this._routeAudio();
      if (this._audio.ctx.state === "suspended") this._audio.ctx.resume().catch(() => {});
      return true;
    }
    if (!this._volNormAllowed()) return false;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) {
      this._toast("Volume normalization isn't available for this stream", 4200);
      return false;
    }
    try {
      const ctx = new AC();
      const source = ctx.createMediaElementSource(this.video);
      const comp = ctx.createDynamicsCompressor();
      // Broadcast-style leveling: everything above -24dB is pulled down
      // hard (12:1) with a soft knee, fast attack so a shout is caught,
      // slower release so the level does not pump between words.
      comp.threshold.value = -24;
      comp.knee.value = 30;
      comp.ratio.value = 12;
      comp.attack.value = 0.003;
      comp.release.value = 0.25;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      const makeup = ctx.createGain();
      analyser.connect(makeup);
      makeup.connect(ctx.destination);
      this._audio = { ctx, source, comp, analyser, makeup };
      ctx.addEventListener?.("statechange", () => {
        // Parked by the OS (sleep, device switch): the next gesture
        // resumes it (see _wire); nothing to do until then.
      });
      this._routeAudio();
      if (ctx.state === "suspended") ctx.resume().catch(() => {});
      return true;
    } catch {
      this._audio = null;
      return false;
    }
  }

  /** On: source → compressor → analyser → makeup → destination.
      Off: source → analyser → unity gain → destination (bypass). */
  _routeAudio() {
    const a = this._audio;
    if (!a) return;
    try { a.source.disconnect(); } catch { /* not connected yet */ }
    try { a.comp.disconnect(); } catch { /* not connected yet */ }
    if (this.volNorm) {
      a.source.connect(a.comp);
      a.comp.connect(a.analyser);
      // +6dB of makeup: the compressor only turns loud parts down, so
      // without this "normalized" would just mean "quieter".
      a.makeup.gain.value = 2.0;
    } else {
      a.source.connect(a.analyser);
      a.makeup.gain.value = 1.0;
    }
  }

  _paintPlay() {
    // While casting, the TV's state drives the icon — the local video is
    // paused for the whole cast, so reading it would always show "play".
    const paused = this.castActive ? !!this.castPaused : this.video.paused;
    // Round 10: the centre big-play circle is gone — the paused frame is
    // just the picture, and the bottom play button is the control.
    // The icon only re-parses when it actually flips.
    const name = paused ? "play" : "pause";
    if (name !== this._playIcon) {
      this._playIcon = name;
      this.playBtn.innerHTML = icon(name, 17);
      if (this.miniPlayBtn) this.miniPlayBtn.innerHTML = icon(name, 17);
    }
    this._paintMute();
  }

  _paintTime() {
    const v = this.video;
    // Windowed subtitle shifting: once the playhead has moved well away
    // from the shifted window, shift the next stretch (see
    // _applySubDelay). Checked here because timeupdate is the heartbeat.
    // Stuck-cue watchdog: if the showing track still paints a cue
    // whose window the playhead has left (seek/episode/track switch
    // races in the cue layer), force one repaint by toggling mode.
    const showing = this.subTracks[this.subIndex]?.el.track;
    if (showing?.activeCues?.length) {
      const t = v.currentTime || 0;
      for (const cue of showing.activeCues) {
        if (cue.endTime < t - 0.75 || cue.startTime > t + 0.75) {
          showing.mode = "disabled";
          showing.mode = "showing";
          break;
        }
      }
    }
    if (
      this._subDelayDirty &&
      this._subDelayWindowT != null &&
      Math.abs(v.currentTime - this._subDelayWindowT) > 90
    ) {
      this._applySubDelay();
    }
    // A seek that is still in flight owns the bar: repainting from the stream's
    // own clock is what made the thumb snap back and then jump.
    if (this.pendingSeek != null) {
      if (Math.abs(v.currentTime - this.pendingSeek) >= 1.5) return;
      clearTimeout(this._seekGuard);
      this.pendingSeek = null;
    }
    if (this.scrubbing) return;
    const ratio = v.duration ? v.currentTime / v.duration : 0;
    // timeupdate fires ~4x/s; most of these values only change ~1x/s
    // (the clock text, the 0-1000 slider step). Writing the same value
    // again still costs a DOM mutation, so each write is guarded by
    // the value already on the element.
    const curText = fmt(v.currentTime);
    if (this.cur.textContent !== curText) this.cur.textContent = curText;
    const seekVal = String(Math.round(ratio * 1000));
    if (this.seek.value !== seekVal) this.seek.value = seekVal;
    const pct = ratio * 100 + "%";
    if (this.fill.style.width !== pct) this.fill.style.width = pct;
    if (this.thumb.style.left !== pct) this.thumb.style.left = pct;
    this._updateSkip();
    this._save(false);
  }

  _paintBuffer() {
    const v = this.video;
    if (!v.duration || !v.buffered.length) return;
    const end = v.buffered.end(v.buffered.length - 1) / v.duration;
    const pct = Math.min(100, end * 100) + "%";
    if (this.buffer.style.width !== pct) this.buffer.style.width = pct;
  }

  /** Coalesce tip paints to one per frame, at the latest pointer x.
      The track rect is cached on mouseenter (invalidated on resize,
      fullscreen and open): reading it per mousemove forced a
      synchronous layout, because the previous tip write had dirtied it. */
  _queueTip(clientX) {
    this._tipX = clientX;
    if (this._tipRaf) return;
    this._tipRaf = requestAnimationFrame(() => {
      this._tipRaf = null;
      this._paintTip(this._tipX);
    });
  }

  _cancelTip() {
    if (this._tipRaf) cancelAnimationFrame(this._tipRaf);
    this._tipRaf = null;
  }

  _paintTip(clientX) {
    const r = this._trackRect || (this._trackRect = this.trackEl.getBoundingClientRect());
    const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width));
    const d = this.video.duration || 0;
    const t = ratio * d;
    const text = fmt(t);
    // The time span, never tip.textContent — the tip also holds the
    // thumbnail clone, and a textContent write would delete it.
    if (this.tipTime.textContent !== text) this.tipTime.textContent = text;
    this._spRatio = ratio;
    this.tip.style.left = this._spClampedLeft(ratio, r);
    this.tip.classList.add("on");
    this._spRequest(t);
  }

  /** Tip `left` in px, clamped so the whole card (frame included, once it
      appears) stays inside the track instead of spilling past its ends. */
  _spClampedLeft(ratio, rect) {
    const r = rect || this._trackRect || (this._trackRect = this.trackEl.getBoundingClientRect());
    if (!r.width) return ratio * 100 + "%";
    let w = this.tip.offsetWidth || 0;
    // Anticipate the frame while a preview is plausible, so the card does
    // not jump sideways the moment the first frame lands. A failed route,
    // the toggle being off, or reduce-motion means time-only: no reserve.
    if (
      this.seekPreview &&
      !reduceMotionOn() &&
      this._playUrl &&
      (this._siteSbActive() ||
        this._spFailKey !== `${this._spGen}:${this._playUrl}`)
    ) {
      w = Math.max(w, SEEK_PREVIEW_FRAME_W);
    }
    const half = w / 2;
    const x = ratio * r.width;
    const clamped =
      r.width <= w + 4 ? r.width / 2 : Math.max(half + 2, Math.min(r.width - half - 2, x));
    return clamped + "px";
  }

  /** Re-clamp at the last tip position (frame appeared, fullscreen or
      window size changed under a visible tip). */
  _spReclamp() {
    if (!this.tip.classList.contains("on") && !this.scrubbing) return;
    this._trackRect = null;
    this.tip.style.left = this._spClampedLeft(this._spRatio || 0);
  }

  _seekValue() {
    return (Number(this.seek.value) / 1000) * (this.video.duration || 0);
  }

  _beginScrub() {
    this.scrubbing = true;
    this.pendingSeek = null;
    clearTimeout(this._seekGuard);
    this._cancelTip();
    this.trackEl.classList.add("drag");
  }

  /** Coalesce scrub paints to one per frame at the latest position:
      input events can outrun the frame rate, and only the last paint
      before a frame is ever presented. _endScrub paints synchronously. */
  _queueScrub(t) {
    this._scrubT = t;
    if (this._scrubRaf) return;
    this._scrubRaf = requestAnimationFrame(() => {
      this._scrubRaf = null;
      if (this.scrubbing) this._scrubTo(this._scrubT);
    });
  }

  _cancelScrubPaint() {
    if (this._scrubRaf) cancelAnimationFrame(this._scrubRaf);
    this._scrubRaf = null;
  }

  /** Paints the bar at the pointer, with no help from the video. */
  _scrubTo(t) {
    if (!this.video.duration) return;
    const ratio = Math.max(0, Math.min(1, t / this.video.duration));
    const pct = ratio * 100 + "%";
    if (this.fill.style.width !== pct) this.fill.style.width = pct;
    if (this.thumb.style.left !== pct) this.thumb.style.left = pct;
    const text = fmt(t);
    if (this.cur.textContent !== text) this.cur.textContent = text;
    if (this.tipTime.textContent !== text) this.tipTime.textContent = text;
    this._spRatio = ratio;
    this.tip.style.left = this._spClampedLeft(ratio);
    this.tip.classList.add("on");
    // Dragging previews too; the synchronous paint _endScrub makes after
    // scrubbing flips off must not re-request a frame nobody is looking at.
    if (this.scrubbing) this._spRequest(t);
  }

  _endScrub() {
    if (!this.scrubbing) return;
    this.scrubbing = false;
    this._cancelScrubPaint();
    this.trackEl.classList.remove("drag");
    this.tip.classList.remove("on");
    // Drag over: stop preview loading, keep the clone warm for the next
    // hover (mouseleave's idle timer is what eventually destroys it).
    this._spHoverEnd();
    if (!this.video.duration) return;
    const t = this._seekValue();
    this.pendingSeek = t;
    this._scrubTo(t);
    // _scrubTo re-adds the tip's `on`; it only stays up if the pointer is
    // still over the bar (a drag released outside must not strand it).
    if (!this._spHover) this.tip.classList.remove("on");
    this.video.currentTime = Math.max(0, Math.min(this.video.duration, t));
    this._applySubDelay();
    // If the stream never reports the new position, stop holding the bar.
    clearTimeout(this._seekGuard);
    this._seekGuard = setTimeout(() => this._releaseSeek(), 5000);
  }

  _releaseSeek() {
    clearTimeout(this._seekGuard);
    this.pendingSeek = null;
    this._paintTime();
  }

  /* ------------- seekbar thumbnail preview (rounds 31-32) -------------
     See the SEEK_PREVIEW_* constants for the contract. In short: the time
     label always paints instantly; the nearest cached frame paints
     synchronously on top of it when one exists; the exact frame is
     best-effort from a muted paused clone of the lowest rendition, and
     every failure is a silent, sticky-per-source fall back to the
     time-only pill. A separate storyboard clone pre-captures coarse
     anchor frames into the same cache under a hard bandwidth budget. */

  _setSeekPreview(on) {
    this.seekPreview = !!on;
    savePrefs({ seekPreview: this.seekPreview });
    // Off means off now, not at the next hover: no clone, no storyboard
    // capture, no cached frames, no bandwidth.
    if (!this.seekPreview) {
      this._destroySeekPreview();
      this._sbStop();
      this._spCache.clear();
      clearTimeout(this._spPrewarmTimer);
      this._spPrewarmTimer = null;
      // Site sheet too: abort any fetch and drop the decoded image.
      // The URL is kept so switching back on refetches it, exactly like
      // the cleared frame cache above.
      this._siteSbClear(true);
    } else {
      this._siteSbSchedule(0);
      this._spSchedulePrewarm();
      this._sbSchedule();
    }
    if (this.menuOpen) this._paintMenu();
  }

  /** Every gate in one place. Reduce-motion gets the time-only pill;
      mini/PiP/cast have no seekbar worth previewing on; a stale _playUrl
      is cleared at open()/_loadSource entry so it cannot pass here. */
  _spAllowed() {
    return (
      this.seekPreview &&
      !reduceMotionOn() &&
      !this.root.hidden &&
      !this.miniMode &&
      !this.castActive &&
      !this.pipOn &&
      !document.hidden &&
      !!this._playUrl &&
      isFinite(this.video.duration) &&
      this.video.duration > 0
    );
  }

  _spBufferedAhead() {
    const v = this.video;
    if (!v.buffered || !v.buffered.length) return 0;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime && v.currentTime <= v.buffered.end(i)) {
        return v.buffered.end(i) - v.currentTime;
      }
    }
    return 0;
  }

  /** Lowest rendition by bitrate — level order in a manifest is not a
      promise, so level 0 is never assumed. Audio-only levels (no
      height) cannot show a frame and are skipped when a video level
      exists. hls.js 1.7 level.url may be a string or an array. */
  _spLowestLevel(levels) {
    if (!levels || !levels.length) return null;
    const hasVideo = levels.some((l) => l.height > 0);
    let best = -1;
    let bestRate = Infinity;
    levels.forEach((l, i) => {
      if (hasVideo && !(l.height > 0)) return;
      const rate = l.bitrate || l.averageBitrate || (l.height ? l.height * 1000 : Infinity);
      // best<0: a lone direct-variant level reports height/bitrate 0,
      // so its rate is Infinity and must still be selectable.
      if (best < 0 || rate < bestRate) {
        bestRate = rate;
        best = i;
      }
    });
    if (best < 0) return null;
    const l = levels[best];
    return {
      index: best,
      height: l.height || 0,
      bitrate: l.bitrate || l.averageBitrate || 0,
      url: Array.isArray(l.url) ? l.url[0] : l.url,
    };
  }

  /* ------------------------- frame cache ------------------------- */

  _spCacheNearest(t) {
    let best = null;
    let bestDelta = Infinity;
    for (const entry of this._spCache.values()) {
      const d = Math.abs(entry.t - t);
      if (d < bestDelta) {
        bestDelta = d;
        best = entry;
      }
    }
    return best ? { entry: best, delta: bestDelta } : null;
  }

  /** Snapshot a landed clone frame into the cache at 128x72 (the card
      is 160x90; the slight upscale is invisible and the snapshot cost
      and RAM stay small). Letterboxed to match the clone's contain. */
  _spCacheStore(video, t) {
    // An in-flight capture landing after toggle-off / reduce-motion
    // must not repopulate a cache the user just switched off.
    if (!this.seekPreview || reduceMotionOn()) return;
    if (!video.videoWidth || !video.videoHeight) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 128;
      canvas.height = 72;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, 128, 72);
      const scale = Math.min(128 / video.videoWidth, 72 / video.videoHeight);
      const w = video.videoWidth * scale;
      const h = video.videoHeight * scale;
      ctx.drawImage(video, (128 - w) / 2, (72 - h) / 2, w, h);
      const key = Math.round(t / SEEK_PREVIEW_CACHE_BUCKET_S);
      this._spCache.delete(key); // reinsert: Map order is the LRU order
      this._spCache.set(key, { t, canvas });
      while (this._spCache.size > SEEK_PREVIEW_CACHE_MAX) {
        this._spCache.delete(this._spCache.keys().next().value);
      }
    } catch {
      /* a tainted or unready frame simply is not cached */
    }
  }

  /** Paint the nearest cached frame synchronously, if one is near.
      Returns the delta in seconds, or null when nothing was shown. */
  _spCacheShow(t) {
    const near = this._spCacheNearest(t);
    if (!near || near.delta > SEEK_PREVIEW_CACHE_NEAR_S) return null;
    try {
      const ctx = this.tipCanvas.getContext("2d");
      ctx.drawImage(near.entry.canvas, 0, 0, this.tipCanvas.width, this.tipCanvas.height);
    } catch {
      return null;
    }
    this._spCanvasT = near.entry.t;
    this.tipCanvas.hidden = false;
    this.tipFrame.hidden = false;
    this.tip.classList.add("has-frame");
    this._spStats.cacheShows++;
    this._spReclamp();
    return near.delta;
  }

  /* --------------------------- hover --------------------------- */

  /** Hover/drag target update. The cached frame (if any) paints
      synchronously here; the exact-frame seek is armed on the
      intent/throttle timer and built/seeked in _spPump. */
  _spRequest(t) {
    if (!this._spAllowed()) {
      // The toggle or reduce-motion flipped under a live clone: drop it
      // rather than leave a frame showing against the setting.
      if (this._sp && (!this.seekPreview || reduceMotionOn())) this._destroySeekPreview();
      return;
    }
    const target = Math.max(0, Math.min(this.video.duration, t));
    if (this._spLastTarget != null && Math.abs(target - this._spLastTarget) > 1) {
      this._spDir = Math.sign(target - this._spLastTarget);
    }
    this._spLastTarget = target;
    this._spTarget = target;
    // Round 33: a ready site storyboard paints synchronously and is the
    // whole preview — no clone seek, no cache chase, no prediction.
    if (this._siteSb?.state === "ready" && this._siteSbShow(target)) {
      clearTimeout(this._spTimer);
      this._spTimer = null;
      this._spStopLoad();
      return;
    }
    // Site fetch still pending (early hover): start it now instead of
    // waiting out the playback-start delay. The clone path below still
    // answers this hover; the sheet takes over from the next one.
    if (this._siteSbUrl && !this._siteSb) this._siteSbTry(this._spGen, true);
    const sp = this._sp;
    // Instant paint from cache while the exact frame loads.
    const cacheDelta = this._spCacheShow(target);
    const exactSkipS = this.scrubbing ? SEEK_PREVIEW_CACHE_EXACT_S : 5;
    if (cacheDelta != null && cacheDelta <= exactSkipS) {
      // A cached frame this close is the preview; fetching the exact
      // segment would spend bandwidth for a frame nobody can tell apart.
      clearTimeout(this._spTimer);
      this._spTimer = null;
      this._spStats.cacheSkips++;
      this._spPredict(target);
      return;
    }
    // No near cache and the frame on show is from far away: hide it
    // rather than dress a wrong-end frame up as this position.
    if (cacheDelta == null && sp && sp.shownT != null &&
        Math.abs(target - sp.shownT) > 20) {
      this.tipFrame.hidden = true;
      this.tip.classList.remove("has-frame");
    }
    // Already showing (nearly) this exact frame: nothing to fetch.
    if (sp && !sp.seeking && sp.shownT != null &&
        Math.abs(target - sp.shownT) < SEEK_PREVIEW_MIN_MOVE_S) {
      this.tipCanvas.hidden = true;
      this._spCanvasT = null;
      this.tipFrame.hidden = false;
      this.tip.classList.add("has-frame");
      return;
    }
    if (this._spTimer) return; // the armed timer reads the latest target
    let wait = this.scrubbing ? 0 : SEEK_PREVIEW_INTENT_MS;
    if (sp && sp.ready && sp.lastSeekAt) {
      wait = Math.max(wait, SEEK_PREVIEW_THROTTLE_MS - (performance.now() - sp.lastSeekAt));
    }
    this._spTimer = setTimeout(() => {
      this._spTimer = null;
      this._spPump();
    }, wait);
  }

  /** Predictive prefetch: queue the storyboard anchor one bucket ahead
      in the direction the pointer is travelling, so a continued sweep
      lands on cached frames. Capture itself pauses while hovering. */
  _spPredict(t) {
    // A site sheet (pending or ready) covers every position already;
    // queueing local anchors would spend the budget it replaces.
    if (this._siteSbActive()) return;
    if (!this._spDir || !this._usingMse) return;
    const spacing = this._sbBuckets
      ? this.video.duration / this._sbBuckets
      : 15;
    const ahead = Math.max(0, Math.min(this.video.duration, t + this._spDir * spacing));
    const near = this._spCacheNearest(ahead);
    if (near && near.delta <= SEEK_PREVIEW_CACHE_NEAR_S) return;
    if (this._sbQueue.some((q) => Math.abs(q - ahead) < spacing / 2)) return;
    this._sbQueue.unshift(ahead);
    this._sbSchedule(0);
  }

  /** Build the clone session for the current source, or reuse the warm
      one. Returns null when this source generation already failed. */
  _spEnsure() {
    if (this._sp && this._sp.url === this._playUrl && this._sp.gen === this._spGen) {
      // A clone unused for a long stretch may hold signed segment URLs
      // that have expired; rebuild fresh instead of failing on hover.
      if (performance.now() - this._sp.lastUsedAt <= SEEK_PREVIEW_STALE_MS) return this._sp;
    }
    // keepTarget: the hover target that triggered this build must survive
    // tearing down the previous (or absent) clone, or the manifest-ready
    // pump would find nothing to seek to.
    this._destroySeekPreview(true);
    const key = `${this._spGen}:${this._playUrl}`;
    if (this._spFailKey === key) return null;
    const v = this.tipVideo;
    // Round 32: load the lowest variant playlist directly when the main
    // player's manifest already named it for this source generation —
    // one playlist round trip instead of master + variant, and a
    // pre-warmed clone then holds the variant playlist itself. Any
    // direct-variant failure retries once through the master (_spFail).
    const variant = this._usingMse && !this._spForceMaster &&
      this._spVariant && this._spVariant.gen === this._spGen &&
      this._spVariant.url && this._spDirectFailedGen !== this._spGen
      ? this._spVariant
      : null;
    this._spForceMaster = false;
    const sp = {
      url: this._playUrl,
      gen: this._spGen,
      key,
      hls: null,
      native: !this._usingMse,
      directVariant: !!variant,
      prewarmed: false,
      ready: false, // manifest/metadata in: seeking is meaningful
      started: false, // fragment loading started (hls.js route)
      seeking: false,
      seekTarget: null,
      shownT: null, // time of the exact frame currently revealed, if any
      lastSeekAt: 0,
      lastUsedAt: performance.now(),
      level: -1,
      levelHeight: variant ? variant.height : null,
      levelBitrate: variant ? variant.bitrate : null,
      watchdog: null,
      onSeeked: null,
      onError: null,
      onMeta: null,
      deferCount: 0,
    };
    this._sp = sp;
    this._spStats.created++;
    // Never audible, never a PiP candidate, nothing fetched until asked.
    v.muted = true;
    v.volume = 0;
    v.playsInline = true;
    v.preload = "none";
    try { v.disablePictureInPicture = true; } catch { /* older WebKit */ }
    sp.onSeeked = () => this._spOnSeeked(sp);
    sp.onError = () => { sp.lastError = "video-error:" + (v.error ? v.error.code : "?"); this._spFail(sp); };
    v.addEventListener("seeked", sp.onSeeked);
    v.addEventListener("error", sp.onError);

    if (this._usingMse) {
      // The main player is on hls.js/MSE, so the clone is too — including
      // the proxy route, whose playlist URL carries no .m3u8 suffix to
      // sniff. window.Hls is necessarily loaded already on this route.
      if (!window.Hls || !window.Hls.isSupported()) {
        this._spFail(sp);
        return null;
      }
      let hls;
      try {
        hls = new window.Hls({
          enableWorker: true,
          lowLatencyMode: false,
          // Nothing loads until the hover seek: no fetching from 0:00,
          // and the level is pinned before the first segment. The
          // buffer goal is tight (round 32): one segment per seek
          // instead of the 12s goal's two or three.
          autoStartLoad: false,
          startFragPrefetch: false,
          capLevelToPlayerSize: false,
          maxBufferLength: 2,
          maxMaxBufferLength: 4,
          maxBufferSize: 1000 * 1000,
          backBufferLength: 0,
          manifestLoadingMaxRetry: 1,
          levelLoadingMaxRetry: 2,
          fragLoadingMaxRetry: 2,
        });
      } catch {
        this._spFail(sp);
        return null;
      }
      sp.hls = hls;
      hls.on(window.Hls.Events.MANIFEST_PARSED, (_e, data) => {
        if (this._sp !== sp) return;
        const levels = data?.levels?.length ? data.levels : hls.levels || [];
        const lowest = this._spLowestLevel(levels);
        if (!lowest) {
          sp.lastError = "no-levels";
          this._spFail(sp);
          return;
        }
        sp.level = lowest.index;
        if (!sp.directVariant) {
          sp.levelHeight = lowest.height;
          sp.levelBitrate = lowest.bitrate;
        }
        try {
          hls.currentLevel = lowest.index; // pins ABR off at the lowest rendition
        } catch {
          this._spFail(sp);
          return;
        }
        sp.ready = true;
        this._spPump();
      });
      hls.on(window.Hls.Events.ERROR, (_e, data) => {
        // Non-fatal errors are hls.js recovering (retries are capped
        // above); a fatal one ends previews for this source, silently.
        if (data?.fatal) {
          sp.lastError = data.details || data.type || "fatal";
          this._spFail(sp);
        }
      });
      try {
        hls.loadSource(variant ? variant.url : sp.url);
        hls.attachMedia(v);
      } catch {
        this._spFail(sp);
        return null;
      }
    } else {
      // Native route: the main player is fed the URL directly (native HLS
      // where MSE is unavailable, or a direct/offline file), so the clone
      // is too. Range requests keep a file clone to the hovered bytes.
      sp.onMeta = () => {
        if (this._sp !== sp) return;
        sp.ready = true;
        this._spPump();
      };
      v.addEventListener("loadedmetadata", sp.onMeta);
      v.preload = "metadata";
      try {
        v.src = sp.url;
      } catch {
        this._spFail(sp);
        return null;
      }
    }
    return sp;
  }

  /** Seek the clone to the latest target, honouring the in-flight guard
      and the throttle. Latest target always wins. */
  _spPump() {
    if (!this._spAllowed() || this._spTarget == null) return;
    const sp = this._spEnsure();
    if (!sp || !sp.ready) return; // manifest/metadata callback re-pumps
    const t = this._spTarget;
    if (sp.seeking) return; // _spOnSeeked re-pumps at the latest target
    if (sp.shownT != null && Math.abs(t - sp.shownT) < SEEK_PREVIEW_MIN_MOVE_S) return;
    // The preview must never make the main player buffer: while the
    // main stream is starved, defer the clone's fetch and retry.
    if (!this.video.paused && this.video.readyState < 3 && sp.deferCount < 12) {
      sp.deferCount++;
      if (!this._spTimer) {
        this._spTimer = setTimeout(() => {
          this._spTimer = null;
          this._spPump();
        }, 400);
      }
      return;
    }
    sp.deferCount = 0;
    const now = performance.now();
    if (sp.lastSeekAt && now - sp.lastSeekAt < SEEK_PREVIEW_THROTTLE_MS) {
      if (!this._spTimer) {
        this._spTimer = setTimeout(() => {
          this._spTimer = null;
          this._spPump();
        }, SEEK_PREVIEW_THROTTLE_MS - (now - sp.lastSeekAt));
      }
      return;
    }
    sp.seeking = true;
    sp.seekTarget = t;
    sp.lastSeekAt = now;
    sp.lastUsedAt = now;
    this._spStats.seeks++;
    clearTimeout(sp.watchdog);
    sp.watchdog = setTimeout(() => {
      if (this._sp !== sp || !sp.seeking) return;
      sp.seeking = false;
      // A seek that never lands with no frame ever shown is a broken
      // route: sticky-fail it. With a frame already up, keep it and let
      // the next hover try again.
      if (sp.shownT == null && this._spTarget != null) this._spFail(sp);
      else this._spPump();
    }, SEEK_PREVIEW_SEEK_WATCHDOG_MS);
    try {
      // Seek first, then start loading (round 32): startLoad before the
      // seek fetched a wasted segment at the clone's old position on
      // every new-position hover. Loading starts at the hover time, so
      // hls.js fetches the segment around the target, never from 0:00.
      this.tipVideo.currentTime = t;
      if (sp.hls && !sp.started) {
        sp.started = true;
        sp.hls.startLoad(t);
      }
    } catch {
      this._spFail(sp);
    }
  }

  _spOnSeeked(sp) {
    if (this._sp !== sp) return;
    sp.seeking = false;
    sp.lastUsedAt = performance.now();
    clearTimeout(sp.watchdog);
    sp.watchdog = null;
    const v = this.tipVideo;
    const target = sp.seekTarget;
    // Reveal only a frame that actually landed near the target — never a
    // stale first frame dressed up as the hovered moment. While a newer
    // seek is in flight the last good frame simply stays up.
    const landed =
      target != null && v.readyState >= 2 && Math.abs(v.currentTime - target) <= 2;
    if (landed) {
      sp.shownT = v.currentTime;
      this._spStats.frames++;
      // Reveal immediately (round 32): the r31 presented-frame callback
      // never fires for a hidden paused clone, so every first frame
      // waited out its full 700ms fallback timer.
      this.tipCanvas.hidden = true;
      this._spCanvasT = null;
      this.tipFrame.hidden = false;
      this.tip.classList.add("has-frame");
      this._spReclamp();
      this._spCacheStore(v, v.currentTime);
    }
    // The pointer moved on while this seek was in flight: chase the
    // latest target (throttled inside _spPump). Otherwise the frame is
    // up and the pointer is settled — stop loading instead of letting
    // the clone buffer ahead of a still hover; the next move restarts
    // loading at its target, and the storyboard may prefetch ahead.
    if (
      this._spTarget != null &&
      (sp.shownT == null || Math.abs(this._spTarget - sp.shownT) >= SEEK_PREVIEW_MIN_MOVE_S) &&
      (this._spHover || this.scrubbing)
    ) {
      this._spPump();
    } else if (landed) {
      this._spStopLoad();
      if (this._spTarget != null) this._spPredict(this._spTarget);
    }
  }

  /** Pointer left / drag ended / tab hidden: stop loading, keep warm.
      The clone and cache stay for the episode (round 32); cleanup is
      source change, close, mini, PiP, cast and toggle-off. */
  _spHoverEnd() {
    clearTimeout(this._spTimer);
    this._spTimer = null;
    this._spTarget = null;
    this._spStopLoad();
  }

  _spStopLoad() {
    const sp = this._sp;
    if (!sp) return;
    if (sp.hls && sp.started) {
      try { sp.hls.stopLoad(); } catch { /* already gone */ }
      sp.started = false;
      this._spStats.stopLoads++;
    }
    try { this.tipVideo.pause(); } catch { /* nothing to pause */ }
  }

  /** Silent failure. A pre-warm failure never sticky-fails the source
      (the hover gets its own attempt); a first-frame failure retries
      once with a fresh clone — through the master when the direct
      variant was the route that failed, which also covers stale signed
      segment URLs. After that, sticky time-only for this source. */
  _spFail(sp) {
    if (this._sp !== sp) return;
    this._spLastError = sp.lastError || null;
    const gen = sp.gen;
    if (sp.directVariant) this._spDirectFailedGen = gen;
    if (sp.prewarmed && sp.shownT == null && this._spTarget == null) {
      this._destroySeekPreview(true);
      return;
    }
    if (sp.shownT == null && this._spRetriedGen !== gen) {
      this._spRetriedGen = gen;
      this._spStats.retries++;
      this._spForceMaster = sp.directVariant;
      this._destroySeekPreview(true);
      this._spPump();
      return;
    }
    this._spFailKey = sp.key;
    this._spStats.failures++;
    this._destroySeekPreview();
  }

  /** Source identity changed: any clone, cache, storyboard and sticky
      failure belongs to the old source and must not leak into the new. */
  _spInvalidate() {
    this._spGen++;
    this._siteSbClear(false);
    this._spFailKey = null;
    this._spVariant = null;
    this._spCache.clear();
    this._spLastTarget = null;
    this._spDir = 0;
    clearTimeout(this._spPrewarmTimer);
    this._spPrewarmTimer = null;
    this._sbStop();
    this._sbGen = -1;
    this._sbQueue = [];
    this._sbDone = new Set();
    this._sbBytes = 0;
    this._sbPartial = true;
    this._sbPartialFails = 0;
    this._sbWarmMs = null;
    this._destroySeekPreview();
  }

  _destroySeekPreview(keepTarget = false) {
    clearTimeout(this._spTimer);
    this._spTimer = null;
    if (!keepTarget) this._spTarget = null;
    const sp = this._sp;
    this._sp = null;
    this.tip.classList.remove("has-frame");
    if (this.tipFrame) this.tipFrame.hidden = true;
    if (this.tipCanvas) this.tipCanvas.hidden = true;
    this._spCanvasT = null;
    if (sp) {
      clearTimeout(sp.watchdog);
      const v = this.tipVideo;
      if (sp.onSeeked) v.removeEventListener("seeked", sp.onSeeked);
      if (sp.onError) v.removeEventListener("error", sp.onError);
      if (sp.onMeta) v.removeEventListener("loadedmetadata", sp.onMeta);
      if (sp.hls) {
        try { sp.hls.destroy(); } catch { /* already gone */ }
      }
      this._spStats.destroyed++;
    }
    const v = this.tipVideo;
    if (v) {
      try {
        v.pause();
        v.removeAttribute("src");
        v.load();
      } catch { /* an empty element has nothing to tear down */ }
    }
  }

  /* --------------------- site storyboard (r33) --------------------- */

  /** The play response named a sprite sheet for this source and it has
      not failed: local pre-warm/capture stay suppressed (never both). */
  _siteSbActive() {
    return !!this._siteSbUrl && this._siteSb?.state !== "failed";
  }

  _siteSbSchedule(delay = SEEK_PREVIEW_SITE_DELAY_MS) {
    if (!this._siteSbUrl || this._siteSb) return;
    clearTimeout(this._siteSbTimer);
    this._siteSbTries = 0;
    const gen = this._spGen;
    this._siteSbTimer = setTimeout(() => this._siteSbTry(gen), delay);
  }

  /** Start the sheet fetch unless a gate says wait. Buffering defers
      (bounded retries, like pre-warm); mini/PiP/cast/hidden/toggle-off
      simply wait for their return path to reschedule. `force` is a
      hover: the user is asking for a frame now, so the buffering
      deferral does not apply. */
  _siteSbTry(gen, force = false) {
    clearTimeout(this._siteSbTimer);
    this._siteSbTimer = null;
    if (gen !== this._spGen || !this._siteSbUrl || this._siteSb) return;
    if (!this.seekPreview || reduceMotionOn() || this.root.hidden ||
        this.miniMode || this.castActive || this.pipOn || document.hidden) {
      return;
    }
    if (!force && !this.video.paused &&
        (this.video.readyState < 3 || this._spBufferedAhead() < 4)) {
      if (++this._siteSbTries <= SEEK_PREVIEW_SITE_MAX_TRIES) {
        this._siteSbTimer = setTimeout(() => this._siteSbTry(gen),
          SEEK_PREVIEW_SITE_RETRY_MS);
      } else {
        // Playback never got comfortable: fetch anyway, low priority.
        // A sheet that never arrives helps nobody, and the fetch is
        // ~0.5 MB against a stream already pulling megabits.
        this._siteSbFetch(gen);
      }
      return;
    }
    this._siteSbFetch(gen);
  }

  async _siteSbFetch(gen) {
    const url = this._siteSbUrl;
    const sb = { gen, state: "pending", cues: [], images: new Map(), bytes: 0 };
    this._siteSb = sb;
    const abort = new AbortController();
    this._siteSbAbort = abort;
    const timeout = setTimeout(() => abort.abort(), SEEK_PREVIEW_SITE_TIMEOUT_MS);
    const get = async (raw) => {
      // Same route as subtitles/stream: the loopback proxy adds the
      // Referer the CDN wants; direct is the no-proxy fallback.
      const proxied = (await window.__anifamProxy?.urlFor(raw)) || raw;
      const res = await fetch(proxied, { signal: abort.signal, priority: "low" });
      if (!res.ok) throw new Error("site storyboard " + res.status);
      return res;
    };
    try {
      const vtt = await (await get(url)).text();
      if (this._siteSb !== sb) return; // superseded while fetching
      sb.bytes += new Blob([vtt]).size;
      sb.cues = parseSpriteVtt(vtt, url);
      if (!sb.cues.length) throw new Error("site storyboard: no cues");
      const imageUrls = [...new Set(sb.cues.map((c) => c.img))];
      if (imageUrls.length > SEEK_PREVIEW_SITE_MAX_IMAGES) {
        throw new Error("site storyboard: too many sheets");
      }
      for (const imgUrl of imageUrls) {
        const blob = await (await get(imgUrl)).blob();
        if (this._siteSb !== sb) return;
        sb.bytes += blob.size;
        sb.images.set(imgUrl, await decodeSpriteImage(blob));
        if (this._siteSb !== sb) return;
      }
      sb.state = "ready";
      this._spStats.siteBytes = sb.bytes;
      this._spStats.siteCues = sb.cues.length;
      // Pointer already on the bar: paint this position now and stop
      // any clone load the early hover started.
      if ((this._spHover || this.scrubbing) && this._spTarget != null &&
          this._spAllowed() && this._siteSbShow(this._spTarget)) {
        clearTimeout(this._spTimer);
        this._spTimer = null;
        this._spStopLoad();
      }
    } catch (e) {
      if (this._siteSb !== sb) return; // cleared/superseded: not a failure
      sb.lastError = String(e?.message || e);
      this._siteSbFail(sb);
    } finally {
      clearTimeout(timeout);
      if (this._siteSbAbort === abort) this._siteSbAbort = null;
    }
  }

  /** Sheet unusable for this source: sticky for the generation, and
      the local clone/storyboard take over exactly as in rounds 31-32. */
  _siteSbFail(sb) {
    sb.state = "failed";
    this._spStats.siteFailures++;
    this._spSchedulePrewarm();
    this._sbSchedule();
  }

  /** Paint the cue covering t into the tip canvas, synchronously.
      Returns false when no cue/image can answer (caller falls back). */
  _siteSbShow(t) {
    const sb = this._siteSb;
    if (!sb || sb.state !== "ready" || sb.gen !== this._spGen) return false;
    const cues = sb.cues;
    // Last cue whose start is <= t (cues are in time order); a hover
    // past the final cue's end keeps the final frame, like players do.
    let lo = 0;
    let hi = cues.length - 1;
    let cue = cues[0];
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t) {
        cue = cues[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const img = sb.images.get(cue.img);
    if (!img) return false;
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    // No #xywh: the whole image is the frame. With one, clamp it to
    // the sheet so a malformed cue cannot paint outside it.
    const sx = Math.max(0, Math.min(cue.x, iw - 1));
    const sy = Math.max(0, Math.min(cue.y, ih - 1));
    const sw = Math.max(1, Math.min(cue.w || iw, iw - sx));
    const sh = Math.max(1, Math.min(cue.h || ih, ih - sy));
    try {
      const canvas = this.tipCanvas;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const scale = Math.min(canvas.width / sw, canvas.height / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      ctx.drawImage(img, sx, sy, sw, sh,
        (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
    } catch {
      return false;
    }
    this._spCanvasT = cue.start;
    this.tipCanvas.hidden = false;
    this.tipFrame.hidden = false;
    this.tip.classList.add("has-frame");
    this._spStats.siteShows++;
    this._spReclamp();
    return true;
  }

  /** Drop fetch state + decoded sheets. keepUrl retains the address
      for a later reschedule (toggle back on, return from mini/PiP/
      cast); source change/close drops it with the source. */
  _siteSbClear(keepUrl) {
    clearTimeout(this._siteSbTimer);
    this._siteSbTimer = null;
    if (this._siteSbAbort) {
      try { this._siteSbAbort.abort(); } catch { /* already done */ }
      this._siteSbAbort = null;
    }
    const sb = this._siteSb;
    this._siteSb = null;
    if (sb) {
      for (const img of sb.images.values()) {
        try { img.close?.(); } catch { /* Image, not bitmap */ }
        if (img._objectUrl) URL.revokeObjectURL(img._objectUrl);
      }
      sb.images.clear();
      sb.cues = [];
    }
    if (!keepUrl) this._siteSbUrl = null;
  }

  /** Mini/PiP/cast: a ready sheet is kept like the frame cache (the
      return hover is instant); an in-flight fetch is aborted and
      rescheduled on return instead of competing unseen. */
  _siteSbPause() {
    if (this._siteSb?.state !== "ready") this._siteSbClear(true);
    else {
      clearTimeout(this._siteSbTimer);
      this._siteSbTimer = null;
    }
  }

  /* --------------------------- pre-warm --------------------------- */

  /** Build the hover clone ahead of the first hover (playlists only —
      autoStartLoad is off, so no segments), once playback is buffered
      enough that a ~1 KB playlist fetch cannot disturb it. */
  _spSchedulePrewarm() {
    // Site storyboard pending/ready: no clone to pre-warm. A failed
    // site fetch re-schedules this itself (see _siteSbFail).
    if (this._siteSbActive()) return;
    clearTimeout(this._spPrewarmTimer);
    this._spPrewarmTries = 0;
    const gen = this._spGen;
    this._spPrewarmTimer = setTimeout(() => this._spTryPrewarm(gen),
      SEEK_PREVIEW_PREWARM_DELAY_MS);
  }

  _spTryPrewarm(gen) {
    this._spPrewarmTimer = null;
    if (gen !== this._spGen || this._sp) return;
    if (!this.seekPreview || reduceMotionOn() || !this._playUrl) return;
    const retry = () => {
      if (++this._spPrewarmTries <= SEEK_PREVIEW_PREWARM_MAX_TRIES) {
        this._spPrewarmTimer = setTimeout(() => this._spTryPrewarm(gen),
          SEEK_PREVIEW_PREWARM_RETRY_MS);
      }
    };
    if (this.root.hidden || this.miniMode || this.castActive || this.pipOn ||
        document.hidden || !(this.video.duration > 0)) {
      retry();
      return;
    }
    // Wait until the main stream is comfortably ahead (or paused).
    if (!this.video.paused &&
        (this.video.readyState < 3 ||
         this._spBufferedAhead() < SEEK_PREVIEW_PREWARM_MIN_AHEAD_S)) {
      retry();
      return;
    }
    if (this._spFailKey === `${gen}:${this._playUrl}`) return;
    const sp = this._spEnsure();
    if (sp) {
      sp.prewarmed = true;
      this._spStats.prewarms++;
    }
  }

  /* -------------------------- storyboard -------------------------- */

  /** Schedule background anchor capture. MSE route only: the native
      route's range fetches cannot be budget-counted, so it keeps the
      hover cache alone. */
  _sbSchedule(delay = SEEK_PREVIEW_SB_START_DELAY_MS) {
    if (this._siteSbActive()) return; // site sheet replaces local capture
    if (!this._usingMse || this._sbRunning) return;
    clearTimeout(this._sbTimer);
    const gen = this._spGen;
    this._sbTimer = setTimeout(() => {
      this._sbTimer = null;
      this._sbStart(gen);
    }, delay);
  }

  _sbStart(gen) {
    if (gen !== this._spGen || this._sbRunning) return;
    if (!this.seekPreview || reduceMotionOn() || !this._usingMse ||
        !this._playUrl || !(this.video.duration > 0)) return;
    if (this._sbGen !== gen) {
      // Fresh source: coarse buckets across the episode, captured
      // nearest-the-playhead first (forward wins ties).
      this._sbGen = gen;
      const dur = this.video.duration;
      const n = Math.max(SEEK_PREVIEW_SB_BUCKETS_MIN,
        Math.min(SEEK_PREVIEW_SB_BUCKETS_MAX, Math.round(dur / 20)));
      this._sbBuckets = n;
      const playhead = this.video.currentTime || 0;
      const anchors = [];
      for (let i = 0; i < n; i++) anchors.push({ i, t: ((i + 0.5) * dur) / n });
      anchors.sort((a, b) =>
        Math.abs(a.t - playhead) - Math.abs(b.t - playhead) || b.t - a.t);
      this._sbQueue = anchors.map((a) => a.t);
      this._sbDone = new Set();
      this._sbBytes = 0;
      this._sbPartial = true;
      this._sbPartialFails = 0;
      this._sbWarmMs = null;
      this._sbStartedAt = performance.now();
    }
    if (!this._sbQueue.length || this._sbBytes >= SEEK_PREVIEW_SB_BUDGET_BYTES) return;
    this._sbRunning = true;
    this._sbRun(gen).finally(() => {
      this._sbRunning = false;
    });
  }

  /** Hard stop: toggle off, source change, close. Queue and budget are
      reset by _spInvalidate; a pause (mini/PiP/cast/hover/buffering)
      is handled inside the run loop instead. */
  _sbStop() {
    clearTimeout(this._sbTimer);
    this._sbTimer = null;
    this._sbQueue = [];
    this._sbDestroyClone();
  }

  _sbDestroyClone() {
    const sb = this._sb;
    this._sb = null;
    if (!sb) return;
    if (sb.hls) {
      try { sb.hls.destroy(); } catch { /* already gone */ }
    }
    if (sb.video) {
      try {
        sb.video.pause();
        sb.video.removeAttribute("src");
        sb.video.load();
        sb.video.remove();
      } catch { /* already gone */ }
    }
  }

  _sbEnsure() {
    if (this._sb && this._sb.gen === this._spGen) return this._sb;
    this._sbDestroyClone();
    if (!window.Hls || !window.Hls.isSupported()) return null;
    const variant = this._spVariant && this._spVariant.gen === this._spGen &&
      this._spVariant.url && this._spDirectFailedGen !== this._spGen
      ? this._spVariant
      : null;
    const video = el("video", {
      class: "seek-sb-video", muted: true, playsinline: true,
      preload: "none", tabindex: "-1", "aria-hidden": "true",
    });
    video.muted = true;
    video.volume = 0;
    try { video.disablePictureInPicture = true; } catch { /* older WebKit */ }
    this.shell.append(video);
    // Partial-fragment cap: roughly the first 0.5s of segment bytes,
    // clamped — enough for the keyframe at a fragment start on the
    // streams measured, a fraction of a full segment either way.
    const bitrate = (variant && variant.bitrate) || 800000;
    const cap = Math.max(65536, Math.min(262144, Math.round((bitrate * 0.5) / 8)));
    const partial = this._sbPartial;
    let loader = undefined;
    if (window.Hls.DefaultConfig && window.Hls.DefaultConfig.loader) {
      const BaseLoader = window.Hls.DefaultConfig.loader;
      const self = this;
      loader = class extends BaseLoader {
        load(context, config, callbacks) {
          if (partial && context.frag && !context.rangeEnd) {
            context.rangeStart = 0;
            context.rangeEnd = cap;
          }
          if (context.frag) {
            // Budget accounting, charged at load start: progress stats
            // miss aborted fragments, which still cost wire bytes.
            // Partial fragments charge the cap; full fragments charge
            // a bitrate estimate, corrected up if the payload that
            // actually arrives is larger (Range ignored upstream).
            const charge = partial ? cap : Math.round((bitrate * 6) / 8);
            self._sbBytes += charge;
            self._spStats.sbBytes = self._sbBytes;
            const origSuccess = callbacks.onSuccess;
            callbacks = {
              ...callbacks,
              onSuccess: (response, stats, ctx, network) => {
                const payload = response && response.data
                  ? (response.data.byteLength ?? response.data.length ?? 0)
                  : 0;
                if (payload > charge) {
                  self._sbBytes += payload - charge;
                  self._spStats.sbBytes = self._sbBytes;
                }
                if (origSuccess) origSuccess(response, stats, ctx, network);
              },
            };
          }
          super.load(context, config, callbacks);
        }
      };
    }
    let hls;
    try {
      hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        autoStartLoad: false,
        startFragPrefetch: false,
        capLevelToPlayerSize: false,
        maxBufferLength: 2,
        maxMaxBufferLength: 4,
        maxBufferSize: 1000 * 1000,
        backBufferLength: 0,
        manifestLoadingMaxRetry: 1,
        levelLoadingMaxRetry: 2,
        fragLoadingMaxRetry: 1,
        ...(loader ? { loader } : {}),
      });
    } catch {
      video.remove();
      return null;
    }
    const sb = {
      gen: this._spGen,
      hls,
      video,
      ready: false,
      directVariant: !!variant,
      fragments: null,
      fatal: false,
      cap,
    };
    this._sb = sb;
    hls.on(window.Hls.Events.MANIFEST_PARSED, (_e, data) => {
      if (this._sb !== sb) return;
      const levels = data?.levels?.length ? data.levels : hls.levels || [];
      const lowest = this._spLowestLevel(levels);
      if (!lowest) {
        sb.fatal = true;
        return;
      }
      try { hls.currentLevel = lowest.index; } catch { sb.fatal = true; return; }
      sb.ready = true;
    });
    hls.on(window.Hls.Events.LEVEL_LOADED, (_e, data) => {
      if (this._sb !== sb) return;
      const frags = data?.details?.fragments;
      if (frags && frags.length) {
        sb.fragments = frags.map((f) => ({ start: f.start, duration: f.duration }));
      }
    });
    hls.on(window.Hls.Events.ERROR, (_e, data) => {
      if (data?.fatal && this._sb === sb) {
        sb.fatal = true;
        sb.lastError = data.details || data.type || "fatal";
      }
    });
    try {
      hls.loadSource(variant ? variant.url : this._playUrl);
      hls.attachMedia(video);
    } catch {
      sb.fatal = true;
    }
    return sb;
  }

  /** One anchor capture. Resolves true when a frame was cached. */
  _sbCapture(sb, anchor) {
    return new Promise((resolve) => {
      const v = sb.video;
      // Snap to the fragment start: with partial fragments only the
      // segment's first bytes (its keyframe) are fetched, so the frame
      // must live there. Without fragment details, seek the anchor.
      let seekT = anchor;
      if (sb.fragments) {
        const frag = sb.fragments.find(
          (f) => anchor >= f.start && anchor < f.start + f.duration);
        if (frag) seekT = frag.start + 0.05;
      }
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        v.removeEventListener("seeked", onSeeked);
        try { sb.hls.stopLoad(); } catch { /* already gone */ }
        resolve(ok);
      };
      const onSeeked = () => {
        const ok = v.readyState >= 2 && v.videoWidth > 0 &&
          Math.abs(v.currentTime - seekT) <= 2.5;
        if (ok && sb.gen === this._spGen) this._spCacheStore(v, seekT);
        finish(ok);
      };
      const timer = setTimeout(() => finish(false),
        SEEK_PREVIEW_SB_SEEK_TIMEOUT_MS);
      v.addEventListener("seeked", onSeeked);
      try {
        v.currentTime = seekT;
        sb.hls.startLoad(seekT);
      } catch {
        finish(false);
      }
    });
  }

  async _sbRun(gen) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    while (gen === this._spGen && this._sbQueue.length) {
      if (!this.seekPreview || reduceMotionOn() || this.root.hidden ||
          !this._playUrl) {
        this._sbQueue = [];
        break;
      }
      if (this._sbBytes >= SEEK_PREVIEW_SB_BUDGET_BYTES) break;
      // Pause conditions: never compete with main playback, and never
      // fight the hover clone while the pointer is on the bar.
      const mainStarved = !this.video.paused &&
        (this.video.readyState < 3 ||
         this._spBufferedAhead() < SEEK_PREVIEW_SB_MIN_AHEAD_S);
      if (document.hidden || this.miniMode || this.castActive || this.pipOn ||
          this._spHover || this.scrubbing || (this._sp && this._sp.seeking) ||
          mainStarved) {
        await sleep(700);
        continue;
      }
      const sb = this._sbEnsure();
      if (!sb) break;
      if (sb.fatal) {
        // Direct variant broke: one rebuild through the master, then
        // storyboard stops silently — hover previews are unaffected.
        if (sb.directVariant && this._spDirectFailedGen !== gen) {
          this._spDirectFailedGen = gen;
          this._sbDestroyClone();
          continue;
        }
        break;
      }
      if (!sb.ready) {
        await sleep(250);
        continue;
      }
      const anchor = this._sbQueue[0];
      const bucket = Math.round((anchor / this.video.duration) * this._sbBuckets);
      // Already have a frame near this anchor (hover cache, or several
      // anchors snapping to one fragment): do not spend budget again.
      const spacing = this.video.duration / Math.max(1, this._sbBuckets);
      const near = this._spCacheNearest(anchor);
      if (near && near.delta <= Math.max(2, spacing * 0.4)) {
        this._sbQueue.shift();
        this._sbDone.add(bucket);
        continue;
      }
      // Strict budget: do not start an anchor whose expected cost
      // would cross the cap (two partial fragments, or one full
      // segment estimated from the rendition bitrate).
      const estBytes = this._sbPartial
        ? sb.cap * 2
        : Math.round(((this._spVariant?.bitrate || 800000) * 6) / 8);
      if (this._spStats.sbCaptured > 0 &&
          this._sbBytes + estBytes > SEEK_PREVIEW_SB_BUDGET_BYTES) break;
      const ok = await this._sbCapture(sb, anchor);
      if (gen !== this._spGen) break;
      this._sbQueue.shift();
      this._sbDone.add(bucket);
      if (ok) {
        this._spStats.sbCaptured++;
        this._sbPartialFails = 0;
      } else {
        this._spStats.sbFailed++;
        if (this._sbPartial && ++this._sbPartialFails >= 2) {
          // Partial fragments do not decode on this stream: rebuild
          // without the Range cap and let the budget cap decide how
          // far full-segment capture gets.
          this._sbPartial = false;
          this._sbPartialFails = 0;
          this._sbDestroyClone();
        }
      }
      await sleep(SEEK_PREVIEW_SB_ANCHOR_GAP_MS);
    }
    if (gen === this._spGen && !this._sbQueue.length && this._sbWarmMs == null) {
      this._sbWarmMs = Math.round(performance.now() - this._sbStartedAt);
    }
    // Capture done or budget spent: the storyboard clone goes away;
    // the cache it filled stays for the episode.
    if (gen === this._spGen) this._sbDestroyClone();
  }

  nudge(delta) {
    this.video.currentTime = Math.max(0, Math.min(this.video.duration || 0, this.video.currentTime + delta));
    this._applySubDelay();
    this._flash(delta > 0 ? "right" : "left", delta > 0 ? `+${delta}s` : `${delta}s`);
  }

  _flash(side, text) {
    const node = $(side === "right" ? "p-flash-r" : "p-flash-l");
    node.textContent = text;
    node.classList.remove("go");
    void node.offsetWidth;
    node.classList.add("go");
  }

  _volumeBy(delta) {
    const v = this.video;
    v.volume = Math.max(0, Math.min(1, v.volume + delta));
    v.muted = v.volume === 0;
    this.vol.value = v.volume * 100;
    this._paintMute();
    savePrefs({ volume: v.volume, muted: v.muted });
    this._toast(`${Math.round(v.volume * 100)}%`);
  }

  _paintMute() {
    const v = this.video;
    // Called on every volume-slider input and arrow-key repeat; the
    // glyph only flips at mute/zero, so re-parse it only then.
    const name = v.muted || v.volume === 0 ? "volumeOff" : "volume";
    if (name === this._muteIcon) return;
    this._muteIcon = name;
    this.muteBtn.innerHTML = icon(name, 18);
  }

  _setSpeed(s) {
    this.video.playbackRate = s;
    this.speed = s;
    savePrefs({ speed: s });
    if (this.menuOpen) this._paintMenu();
    this._toast(s === 1 ? "Speed normal" : `Speed ${s}×`);
  }

  /** `[` and `]` walk the same scale the menu offers, and stop at its ends. */
  _cycleSpeed(dir) {
    const at = SPEEDS.indexOf(this.speed);
    const next = SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, (at < 0 ? SPEEDS.indexOf(1) : at) + dir))];
    if (next !== this.speed) this._setSpeed(next);
  }

  /* The mode always lands on data-aspect; styles.css owns the geometry.
     Fit/Stretch/Crop fill the shell and differ only in object-fit
     (contain/fill/cover — Crop alone cuts). A preset shrinks the element
     to the largest box of that shape inside the shell and stretches the
     picture into it, leftover frame as black bars — VLC's aspect menu.
     The dataset lives on the root, so episode/server switches and
     fullscreen/mini transitions keep the mode with no re-paint. */
  _paintAspect() {
    const a = ASPECTS.find((x) => x[0] === this.aspect) || ASPECTS[0];
    this.root.dataset.aspect = a[0];
    if (a[2]) this.video.style.setProperty("--ar", a[2]);
    else this.video.style.removeProperty("--ar");
    if (this.aspectBtn) {
      this.aspectBtn.title = `Aspect ratio: ${a[1]} (A)`;
      this.aspectBtn.setAttribute("aria-label", `Aspect ratio ${a[1]}`);
    }
  }

  _setAspect(key) {
    this.aspect = key;
    savePrefs({ aspect: key });
    this._paintAspect();
    if (this.menuOpen) this._paintMenu();
    // Round 46: short-lived and raised (CSS .p-toast.aspect) so
    // cycling modes never covers the subtitle line.
    this.toastEl.classList.add("aspect");
    this._toast(`Aspect ${ASPECTS.find((a) => a[0] === key)[1]}`, 1400);
  }

  _cycleAspect(dir) {
    const at = ASPECTS.findIndex((a) => a[0] === this.aspect);
    this._setAspect(ASPECTS[(at + dir + ASPECTS.length) % ASPECTS.length][0]);
  }

  _paintFullscreen() {
    const name = document.fullscreenElement ? "exitFullscreen" : "fullscreen";
    if (name === this._fullIcon) return;
    this._fullIcon = name;
    $("p-full").innerHTML = icon(name, 18);
  }

  _paintPip(on) {
    this.pipOn = on;
    // The picture left the page; a seekbar clone has nothing to preview.
    if (on) { this._destroySeekPreview(); this._siteSbPause(); }
    else { this._siteSbSchedule(0); this._spSchedulePrewarm(); this._sbSchedule(); }
  }

  /* Picture-in-picture, feature 8: the always-on-top PiP WINDOW
     (pip.html) is the PiP now — native video PiP floats the bare
     <video>, so CC / Cast / player settings cannot sit at its top and
     there is no Up next list. The window carries all three. A live
     HLS stream cannot move between webviews, so playback hands off by
     state (episode, time, track, server, pinned quality, subtitle):
     PiP restarts the stream at that time, this player suspends behind
     the watch-page placeholder once PiP reports in, and expand/close
     returns the live state to resume from here. Native PiP stays as
     the fallback when the window cannot open (browser, old backend). */
  _paintCinema() {
    document.body.classList.toggle("cinema", !!this.cinema);
    if (this.cinemaBtn) {
      this.cinemaBtn.innerHTML = CINEMA_SVG(18);
      this.cinemaBtn.title = this.cinema ? "Default view (T)" : "Cinema mode (T)";
      this.cinemaBtn.setAttribute("aria-label", this.cinema ? "Default view" : "Cinema mode");
      this.cinemaBtn.setAttribute("aria-pressed", String(!!this.cinema));
      this.cinemaBtn.classList.toggle("on", !!this.cinema);
    }
  }
  _toggleCinema() {
    this.cinema = !this.cinema;
    savePrefs({ cinema: this.cinema });
    this._paintCinema();
    this._toast(this.cinema ? "Cinema mode" : "Default view", 1200);
  }

  async _togglePip() {
    if (this.pipWindow || this._pipPending) {
      this._requestPipReturn();
      return;
    }
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture().catch(() => {});
      return;
    }
    if (this.root.hidden || !this.ctx) return;
    if (this.castActive) {
      this._toast("Stop casting before opening PiP", 3200);
      return;
    }
    if (this.party) {
      this._toast("PiP is unavailable during a watch party", 3200);
      return;
    }
    if (typeof window.desktop?.pipOpen !== "function") {
      return this._togglePipNative();
    }
    const state = this._pipHandoffState();
    this._pipPending = true;
    this._pipPendingSince = Date.now();
    this._pipLastState = state;
    try {
      await window.desktop.pipOpen(state);
    } catch {
      this._pipPending = false;
      return this._togglePipNative();
    }
    this._armPipPendingTimer();
  }

  /* PiP has 8s of silence before it counts as failed; until its first
   * ready report this player keeps playing, so a PiP window that
   * fails to load never silences it. Loading heartbeats re-arm the
   * timer (a slow stream can take longer than 8s to first frame),
   * capped at 30s from open so a hung PiP still gives up. */
  _armPipPendingTimer() {
    clearTimeout(this._pipPendingTimer);
    this._pipPendingTimer = setTimeout(() => {
      if (!this._pipPending) return;
      this._pipPending = false;
      window.desktop?.pipClose?.().catch(() => {});
      this._toast("Picture-in-picture could not start", 3600);
    }, 8000);
  }

  _pipHandoffState() {
    const pinned =
      this.hls && this.hls.autoLevelEnabled === false && this.levels?.length
        ? this.levels[this.hls.currentLevel]?.height || null
        : null;
    // Height actually playing right now, Auto included, so PiP starts
    // at the same rendition instead of ramping up from the lowest.
    const startHeight =
      (this.hls && this.levels?.length
        ? this.levels[this.hls.currentLevel]?.height
        : null) ||
      this.video.videoHeight ||
      null;
    return {
      ctx: { ...this.ctx },
      adjacent: this.adjacent,
      time: this.video.currentTime || 0,
      duration: this.video.duration || 0,
      playing: !this.video.paused && !this.video.ended,
      volume: this.video.volume,
      muted: this.video.muted,
      speed: this.speed,
      serverIndex: this.serverIndex,
      qualityHeight: pinned,
      startHeight,
      subLabel: this.subIndex >= 0 ? this.subTracks[this.subIndex]?.el.label || null : null,
      subOnLabel:
        this.subTracks[this.subOnIndex]?.el.label ||
        (this.subIndex >= 0 ? this.subTracks[this.subIndex]?.el.label : null) ||
        null,
      castActive: null,
      ready: false,
    };
  }

  /** PiP's heartbeat. Only a ready report (first frame there, or
   *  already playing) completes the handoff: this player suspends
   *  (stream torn down, placeholder up) and PiP owns playback until
   *  it returns. A load-start heartbeat must not tear this player
   *  down before PiP has a picture — it only proves PiP is alive. */
  _onPipState(state) {
    if (!state?.ctx) return;
    const ready = state.ready === true || state.playing === true;
    if (this._pipPending && !ready) {
      if (Date.now() - this._pipPendingSince < 30000) this._armPipPendingTimer();
      return; // keep the handoff state as the resume point, not time 0
    }
    this._pipLastState = state;
    if (this._pipPending) {
      this._pipPending = false;
      clearTimeout(this._pipPendingTimer);
      this._suspendForPip();
    }
  }

  _suspendForPip() {
    this.pipWindow = true;
    this._save(true);
    flushProgress();
    this.closeMenu();
    this._dismissCountdown();
    this._destroySeekPreview();
    this._siteSbPause();
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    if (document.fullscreenElement) {
      this._leavingFullscreen = true;
      document.exitFullscreen?.()?.catch(() => {});
    }
    // Tear the stream down: PiP restarted it, and a paused hls.js here
    // would keep buffering a second copy behind the placeholder.
    this._gen++;
    this._spInvalidate();
    this._playUrl = null;
    this._usingMse = false;
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    // A play() promise from the outgoing manifest can resolve after
    // the first pause and flip the element back to "playing" an empty
    // MSE source; pause again so the suspended state is honest.
    this.video.pause();
    this._clearSubtitleTracks();
    this._spinnerHide();
    this._loadStageHide();
    // The mini card and the PiP window never show at once.
    this.miniMode = false;
    this._miniUpNextOpen = false;
    this.miniUpNextEl.hidden = true;
    this.miniBar.hidden = true;
    this.root.classList.remove("mini", "idle", "clean");
    this._clearMiniPos();
    this.root.classList.add("pip-out");
    this._ambientSync();
    // Watch-page placeholder, same surface as mini. A shell that
    // implements onEnterPip paints its own wording; otherwise the mini
    // placeholder is reused and its copy corrected to name PiP.
    if (this.hooks.onEnterPip) this.hooks.onEnterPip();
    else {
      this.hooks.onEnterMini?.();
      const strong = document.querySelector(".wp-mini-placeholder strong");
      const span = document.querySelector(".wp-mini-placeholder span");
      if (strong) strong.textContent = "Playing in picture-in-picture";
      if (span) span.textContent = "The episode keeps playing in the always-on-top window.";
    }
  }

  _requestPipReturn() {
    window.desktop?.pipRequestReturn?.().catch(() => {});
  }

  /** PiP returned (expand/close), died, or was asked back: resume here
   *  from its live state — same episode or wherever Up next took it. */
  async _onPipReturn(payload) {
    if (!this.pipWindow && !this._pipPending) return;
    const state = payload?.state || this._pipLastState;
    const focus = payload?.focus !== false;
    this.pipWindow = false;
    this._pipPending = false;
    clearTimeout(this._pipPendingTimer);
    this.root.classList.remove("pip-out");
    if (!state?.ctx) {
      // Nothing to resume: restore the placeholder-less player shell.
      this.hooks.onExitPip?.() ?? this.hooks.onExitMini?.();
      return;
    }
    this._pipLastState = state;
    this._pipQualityHeight = state.qualityHeight || null;
    this._pipStartHeight = state.startHeight || null;
    if (typeof state.volume === "number") this.video.volume = state.volume;
    this.video.muted = !!state.muted;
    if (state.speed) this.speed = state.speed;
    this.serverIndex = state.serverIndex || 0;
    // A cast started in PiP keeps playing on the TV; this player takes
    // over its controls instead of starting a second local stream.
    this.castActive = state.castActive || null;
    this.castPaused = !!state.castActive && state.playing === false;
    this._paintCast();
    this._paintMute();

    // Optional shell sync (app.js): activeCtx / watch page follow the
    // episode PiP ended on. Without it the player still resumes the
    // right episode; only the watch page title can lag one episode.
    const handled = this.hooks.onPipReturn?.(state.ctx, state);
    if (!handled) {
      // Expand restores the full watch player. Closing PiP (focus
      // false) lands playback in the movable mini card instead —
      // even when the root still sits in the watch slot, where the
      // placeholder shows behind it. Exact time/playing ride along
      // via _seekAfterLoad either way.
      await this.open({ ...state.ctx });
      this._seekAfterLoad(state.time || 0, state.playing !== false && !this.castActive);
      if (focus) {
        if (this.hooks.onExitPip) this.hooks.onExitPip();
        else this.hooks.onExitMini?.();
      } else {
        this.enterMini();
      }
    } else {
      this._seekAfterLoad(state.time || 0, state.playing !== false && !this.castActive);
    }
    this._paintPlay();
  }

  /** Seek (and pause, if PiP was paused) once the resumed stream has
   *  metadata — open() auto-plays on manifest and the loadedmetadata
   *  resume would otherwise land on the last saved progress instead. */
  _seekAfterLoad(time, playing) {
    const v = this.video;
    const apply = () => {
      if (time > 0 && v.duration && time < v.duration - 0.5) v.currentTime = time;
      if (!playing) v.pause();
    };
    if (v.readyState >= 1 && v.duration) apply();
    else v.addEventListener("loadedmetadata", apply, { once: true });
    if (!playing) {
      const hold = () => v.pause();
      v.addEventListener("playing", hold, { once: true });
      setTimeout(() => v.removeEventListener("playing", hold), 15000);
    }
  }

  /* Native video PiP (round 15): fallback only, when the PiP window
     cannot open. The OS window floats over any app while the episode
     keeps playing here; no AniFam chrome can ride along. */
  async _togglePipNative() {
    const v = this.video;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      if (this.miniMode) this.exitMini();
      if (document.fullscreenElement) {
        this._leavingFullscreen = true;
        try {
          await document.exitFullscreen();
        } catch {
          /* already out */
        }
      }
      if (typeof v.requestPictureInPicture !== "function") {
        this._toast("Picture-in-picture unavailable");
        return;
      }
      await v.requestPictureInPicture();
    } catch {
      this._toast("Picture-in-picture unavailable");
    }
  }

  /* Mini player (round 15, AniStation's behaviour: same video, shrunk to a
     floating card that keeps playing while the page underneath is browsed).
     AniFam's player is a fixed overlay, so there is nothing to re-parent —
     the root stops covering the screen (pointer-events none, transparent)
     and the shell becomes the card; the page beneath takes clicks again.
     Feature 8: the card is movable (drag its bar; position remembered)
     and carries an Up next list. While the PiP window owns playback the
     card never appears — route changes calling enterMini() no-op, and
     exitMini() (placeholder button, mini restore) asks PiP to return. */
  enterMini() {
    if (this.root.hidden || this.miniMode || this.pipWindow || this._pipPending) return;
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    if (document.fullscreenElement) {
      this._leavingFullscreen = true;
      document.exitFullscreen?.()?.catch(() => {});
    }
    this.closeMenu();
    this._destroySeekPreview();
    this._siteSbPause();
    this.miniMode = true;
    this.root.classList.remove("idle", "clean");
    clearTimeout(this._idle);
    this._idle = null;
    this._trackRect = null;
    this._paintMiniTitle();
    this.miniBar.hidden = false;
    this.root.classList.add("mini");
    this._applyMiniPos();
    this._ambientSync();
    this.hooks.onEnterMini?.();
  }

  exitMini() {
    if (this.pipWindow || this._pipPending) {
      this._requestPipReturn();
      return;
    }
    if (!this.miniMode) return;
    this.miniMode = false;
    this._miniUpNextOpen = false;
    this.miniUpNextEl.hidden = true;
    this._trackRect = null;
    this.root.classList.remove("mini");
    this.miniBar.hidden = true;
    this._clearMiniPos();
    // The shell re-mounts the watch page / slot before chrome wakes.
    this.hooks.onExitMini?.();
    this._wake();
    this._ambientSync();
    // Preview clone was destroyed entering mini; warm it again.
    this._siteSbSchedule(0);
    this._spSchedulePrewarm();
    this._sbSchedule();
  }

  /* Movable mini (feature 8): drag the mini bar (buttons excluded) to
     move the card anywhere in the window; the spot is remembered in
     prefs and clamped back on-screen on every enter/resize. Inline
     left/top override the stylesheet's fixed right/bottom corner. */
  _wireMiniDrag() {
    let drag = null;
    this.miniBar.addEventListener("pointerdown", (e) => {
      if (!this.miniMode || e.button !== 0) return;
      if (e.target.closest("button")) return;
      const rect = this.shell.getBoundingClientRect();
      drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, moved: false };
      try {
        this.miniBar.setPointerCapture?.(e.pointerId);
      } catch {
        /* synthetic pointer: move/up on the bar still track */
      }
      e.preventDefault();
    });
    this.miniBar.addEventListener("pointermove", (e) => {
      if (!drag) return;
      drag.moved = true;
      this._placeMini(e.clientX - drag.dx, e.clientY - drag.dy);
    });
    const end = () => {
      if (!drag) return;
      if (drag.moved) {
        const rect = this.shell.getBoundingClientRect();
        savePrefs({ miniPos: { x: Math.round(rect.left), y: Math.round(rect.top) } });
      }
      drag = null;
    };
    this.miniBar.addEventListener("pointerup", end);
    this.miniBar.addEventListener("pointercancel", end);
    window.addEventListener("resize", () => {
      if (this.miniMode) this._applyMiniPos();
    }, { passive: true });
  }

  _placeMini(x, y) {
    const w = this.shell.offsetWidth || 360;
    const h = this.shell.offsetHeight || 202;
    const cx = Math.max(8, Math.min(window.innerWidth - w - 8, x));
    const cy = Math.max(8, Math.min(window.innerHeight - h - 8, y));
    this.shell.style.left = `${cx}px`;
    this.shell.style.top = `${cy}px`;
    this.shell.style.right = "auto";
    this.shell.style.bottom = "auto";
  }

  _applyMiniPos() {
    const pos = prefs().miniPos;
    if (pos && isFinite(pos.x) && isFinite(pos.y)) this._placeMini(pos.x, pos.y);
  }

  /* Leaving mini (expand, PiP pop-out, close) must drop the drag
     position: the inline left/top that placed the card would otherwise
     keep offsetting the full-size shell inside its watch-page slot,
     leaving a black player with only a sliver of video at the slot's
     edge (promo-video bug, 2026-12-23). The remembered spot stays in
     prefs and _applyMiniPos restores it on the next enterMini. */
  _clearMiniPos() {
    this.shell.style.left = "";
    this.shell.style.top = "";
    this.shell.style.right = "";
    this.shell.style.bottom = "";
  }

  /* Mini Up next (feature 8): the next episodes over the card. The
     list is the real episode list; a downloaded row plays its offline
     copy. Picking one keeps the card up (open() would restore the
     full player, so mini is re-entered once the episode loads). */
  async _toggleMiniUpNext() {
    this._miniUpNextOpen = !this._miniUpNextOpen;
    this.miniUpNextEl.hidden = !this._miniUpNextOpen;
    if (!this._miniUpNextOpen) return;
    const host = this.miniUpNextEl;
    host.replaceChildren(el("div", { class: "p-mini-upnext-empty" }, "Loading episodes…"));
    let episodes = null;
    try {
      episodes = (await getEpisodes(this.ctx?.animeId))?.data || [];
    } catch {
      episodes = null;
    }
    if (!this._miniUpNextOpen) return;
    const i = episodes
      ? episodes.findIndex((e) => String(e.id) === String(this.ctx?.epId))
      : -1;
    let rows = i >= 0 ? episodes.slice(i + 1, i + 13) : [];
    if (!rows.length && this.adjacent.next?.id) rows = [this.adjacent.next];
    if (!rows.length) {
      host.replaceChildren(
        el(
          "div",
          { class: "p-mini-upnext-empty" },
          episodes ? "No more episodes after this one." : "Episodes could not be loaded."
        )
      );
      return;
    }
    host.replaceChildren(
      el("div", { class: "p-mini-upnext-head" }, "Up next"),
      ...rows.map((ep) => {
        const no = ep.number ?? "";
        const named = ep.title && ep.title !== `Episode ${no}` && ep.title !== String(no);
        return el(
          "button",
          {
            class: "p-mini-upnext-row",
            type: "button",
            title: `Play episode ${no}`,
            onclick: () => this._playMiniEpisode(ep),
          },
          el("span", { class: "p-mini-upnext-no" }, String(no)),
          el("span", { class: "p-mini-upnext-title" }, named ? ep.title : `Episode ${no}`)
        );
      })
    );
  }

  async _playMiniEpisode(ep) {
    if (!ep?.id || !this.ctx) return;
    this._miniUpNextOpen = false;
    this.miniUpNextEl.hidden = true;
    const c = this.ctx;
    let ctx = null;
    try {
      const dl = await import("./downloads.js");
      const { port, queue } = await dl.downloadedQueueData(c.track || "sub");
      const entry = (queue || []).find((e) => String(e.epId) === String(ep.id));
      if (entry && port) {
        const withSource = dl.withOfflineSource(entry, port);
        ctx = {
          offline: withSource.offline,
          animeId: entry.animeId,
          animeTitle: entry.animeTitle,
          poster: entry.poster,
          slug: entry.slug,
          epId: entry.epId,
          epNumber: entry.epNumber,
          epTitle: entry.epTitle,
          track: entry.track || c.track || "sub",
          tracks: [entry.track || c.track || "sub"],
        };
      }
    } catch {
      /* streaming below */
    }
    if (!ctx) {
      let track = c.track || "sub";
      if (track === "dub" && ep.has_dub === false) track = "sub";
      if (track === "sub" && ep.has_sub === false && ep.has_dub) track = "dub";
      ctx = {
        animeId: c.animeId,
        animeTitle: c.animeTitle,
        poster: c.poster,
        slug: c.slug,
        rating: c.rating,
        genres: c.genres,
        epId: ep.id,
        epNumber: ep.number,
        epTitle: ep.title ?? null,
        track,
        tracks:
          ep.has_sub != null || ep.has_dub != null
            ? [...(ep.has_sub ? ["sub"] : []), ...(ep.has_dub ? ["dub"] : [])]
            : c.tracks,
      };
    }
    const wasMini = this.miniMode;
    await this.open(ctx);
    if (wasMini && !this.miniMode) this.enterMini();
  }

  _paintMiniTitle() {
    const c = this.ctx;
    if (!c) return;
    const no = c.epNumber ?? "";
    this.miniTitleEl.textContent = `${c.animeTitle || ""} — Episode ${no}`;
  }

  /* ------------------------------ open/close ------------------------------ */

  /** The neighbouring episode named by the last play response, if any. */
  sibling(delta) {
    if (!this.ctx || this.ctx.offline) return null;
    const ep = delta > 0 ? this.adjacent.next : this.adjacent.prev;
    if (!ep?.id) return null;
    return { ep, track: this.ctx.track || "sub" };
  }

  /* The episode after this one is the only other one the viewer is likely to
     ask for, so ask for it while they watch: pressing Next then swaps the
     stream in instead of waiting on a round trip first. */
  _prefetchNext() {
    clearTimeout(this._prefetch);
    const next = this.adjacent.next;
    if (!next?.id) return;
    this._prefetch = setTimeout(async () => {
      try {
        const resp = await fetchPlay(next.id, this.ctx?.track || "sub");
        // Also warm the CDN the next episode will come from: the connection and
        // the manifest are then in hand, so Next spends its wait decoding
        // rather than handshaking.
        const src = (resp.sources || []).find((s) => s.kind === "hls" && s.url);
        if (!src) return;
        window.desktop?.setMediaHeaders(new URL(src.url).host, src.media_headers || {});
        fetch((await window.__anifamProxy?.urlFor(src.url)) || src.url).catch(() => {});
      } catch {
        /* a prefetch that fails is a prefetch that was not needed */
      }
    }, 2500);
  }

  /** Lets the shell say something in the player's own voice. */
  notify(msg) {
    this._toast(msg);
  }

  async open(ctx) {
    // Feature 8: opening an episode here while PiP owns playback means
    // the main window takes over — the PiP window closes without
    // returning (its state would only fight the episode just opened).
    // _onPipReturn clears pipWindow before its own open(), so the
    // resume path never trips this.
    if (this.pipWindow || this._pipPending) {
      this.pipWindow = false;
      this._pipPending = false;
      clearTimeout(this._pipPendingTimer);
      this.root.classList.remove("pip-out");
      window.desktop?.pipClose?.().catch(() => {});
    }
    // A new episode restores the full player (AniStation does the same) —
    // the mini card is for browsing between episodes, not for watching
    // the next one.
    if (this.miniMode && this.ctx && this.ctx.epId !== ctx.epId) this.exitMini();
    // Stepping to another episode: keep the outgoing one where it was left
    // rather than where the periodic save last caught it, and stop it rather
    // than let it play on under the spinner.
    const switched = !!this.ctx && this.ctx.epId !== ctx.epId;
    if (switched) {
      this._save(true);
      flushProgress();
      this.video.pause();
      clearTimeout(this._prefetch);
      // A cut between episodes is a deliberate move, so the old frame goes out
      // rather than sitting there frozen until the new stream paints over it.
      this.shell.classList.add("switching");
    }
    this._syncMovedPrefs();
    this._gen++;
    const gen = this._gen;
    // The outgoing source's URL is stale from here until _loadSource
    // lands: no preview clone may be built from it, and the old clone
    // (previous episode/server/track) is destroyed with it.
    this._spInvalidate();
    this._playUrl = null;
    this._usingMse = false;
    // Start the hls.js fetch now so it overlaps the play-response round
    // trip in _loadPlayback instead of starting after it.
    loadHls().catch(() => {});
    this._trackRect = null;
    this.ctx = { ...ctx };
    this._replayed?.setEpisode(ctx.epId);
    this._diagAttempt = startPlaybackAttempt({
      animeId: ctx.animeId ?? null,
      animeTitle: ctx.animeTitle || "",
      epId: ctx.epId ?? null,
      epNumber: ctx.epNumber ?? null,
      track: ctx.track || "sub",
      offline: !!ctx.offline,
    });
    this._diagSourced = false;
    this._diagEpId = ctx.epId ?? null;
    this.adjacent = { next: null, prev: null };
    this.closeMenu();
    // A new episode answers any countdown still asking about the old one.
    this._dismissCountdown();
    // Subtitle delay is per anime (item 7): pick up this show's offset.
    this.subDelayMs = storedSubDelay(ctx.animeId);
    this._ambientPosterFor = null;
    this.root.hidden = false;
    this.root.classList.remove("clean");
    // The window may already be maximised (or become so later) — the
    // player title bar follows the window state, not just its own button.
    this._syncMaximized();
    this.title.textContent = ctx.animeTitle || "";
    const no = ctx.epNumber ?? "";
    const named = ctx.epTitle && ctx.epTitle !== `Episode ${no}` && ctx.epTitle !== String(no);
    this.sub.textContent = `Episode ${no}${named ? " · " + ctx.epTitle : ""}`;
    if (this.miniMode) this._paintMiniTitle();
    // An offline copy is already on disk — there is nothing left to download.
    $("p-dl").hidden = !!ctx.offline;
    this._hasPlayed = false;
    this.cur.textContent = "0:00";
    this.dur.textContent = "--:--";
    this._spinnerShow();
    this._loadStageShow(ctx.offline ? "Loading download…" : "Loading episode…");
    this.video.playbackRate = this.speed;
    this._paintPlay();
    this._paintParty();
    this._renderTrackMenu();
    // Round 22: media-session metadata follows the episode (item 13, via
    // the shell's hook), and a tainted-canvas ambient fallback re-samples
    // this episode's poster.
    this.hooks.onOpen?.(this.ctx);
    if (this.ambient && this._ambientTainted) this._ambientPoster();
    await this._loadPlayback(gen);
    if (gen !== this._gen) return; // closed (or re-opened) while loading
    this._wake();
  }

  close() {
    // Already closed (e.g. pointerdown + click both fired): nothing to do.
    if (this.root.hidden && !document.fullscreenElement) return;
    // Closing ends every floating surface: the mini card and the OS PiP
    // window must not outlive the player (a PiP window would keep the audio
    // going with no way back to it).
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    // Feature 8: closing the player closes the PiP window too, without
    // a return — playback ends everywhere, it does not bounce back.
    if (this.pipWindow || this._pipPending) {
      this.pipWindow = false;
      this._pipPending = false;
      clearTimeout(this._pipPendingTimer);
      this.root.classList.remove("pip-out");
      window.desktop?.pipClose?.().catch(() => {});
    }
    if (this.miniMode) {
      this.miniMode = false;
      this.root.classList.remove("mini");
      this.miniBar.hidden = true;
      this._clearMiniPos();
    }
    this._miniUpNextOpen = false;
    if (this.miniUpNextEl) this.miniUpNextEl.hidden = true;
    this._gen++;
    // Closing while the player is the fullscreen element hides every node the
    // browser is still presenting, which leaves the whole app black and dead
    // until fullscreen is given back. Hand the screen over first.
    if (document.fullscreenElement === this.root) {
      // Tell _onFullscreenChange this exit was ours, so it doesn't toast
      // "Press Esc again to go back" at a player that is already closed.
      this._leavingFullscreen = true;
      document.exitFullscreen?.()?.catch(() => {});
    }
    this._save(true);
    flushProgress();
    clearTimeout(this._prefetch);
    this._dismissCountdown();
    this._stopParty();
    // Leaving the player hands playback back: stop the cast rather than
    // leaving the TV playing an episode the user has walked away from.
    if (this.castActive) this._stopCasting();
    // Stop the picture AND the sound right away: removing the source alone
    // leaves the last frame's audio to finish on its own in some builds.
    this.video.pause();
    this._spInvalidate();
    this._playUrl = null;
    this._usingMse = false;
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    this.video.removeAttribute("src");
    this.video.load();
    this._clearSubtitleTracks();
    this.closeMenu();
    this.root.hidden = true;
    this._ambientSync();
    this._cancelTip();
    this._cancelScrubPaint();
    this._spinnerHide();
    this._loadStageHide();
    clearTimeout(this._seekGuard);
    this.pendingSeek = null;
    clearTimeout(this._maxTimer);
    clearTimeout(this._idle);
    this._idle = null;
    this.root.classList.remove("idle");
    this.shell.classList.remove("switching");
    this.skipBtn.hidden = true;
    this._skipShown = null;
    this.marksEl.replaceChildren();
    this.hooks.onClose?.();
  }

  /* ------------------------------ playback ------------------------------ */

  // gen defaults to the current generation: callers that are not open()
  // (track reload, server switch) still get close/reopen protection,
  // instead of comparing undefined against the counter and bailing out
  // after the old stream was already torn down.
  async _loadPlayback(gen = this._gen) {
    if (this.ctx.offline) {
      this.sources = [this.ctx.offline];
      this._renderTrackMenu();
      this._renderServerMenu();
      // A downloaded episode has exactly one rendition already baked in.
      this.serverIndex = 0;
      this._loadSource(this.ctx.offline, gen);
      return;
    }
    const { epId, track } = this.ctx;
    let resp;
    try {
      resp = await fetchPlay(epId, track || "sub");
    } catch (e) {
      // Asking for a dub track on a sub-only episode is answered with an error,
      // and the subtitle stream is still right there.
      if (track === "dub") {
        try {
          resp = await fetchPlay(epId, "sub");
          notePlayback(this._diagAttempt, "dub-fallback-to-sub", { status: e?.status ?? null });
        } catch {
          /* fall through to the report below */
        }
      }
      if (!resp) {
        this._error("Could not load this episode. " + e.message, {
          code: e?.status ? `http-${e.status}` : "play-request-failed",
        });
        return;
      }
    }
    if (gen !== this._gen) return; // closed while the play response was in flight
    this.adjacent = { next: resp.next_episode || null, prev: resp.prev_episode || null };
    this.sources = (resp.sources || []).filter((s) => s.kind === "hls" && s.url);
    notePlayback(this._diagAttempt, "play-response", {
      sources: this.sources.length,
      track: resp.track || track || "sub",
    });
    if (!this.sources.length) {
      this._error("No playable stream was returned for this episode.", { code: "no-stream" });
      return;
    }
    // Adopt the server's track list either way: a player opened from Continue
    // Watching has none of its own, and the download button needs to know which
    // audio languages this episode actually has.
    this.ctx.tracks = resp.tracks?.length ? resp.tracks : this.ctx.tracks;
    this.ctx.track = resp.track || this.ctx.track;
    this._renderTrackMenu();
    this._renderServerMenu();
    if (this.serverIndex >= this.sources.length) this.serverIndex = 0;
    this._loadSource(this.sources[this.serverIndex], gen);
  }

  async _loadSource(source, gen = this._gen) {
    // Diagnostics: the open() attempt is reused for its first source;
    // a later server/track switch is a new attempt of its own. The
    // stream URL is sanitised on entry (query stripped), so a signed
    // URL never reaches the exported log.
    if (!this._diagAttempt || this._diagSourced || this._diagEpId !== (this.ctx?.epId ?? null)) {
      this._diagAttempt = startPlaybackAttempt({
        animeId: this.ctx?.animeId ?? null,
        animeTitle: this.ctx?.animeTitle || "",
        epId: this.ctx?.epId ?? null,
        epNumber: this.ctx?.epNumber ?? null,
        track: this.ctx?.track || "sub",
        offline: !!this.ctx?.offline,
        via: "source-switch",
      });
      this._diagEpId = this.ctx?.epId ?? null;
    }
    this._diagSourced = true;
    updatePlaybackAttempt(this._diagAttempt, {
      server: source.server || `Server ${this.serverIndex + 1}`,
      serverIndex: this.serverIndex,
      kind: source.kind || (this.ctx?.offline ? "offline" : "hls"),
      streamUrl: source.url || "",
      subtitleTracks: source.subtitles?.length || 0,
      ...(Array.isArray(source.qualities) ? { qualities: source.qualities } : {}),
    });
    notePlayback(this._diagAttempt, "source", {
      server: source.server || `Server ${this.serverIndex + 1}`,
    });
    // Episode/server/track/quality reload: the preview clone belongs to
    // the outgoing source. Destroy it beside the main hls.js and clear
    // the URL it was built from until the new playUrl is known below.
    this._spInvalidate();
    this._playUrl = null;
    this._usingMse = false;
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    // Overlap the hls.js fetch with the proxy round trip below.
    if (!window.Hls) loadHls().catch(() => {});

    // The CDN rejects requests without the Referer the API told us to send.
    const host = new URL(source.url).host;
    window.desktop?.setMediaHeaders(host, source.media_headers || {});
    // Round 33: the site storyboard the play response named for this
    // source (null on episodes without one, and on offline copies).
    // Its host gets the same media headers — usually the stream host
    // itself, but the field is not promised to stay there.
    this._siteSbUrl = source.sprite_vtt || null;
    if (this._siteSbUrl) {
      try {
        window.desktop?.setMediaHeaders(
          new URL(this._siteSbUrl).host, source.media_headers || {});
      } catch {
        this._siteSbUrl = null; // unparseable: local fallback, as before
      }
    }
    this._siteSbSchedule();
    // Route the playlist through the Rust proxy so the CDN sees the stored
    // per-host headers; segments/keys are rewritten inside the playlist, so
    // they flow through the proxy automatically. Loopback (offline) URLs pass
    // through urlFor unchanged.
    const playUrl = (await window.__anifamProxy?.urlFor(source.url)) || source.url;
    // Round 49: closed (loading-stage back / Esc) while the proxy round
    // trip was in flight — stop here, before any state is mutated or the
    // loading stage is re-shown on a closed player.
    if (gen !== this._gen) return;
    // What the element will actually be fed, for the volume-normalization
    // safety check (item 17): MSE blob vs a direct URL are very different
    // answers there.
    this._playUrl = playUrl;
    this._usingMse = false;

    if (!this._hasPlayed) this._loadStageShow("Buffering…");
    this.skipMarkers = normalizeSkip(source.skip);
    this._skipShown = null;
    this.skipBtn.hidden = true;
    this._paintMarks();
    this.levels = null;
    this._renderQualityMenu();

    const v = this.video;
    if (!window.Hls) await loadHls().catch(() => {});
    if (gen !== this._gen) return; // closed while the HLS loader was fetched
    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        /* Round 60 fast start + smooth buffering: prefetch the first
           fragment while the level playlist loads, then keep a deep
           forward buffer (60s goal, 120s cap) so a slow patch of
           network is absorbed instead of stalling. Back buffer stays
           90s for instant rewind. Manual quality picks still pin
           currentLevel exactly as before. */
        startFragPrefetch: true,
        capLevelToPlayerSize: true,
        maxBufferLength: 60,
        maxMaxBufferLength: 120,
        maxBufferSize: 120 * 1000 * 1000,
        backBufferLength: 90,
      });
      this.hls = hls;
      this._usingMse = true;
      hls.loadSource(playUrl);
      hls.attachMedia(v);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (gen !== this._gen) return; // closed before the manifest arrived
        this.levels = hls.levels;
        notePlayback(this._diagAttempt, "manifest-parsed", {
          levels: (hls.levels || []).map((l) => ({
            height: l.height || null,
            bitrate: l.bitrate || null,
          })),
        });
        this._applyQualityCap();
        // Feature 8: start at the height PiP was playing (Auto
        // included) instead of ramping up; a quality pinned in PiP
        // still returns pinned here.
        if (this._pipStartHeight) {
          const idx = (hls.levels || []).findIndex(
            (l) => (l.height || 0) === this._pipStartHeight
          );
          if (idx >= 0) hls.startLevel = idx;
          this._pipStartHeight = null;
        }
        if (this._pipQualityHeight) {
          const idx = (hls.levels || []).findIndex(
            (l) => (l.height || 0) === this._pipQualityHeight
          );
          if (idx >= 0) hls.currentLevel = idx;
          this._pipQualityHeight = null;
        }
        // Round 32: remember the lowest variant for the preview clones
        // (they load it directly instead of re-fetching the master),
        // then pre-warm the hover clone and schedule storyboard
        // capture — both gated and delayed so playback wins first.
        const lowest = this._spLowestLevel(hls.levels);
        this._spVariant = lowest && lowest.url
          ? { gen: this._spGen, url: lowest.url, height: lowest.height, bitrate: lowest.bitrate }
          : null;
        this._spSchedulePrewarm();
        this._sbSchedule();
        this._renderQualityMenu();
        // Round 46: spinner + loading stage stay until canplay/
        // playing — manifest parsed is not a frame on screen yet.
        v.play().catch(() => this._autoplayBlocked());
        this._prefetchNext();
      });
      hls.on(window.Hls.Events.ERROR, (_e, data) => {
        // Diagnostics: every HLS error lands on the attempt with its
        // type/details/HTTP code (URLs sanitised); only the fatal,
        // unrecoverable kind also fails the attempt via _error.
        const diag = {
          fatal: !!data.fatal,
          type: data.type || "",
          details: data.details || "",
          responseCode: data.response?.code ?? null,
          url: data.url || data.frag?.url || "",
        };
        if (!data.fatal) {
          notePlayback(this._diagAttempt, "hls-error", diag);
          return;
        }
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          notePlayback(this._diagAttempt, "hls-error-recovering", { ...diag, recovery: "startLoad" });
          hls.startLoad();
        } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
          notePlayback(this._diagAttempt, "hls-error-recovering", { ...diag, recovery: "recoverMediaError" });
          hls.recoverMediaError();
        } else {
          this._error(`Stream error: ${data.details}`, {
            code: data.details || "hls-fatal",
            fields: diag,
          });
        }
      });
    } else if (v.canPlayType("application/vnd.apple.mpegurl")) {
      notePlayback(this._diagAttempt, "native-hls", {});
      v.src = playUrl;
      // Native route: pre-warm the preview clone's metadata once the
      // main stream has its own (storyboard is MSE-only).
      v.addEventListener("loadedmetadata", () => {
        if (gen === this._gen) this._spSchedulePrewarm();
      }, { once: true });
      v.play().catch(() => this._autoplayBlocked());
    } else {
      this._error("HLS playback is not supported in this build.", { code: "hls-unsupported" });
      return;
    }

    this._loadSubtitles(source.subtitles || [], gen);
  }

  /* Default quality cap (Settings > Playback): Auto never climbs
     above the cap; a manual pick in the sheet still can. */
  _applyQualityCap() {
    if (!this.hls || !this.levels?.length) return;
    const cap = prefs().qualityCap;
    if (![1080, 720, 480, 360].includes(cap)) {
      this.hls.autoLevelCapping = -1;
      return;
    }
    let best = -1;
    this.levels.forEach((l, i) => {
      if ((l.height || 0) <= cap && (best < 0 || (l.height || 0) >= (this.levels[best].height || 0))) best = i;
    });
    if (best < 0) {
      // Every rendition is above the cap: the lowest is the closest.
      best = this.levels.reduce((a, l, i) => ((l.height || Infinity) < (this.levels[a].height || Infinity) ? i : a), 0);
    }
    this.hls.autoLevelCapping = best;
  }

  _autoplayBlocked() {
    // Round 49: a play() rejected because close() paused/emptied the
    // element must not retry playback (or toast) on a closed player.
    // Feature 8: same while suspended for PiP — the rejection is the
    // suspend itself, not an autoplay block.
    if (this.root.hidden || this.pipWindow) return;
    this.video.muted = true;
    this._paintMute();
    this.video.play().catch(() => {});
    this._toast("Started muted — press M to unmute", 4200);
  }

  async _reloadTrack(track) {
    if (track === this.ctx.track) return;
    const t = this.video.currentTime;
    this.ctx.track = track;
    this._renderTrackMenu();
    await this._loadPlayback();
    const seekTo = () => { this.video.currentTime = t; };
    this.video.addEventListener("loadedmetadata", seekTo, { once: true });
  }

  /* ------------------------------- download ------------------------------- */

/* Downloads the episode that is already playing, so nobody has to leave the
     video, find the show again and hunt for the number they were just watching. */
  _downloadCurrent() {
    const c = this.ctx;
    if (!c?.epId || c.offline) return;
    const tracks = c.tracks?.length ? c.tracks : [c.track || "sub"];
    openDownloadOptions(
      {
        id: c.epId,
        number: c.epNumber,
        title: c.epTitle,
        has_sub: tracks.includes("sub"),
        has_dub: tracks.includes("dub"),
      },
      { id: c.animeId, title: c.animeTitle, poster: c.poster, slug: c.slug }
    );
  }

  /* ------------------------------ subtitles ------------------------------ */

  _clearSubtitleTracks() {
    for (const t of this.subTracks) {
      // Disable BEFORE removing: removing a showing track leaves its
      // active cue painted on the persistent video element in
      // WebView2/WebKit (the stuck subtitle line) until something
      // else repaints the cue layer.
      if (t.el.track) t.el.track.mode = "disabled";
      if (t.url) URL.revokeObjectURL(t.url);
      t.el.remove();
    }
    this.subTracks = [];
    this.subIndex = -1;
  }

  async _loadSubtitles(subs, gen = this._gen) {
    this._clearSubtitleTracks();
    // Fetched in parallel, kept in API order: a show can offer twenty
    // languages, and fetching them one at a time made the last track
    // wait for every round trip before it. The generation guard stops
    // a slow load for the previous episode appending its tracks to
    // this one (they accumulated across rapid episode switches).
    const loaded = await Promise.all(
      subs.map(async (s) => {
        try {
          const res = await fetch((await window.__anifamProxy?.urlFor(s.url)) || s.url);
          if (!res.ok) throw new Error(String(res.status));
          const text = liftCues(await res.text());
          return { s, url: URL.createObjectURL(new Blob([text], { type: "text/vtt" })) };
        } catch {
          return null; /* skip unusable subtitle track */
        }
      })
    );
    if (gen !== this._gen) {
      for (const item of loaded) if (item) URL.revokeObjectURL(item.url);
      return;
    }
    if (subs.length) {
      const ok = loaded.filter(Boolean).length;
      notePlayback(this._diagAttempt, "subtitles", {
        requested: subs.length,
        loaded: ok,
        failed: subs.length - ok,
        languages: subs.map((s) => s.lang || s.label || "").filter(Boolean),
      });
    }
    for (const item of loaded) {
      if (!item) continue;
      const { s, url } = item;
      const el = document.createElement("track");
      el.kind = "subtitles";
      el.label = s.label || s.lang;
      el.srclang = s.lang || "en";
      el.src = url;
      el.addEventListener("load", () => { this._applySubModes(); this._applySubPos(); });
      this.video.appendChild(el);
      // originals: cue times as authored, captured before the first
      // delay is applied (item 7) — every later offset is computed
      // from these, never compounded onto an already-shifted cue.
      this.subTracks.push({ el, url, def: !!s.default, lang: String(s.lang || "").toLowerCase(), originals: null });
    }
    // Pick up where the last episode left off, then fall back to the track the
    // API marks as default (usually off — subtitles are opt-in).
    const want = prefs().subDefaultLang;
    const byDefault = want && want !== "off"
      ? this.subTracks.findIndex((t) => t.lang === want || t.lang.startsWith(`${want}-`) || (t.el.label || "").toLowerCase() === want)
      : -1;
    const lang = prefs().subLang;
    const remembered = lang ? this.subTracks.findIndex((t) => (t.el.label || "") === lang) : -1;
    const def = this.subTracks.findIndex((t) => t.def);
    this.subIndex = want === "off" ? -1 : byDefault >= 0 ? byDefault : remembered >= 0 ? remembered : def;
    if (this.subIndex >= 0) this.subOnIndex = this.subIndex;
    this._applySubModes();
    this._renderSubsMenu();
  }

  _selectSubtitle(index) {
    this.subIndex = index;
    if (index >= 0) this.subOnIndex = index;
    savePrefs({ subLang: index >= 0 ? this.subTracks[index]?.el.label || null : null });
    this._applySubModes();
    this._renderSubsMenu();
    this._toast(index >= 0 ? `Subtitles: ${this.subTracks[index]?.el.label || "on"}` : "Subtitles off");
  }

  /** CC toggle (round 16): the top-right CC button flips subtitles on and
   *  off directly — the same toggle KeyC runs — instead of opening the
   *  sheet. Track choice stays in the settings sheet. */
  _toggleSubtitles() {
    if (!this.subTracks.length) {
      this._toast("No subtitles for this episode");
      return;
    }
    this._selectSubtitle(this.subIndex >= 0 ? -1 : this.subOnIndex);
  }

  /** The CC button shows its state: lit while a track is showing. */
  _paintSubs() {
    const btn = $("p-subs");
    if (!btn) return;
    const on = this.subIndex >= 0;
    btn.innerHTML = CC_SVG(on);
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
    btn.title = on ? "Subtitles on (C)" : "Subtitles (C)";
  }

  // Chromium re-enables a subtitle track once its cues finish loading, so the
  // chosen mode has to be re-asserted on every track load as well.
  _paintSubStyle() {
    const s = this.subStyle;
    const pick = (list, key, fallback) => list.find((x) => x[0] === key) || list[fallback];
    const size = pick(SUB_SIZES, s.size, 1);
    const color = pick(SUB_COLORS, s.color, 0);
    const edge = pick(SUB_EDGES, s.edge, 1);
    const bg = pick(SUB_BGS, s.bg, 1);
    // Styled spans inside a cue — <i>, <b>, the .yellow class — are matched by
    // their own rules, so the chosen colour has to be repeated for them or an
    // italic line would ignore it.
    const tags = ["b", "i", "u", "v", ".yellow"];
    this._cueStyle.textContent =
      `#video::cue {\n` +
      `  font-size: ${size[2]}vh;\n` +
      `  color: ${color[2]};\n` +
      `  text-shadow: ${edge[2]};\n` +
      `  background-color: ${bg[2]};\n` +
      `}\n` +
      tags.map((t) => `#video::cue(${t}) { color: ${color[2]}; text-shadow: ${edge[2]}; }`).join("\n");
  }

  _styleSub(patch) {
    this.subStyle = { ...this.subStyle, ...patch };
    savePrefs({ subStyle: this.subStyle });
    this._paintSubStyle();
    this._paintMenu();
  }

  _applySubModes() {
    const want = this.subTracks[this.subIndex]?.el.track || null;
    for (const track of this.video.textTracks) {
      track.mode = track === want ? "showing" : "disabled";
    }
    this._paintSubs();
    // A track that just became visible (selected, or finished loading)
    // gets this anime's delay; disabled tracks expose no cues to shift,
    // so they are shifted when they are next shown instead.
    this._applySubDelay();
    this._applySubPos();
  }

  /* Subtitle position: move the dialogue line up or down the frame.
     Only cues liftCues placed (line at the default, not snapped to
     lines) move; author-placed signs keep their authored spot. The
     authored line is remembered on first sight so moving twice never
     compounds and Reset lands exactly back at the default. */
  _applySubPos() {
    for (const t of this.subTracks) {
      const track = t.el.track;
      if (!track?.cues?.length) continue;
      for (const cue of track.cues) {
        if (cue._anifamLine === undefined)
          cue._anifamLine = cue.snapToLines === false && cue.line === SUB_POS_DEFAULT ? SUB_POS_DEFAULT : null;
        if (cue._anifamLine != null) {
          cue.snapToLines = false;
          cue.line = this.subPos;
        }
      }
    }
  }

  _setSubPos(pos) {
    const next = clampSubPos(pos);
    if (next === this.subPos) return;
    this.subPos = next;
    savePrefs({ subPos: next });
    this._applySubPos();
    if (this.menuOpen) this._paintMenu();
  }

  /* Subtitle delay (item 7): G/H in 50ms steps, ±30s cap, remembered
     per anime. The toast is VLC's wording exactly. */
  _setSubDelay(ms, toast = false) {
    const next = Math.max(-SUB_DELAY_CAP, Math.min(SUB_DELAY_CAP, Math.round(ms)));
    // At the cap, holding the key repeats the same value: the toast
    // still answers, but nothing else needs rewriting.
    if (next === this.subDelayMs) {
      if (toast) this._toast(`Subtitle delay: ${this.subDelayMs} ms`);
      return;
    }
    this.subDelayMs = next;
    if (this.ctx?.animeId != null) {
      try {
        localStorage.setItem(subDelayKey(this.ctx.animeId), String(this.subDelayMs));
      } catch {
        /* the offset still applies for this session */
      }
    }
    this._applySubDelay();
    if (toast) this._toast(`Subtitle delay: ${this.subDelayMs} ms`);
    if (this.menuOpen) this._paintDelayChip();
  }

  /** The delay stepper's readout is the only thing a delay change moves
      in the sheet; repainting the whole menu per G/H press rebuilt
      every chip. Falls back to a full paint if the row is not there. */
  _paintDelayChip() {
    const value = this.menu.querySelector(".pm-delay-value");
    if (!value) {
      this._paintMenu();
      return;
    }
    value.textContent = `${this.subDelayMs} ms`;
    const chips = this.menu.querySelectorAll(".pm-field-delay .pm-chip");
    chips[chips.length - 1]?.classList.toggle("on", this.subDelayMs === 0);
  }

  /* Shifting every cue on every G/H press costs tens of milliseconds on
     a full episode track (each cue-time write re-sorts the engine's cue
     list), which made holding the key stutter playback. Only cues near
     the playhead can be seen, so only those shift now; the rest owe the
     offset and are shifted as the window reaches them — _paintTime
     re-applies once the playhead moves 90s from the window centre,
     and every seek route re-applies at the destination. The window is
     widened by the offset itself, and cues are included by their end
     time too, so a long sign cue that started minutes ago still moves.
     Invariant: any cue that can become active before the next
     maintenance point already carries the current offset. */
  _applySubDelay() {
    const offset = this.subDelayMs / 1000;
    const t = this.video.currentTime || 0;
    this._subDelayWindowT = t;
    const lo = t - 60 - Math.abs(offset);
    const hi = t + 180 + Math.abs(offset);
    let dirty = false;
    for (const trackEntry of this.subTracks) {
      const track = trackEntry.el.track;
      if (!track || track.mode === "disabled" || !track.cues?.length) continue;
      if (!trackEntry.originals) {
        // [cue, authoredStart, authoredEnd, appliedOffset]
        trackEntry.originals = [...track.cues].map((cue) => [cue, cue.startTime, cue.endTime, 0]);
      }
      let batch = null;
      for (const entry of trackEntry.originals) {
        if (entry[3] === offset) continue;
        if (entry[1] > hi || entry[2] < lo) {
          dirty = true; // outside the window: shifted when it reaches it
          continue;
        }
        (batch ??= []).push(entry);
      }
      if (!batch) continue;
      // Disabled while writing: the engine defers its cue-list work to
      // one recalculation on re-enable instead of one per cue. Same
      // task, so nothing paints in between.
      const mode = track.mode;
      track.mode = "disabled";
      for (const entry of batch) {
        const [cue, start, end] = entry;
        const nextStart = Math.max(0, start + offset);
        const nextEnd = Math.max(nextStart + 0.001, end + offset);
        // Move the far edge first, so a cue never passes through a
        // start-after-end state on its way to the new times.
        if (offset > 0) {
          cue.endTime = nextEnd;
          cue.startTime = nextStart;
        } else {
          cue.startTime = nextStart;
          cue.endTime = nextEnd;
        }
        entry[3] = offset;
      }
      track.mode = mode;
    }
    this._subDelayDirty = dirty;
  }

  /* -------------------------------- menus -------------------------------- */

  get _tracks() {
    return this.ctx?.tracks?.length ? this.ctx.tracks : ["sub", "dub"];
  }

  _renderTrackMenu() {
    if (this.menuOpen) this.openMenu(this.menuFocus || "speed");
  }

  _renderServerMenu() {
    if (this.menuOpen) this.openMenu(this.menuFocus || "speed");
  }

  _renderQualityMenu() {
    if (this.menuOpen) this.openMenu(this.menuFocus || "speed");
  }

  _renderSubsMenu() {
    if (this.menuOpen) this.openMenu(this.menuFocus || "speed");
  }

  /* ------------------------------ cast to TV ------------------------------ */

  /** Cast button: stop when already casting, otherwise open the picker
   *  and scan the network for TVs. */
  _onCastButton() {
    if (this.castActive) {
      this._stopCasting();
      return;
    }
    const source = this.sources[this.serverIndex];
    if (!source?.url) {
      this._toast("No stream loaded to cast", 3000);
      return;
    }
    this.openMenu("cast");
    this._scanCastDevices();
  }

  async _scanCastDevices() {
    this.castScanning = true;
    this._renderCastMenu();
    try {
      const devices = await window.desktop?.castDiscover?.(5);
      this.castDevices = Array.isArray(devices) ? devices : [];
    } catch (e) {
      this.castDevices = [];
      this._toast("Cast scan failed: " + (e?.message || e), 4000);
    }
    this.castScanning = false;
    this._renderCastMenu();
  }

  _renderCastMenu() {
    if (this.menuOpen) this.openMenu(this.menuFocus || "cast");
  }

  /** The picker only earns its place in the sheet once it has something
   *  to show: a scan in flight, results, or a live cast. Otherwise the
   *  settings sheet stays exactly as it was. */
  _showCastGroup() {
    return (
      this.menuFocus === "cast" ||
      this.castActive ||
      this.castScanning ||
      this.castDevices.length > 0
    );
  }

  _castGroup() {
    let rows;
    if (this.castActive) {
      rows = [
        el("div", { class: "pm-empty" }, `Casting to ${this.castActive}`),
        this._chip("Stop casting", false, () => this._stopCasting()),
      ];
    } else if (this.castScanning) {
      rows = [el("div", { class: "pm-empty" }, "Scanning for TVs…")];
    } else if (this.castDevices.length) {
      rows = this.castDevices.map((d) =>
        this._chip(d.model ? `${d.name} (${d.model})` : d.name, false, () => this._castTo(d))
      );
    } else {
      rows = [el("div", { class: "pm-empty" }, "No TVs found on this network.")];
    }
    return this._group("cast", null, this._field("Cast to TV", rows, "cast"));
  }

  /** Hand the current episode to a TV. The TV fetches the upstream
   *  stream URL itself, from where local playback had reached; the local
   *  video pauses so the sound does not play twice. */
  async _castTo(device) {
    const source = this.sources[this.serverIndex];
    if (!source?.url) {
      this._toast("No stream loaded to cast", 3000);
      return;
    }
    const no = this.ctx?.epNumber ?? "";
    const title = `${this.ctx?.animeTitle || "AniFam"} — Episode ${no}`;
    const subtitle = this.ctx?.epTitle || "";
    const position = this.video?.currentTime || 0;
    this.closeMenu();
    this._toast(`Casting to ${device.name}…`, 3000);
    try {
      await window.desktop?.castPlay?.(device, source.url, title, subtitle, position);
      this.castActive = device.name;
      this._destroySeekPreview();
      this._siteSbPause();
      this.castPaused = false;
      this.video.pause();
      this._paintCast();
      this._paintPlay();
      this._toast(`Casting to ${device.name}`, 3000);
    } catch (e) {
      logError("cast", e?.message || String(e));
      this._toast("Could not cast: " + (e?.message || e), 5000);
    }
  }

  async _stopCasting() {
    try {
      await window.desktop?.castStop?.();
    } catch (e) {
      /* the session is dropped either way — see cast_stop */
    }
    this.castActive = null;
    this.castPaused = false;
    this._paintCast();
    this._paintPlay();
    this._siteSbSchedule(0);
    this._spSchedulePrewarm();
    this._sbSchedule();
  }

  _paintCast() {
    const btn = $("p-cast");
    if (!btn) return;
    btn.classList.toggle("on", !!this.castActive);
    btn.title = this.castActive ? `Casting to ${this.castActive} — click to stop` : "Cast to TV";
  }

  openMenu(focus = "speed") {
    this.menuFocus = focus;
    this.menuOpen = true;
    this.menu.hidden = false;
    this.root.classList.remove("idle");
    this._paintMenu();
    // The sheet can be taller than the window, so land on the group that was asked for.
    requestAnimationFrame(() => {
      this.menu
        .querySelector(`[data-group="${focus}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }

  toggleMenu(focus) {
    if (this.menuOpen) this.closeMenu();
    else this.openMenu(focus);
  }

  closeMenu() {
    this.menuOpen = false;
    this._openSelect = null;
    this.menu.hidden = true;
    this.menu.replaceChildren();
    this._wake();
  }

  _group(key, label, ...body) {
    return el(
      "div",
      { class: "pm-group", "data-group": key },
      label ? el("div", { class: "pm-label" }, label) : null,
      ...body
    );
  }

  _chips(...chips) {
    return el("div", { class: "pm-chips" }, chips);
  }

  /** One setting on one line: its name, then the choices in a recessed track. */
  _field(label, chips, groupKey) {
    return el(
      "div",
      { class: "pm-field", "data-group": groupKey || null },
      el("span", { class: "pm-field-label" }, label),
      el("div", { class: "pm-chips" }, chips)
    );
  }

  _chip(label, active, onclick, disabled) {
    return el(
      "button",
      { class: "pm-chip" + (active ? " on" : ""), disabled: !!disabled, onclick },
      label
    );
  }

  /**
   * One-line dropdown box, the subtitle-language pattern: a button naming
   * the current value, opening an option list that OVERLAYS the sheet
   * (absolute, scroll-capped) instead of expanding in flow — the sheet
   * keeps its height and every field stays one line. Only one box is
   * open at a time (this._openSelect, shared with subtitle language).
   * Ported from MovieBox c052ce2 (Variant A, user pick 2026-12-20).
   */
  _selectField(label, key, options) {
    const open = this._openSelect === key;
    const current = options.find((o) => o.active) || options[0];
    const menu = el(
      "div",
      { class: "pm-list pm-lang-menu pm-select-menu", role: "listbox" },
      options.map((o) =>
        el(
          "button",
          {
            class: "pm-row" + (o.active ? " on" : ""),
            type: "button",
            role: "option",
            "aria-selected": String(!!o.active),
            onclick: () => {
              this._openSelect = null;
              o.onclick();
              if (this.menuOpen) this._paintMenu();
            },
          },
          el("span", { class: "pm-row-name" }, o.label),
          el("span", { class: "pm-row-check", html: icon("check", 14) })
        )
      )
    );
    menu.hidden = !open;
    return el(
      "div",
      { class: "pm-field pm-select-field" },
      el("span", { class: "pm-field-label" }, label),
      el(
        "div",
        { class: "pm-select" },
        el(
          "button",
          {
            class: "pm-lang-btn" + (open ? " on" : ""),
            type: "button",
            "aria-haspopup": "listbox",
            "aria-expanded": String(open),
            title: label,
            onclick: () => {
              this._openSelect = open ? null : key;
              this._paintMenu();
            },
          },
          el("span", { class: "pm-lang-name" }, current?.label || ""),
          el("span", { class: "pm-lang-chev", html: icon("chevronDown", 14) })
        ),
        menu
      )
    );
  }

  /* An open dropdown near the sheet's bottom edge would clip inside the
     sheet's scroll area; flip it upward when there is more room above
     the box than below it. Runs after paint, on the live nodes. */
  _placeOpenSelect() {
    if (!this._openSelect) return;
    requestAnimationFrame(() => {
      const menu = this.menu.querySelector(".pm-select-menu:not([hidden]), .pm-lang-menu:not([hidden])");
      if (!menu || !this.menuOpen) return;
      const sheet = this.menu.getBoundingClientRect();
      const box = menu.parentElement.getBoundingClientRect();
      const list = menu.getBoundingClientRect();
      const below = sheet.bottom - box.bottom;
      const above = box.top - sheet.top;
      if (list.height > below && above > below) menu.classList.add("pm-select-up");
    });
  }

  _paintMenu() {
    const pick = () => this._paintMenu();

    const speedField = this._selectField(
      "Speed",
      "speed",
      SPEEDS.map((sp) => ({
        label: `${sp}x`,
        active: this.speed === sp,
        onclick: () => this._setSpeed(sp),
      }))
    );

    const audioField =
      this._tracks.length > 1
        ? this._selectField(
            "Audio",
            "audio",
            this._tracks.map((t) => ({
              label: t === "dub" ? "Dub" : "Sub",
              active: this.ctx?.track === t,
              onclick: () => this._reloadTrack(t),
            }))
          )
        : null;

    const qualityField = this.levels?.length
      ? this._selectField("Quality", "quality", [
          {
            label: "Auto",
            active: this._qualityPick == null,
            onclick: () => {
              if (this.hls) this.hls.currentLevel = -1;
              this._applyQualityCap();
              this._qualityPick = null;
            },
          },
          ...(this.levels || []).map((l, i) => ({
            label: l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)}k`,
            active: this._qualityPick === i,
            onclick: () => {
              if (this.hls) this.hls.currentLevel = i;
              this._qualityPick = i;
            },
          })),
        ])
      : null;

    const serverField =
      this.sources.length > 1
        ? this._selectField(
            "Server",
            "server",
            this.sources.map((src, i) => ({
              label: src.server || `Server ${i + 1}`,
              active: this.serverIndex === i,
              onclick: () => {
                this.serverIndex = i;
                this._loadSource(this.sources[i]);
              },
            }))
          )
        : null;

    const subsOn = this.subIndex >= 0;
    const hasSubs = this.subTracks.length > 0;
    const subToggle = [
      this._chip("Off", !subsOn, () => this._selectSubtitle(-1)),
      this._chip("On", subsOn, () => this._selectSubtitle(this.subOnIndex), !hasSubs),
    ];

    /* Variant A sheet (MovieBox c052ce2, user pick 2026-12-20): Speed,
       Quality, Audio and Server are one-line dropdown
       boxes like the subtitle language box; options overlay the sheet
       instead of expanding it, so the sheet never grows and fields
       never move. */
    // Language select: a button naming the current track, opening the
    // same capped row list the sheet always had. A native <select>
    // loses its list in this window (settings.js learned that first),
    // so the menu is drawn here and closes on pick or re-click.
    let langSelect = null;
    if (subsOn && hasSubs) {
      const current = this.subTracks[this.subIndex];
      const menu = el(
        "div",
        { class: "pm-list pm-lang-menu", role: "listbox" },
        this.subTracks.map((t, i) =>
          el(
            "button",
            {
              class: "pm-row" + (this.subIndex === i ? " on" : ""),
              type: "button",
              role: "option",
              "aria-selected": String(this.subIndex === i),
              onclick: () => {
                this._openSelect = null;
                this._selectSubtitle(i);
              },
            },
            el("span", { class: "pm-row-name" }, t.el.label || `Track ${i + 1}`),
            el("span", { class: "pm-row-check", html: icon("check", 14) })
          )
        )
      );
      menu.hidden = this._openSelect !== "lang";
      langSelect = el(
        "div",
        { class: "pm-lang pm-select" },
        el(
          "button",
          {
            class: "pm-lang-btn" + (this._openSelect === "lang" ? " on" : ""),
            type: "button",
            "aria-haspopup": "listbox",
            "aria-expanded": String(this._openSelect === "lang"),
            title: "Subtitle language",
            onclick: () => {
              this._openSelect = this._openSelect === "lang" ? null : "lang";
              pick();
            },
          },
          el("span", { class: "pm-lang-name" }, current?.el.label || `Track ${this.subIndex + 1}`),
          el("span", { class: "pm-lang-chev", html: icon("chevronDown", 14) })
        ),
        menu
      );
    } else if (this._openSelect === "lang") {
      this._openSelect = null;
    }
    const subsRow =
      this.subTracks.length || this.ctx?.epId
        ? el(
            "div",
            { class: "pm-field pm-subs-row", "data-group": "subs" },
            el("span", { class: "pm-field-label" }, "Subtitles"),
            el("div", { class: "pm-chips pm-subs-toggle" }, subToggle),
            langSelect
          )
        : null;
    const subsNote =
      !hasSubs && this.ctx?.epId
        ? el("div", { class: "pm-empty pm-subs-note" }, "Loading subtitle tracks…")
        : null;

    // `append()` would stringify the nulls away as "null", so the groups are
    // assembled as a list and filtered before they reach the DOM.
    const groups = [
      this._group(
        "play",
        null,
        speedField,
        qualityField,
        audioField,
        serverField,
        subsRow,
        subsNote
      ),
      subsOn && hasSubs ? this._subStyleGroup() : null,
      this._showCastGroup() ? this._castGroup() : null,
      this._group("keys", null, this._keysToggle(), this.keysOpen ? KEYS_GUIDE() : null),
    ].filter(Boolean);

    this.menu.replaceChildren(
      el(
        "div",
        { class: "pm-head" },
        el("span", {}, "Playback settings"),
        el("button", {
          class: "pm-close",
          type: "button",
          title: "Close (Esc)",
          "aria-label": "Close settings",
          html: icon("close", 16),
          onclick: () => this.closeMenu(),
        })
      ),
      ...groups
    );
    this._placeOpenSelect();
  }

  /* The list of keys is ten rows tall, so it lives behind this rather than
     pushing the settings themselves off the sheet. */
  _keysToggle() {
    return el(
      "button",
      {
        class: "pm-more" + (this.keysOpen ? " on" : ""),
        type: "button",
        "aria-expanded": String(this.keysOpen),
        onclick: () => {
          this.keysOpen = !this.keysOpen;
          this._paintMenu();
        },
      },
      el("span", {}, "Keyboard shortcuts"),
      el("span", { class: "pm-more-ico", html: icon("chevronDown", 16) })
    );
  }

  /** Four rows of short options — a field list rather than four more sections. */
  _subStyleGroup() {
    const field = (label, options, key) => {
      const chips = options.map(([value, text, extra]) => {
        const on = this.subStyle[key] === value;
        if (key === "color") {
          return el(
            "button",
            {
              class: "pm-chip pm-swatch" + (on ? " on" : ""),
              type: "button",
              title: text,
              "aria-label": text,
              onclick: () => this._styleSub({ [key]: value }),
            },
            el("span", { class: "pm-dot", style: `background:${extra}` })
          );
        }
        return this._chip(text, on, () => this._styleSub({ [key]: value }));
      });
      const row = this._field(label, chips);
      if (key === "color") row.lastChild.classList.add("pm-chips-swatch");
      return row;
    };

    // Position stepper: move the subtitle line up/down the frame in
    // SUB_POS_STEP percent steps, readout in the middle, Reset back
    // to the default above the control bar.
    const posRow = this._field("Position", [
      this._chip("↑", false, () => this._setSubPos(this.subPos - SUB_POS_STEP)),
      el("span", { class: "pm-chip pm-pos-value", "aria-live": "polite" }, `${this.subPos}%`),
      this._chip("↓", false, () => this._setSubPos(this.subPos + SUB_POS_STEP)),
      this._chip("Reset", this.subPos === SUB_POS_DEFAULT, () => this._setSubPos(SUB_POS_DEFAULT)),
    ]);
    posRow.classList.add("pm-field-pos");

    // Round 22 item 7: delay stepper in the subtitle area — the same
    // 50ms step G/H take, with the current offset as a readout chip.
    const delayRow = this._field("Subtitle delay", [
      this._chip("−", false, () => this._setSubDelay(this.subDelayMs - SUB_DELAY_STEP)),
      el("span", { class: "pm-chip pm-delay-value", "aria-live": "polite" }, `${this.subDelayMs} ms`),
      this._chip("+", false, () => this._setSubDelay(this.subDelayMs + SUB_DELAY_STEP)),
      this._chip("Reset", this.subDelayMs === 0, () => this._setSubDelay(0)),
    ]);
    delayRow.classList.add("pm-field-delay");

    // Round 39: collapsible like Keyboard shortcuts — the toggle is
    // the section header, the five rows live behind it.
    const toggle = el(
      "button",
      {
        class: "pm-more" + (this.subStyleOpen ? " on" : ""),
        type: "button",
        "aria-expanded": String(this.subStyleOpen),
        onclick: () => {
          this.subStyleOpen = !this.subStyleOpen;
          this._paintMenu();
        },
      },
      el("span", {}, "Subtitle style"),
      el("span", { class: "pm-more-ico", html: icon("chevronDown", 16) })
    );
    return this._group(
      "substyle",
      null,
      toggle,
      this.subStyleOpen
        ? el(
            "div",
            { class: "pm-substyle-body" },
            field("Size", SUB_SIZES, "size"),
            field("Colour", SUB_COLORS, "color"),
            field("Outline", SUB_EDGES, "edge"),
            field("Backdrop", SUB_BGS, "bg"),
            posRow,
            delayRow
          )
        : null
    );
  }

  /* ------------------------------ skip intro ------------------------------ */

  _updateSkip() {
    const v = this.video;
    const m = this.skipMarkers;
    let marker = null;
    let label = "";
    if (m.intro && v.currentTime >= m.intro[0] && v.currentTime < m.intro[1]) {
      marker = m.intro;
      label = "Skip Intro";
    } else if (m.outro && v.currentTime >= m.outro[0] && v.currentTime < m.outro[1]) {
      marker = m.outro;
      label = "Skip Outro";
    }
    // timeupdate fires four times a second; only a change of window is worth a
    // repaint, and only a change is allowed to restart the entrance animation.
    if (marker === this._skipShown) return;
    this._skipShown = marker;
    if (!marker) {
      this.skipBtn.hidden = true;
      return;
    }
    this.skipLabel.textContent = label;
    this.skipBtn.dataset.to = String(marker[1]);
    this.skipBtn.hidden = false;
  }

  /** Both skip windows drawn on the bar, so the offer is visible before the
      playhead arrives rather than only after it does. */
  _paintMarks() {
    const d = this.video.duration;
    const marks = [this.skipMarkers.intro, this.skipMarkers.outro].filter(Boolean);
    this.marksEl.replaceChildren(
      ...(isFinite(d) && d > 0
        ? marks.map(([from, to]) => {
            const left = Math.max(0, Math.min(1, from / d));
            const right = Math.max(0, Math.min(1, to / d));
            return el("span", {
              class: "p-mark",
              style: `left:${left * 100}%;width:${Math.max(0.4, (right - left) * 100)}%`,
            });
          })
        : [])
    );
  }

  _applySkip() {
    const to = Number(this.skipBtn.dataset.to);
    if (isFinite(to)) {
      this.video.currentTime = to;
      this._applySubDelay();
    }
    this.skipBtn.hidden = true;
  }

  /* ------------------------------ watch party ----------------------------- */

  _paintParty() {
    const party = this.ctx?.party;
    // Stop the previous sync's poll timer and video listeners before
    // replacing it (or when this episode has no party): each open()
    // used to stack another live PartySync on the same video. stop()
    // is local only — leaving the room stays close()'s job, so the
    // reference is kept when there is no new party to replace it.
    if (this.party) this.party.stop();
    if (!party) {
      this.partyBar.hidden = true;
      return;
    }
    this.partyBar.hidden = false;
    clearNode(this.partyBar);
    this.partyBar.append(
      el("span", { class: "pp-dot" }),
      el("span", { class: "pp-name" }, party.name || "Watch together"),
      el("span", { class: "pp-members" }, `${party.members || 1} watching`),
      el("button", { class: "pp-leave", onclick: () => { this._stopParty(); this.partyBar.hidden = true; this._toast("Left the room"); } }, "Leave")
    );

    this.party = new PartySync({
      roomId: party.roomId,
      isHost: party.isHost,
      onChange: (room) => {
        const m = this.partyBar.querySelector(".pp-members");
        if (m) m.textContent = `${room.members || 1} watching`;
      },
    });
    this.party.start(this.video);
  }

  _stopParty() {
    if (!this.party) return;
    this.party.leave();
    this.party = null;
  }

  /* ------------------------------ progress ------------------------------ */

  _save(force) {
    const v = this.video;
    if (!this.ctx || !v.duration) return;
    const now = Date.now();
    if (!force && now - this.lastSaved < 5000) return;
    this.lastSaved = now;
    const entry = {
      time: v.currentTime,
      duration: v.duration,
      animeId: this.ctx.animeId,
      animeTitle: this.ctx.animeTitle,
      poster: this.ctx.poster,
      slug: this.ctx.slug,
      epNumber: this.ctx.epNumber,
      epTitle: this.ctx.epTitle,
      track: this.ctx.track,
    };
    saveProgress(this.ctx.epId, entry);
    queueProgress({
      episodeId: this.ctx.epId,
      duration: Math.floor(entry.duration),
      position: Math.floor(entry.time),
      track: entry.track,
      clientTs: now,
    });
  }

  /* Spinner with a grace period (round 34, see SPINNER_GRACE_MS):
     _spinnerArm is the `waiting` path — paint only if still waiting
     after the grace; _spinnerShow is immediate (initial load);
     _spinnerHide cancels any armed paint and clears a shown one. */
  _spinnerArm() {
    if (this.spinner.classList.contains("on") || this._spinnerTimer) return;
    this._spinnerTimer = setTimeout(() => {
      this._spinnerTimer = null;
      this.spinner.classList.add("on");
      // A stall after playback started is buffering, not loading;
      // the stage card only returns before the first frame.
      if (!this._hasPlayed) this._loadStageShow("Buffering…");
    }, SPINNER_GRACE_MS);
  }

  _spinnerShow() {
    clearTimeout(this._spinnerTimer);
    this._spinnerTimer = null;
    this.spinner.classList.add("on");
  }

  _spinnerHide() {
    clearTimeout(this._spinnerTimer);
    this._spinnerTimer = null;
    this.spinner.classList.remove("on");
    this._loadStageHide();
  }

  _loadStageShow(stage) {
    if (!this.loadEl) return;
    if (stage) this.loadStage.textContent = stage;
    const c = this.ctx || {};
    this.loadTitle.textContent = c.animeTitle || "";
    const no = c.epNumber ?? "";
    const named = c.epTitle && c.epTitle !== `Episode ${no}` && c.epTitle !== String(no);
    this.loadEp.textContent = no === "" ? "" : `Episode ${no}${named ? " · " + c.epTitle : ""}`;
    const poster = c.poster ? assetUrl(c.poster) : "";
    this.loadPoster.style.backgroundImage = poster ? `url("${poster.replace(/"/g, "%22")}")` : "";
    // Round 52 sharp card: same poster, unblurred. Only touch the
    // <img> when the URL actually changes (show is called again at
    // "Buffering…"), so the art never re-fades mid-load. A poster
    // that already failed once stays on the fallback plate instead
    // of retrying on every show. No poster at all: no src, plate
    // with the title initial — never a broken glyph.
    const initial = (c.animeTitle || "").trim().match(/[\p{L}\p{N}]/u)?.[0];
    this.loadArtInitial.textContent = initial ? initial.toUpperCase() : "A";
    if (poster !== this._loadArtSrc) {
      this._loadArtSrc = poster || null;
      this.loadArt.classList.remove("has-art");
      if (poster && poster !== this._loadArtFailed) {
        this.loadArtImg.src = poster;
        // Cached art (the details page just showed it) paints at
        // once instead of fading over the plate.
        if (this.loadArtImg.complete && this.loadArtImg.naturalWidth) {
          this.loadArt.classList.add("has-art");
        }
      } else {
        this.loadArtImg.removeAttribute("src");
      }
    }
    // The one spinner joins the status row under the card (round
    // 52); _loadStageHide puts it back. In mini the whole stack is
    // CSS-hidden and only the blurred backdrop fills the card, so
    // the stage can stay up across enter/exit-mini and simply
    // reappear full-size — no mini guard needed here any more.
    if (this.spinner.parentElement !== this.loadStatus) {
      this.loadStatus.prepend(this.spinner);
    }
    this.loadEl.hidden = false;
    this.root.classList.add("loading-stage");
  }

  _loadStageHide() {
    if (!this.loadEl) return;
    this.loadEl.hidden = true;
    this.root.classList.remove("loading-stage");
    // Spinner back to its home slot (centred, for post-playback
    // stalls) in the same synchronous step — no painted frame ever
    // shows it in the wrong place or duplicated.
    if (this.spinner.parentElement === this.loadStatus) {
      if (this._spinnerHome) this._spinnerHome.before(this.spinner);
      else this.shell.append(this.spinner);
    }
  }

  _error(msg, diag = {}) {
    if (this.root.hidden) return; // closed already — nothing to report on
    // Diagnostics: the failure the user just saw, with its code, on
    // the attempt and in the app error buffer (Export logs).
    failPlayback(this._diagAttempt, diag.code, msg, diag.fields || {});
    this._spinnerHide();
    this.shell.classList.remove("switching");
    this._toast(msg, 6000);
  }

  _toast(msg, ms = 3200) {
    if (!msg.startsWith("Aspect ")) this.toastEl.classList.remove("aspect");
    this.toastEl.textContent = msg;
    this.toastEl.classList.add("on");
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => this.toastEl.classList.remove("on"), ms);
  }
}

function clearNode(node) {
  node.replaceChildren();
}

function normalizeSkip(skip) {
  const out = { intro: null, outro: null };
  if (!skip) return out;
  for (const key of ["intro", "outro"]) {
    const v = skip[key];
    if (!v) continue;
    if (Array.isArray(v) && v.length >= 2) out[key] = [Number(v[0]), Number(v[1])];
    else if (typeof v === "object" && v.start != null && v.end != null) out[key] = [Number(v.start), Number(v.end)];
  }
  return out;
}
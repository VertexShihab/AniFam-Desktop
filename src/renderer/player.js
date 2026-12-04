import { play as apiPlay } from "./api.js";
import { el } from "./dom.js";
import { openDownloadOptions } from "./downloads.js";
import { icon } from "./icons.js";
import { flushProgress, queueProgress } from "./library.js";
import { getProgress, saveProgress } from "./store.js";
import { PartySync } from "./watchparty.js";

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

/* Auto keeps the picture at whatever shape the stream is. The rest pin it to a
   fixed frame — the same override VLC's aspect menu applies, which reshapes the
   picture rather than cropping it, so a 4:3 broadcast can be watched the way it
   was framed. The third value is the width-to-height number the CSS needs. */
const ASPECTS = [
  ["auto", "Auto", null],
  ["16:9", "16:9", 16 / 9],
  ["16:10", "16:10", 16 / 10],
  ["4:3", "4:3", 4 / 3],
  ["21:9", "21:9", 21 / 9],
  ["1:1", "1:1", 1],
];

/* Picture-in-picture glyph: the same 24px grid / 1.75 stroke / round caps
   as icons.js (which this round may not edit — the set has no pip entry).
   Same paths as AniStation's pip icon. */
const PIP_SVG = (size) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<rect x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="12" width="8" height="5" rx="1" fill="currentColor" stroke="none"/></svg>`;

/* The same keys `_key` answers to, listed in the sheet so they can be found
   without hunting for them. */
const KEYS_GUIDE = () =>
  el(
    "div",
    { class: "pm-keys" },
    [
      ["Space / K", "Play · pause"],
      ["← →", "Back · forward 10s"],
      ["↑ ↓", "Volume"],
      ["M", "Mute"],
      ["A", "Aspect ratio"],
      ["+ −", "Speed up · down"],
      ["C", "Subtitles"],
      ["N / P", "Next · previous episode"],
      ["F", "Fullscreen"],
      ["I", "Picture-in-picture"],
      ["Esc", "Close menu · player"],
    ].flatMap(([k, t]) => [el("kbd", {}, k), el("span", {}, t)])
  );

// Cues default to the very bottom of the frame, where the control bar sits.
const CUE_LINE = "line:84%";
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
// the first time an episode is opened instead of on every app start.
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
    this.aspect = prefs().aspect || "auto";
    this.party = null;
    this.menuOpen = false;
    this.miniMode = false;
    this.pipOn = false;
    this.menuFocus = "speed";
    this.keysOpen = false;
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
    this._cueStyle = document.createElement("style");
    document.head.append(this._cueStyle);

    this._wire();
    this._paintSubs();
    this._paintSubStyle();
    this._paintAspect();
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
    $("p-subs").innerHTML = icon("subtitles", 18);
    $("p-full").innerHTML = icon("fullscreen", 18);
    // PiP + mini buttons (round 15): created here because index.html is not
    // this round's file — they join the controls row before Fullscreen.
    this.pipBtn = el("button", { id: "p-pip", class: "pbtn", type: "button", title: "Picture-in-picture (I)", "aria-label": "Picture-in-picture", html: PIP_SVG(18) });
    this.miniBtn = el("button", { id: "p-mini", class: "pbtn", type: "button", title: "Mini player", "aria-label": "Mini player", html: icon("winMin", 18) });
    $("p-full").before(this.pipBtn, this.miniBtn);
    // Mini bar: the only chrome the floating card keeps. Built here for the
    // same reason — index.html is not this round's file.
    this.miniPlayBtn = el("button", { id: "p-mini-play", class: "pbtn", type: "button", title: "Play/Pause (Space)", "aria-label": "Play or pause", html: icon("play", 17), onclick: () => this._toggle() });
    this.miniTitleEl = el("span", { id: "p-mini-title", class: "p-mini-title" });
    this.miniBar = el(
      "div",
      { id: "p-mini-bar", class: "p-mini-bar" },
      this.miniPlayBtn,
      this.miniTitleEl,
      el("button", { id: "p-mini-restore", class: "pbtn", type: "button", title: "Back to player", "aria-label": "Back to full player", html: icon("fullscreen", 18), onclick: () => this.exitMini() }),
      el("button", { id: "p-mini-close", class: "pbtn", type: "button", title: "Close player (Esc)", "aria-label": "Close player", html: icon("close", 16), onclick: () => this.close() })
    );
    this.miniBar.hidden = true;
    this.shell.append(this.miniBar);
    $("p-cast").innerHTML = icon("cast", 18);
    // Round 16 item 2: the settings gear, Cast and the CC toggle move out
    // of the crowded bottom bar into a top-right cluster in row 2, over the
    // video where the source watermark sits. The nodes move, so their
    // listeners (wired below) move with them; index.html is untouched.
    this.topActions = el("div", { id: "p-top-actions", class: "player-top-actions" });
    this.topActions.append($("p-subs"), $("p-cast"), $("p-settings"));
    $("p-party").after(this.topActions);
    this.skipBtn.replaceChildren(el("span", { html: icon("next", 16) }), this.skipLabel);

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
    this.pipBtn.onclick = () => this._togglePip();
    this.miniBtn.onclick = () => this.enterMini();

    // A paused frame keeps its chrome: the controls are the only way back to
    // playback with a mouse, and a hidden cursor over a still picture is a dead
    // end. Playing again hands the picture back to the idle timer.
    v.addEventListener("play", () => {
      this._paintPlay();
      this._wake();
    });
    v.addEventListener("pause", () => {
      this._paintPlay();
      this._wake(true);
    });
    v.addEventListener("waiting", () => this.spinner.classList.add("on"));
    v.addEventListener("playing", () => {
      this.spinner.classList.remove("on");
      this.shell.classList.remove("switching");
    });
    v.addEventListener("canplay", () => this.spinner.classList.remove("on"));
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
      this.hooks.onEnded?.();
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
      if (this.menuOpen) this.closeMenu();
      const clean = this.root.classList.toggle("clean");
      if (!clean) this._wake(true);
    });

    this.trackEl.addEventListener("mousemove", (e) => {
      if (!this.scrubbing) this._paintTip(e);
    });
    this.trackEl.addEventListener("mouseleave", () => {
      if (!this.scrubbing) this.tip.classList.remove("on");
    });
    this.seek.addEventListener("pointerdown", () => this._beginScrub());
    this.seek.addEventListener("input", () => this._scrubTo(this._seekValue()));
    this.seek.addEventListener("change", () => this._endScrub());
    this.seek.addEventListener("pointerup", () => this._endScrub());
    this.seek.addEventListener("pointercancel", () => this._endScrub());
    v.addEventListener("seeked", () => {
      if (this.pendingSeek != null) this._releaseSeek();
    });

    // Idle cursor / control hiding. The pointer resting on the chrome itself
    // keeps it up — hiding the bar out from under the button being aimed at is
    // the one case where going quiet is worse than clutter.
    this._overChrome = false;
    this._wake = (hold) => {
      this.root.classList.remove("idle");
      clearTimeout(this._idle);
      if (this.miniMode) return; // the floating card keeps its own bar
      if (hold || this._overChrome) return;
      this._idle = setTimeout(() => {
        if (!v.paused && !this.menuOpen && !this._overChrome) this.root.classList.add("idle");
      }, IDLE_MS);
    };
    this._hideChrome = () => {
      clearTimeout(this._idle);
      this.root.classList.add("idle");
    };
    this.root.addEventListener("mousemove", (e) => {
      this._overChrome = !!e.target.closest?.(".player-top, .player-sub, .player-bottom, #p-menu, #p-skip");
      this._wake();
    });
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
    document.addEventListener("fullscreenchange", () => {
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
      if (this.root.hidden) return;
      clearTimeout(this._maxTimer);
      this._maxTimer = setTimeout(() => this._syncMaximized(), 150);
    });

    this.menu.addEventListener("click", (e) => {
      if (e.target === this.menu) this.closeMenu();
    });
  }

  _key(e) {
    if (this.root.hidden) return;
    // A dialog sits above the player; space and arrows belong to it, not the stream.
    if (!document.getElementById("modal-root").hidden) return;
    // Escape is answered BEFORE the input guard below: the seek slider is an
    // <input>, so a focused slider used to swallow Escape entirely and the
    // player would not close (user report, 2026-11-28).
    if (e.code === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (this.menuOpen) this.closeMenu();
      // Mini is an intermediate state: the first Escape restores the full
      // player, the next one closes it.
      else if (this.miniMode) this.exitMini();
      // In fullscreen Chromium eats the first Escape to exit fullscreen
      // and the page never sees it, so this branch only runs windowed —
      // and _onFullscreenChange() tells the user the next Escape closes.
      else if (!document.fullscreenElement) this.close();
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

  _paintPlay() {
    // While casting, the TV's state drives the icon — the local video is
    // paused for the whole cast, so reading it would always show "play".
    const paused = this.castActive ? !!this.castPaused : this.video.paused;
    // Round 10: the centre big-play circle is gone — the paused frame is
    // just the picture, and the bottom play button is the control.
    this.playBtn.innerHTML = icon(paused ? "play" : "pause", 17);
    if (this.miniPlayBtn) this.miniPlayBtn.innerHTML = icon(paused ? "play" : "pause", 17);
    this._paintMute();
  }

  _paintTime() {
    const v = this.video;
    // A seek that is still in flight owns the bar: repainting from the stream's
    // own clock is what made the thumb snap back and then jump.
    if (this.pendingSeek != null) {
      if (Math.abs(v.currentTime - this.pendingSeek) >= 1.5) return;
      clearTimeout(this._seekGuard);
      this.pendingSeek = null;
    }
    if (this.scrubbing) return;
    const ratio = v.duration ? v.currentTime / v.duration : 0;
    this.cur.textContent = fmt(v.currentTime);
    this.seek.value = Math.round(ratio * 1000);
    this.fill.style.width = ratio * 100 + "%";
    this.thumb.style.left = ratio * 100 + "%";
    this._updateSkip();
    this._save(false);
  }

  _paintBuffer() {
    const v = this.video;
    if (!v.duration || !v.buffered.length) return;
    const end = v.buffered.end(v.buffered.length - 1) / v.duration;
    this.buffer.style.width = Math.min(100, end * 100) + "%";
  }

  _paintTip(e) {
    const r = this.trackEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const d = this.video.duration || 0;
    this.tip.textContent = fmt(ratio * d);
    this.tip.style.left = ratio * 100 + "%";
    this.tip.classList.add("on");
  }

  _seekValue() {
    return (Number(this.seek.value) / 1000) * (this.video.duration || 0);
  }

  _beginScrub() {
    this.scrubbing = true;
    this.pendingSeek = null;
    clearTimeout(this._seekGuard);
    this.trackEl.classList.add("drag");
  }

  /** Paints the bar at the pointer, with no help from the video. */
  _scrubTo(t) {
    if (!this.video.duration) return;
    const ratio = Math.max(0, Math.min(1, t / this.video.duration));
    this.fill.style.width = ratio * 100 + "%";
    this.thumb.style.left = ratio * 100 + "%";
    this.cur.textContent = fmt(t);
    this.tip.textContent = fmt(t);
    this.tip.style.left = ratio * 100 + "%";
    this.tip.classList.add("on");
  }

  _endScrub() {
    if (!this.scrubbing) return;
    this.scrubbing = false;
    this.trackEl.classList.remove("drag");
    this.tip.classList.remove("on");
    if (!this.video.duration) return;
    const t = this._seekValue();
    this.pendingSeek = t;
    this._scrubTo(t);
    this.video.currentTime = Math.max(0, Math.min(this.video.duration, t));
    // If the stream never reports the new position, stop holding the bar.
    clearTimeout(this._seekGuard);
    this._seekGuard = setTimeout(() => this._releaseSeek(), 5000);
  }

  _releaseSeek() {
    clearTimeout(this._seekGuard);
    this.pendingSeek = null;
    this._paintTime();
  }

  nudge(delta) {
    this.video.currentTime = Math.max(0, Math.min(this.video.duration || 0, this.video.currentTime + delta));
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
    this.muteBtn.innerHTML = icon(v.muted || v.volume === 0 ? "volumeOff" : "volume", 18);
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

  /* Auto leaves the element filling the frame, which is what `object-fit`
     already does with the source ratio. An override gives the element the
     chosen shape instead, so the picture is stretched into it and the leftover
     frame shows as black bars — VLC's aspect menu, in CSS. */
  _paintAspect() {
    const a = ASPECTS.find((x) => x[0] === this.aspect) || ASPECTS[0];
    if (a[2]) {
      this.root.dataset.aspect = a[0];
      this.video.style.setProperty("--ar", a[2]);
    } else {
      delete this.root.dataset.aspect;
      this.video.style.removeProperty("--ar");
    }
  }

  _setAspect(key) {
    this.aspect = key;
    savePrefs({ aspect: key });
    this._paintAspect();
    if (this.menuOpen) this._paintMenu();
    this._toast(`Aspect ${ASPECTS.find((a) => a[0] === key)[1]}`);
  }

  _cycleAspect(dir) {
    const at = ASPECTS.findIndex((a) => a[0] === this.aspect);
    this._setAspect(ASPECTS[(at + dir + ASPECTS.length) % ASPECTS.length][0]);
  }

  _paintFullscreen() {
    $("p-full").innerHTML = icon(document.fullscreenElement ? "exitFullscreen" : "fullscreen", 18);
  }

  _paintPip(on) {
    this.pipOn = on;
    this.pipBtn?.classList.toggle("on", on);
    this.pipBtn?.setAttribute("aria-pressed", String(on));
    if (this.pipBtn) this.pipBtn.title = on ? "Exit picture-in-picture (I)" : "Picture-in-picture (I)";
  }

  /* Picture-in-picture (round 15, AniStation's behaviour): the OS window
     floats over any app while the episode keeps playing here. WebKitGTK may
     not offer it — then the button says so instead of failing silently. */
  async _togglePip() {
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
     and the shell becomes the card; the page beneath takes clicks again. */
  enterMini() {
    if (this.root.hidden || this.miniMode) return;
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    if (document.fullscreenElement) {
      this._leavingFullscreen = true;
      document.exitFullscreen?.()?.catch(() => {});
    }
    this.closeMenu();
    this.miniMode = true;
    this.root.classList.remove("idle", "clean");
    clearTimeout(this._idle);
    this._paintMiniTitle();
    this.miniBar.hidden = false;
    this.root.classList.add("mini");
  }

  exitMini() {
    if (!this.miniMode) return;
    this.miniMode = false;
    this.root.classList.remove("mini");
    this.miniBar.hidden = true;
    this._wake();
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
    this._gen++;
    const gen = this._gen;
    this.ctx = { ...ctx };
    this.adjacent = { next: null, prev: null };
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
    this.spinner.classList.add("on");
    this.video.playbackRate = this.speed;
    this._paintPlay();
    this._paintParty();
    this._renderTrackMenu();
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
    if (this.miniMode) {
      this.miniMode = false;
      this.root.classList.remove("mini");
      this.miniBar.hidden = true;
    }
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
    this._stopParty();
    // Leaving the player hands playback back: stop the cast rather than
    // leaving the TV playing an episode the user has walked away from.
    if (this.castActive) this._stopCasting();
    // Stop the picture AND the sound right away: removing the source alone
    // leaves the last frame's audio to finish on its own in some builds.
    this.video.pause();
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    this.video.removeAttribute("src");
    this.video.load();
    this._clearSubtitleTracks();
    this.closeMenu();
    this.root.hidden = true;
    clearTimeout(this._idle);
    this.root.classList.remove("idle");
    this.shell.classList.remove("switching");
    this.skipBtn.hidden = true;
    this._skipShown = null;
    this.marksEl.replaceChildren();
    this.hooks.onClose?.();
  }

  /* ------------------------------ playback ------------------------------ */

  async _loadPlayback(gen) {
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
        } catch {
          /* fall through to the report below */
        }
      }
      if (!resp) {
        this._error("Could not load this episode. " + e.message);
        return;
      }
    }
    if (gen !== this._gen) return; // closed while the play response was in flight
    this.adjacent = { next: resp.next_episode || null, prev: resp.prev_episode || null };
    this.sources = (resp.sources || []).filter((s) => s.kind === "hls" && s.url);
    if (!this.sources.length) {
      this._error("No playable stream was returned for this episode.");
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

  async _loadSource(source, gen) {
    if (this.hls) { this.hls.destroy(); this.hls = null; }

    // The CDN rejects requests without the Referer the API told us to send.
    const host = new URL(source.url).host;
    window.desktop?.setMediaHeaders(host, source.media_headers || {});
    // Route the playlist through the Rust proxy so the CDN sees the stored
    // per-host headers; segments/keys are rewritten inside the playlist, so
    // they flow through the proxy automatically. Loopback (offline) URLs pass
    // through urlFor unchanged.
    const playUrl = (await window.__anifamProxy?.urlFor(source.url)) || source.url;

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
        backBufferLength: 90,
      });
      this.hls = hls;
      hls.loadSource(playUrl);
      hls.attachMedia(v);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (gen !== this._gen) return; // closed before the manifest arrived
        this.levels = hls.levels;
        this._renderQualityMenu();
        this.spinner.classList.remove("on");
        v.play().catch(() => this._autoplayBlocked());
        this._prefetchNext();
      });
      hls.on(window.Hls.Events.ERROR, (_e, data) => {
        if (!data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
        else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
        else this._error(`Stream error: ${data.details}`);
      });
    } else if (v.canPlayType("application/vnd.apple.mpegurl")) {
      v.src = playUrl;
      v.play().catch(() => this._autoplayBlocked());
    } else {
      this._error("HLS playback is not supported in this build.");
      return;
    }

    this._loadSubtitles(source.subtitles || []);
  }

  _autoplayBlocked() {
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
    const seekTo = () => { this.video.currentTime = t; this.video.removeEventListener("loadedmetadata", seekTo); };
    this.video.addEventListener("loadedmetadata", seekTo);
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
      if (t.url) URL.revokeObjectURL(t.url);
      t.el.remove();
    }
    this.subTracks = [];
    this.subIndex = -1;
  }

  async _loadSubtitles(subs) {
    this._clearSubtitleTracks();
    for (const s of subs) {
      try {
        const res = await fetch((await window.__anifamProxy?.urlFor(s.url)) || s.url);
        if (!res.ok) throw new Error(String(res.status));
        const text = liftCues(await res.text());
        const url = URL.createObjectURL(new Blob([text], { type: "text/vtt" }));
        const el = document.createElement("track");
        el.kind = "subtitles";
        el.label = s.label || s.lang;
        el.srclang = s.lang || "en";
        el.src = url;
        el.addEventListener("load", () => this._applySubModes());
        this.video.appendChild(el);
        this.subTracks.push({ el, url, def: !!s.default });
      } catch {
        /* skip unusable subtitle track */
      }
    }
    // Pick up where the last episode left off, then fall back to the track the
    // API marks as default (usually off — subtitles are opt-in).
    const lang = prefs().subLang;
    const remembered = lang ? this.subTracks.findIndex((t) => (t.el.label || "") === lang) : -1;
    const def = this.subTracks.findIndex((t) => t.def);
    this.subIndex = remembered >= 0 ? remembered : def;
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
    const tracks = this.video.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      tracks[i].mode = i === this.subIndex ? "showing" : "disabled";
    }
    this._paintSubs();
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
      this.castPaused = false;
      this.video.pause();
      this._paintCast();
      this._paintPlay();
      this._toast(`Casting to ${device.name}`, 3000);
    } catch (e) {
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

  _paintMenu() {
    const pick = () => this._paintMenu();

    const speedChips = SPEEDS.map((s) =>
      this._chip(`${s}`, this.speed === s, () => this._setSpeed(s))
    );

    const aspectChips = ASPECTS.map(([key, text]) =>
      this._chip(text, this.aspect === key, () => this._setAspect(key))
    );

    const trackChips = this._tracks.map((t) =>
      this._chip(t === "dub" ? "Dub" : "Sub", this.ctx?.track === t, () => this._reloadTrack(t))
    );

    const qualityChips = [
      this._chip("Auto", this._qualityPick == null, () => {
        if (this.hls) this.hls.currentLevel = -1;
        this._qualityPick = null;
        pick();
      }),
    ];
    (this.levels || []).forEach((l, i) =>
      qualityChips.push(
        this._chip(l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)}k`, this._qualityPick === i, () => {
          if (this.hls) this.hls.currentLevel = i;
          this._qualityPick = i;
          pick();
        })
      )
    );

    const serverChips = this.sources.map((s, i) =>
      this._chip(s.server || `Server ${i + 1}`, this.serverIndex === i, () => {
        this.serverIndex = i;
        this._loadSource(this.sources[i]);
        pick();
      })
    );

    const subsOn = this.subIndex >= 0;
    const hasSubs = this.subTracks.length > 0;
    const subToggle = [
      this._chip("Off", !subsOn, () => this._selectSubtitle(-1)),
      this._chip("On", subsOn, () => this._selectSubtitle(this.subOnIndex), !hasSubs),
    ];

    // Every language the API offers, in a capped scroll box: twenty rows of
    // chips pushed the rest of the sheet off the screen.
    const subList = el(
      "div",
      { class: "pm-list" },
      hasSubs
        ? this.subTracks.map((t, i) =>
            el(
              "button",
              { class: "pm-row" + (this.subIndex === i ? " on" : ""), onclick: () => this._selectSubtitle(i) },
              el("span", { class: "pm-row-name" }, t.el.label || `Track ${i + 1}`),
              el("span", { class: "pm-row-check", html: icon("check", 14) })
            )
          )
        : el("div", { class: "pm-empty" }, this.ctx?.epId ? "Loading subtitle tracks…" : "This episode has no subtitles.")
    );

    // `append()` would stringify the nulls away as "null", so the groups are
    // assembled as a list and filtered before they reach the DOM.
    const groups = [
      // One row per setting. Headers over single-line rows said the same thing
      // twice and pushed the sheet past the window.
      this._group(
        "play",
        null,
        this._field("Speed", speedChips, "speed"),
        this._field("Aspect", aspectChips),
        this._tracks.length > 1 ? this._field("Audio", trackChips) : null,
        this.levels?.length ? this._field("Quality", qualityChips) : null,
        this.sources.length > 1 ? this._field("Server", serverChips) : null,
        this.subTracks.length || this.ctx?.epId ? this._field("Subtitles", subToggle, "subs") : null,
        subsOn && hasSubs ? subList : null
      ),
      hasSubs ? this._subStyleGroup() : null,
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

    return this._group(
      "substyle",
      "Subtitle style",
      field("Size", SUB_SIZES, "size"),
      field("Colour", SUB_COLORS, "color"),
      field("Outline", SUB_EDGES, "edge"),
      field("Backdrop", SUB_BGS, "bg")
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
    if (isFinite(to)) this.video.currentTime = to;
    this.skipBtn.hidden = true;
  }

  /* ------------------------------ watch party ----------------------------- */

  _paintParty() {
    const party = this.ctx?.party;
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

  _error(msg) {
    if (this.root.hidden) return; // closed already — nothing to report on
    this.spinner.classList.remove("on");
    this.shell.classList.remove("switching");
    this._toast(msg, 6000);
  }

  _toast(msg, ms = 3200) {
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
// Round 22 item 13 — media keys.
//
// Two routes to the same controls:
//   1. navigator.mediaSession (the OS media overlay / SMTC on Windows
//      WebView2, MPRIS where the engine offers it): metadata, playback
//      state and action handlers, registered while the player is open and
//      cleared on close so the keys go back to whatever else is playing.
//   2. A keydown fallback for the Media* codes, for engines without
//      mediaSession (WebKitGTK on the dev VM among them). It only acts
//      while the player is open and the window has focus — a keydown
//      cannot arrive otherwise.
//
// The player owns the picture; this module only translates. Episode
// stepping stays with the shell's hooks (the same stepEpisode the Next
// button and the N key use), so a media key can never step differently
// from every other way of stepping.

import { assetUrl } from "./api.js";

const ACTIONS = [
  "play",
  "pause",
  "stop",
  "nexttrack",
  "previoustrack",
  "seekbackward",
  "seekforward",
  "seekto",
];

export function initMediaKeys(player, hooks = {}) {
  const session =
    typeof navigator !== "undefined" && "mediaSession" in navigator
      ? navigator.mediaSession
      : null;
  const supported = !!session && typeof session.setActionHandler === "function";
  let registered = false;
  let lastPositionAt = 0;
  let lastPositionKey = null;

  const isOpen = () => !!player?.root && !player.root.hidden;

  function register() {
    if (!supported || registered) return;
    const handlers = {
      play: () => player.play(),
      pause: () => player.pause(),
      stop: () => player.stopPlayback(),
      nexttrack: () => hooks.onNext?.(),
      previoustrack: () => hooks.onPrev?.(),
      seekbackward: (d) => player.nudge(-(d?.seekOffset || 10)),
      seekforward: (d) => player.nudge(d?.seekOffset || 10),
      seekto: (d) => {
        if (typeof d?.seekTime === "number") player.seekTo(d.seekTime);
      },
    };
    for (const action of ACTIONS) {
      try {
        session.setActionHandler(action, handlers[action]);
      } catch {
        /* an engine that knows mediaSession but not this action */
      }
    }
    registered = true;
  }

  function unregister() {
    if (!supported) return;
    for (const action of ACTIONS) {
      try {
        session.setActionHandler(action, null);
      } catch {
        /* already gone */
      }
    }
    registered = false;
  }

  /** Episode change (and first open): name what is playing now. */
  function update(ctx) {
    if (!supported) return;
    register();
    lastPositionKey = null; // new episode: the OS position starts over
    const no = ctx?.epNumber ?? "";
    const poster = ctx?.poster ? assetUrl(ctx.poster) : "";
    try {
      session.metadata = new MediaMetadata({
        title: ctx?.animeTitle || "AniFam",
        artist: no === "" ? "" : `Episode ${no}`,
        album: "AniFam",
        // Artwork must be fetchable by the OS shell; only https posters
        // qualify (a relative path or loopback URL would just fail there).
        artwork: poster.startsWith("https://") ? [{ src: poster }] : [],
      });
    } catch {
      /* metadata is decoration; never break playback for it */
    }
    syncState();
  }

  function syncState() {
    if (!supported) return;
    try {
      session.playbackState = !isOpen()
        ? "none"
        : player.video.paused
          ? "paused"
          : "playing";
    } catch {
      /* read-only in some engines */
    }
    syncPosition(true);
  }

  function syncPosition(force = false) {
    if (!supported || typeof session.setPositionState !== "function") return;
    const v = player.video;
    if (!isOpen() || !isFinite(v.duration) || v.duration <= 0) return;
    const now = Date.now();
    if (!force && now - lastPositionAt < 1000) return;
    lastPositionAt = now;
    const state = {
      duration: v.duration,
      position: Math.max(0, Math.min(v.duration, v.currentTime || 0)),
      playbackRate: v.playbackRate || 1,
    };
    // The OS already holds this exact state (paused seek, rate echo):
    // sending it again is a needless IPC to the shell.
    const key = `${state.duration}|${state.position}|${state.playbackRate}`;
    if (key === lastPositionKey) return;
    lastPositionKey = key;
    try {
      session.setPositionState(state);
    } catch {
      /* position is decoration too */
    }
  }

  /** Player closed: hand the keys back to the rest of the system. */
  function clear() {
    if (!supported) return;
    unregister();
    lastPositionKey = null;
    try {
      session.metadata = null;
      session.playbackState = "none";
    } catch {
      /* nothing left to clear */
    }
  }

  // Play/pause state follows the element itself, so every route into
  // playback (button, Space, click, autoplay, media key) stays in sync
  // without the player having to remember to tell us.
  player.video.addEventListener("play", syncState);
  player.video.addEventListener("pause", syncState);
  player.video.addEventListener("ended", syncState);
  player.video.addEventListener("seeked", () => syncPosition(true));
  player.video.addEventListener("ratechange", () => syncPosition(true));
  player.video.addEventListener("timeupdate", () => syncPosition(false));

  // Fallback: raw Media* key codes. Capture phase like the player's own
  // keys, but the codes are distinct from every player shortcut, so the
  // two handlers never fight over a press.
  document.addEventListener(
    "keydown",
    (e) => {
      if (!isOpen()) return;
      if (!document.getElementById("modal-root")?.hidden) return;
      switch (e.code) {
        case "MediaPlayPause":
          e.preventDefault();
          player.togglePlayback();
          break;
        case "MediaPlay":
          e.preventDefault();
          player.play();
          break;
        case "MediaPause":
          e.preventDefault();
          player.pause();
          break;
        case "MediaStop":
          e.preventDefault();
          player.stopPlayback();
          break;
        case "MediaTrackNext":
          e.preventDefault();
          hooks.onNext?.();
          break;
        case "MediaTrackPrevious":
          e.preventDefault();
          hooks.onPrev?.();
          break;
        case "MediaFastForward":
          e.preventDefault();
          player.nudge(10);
          break;
        case "MediaRewind":
          e.preventDefault();
          player.nudge(-10);
          break;
      }
    },
    true
  );

  const controller = { supported, update, clear, syncState };
  // A handle for verification harnesses (and the console): whether this
  // engine offered mediaSession at all is the first thing to check when
  // the keys do nothing on a given platform.
  window.__anifamMediaKeys = controller;
  return controller;
}

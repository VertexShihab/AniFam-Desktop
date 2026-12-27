/* Feature 8: the always-on-top PiP window's player (pip.html).
 *
 * Why a second window instead of native video PiP: requestPictureInPicture
 * floats the bare <video> — AniFam's CC / Cast / player-settings cluster
 * cannot sit at its top and there is no Up next list. This window is a
 * real Tauri window (Rust pip_open: frameless, always_on_top, skip
 * taskbar), so it carries the full top bar, the Up next / Cast panel
 * under the video and the floating settings sheet, and stays over
 * other apps. The window is hidden and reused on return, never
 * destroyed, so per-session state resets on every handoff.
 *
 * A live HLS stream cannot move between webviews, so this is a lean
 * second player, not player.js moved: it reuses the same play sources
 * (api.js), the same Rust media proxy + per-host headers, the same
 * vendor hls.js, the same prefs key and the same progress store — but
 * none of the main player's storyboard seek preview, ambient glow,
 * watch-party or skip-marker machinery. Playback hands off by state
 * (episode, time, track, server, pinned quality, subtitle): entering
 * PiP restarts the stream at that time here while the main player
 * suspends; expand/close returns the live state for the main player
 * to resume from (see player.js _enterPipWindow / _onPipReturn).
 */

import { assetUrl, getEpisodes, play as apiPlay } from "./api.js";
import { el } from "./dom.js";
import { icon } from "./icons.js";
import { flushProgress, queueProgress } from "./library.js";
import { saveProgress } from "./store.js";

const $ = (id) => document.getElementById(id);
const fmt = (s) => {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(sec).padStart(2, "0");
};
const PREFS_KEY = "anifam.player.prefs";
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const NEXT_COUNTDOWN_S = 5;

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
    /* quota: playback matters more */
  }
}

/* Same CC glyph pair as the main player (player.js CC_SVG, Himitsu's):
   on = filled white rect, dark glyph; off = outline, white glyph. */
const CC_SVG = (on) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">` +
  `<rect x="2.5" y="5" width="19" height="14" rx="3" ` +
  `fill="${on ? "#fff" : "none"}" stroke="#fff" stroke-width="1.9"/>` +
  `<path d="M10.2 10.2a2.3 2.3 0 1 0 0 3.6M17.2 10.2a2.3 2.3 0 1 0 0 3.6" ` +
  `fill="none" stroke="${on ? "#111" : "#fff"}" ` +
  `stroke-width="1.7" stroke-linecap="round"/></svg>`;

/* Up next glyph: list with a play head — same 24px grid / 1.75 stroke
   as icons.js (the set has no queue entry). */
const UPNEXT_SVG = (size) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<path d="M11 6h10M11 12h10M11 18h10"/><path d="M4 4.5v5l4.5-2.5z" fill="currentColor" stroke="none"/>` +
  `<path d="M4 13.5v5l4.5-2.5z" fill="currentColor" stroke="none"/></svg>`;

const TIMING = /^\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s+-->/;
/** Lift plain dialogue above the transport bar (player.js liftCues). */
function liftCues(vtt) {
  return vtt
    .split("\n")
    .map((line) =>
      TIMING.test(line) && !/\b(?:line|position|region)\s*:/.test(line)
        ? `${line.trimEnd()} line:78%`
        : line
    )
    .join("\n");
}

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

const video = $("pip-video");
const stage = $("pip-stage");

const S = {
  ctx: null,
  adjacent: { next: null, prev: null },
  episodes: null, // null = not fetched yet
  episodesError: null,
  offlineQueue: null, // Map epId -> {entry, port} once loaded
  sources: [],
  serverIndex: 0,
  levels: null,
  qualityHeight: null, // pinned rendition height, null = Auto
  startHeight: null, // height main was playing at handoff (Auto included): first level here, no ramp-up
  ready: false, // first frame here (canplay/playing): main suspends only then
  subTracks: [], // {el, url, label, lang, def}
  subIndex: -1,
  subOnLabel: null,
  speed: prefs().speed || 1,
  castActive: null,
  castPaused: false,
  castDevices: [],
  castScanning: false,
  panel: null, // null | "upnext" | "cast" (under-video, window grows)
  settingsOpen: false, // floating sheet inside the stage, never grows
  openSelect: null, // null | "speed" | "quality" dropdown in the sheet
  gen: 0,
  hls: null,
  resumeTime: 0,
  wantPlaying: true,
  scrubbing: false,
  countdown: null,
  wantSubsOff: false,
  episodesFor: null,
  lastSaved: 0,
  returning: false,
};

/* ------------------------------- toast ------------------------------- */

let toastTimer = null;
function toast(msg, ms = 2600) {
  const t = $("pip-toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.hidden = true;
  }, ms);
}

/* --------------------------- state reporting -------------------------- */

function currentState() {
  return {
    ctx: S.ctx,
    adjacent: S.adjacent,
    time: video.currentTime || 0,
    duration: video.duration || 0,
    playing: S.castActive ? !S.castPaused : !video.paused && !video.ended,
    volume: video.volume,
    muted: video.muted,
    speed: S.speed,
    serverIndex: S.serverIndex,
    qualityHeight: S.qualityHeight,
    // Height actually playing (Auto included) so the main player can
    // start at the same rendition on return instead of ramping up.
    startHeight:
      (S.hls && S.levels?.length
        ? S.levels[S.hls.currentLevel]?.height
        : null) ||
      video.videoHeight ||
      null,
    subLabel: S.subIndex >= 0 ? S.subTracks[S.subIndex]?.label || null : null,
    subOnLabel: S.subOnLabel,
    castActive: S.castActive,
    // Honest ready: main suspends on the first ready/playing report,
    // not on the load-start heartbeat (its picture stays up until
    // this window has a frame).
    ready: S.ready,
  };
}

function report() {
  if (!S.ctx || S.returning) return;
  window.desktop?.pipReport?.(currentState()).catch(() => {});
}

/** First frame in this window: report at once so the main player
 *  suspends now, not on the next heartbeat. */
function markReady() {
  hideLoading();
  if (S.ready) return;
  S.ready = true;
  report();
}

function saveProgressNow(force) {
  if (!S.ctx || !video.duration) return;
  const now = Date.now();
  if (!force && now - S.lastSaved < 5000) return;
  S.lastSaved = now;
  saveProgress(S.ctx.epId, {
    time: video.currentTime,
    duration: video.duration,
    animeId: S.ctx.animeId,
    animeTitle: S.ctx.animeTitle,
    poster: S.ctx.poster,
    slug: S.ctx.slug,
    epNumber: S.ctx.epNumber,
    epTitle: S.ctx.epTitle,
    track: S.ctx.track,
  });
  queueProgress({
    episodeId: S.ctx.epId,
    duration: Math.floor(video.duration),
    position: Math.floor(video.currentTime),
    track: S.ctx.track,
    clientTs: now,
  });
}

/** Expand / close / Esc: hand the live state back and close this
 *  window (Rust pip_return emits it to the main player). */
function returnToMain(focus) {
  if (S.returning) return;
  S.returning = true;
  saveProgressNow(true);
  flushProgress();
  const state = S.ctx ? currentState() : null;
  // The window is hidden and reused, not destroyed: stop playback
  // here BEFORE handing back, or it keeps playing (audibly) alongside
  // the main player. State is captured first so `playing` stays true.
  video.pause();
  if (S.hls) {
    S.hls.destroy();
    S.hls = null;
  }
  if (state && window.desktop?.pipReturn) {
    window.desktop.pipReturn(state, focus).catch(() => {});
  } else {
    // Nothing was ever handed off: just close; Rust still resumes the
    // main player from its last reported state, if any.
    window.desktop?.pipClose?.().catch(() => {});
  }
}

/* ------------------------------ title -------------------------------- */

function paintTitle() {
  const c = S.ctx;
  $("pip-title").textContent = c?.animeTitle || "AniFam";
  const no = c?.epNumber ?? "";
  const named = c?.epTitle && c.epTitle !== `Episode ${no}` && c.epTitle !== String(no);
  $("pip-sub").textContent = c
    ? `Episode ${no}${named ? " · " + c.epTitle : ""}${c.offline ? " · Downloaded" : ""}`
    : "";
  const poster = assetUrl(c?.poster);
  $("pip-poster").style.backgroundImage = poster
    ? `url("${poster.replace(/"/g, "%22")}")`
    : "";
  document.title = c
    ? `${c.animeTitle || "AniFam"} — Episode ${no} · AniFam PiP`
    : "AniFam — Picture in picture";
}

/* ----------------------------- loading -------------------------------- */

function showLoading(label) {
  stage.classList.add("loading");
  $("pip-loading").hidden = false;
  $("pip-stage-label").textContent = label;
  $("pip-error").hidden = true;
}
function hideLoading() {
  stage.classList.remove("loading");
  $("pip-loading").hidden = true;
}
function showError(msg) {
  hideLoading();
  $("pip-error-text").textContent = msg;
  $("pip-error").hidden = false;
  wake(true);
}

async function loadEpisode(ctx, { time = 0, playing = true } = {}) {
  const gen = ++S.gen;
  dismissCountdown();
  S.ctx = { ...ctx };
  S.resumeTime = time || 0;
  S.wantPlaying = playing !== false;
  S.levels = null;
  paintTitle();
  paintPlay();
  showLoading(ctx.offline ? "Loading download…" : "Loading episode…");
  report();
  fetchEpisodes();
  loadHls().catch(() => {});

  if (ctx.offline) {
    S.sources = [ctx.offline];
    S.serverIndex = 0;
    S.adjacent = { next: null, prev: null };
    await loadSource(ctx.offline, gen);
    return;
  }
  let resp;
  try {
    resp = await apiPlay(ctx.epId, ctx.track || "sub");
  } catch (e) {
    if (ctx.track === "dub") {
      try {
        resp = await apiPlay(ctx.epId, "sub");
      } catch {
        /* report the first failure below */
      }
    }
    if (!resp) {
      if (gen === S.gen) showError("Could not load this episode. " + (e?.message || e));
      return;
    }
  }
  if (gen !== S.gen) return;
  S.adjacent = { next: resp.next_episode || null, prev: resp.prev_episode || null };
  S.sources = (resp.sources || []).filter((s) => s.kind === "hls" && s.url);
  if (!S.sources.length) {
    showError("No playable stream was returned for this episode.");
    return;
  }
  if (resp.tracks?.length) S.ctx.tracks = resp.tracks;
  if (resp.track) S.ctx.track = resp.track;
  if (S.serverIndex >= S.sources.length) S.serverIndex = 0;
  await loadSource(S.sources[S.serverIndex], gen);
  if (S.panel === "upnext") renderPanel();
  paintNav();
}

async function loadSource(source, gen = S.gen) {
  if (S.hls) {
    S.hls.destroy();
    S.hls = null;
  }
  S.levels = null;
  const host = new URL(source.url).host;
  window.desktop?.setMediaHeaders?.(host, source.media_headers || {}).catch(() => {});
  const playUrl = (await window.__anifamProxy?.urlFor(source.url)) || source.url;
  if (gen !== S.gen) return;
  showLoading("Buffering…");
  if (!window.Hls) await loadHls().catch(() => {});
  if (gen !== S.gen) return;

  const startAt = S.resumeTime;
  const onMeta = () => {
    if (gen !== S.gen) return;
    if (startAt > 0 && video.duration && startAt < video.duration - 1) {
      video.currentTime = startAt;
    }
    S.resumeTime = 0;
  };
  video.addEventListener("loadedmetadata", onMeta, { once: true });

  if (window.Hls && window.Hls.isSupported()) {
    const hls = new window.Hls({
      enableWorker: true,
      lowLatencyMode: false,
      startFragPrefetch: true,
      capLevelToPlayerSize: true,
      // A PiP window is watched alongside other work; a deep buffer
      // rides out network dips, but 120s of 1080p is wasted RAM here.
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      maxBufferSize: 60 * 1000 * 1000,
      backBufferLength: 30,
      startPosition: startAt > 0 ? startAt : -1,
    });
    S.hls = hls;
    hls.loadSource(playUrl);
    hls.attachMedia(video);
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      if (gen !== S.gen) return;
      S.levels = hls.levels;
      video.preservesPitch = true;
      video.defaultPlaybackRate = S.speed;
      video.playbackRate = S.speed;
      applyQuality();
      if (S.settingsOpen) paintSettings();
      if (S.wantPlaying && !S.castActive) {
        video.play().catch(() => autoplayBlocked());
      }
    });
    hls.on(window.Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal || gen !== S.gen) return;
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
      else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      else showError(`Stream error: ${data.details}`);
    });
  } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
    video.src = playUrl;
    if (S.wantPlaying && !S.castActive) video.play().catch(() => autoplayBlocked());
  } else {
    showError("HLS playback is not supported in this build.");
    return;
  }
  loadSubtitles(source.subtitles || [], gen);
}

function autoplayBlocked() {
  video.muted = true;
  paintMute();
  video.play().catch(() => {});
  toast("Started muted — press M to unmute", 4200);
}

/** Pinned quality wins; Auto keeps the Settings quality cap, like the
 *  main player's _applyQualityCap. Either way the first level is the
 *  height the main player was already playing (startHeight, Auto
 *  included) so PiP does not ramp up from the lowest rendition. */
function applyQuality() {
  if (!S.hls || !S.levels?.length) return;
  if (S.startHeight) {
    const idx = S.levels.findIndex((l) => (l.height || 0) === S.startHeight);
    if (idx >= 0) S.hls.startLevel = idx;
    S.startHeight = null; // first level only; ABR owns it after that
  }
  if (S.qualityHeight) {
    const idx = S.levels.findIndex((l) => (l.height || 0) === S.qualityHeight);
    if (idx >= 0) {
      S.hls.currentLevel = idx;
      return;
    }
    S.qualityHeight = null; // this source has no such rendition
  }
  const cap = prefs().qualityCap;
  if (![1080, 720, 480, 360].includes(cap)) {
    S.hls.autoLevelCapping = -1;
    return;
  }
  let best = -1;
  S.levels.forEach((l, i) => {
    if ((l.height || 0) <= cap && (best < 0 || (l.height || 0) >= (S.levels[best].height || 0))) best = i;
  });
  if (best < 0) {
    best = S.levels.reduce(
      (a, l, i) => ((l.height || Infinity) < (S.levels[a].height || Infinity) ? i : a),
      0
    );
  }
  S.hls.autoLevelCapping = best;
}

/* ----------------------------- subtitles ------------------------------ */

function clearSubtitles() {
  for (const t of S.subTracks) {
    if (t.url) URL.revokeObjectURL(t.url);
    t.el.remove();
  }
  S.subTracks = [];
  S.subIndex = -1;
}

async function loadSubtitles(subs, gen) {
  clearSubtitles();
  const loaded = await Promise.all(
    subs.map(async (s) => {
      try {
        const res = await fetch((await window.__anifamProxy?.urlFor(s.url)) || s.url);
        if (!res.ok) throw new Error(String(res.status));
        const text = liftCues(await res.text());
        return { s, url: URL.createObjectURL(new Blob([text], { type: "text/vtt" })) };
      } catch {
        return null;
      }
    })
  );
  if (gen !== S.gen) {
    for (const item of loaded) if (item) URL.revokeObjectURL(item.url);
    return;
  }
  for (const item of loaded) {
    if (!item) continue;
    const { s, url } = item;
    const trackEl = document.createElement("track");
    trackEl.kind = "subtitles";
    trackEl.label = s.label || s.lang;
    trackEl.srclang = s.lang || "en";
    trackEl.src = url;
    trackEl.addEventListener("load", () => {
      applySubModes();
      applySubDelay(trackEl);
    });
    video.appendChild(trackEl);
    S.subTracks.push({
      el: trackEl,
      url,
      label: trackEl.label,
      lang: String(s.lang || "").toLowerCase(),
      def: !!s.default,
    });
  }
  // Handed-off choice first, then the same preference order the main
  // player uses (default language, remembered label, API default).
  const handed = S.subOnLabel
    ? S.subTracks.findIndex((t) => t.label === S.subOnLabel)
    : -1;
  const want = prefs().subDefaultLang;
  const byDefault =
    want && want !== "off"
      ? S.subTracks.findIndex(
          (t) => t.lang === want || t.lang.startsWith(`${want}-`) || t.label.toLowerCase() === want
        )
      : -1;
  const rememberedLabel = prefs().subLang;
  const remembered = rememberedLabel
    ? S.subTracks.findIndex((t) => t.label === rememberedLabel)
    : -1;
  const def = S.subTracks.findIndex((t) => t.def);
  const onIndex = handed >= 0 ? handed : byDefault >= 0 ? byDefault : remembered >= 0 ? remembered : def;
  if (onIndex >= 0) S.subOnLabel = S.subTracks[onIndex].label;
  // subLabel === null in the handoff means subtitles were OFF in the
  // main player; keep them off here even though a track is remembered.
  S.subIndex = S.wantSubsOff ? -1 : onIndex;
  applySubModes();
  paintSubs();
  if (S.settingsOpen) paintSettings();
}

/** Per-anime subtitle delay (main player item 7), read-only here. */
function applySubDelay(trackEl) {
  const animeId = S.ctx?.animeId;
  if (animeId == null || !trackEl.track?.cues) return;
  let ms = 0;
  try {
    ms = Number(localStorage.getItem(`anifam.subdelay.${animeId}`)) || 0;
  } catch {
    return;
  }
  if (!ms) return;
  const shift = ms / 1000;
  for (const cue of trackEl.track.cues) {
    cue.startTime = Math.max(0, cue.startTime + shift);
    cue.endTime = Math.max(cue.startTime, cue.endTime + shift);
  }
}

function applySubModes() {
  S.subTracks.forEach((t, i) => {
    if (t.el.track) t.el.track.mode = i === S.subIndex ? "showing" : "disabled";
  });
}

function selectSubtitle(index, announce = true) {
  S.subIndex = index;
  S.wantSubsOff = index < 0;
  if (index >= 0) S.subOnLabel = S.subTracks[index].label;
  savePrefs({ subLang: index >= 0 ? S.subTracks[index].label : null });
  applySubModes();
  paintSubs();
  if (announce) {
    toast(index >= 0 ? `Subtitles: ${S.subTracks[index].label}` : "Subtitles off");
  }
  report();
}

function toggleSubtitles() {
  if (!S.subTracks.length) {
    toast("No subtitles for this episode");
    return;
  }
  const onIndex = S.subTracks.findIndex((t) => t.label === S.subOnLabel);
  selectSubtitle(S.subIndex >= 0 ? -1 : onIndex >= 0 ? onIndex : 0);
}

function paintSubs() {
  const btn = $("pip-cc");
  const on = S.subIndex >= 0;
  btn.innerHTML = CC_SVG(on);
  btn.classList.toggle("on", on);
  btn.setAttribute("aria-pressed", String(on));
  btn.title = on ? "Subtitles on (C)" : "Subtitles (C)";
}

/** Saved subtitle style (size/colour/box), sized for the small window. */
function paintSubStyle() {
  const style = prefs().subStyle || {};
  const sizes = { s: 13, m: 15, l: 17, xl: 20 };
  const colors = { white: "#ffffff", yellow: "#ffe14d", cyan: "#7ee8ff", green: "#a6f28f" };
  const bgs = { off: "transparent", soft: "rgba(0, 0, 0, 0.55)", solid: "#000" };
  const root = document.documentElement.style;
  root.setProperty("--pip-cue-size", `${sizes[style.size] || 15}px`);
  root.setProperty("--pip-cue-color", colors[style.color] || "#fff");
  root.setProperty("--pip-cue-bg", bgs[style.bg] || bgs.soft);
}

/* ------------------------------ episodes ------------------------------ */

async function fetchEpisodes() {
  const animeId = S.ctx?.animeId;
  if (animeId == null) {
    S.episodes = [];
    return;
  }
  if (S.episodesFor === String(animeId) && S.episodes) return;
  S.episodesFor = String(animeId);
  try {
    const resp = await getEpisodes(animeId);
    if (String(S.ctx?.animeId) !== String(animeId)) return;
    S.episodes = resp?.data || [];
    S.episodesError = null;
  } catch (e) {
    if (String(S.ctx?.animeId) !== String(animeId)) return;
    S.episodes = null;
    S.episodesError = e?.message || "Episodes could not be loaded.";
  }
  if (S.panel === "upnext") renderPanel();
  paintNav();
}

/** Downloaded copies, for Up next badges and offline next-episode
 *  playback. Lazy: downloads.js is heavy and only offline rows need it. */
async function loadOfflineQueue() {
  if (S.offlineQueue) return S.offlineQueue;
  try {
    const dl = await import("./downloads.js");
    const { port, queue } = await dl.downloadedQueueData(S.ctx?.track || "sub");
    const map = new Map();
    for (const entry of queue || []) map.set(String(entry.epId), { entry, port, dl });
    S.offlineQueue = map;
  } catch {
    S.offlineQueue = new Map();
  }
  return S.offlineQueue;
}

function episodeIndex() {
  if (!S.episodes?.length || !S.ctx) return -1;
  return S.episodes.findIndex((e) => String(e.id) === String(S.ctx.epId));
}

/** The episode after/before this one: the fetched list first, the play
 *  response's named neighbour as fallback (offline, list failed). */
function neighbour(delta) {
  const i = episodeIndex();
  if (i >= 0 && S.episodes[i + delta]) return S.episodes[i + delta];
  const adj = delta > 0 ? S.adjacent.next : S.adjacent.prev;
  return adj?.id ? adj : null;
}

function ctxForEpisode(ep) {
  const c = S.ctx;
  let track = c.track || "sub";
  if (track === "dub" && ep.has_dub === false) track = "sub";
  if (track === "sub" && ep.has_sub === false && ep.has_dub) track = "dub";
  return {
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

async function playEpisode(ep) {
  if (!ep?.id) return;
  saveProgressNow(true);
  flushProgress();
  // A downloaded copy plays offline, exactly like stepping in the main
  // player; anything else streams.
  const queue = await loadOfflineQueue();
  const dl = queue.get(String(ep.id));
  if (dl && dl.port) {
    const entry = dl.dl.withOfflineSource(dl.entry, dl.port);
    await loadEpisode(
      {
        offline: entry.offline,
        animeId: entry.animeId,
        animeTitle: entry.animeTitle,
        poster: entry.poster,
        slug: entry.slug,
        epId: entry.epId,
        epNumber: entry.epNumber,
        epTitle: entry.epTitle,
        track: entry.track || S.ctx.track || "sub",
        tracks: [entry.track || S.ctx.track || "sub"],
      },
      { time: 0, playing: true }
    );
    return;
  }
  await loadEpisode(ctxForEpisode(ep), { time: 0, playing: true });
}

async function step(delta) {
  const ep = neighbour(delta);
  if (!ep) {
    toast(delta > 0 ? "This is the last episode." : "This is the first episode.");
    return;
  }
  await playEpisode(ep);
}

function paintNav() {
  $("pip-next").disabled = !neighbour(1);
  $("pip-prev").disabled = !neighbour(-1);
}

/* --------------------------- auto-next -------------------------------- */

function dismissCountdown() {
  if (S.countdown) clearInterval(S.countdown.timer);
  S.countdown = null;
  $("pip-countdown").hidden = true;
}

function startCountdown(ep) {
  dismissCountdown();
  const no = ep.number ?? "";
  const named = ep.title && ep.title !== `Episode ${no}` && ep.title !== String(no);
  $("pip-countdown-title").textContent =
    `Episode ${no}${named ? " · " + ep.title : ""}`;
  let left = NEXT_COUNTDOWN_S;
  const paint = () => {
    $("pip-countdown-count").textContent = `Playing in ${left}s`;
  };
  paint();
  $("pip-countdown").hidden = false;
  wake(true);
  const timer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      dismissCountdown();
      playEpisode(ep);
      return;
    }
    paint();
  }, 1000);
  S.countdown = { ep, timer };
}

/* ------------------------------- panel -------------------------------- */
/* Up next / Cast live in the panel under the video (the window grows
 * via pipPanel). Player settings is the floating sheet inside the
 * stage and never grows the window; the two never show at once. */

function setPanel(panel) {
  const wasOpen = !!S.panel;
  S.panel = S.panel === panel ? null : panel;
  const open = !!S.panel;
  if (open) closeSettings();
  $("pip-panel").hidden = !open;
  for (const [id, name] of [
    ["pip-upnext", "upnext"],
    ["pip-cast", "cast"],
  ]) {
    $(id).classList.toggle("on", S.panel === name || (name === "cast" && !!S.castActive));
  }
  if (open !== wasOpen) {
    // The window grows for the panel so the video keeps its size.
    window.desktop?.pipPanel?.(open).catch(() => {});
  }
  if (open) {
    renderPanel();
    wake(true);
  }
}

function renderPanel() {
  const body = $("pip-panel-body");
  if (!S.panel) return;
  $("pip-panel-title").textContent = S.panel === "upnext" ? "Up next" : "Cast to TV";
  body.replaceChildren();
  if (S.panel === "upnext") renderUpNext(body);
  else renderCast(body);
}

/* --------------------------- settings sheet ---------------------------- */

function closeSettings() {
  if (!S.settingsOpen) return;
  S.settingsOpen = false;
  S.openSelect = null;
  $("pip-settings-sheet").hidden = true;
  $("pip-settings").classList.remove("on");
}

function toggleSettings() {
  if (S.settingsOpen) {
    closeSettings();
    wake();
    return;
  }
  // Switching from Up next / Cast: shrink the window back first.
  if (S.panel) setPanel(S.panel);
  S.settingsOpen = true;
  $("pip-settings-sheet").hidden = false;
  $("pip-settings").classList.add("on");
  paintSettings();
  wake(true);
}

function renderUpNext(body) {
  const i = episodeIndex();
  let rows = [];
  if (i >= 0) rows = S.episodes.slice(i + 1, i + 31);
  else if (S.adjacent.next?.id) rows = [S.adjacent.next];

  if (!S.episodes && !rows.length) {
    body.append(
      el("div", { class: "pip-panel-empty" }, S.episodesError || "Loading episodes…")
    );
    return;
  }
  if (!rows.length) {
    body.append(
      el(
        "div",
        { class: "pip-panel-empty" },
        i >= 0 || S.episodes?.length
          ? "No more episodes after this one."
          : S.episodesError || "No episodes are listed yet."
      )
    );
    return;
  }
  // Downloaded badges land when the queue read resolves; rows paint
  // now and re-paint then, never waiting on the disk to list episodes.
  if (!S.offlineQueue) {
    loadOfflineQueue().then(() => {
      if (S.panel === "upnext") renderPanel();
    });
  }
  for (const ep of rows) {
    const no = ep.number ?? "";
    const named = ep.title && ep.title !== `Episode ${no}` && ep.title !== String(no);
    const tracks = [
      ...(ep.has_sub ? ["SUB"] : []),
      ...(ep.has_dub ? ["DUB"] : []),
    ].join(" / ");
    const downloaded = S.offlineQueue?.has(String(ep.id));
    body.append(
      el(
        "button",
        {
          class: "pip-ep",
          type: "button",
          title: `Play episode ${no}`,
          onclick: () => playEpisode(ep),
        },
        el("span", { class: "pip-ep-no" }, String(no)),
        el(
          "span",
          { class: "pip-ep-body" },
          el("div", { class: "pip-ep-title" }, named ? ep.title : `Episode ${no}`),
          tracks ? el("div", { class: "pip-ep-meta" }, tracks) : null
        ),
        downloaded ? el("span", { class: "pip-ep-badge dl" }, "Downloaded") : null,
        el("span", { class: "pip-ep-badge", html: icon("play", 12) })
      )
    );
  }
}

function chip(label, active, onclick, disabled) {
  return el(
    "button",
    {
      class: "pm-chip" + (active ? " on" : ""),
      type: "button",
      disabled: !!disabled,
      // Sheet/panel clicks never bubble to the outside-click closer;
      // a re-render also detaches the target before document sees it.
      onclick: (e) => {
        e.stopPropagation();
        onclick?.(e);
      },
    },
    label
  );
}

function field(label, chips) {
  return el(
    "div",
    { class: "pm-field" },
    el("span", { class: "pm-field-label" }, label),
    el("div", { class: "pm-chips" }, chips)
  );
}

function applyPipOpacity() {
  const v = Math.min(100, Math.max(35, Number(localStorage.getItem("anifam.pipOpacity")) || 100));
  document.getElementById("pip-root").style.opacity = String(v / 100);
  return v;
}
const fmtSpeed = (sp) => `${Math.round(sp * 100) / 100}×`;

function applySpeed(sp) {
  if (sp === "" || sp == null) return false;
  const next = Math.min(8, Math.max(0.1, Number(sp)));
  if (!isFinite(next)) return false;
  S.speed = Math.round(next * 100) / 100;
  video.preservesPitch = true;
  video.defaultPlaybackRate = S.speed;
  video.playbackRate = S.speed;
  savePrefs({ speed: S.speed });
  report();
  return true;
}

/** Speed / Quality dropdown box: button naming the current value, menu
 *  in flow under it (three rows visible, then scroll; the active row
 *  is scrolled into view on open). `footer` (custom speed) sticks to
 *  the menu's bottom edge. Every click stops propagation — the sheet's
 *  outside-click closer must never see sheet clicks, and a re-render
 *  detaches the target before document would. */
function selectField(label, key, options, footer, currentLabel) {
  const open = S.openSelect === key;
  const current = options.find((o) => o.active);
  const btn = el(
    "button",
    {
      class: "pip-select-btn" + (open ? " on" : ""),
      type: "button",
      "aria-haspopup": "listbox",
      "aria-expanded": String(open),
      title: label,
      onclick: (e) => {
        e.stopPropagation();
        S.openSelect = open ? null : key;
        paintSettings();
      },
    },
    el("span", {}, current?.label || currentLabel || ""),
    el("span", { class: "pip-select-chev", html: icon("chevronDown", 14) })
  );
  const box = el("div", { class: "pip-select" }, btn);
  if (open) {
    const menu = el(
      "div",
      { class: "pip-select-menu" + (footer ? " has-footer" : ""), role: "listbox" },
      options.map((o) =>
        el(
          "button",
          {
            class: "pip-select-row" + (o.active ? " on" : ""),
            type: "button",
            role: "option",
            "aria-selected": String(!!o.active),
            onclick: (e) => {
              e.stopPropagation();
              S.openSelect = null;
              o.onclick();
              paintSettings();
            },
          },
          el("span", {}, o.label),
          o.active
            ? el("span", { class: "pip-select-check", html: icon("check", 14) })
            : null
        )
      ),
      footer || null
    );
    menu.addEventListener("click", (e) => e.stopPropagation());
    box.append(menu);
    // Active row into view inside the menu's own scroll, not the sheet's.
    requestAnimationFrame(() => {
      const row = menu.querySelector(".pip-select-row.on");
      if (row) menu.scrollTop = Math.max(0, row.offsetTop - menu.clientHeight / 2 + row.offsetHeight / 2);
    });
  }
  return el(
    "div",
    { class: "pm-field" },
    el("span", { class: "pm-field-label" }, label),
    box
  );
}

function customSpeedFooter() {
  const input = el("input", {
    type: "number",
    min: "0.1",
    max: "8",
    step: "0.05",
    value: String(S.speed),
    "aria-label": "Custom speed",
  });
  const apply = () => {
    if (!applySpeed(input.value)) {
      input.value = String(S.speed);
      return;
    }
    S.openSelect = null;
    paintSettings();
  };
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.code === "Enter") apply();
  });
  return el(
    "div",
    { class: "pip-custom-speed" },
    input,
    el(
      "button",
      {
        type: "button",
        onclick: (e) => {
          e.stopPropagation();
          apply();
        },
      },
      "Apply"
    )
  );
}

function paintSettings() {
  const body = $("pip-settings-body");
  body.replaceChildren();

  body.append(
    selectField(
      "Speed",
      "speed",
      SPEEDS.map((sp) => ({
        label: fmtSpeed(sp),
        active: S.speed === sp,
        onclick: () => applySpeed(sp),
      })),
      customSpeedFooter(),
      // A custom speed names itself even with no row active.
      fmtSpeed(S.speed)
    )
  );

  const heights = [...new Set((S.levels || []).map((l) => l.height).filter(Boolean))].sort(
    (a, b) => b - a
  );
  if (heights.length > 1) {
    body.append(
      selectField("Quality", "quality", [
        {
          label: "Auto",
          active: !S.qualityHeight,
          onclick: () => {
            S.qualityHeight = null;
            if (S.hls) S.hls.currentLevel = -1;
            applyQuality();
            report();
          },
        },
        ...heights.map((h) => ({
          label: `${h}p`,
          active: S.qualityHeight === h,
          onclick: () => {
            S.qualityHeight = h;
            applyQuality();
            report();
          },
        })),
      ])
    );
  }

  const op = applyPipOpacity();
  const slider = el("input", { type: "range", min: "35", max: "100", step: "5", value: String(op), "aria-label": "PiP opacity" });
  slider.addEventListener("click", (e) => e.stopPropagation());
  slider.addEventListener("input", () => {
    localStorage.setItem("anifam.pipOpacity", slider.value);
    applyPipOpacity();
  });
  body.append(field("Opacity", [slider]));

  const tracks = S.ctx?.tracks?.length ? S.ctx.tracks : [S.ctx?.track || "sub"];
  if (tracks.length > 1 && !S.ctx?.offline) {
    body.append(
      field(
        "Audio",
        tracks.map((t) =>
          chip(t === "dub" ? "Dub" : "Sub", (S.ctx.track || "sub") === t, async () => {
            if ((S.ctx.track || "sub") === t) return;
            const time = video.currentTime;
            const playing = !video.paused;
            S.serverIndex = 0;
            await loadEpisode({ ...S.ctx, track: t, offline: undefined }, { time, playing });
            if (S.settingsOpen) paintSettings();
          })
        )
      )
    );
  }

  if (S.sources.length > 1) {
    body.append(
      field(
        "Server",
        S.sources.map((src, i) =>
          chip(src.server || `Server ${i + 1}`, S.serverIndex === i, async () => {
            if (S.serverIndex === i) return;
            S.serverIndex = i;
            S.resumeTime = video.currentTime;
            S.wantPlaying = !video.paused;
            await loadSource(S.sources[i], ++S.gen);
            if (S.settingsOpen) paintSettings();
            report();
          })
        )
      )
    );
  }

  const subsOn = S.subIndex >= 0;
  body.append(
    field("Subtitles", [
      chip("Off", !subsOn, () => {
        selectSubtitle(-1);
        paintSettings();
      }),
      chip(
        "On",
        subsOn,
        () => {
          const onIndex = S.subTracks.findIndex((t) => t.label === S.subOnLabel);
          selectSubtitle(onIndex >= 0 ? onIndex : 0);
          paintSettings();
        },
        !S.subTracks.length
      ),
    ])
  );
  if (S.subTracks.length > 1) {
    body.append(
      el(
        "div",
        { class: "pm-field" },
        el("span", { class: "pm-field-label" }, "Language"),
        el(
          "div",
          { class: "pip-sub-chips" },
          S.subTracks.map((t, i) =>
            chip(t.label || `Track ${i + 1}`, S.subIndex === i, () => {
              selectSubtitle(i);
              paintSettings();
            })
          )
        )
      )
    );
  }
}

/* -------------------------------- cast --------------------------------- */
/* Same behaviour as the main player: scan, pick a TV, the TV fetches
 * the upstream stream from the current position, local video pauses.
 * Returning to AniFam while casting hands the cast state back with the
 * playback state, so the main player shows (and controls) the cast. */

function renderCast(body) {
  if (S.castActive) {
    body.append(
      el("div", { class: "pip-panel-empty" }, `Casting to ${S.castActive}`),
      el(
        "div",
        { class: "pip-sub-chips" },
        chip("Stop casting", false, () => stopCasting())
      )
    );
    return;
  }
  if (S.castScanning) {
    body.append(el("div", { class: "pip-panel-empty" }, "Scanning for TVs…"));
    return;
  }
  if (!S.castDevices.length) {
    body.append(
      el("div", { class: "pip-panel-empty" }, "No TVs found on this network."),
      el(
        "div",
        { class: "pip-sub-chips" },
        chip("Scan again", false, () => scanCast())
      )
    );
    return;
  }
  body.append(
    el(
      "div",
      { class: "pip-sub-chips" },
      S.castDevices.map((d) =>
        chip(d.model ? `${d.name} (${d.model})` : d.name, false, () => castTo(d))
      )
    )
  );
}

async function scanCast() {
  S.castScanning = true;
  if (S.panel === "cast") renderPanel();
  try {
    const devices = await window.desktop?.castDiscover?.(5);
    S.castDevices = Array.isArray(devices) ? devices : [];
  } catch (e) {
    S.castDevices = [];
    toast("Cast scan failed: " + (e?.message || e), 4000);
  }
  S.castScanning = false;
  if (S.panel === "cast") renderPanel();
}

async function castTo(device) {
  const source = S.sources[S.serverIndex];
  if (!source?.url) {
    toast("No stream loaded to cast", 3000);
    return;
  }
  const no = S.ctx?.epNumber ?? "";
  const title = `${S.ctx?.animeTitle || "AniFam"} — Episode ${no}`;
  toast(`Casting to ${device.name}…`, 3000);
  try {
    await window.desktop?.castPlay?.(
      device,
      source.url,
      title,
      S.ctx?.epTitle || "",
      video.currentTime || 0
    );
    S.castActive = device.name;
    S.castPaused = false;
    video.pause();
    paintCast();
    paintPlay();
    if (S.panel === "cast") renderPanel();
    toast(`Casting to ${device.name}`, 3000);
    report();
  } catch (e) {
    toast("Could not cast: " + (e?.message || e), 5000);
  }
}

async function stopCasting() {
  try {
    await window.desktop?.castStop?.();
  } catch {
    /* the session is dropped either way */
  }
  S.castActive = null;
  S.castPaused = false;
  paintCast();
  paintPlay();
  if (S.panel === "cast") renderPanel();
  report();
}

function paintCast() {
  const btn = $("pip-cast");
  btn.classList.toggle("on", !!S.castActive || S.panel === "cast");
  btn.title = S.castActive ? `Casting to ${S.castActive} — click to stop` : "Cast to TV";
}

function onCastButton() {
  if (S.castActive) {
    stopCasting();
    return;
  }
  const source = S.sources[S.serverIndex];
  if (!source?.url) {
    toast("No stream loaded to cast", 3000);
    return;
  }
  if (S.panel !== "cast") setPanel("cast");
  scanCast();
}

/* ----------------------------- transport ------------------------------- */

function paintPlay() {
  const paused = S.castActive ? S.castPaused : video.paused;
  const btn = $("pip-play");
  btn.innerHTML = icon(paused ? "play" : "pause", 18);
  // No "(Space)": Space is swallowed in PiP, the button is the pause.
  btn.title = paused ? "Play" : "Pause";
  btn.setAttribute("aria-label", paused ? "Play" : "Pause");
}

function paintMute() {
  $("pip-mute").innerHTML = icon(video.muted || video.volume === 0 ? "volumeOff" : "volume", 18);
  $("pip-vol").value = String(Math.round((video.muted ? 0 : video.volume) * 100));
}

function paintTime() {
  const dur = video.duration || 0;
  $("pip-cur").textContent = fmt(video.currentTime);
  $("pip-dur").textContent = dur ? fmt(dur) : "--:--";
  if (!S.scrubbing && dur) {
    const seek = $("pip-seek");
    const pct = Math.min(100, (video.currentTime / dur) * 100);
    seek.value = String(Math.round(pct * 10));
    seek.style.background =
      `linear-gradient(90deg, var(--accent) ${pct}%, rgba(255,255,255,0.28) ${pct}%)`;
  }
}

async function togglePlay() {
  dismissCountdown();
  if (S.castActive) {
    try {
      if (S.castPaused) await window.desktop?.castResume?.();
      else await window.desktop?.castPause?.();
      S.castPaused = !S.castPaused;
    } catch {
      /* TV unreachable: keep the last known state */
    }
    paintPlay();
    report();
    return;
  }
  if (video.paused) video.play().catch(() => autoplayBlocked());
  else video.pause();
}

/* Idle chrome, like the main player: playing + no panel/sheet + no
 * countdown + no error hides the bars; any pointer move wakes them. */
let idleTimer = null;
function chromeHeld() {
  return (
    video.paused ||
    !!S.panel ||
    S.settingsOpen ||
    !!S.countdown ||
    !$("pip-error").hidden
  );
}
function wake(keep = false) {
  stage.classList.remove("idle", "chrome-hidden");
  clearTimeout(idleTimer);
  if (keep) return;
  idleTimer = setTimeout(() => {
    if (!chromeHeld()) stage.classList.add("idle");
  }, 2600);
}

/* YouTube PiP click rule: a clean click NEVER pauses — it toggles the
 * chrome (visible hides, hidden shows). The 200ms wait lets a
 * double-click expand back to AniFam without a chrome flicker, and a
 * drag (>5px) is not a click at all. Pause is the button only. */
let clickTimer = null;
let downAt = null;
function onVideoClick(e) {
  if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 5) return;
  if (S.settingsOpen) return; // outside click closes the sheet instead
  if (clickTimer) {
    // Second click inside the window: the dblclick handler expands.
    clearTimeout(clickTimer);
    clickTimer = null;
    return;
  }
  clickTimer = setTimeout(() => {
    clickTimer = null;
    const hidden =
      stage.classList.contains("idle") || stage.classList.contains("chrome-hidden");
    if (hidden) wake();
    else if (!chromeHeld()) {
      clearTimeout(idleTimer);
      stage.classList.add("chrome-hidden");
    }
  }, 200);
}

function wire() {
  $("pip-cc").innerHTML = CC_SVG(false);
  $("pip-cast").innerHTML = icon("cast", 18);
  $("pip-settings").innerHTML = icon("gear", 18);
  $("pip-upnext").innerHTML = UPNEXT_SVG(18);
  $("pip-expand").innerHTML = icon("fullscreen", 18);
  $("pip-close").innerHTML = icon("close", 18);
  $("pip-prev").innerHTML = icon("prev", 18);
  $("pip-next").innerHTML = icon("next", 18);
  $("pip-panel-close").innerHTML = icon("close", 15);
  $("pip-settings-close").innerHTML = icon("close", 15);
  video.preservesPitch = true;
  paintPlay();
  paintMute();
  paintSubStyle();

  const saved = prefs();
  if (typeof saved.volume === "number") video.volume = saved.volume;
  video.muted = !!saved.muted;
  video.defaultPlaybackRate = S.speed;
  video.playbackRate = S.speed;
  paintMute();

  applyPipOpacity();
  $("pip-cc").onclick = () => toggleSubtitles();
  $("pip-cast").onclick = () => onCastButton();
  $("pip-settings").onclick = (e) => {
    e.stopPropagation();
    toggleSettings();
  };
  $("pip-settings-close").onclick = (e) => {
    e.stopPropagation();
    closeSettings();
    wake();
  };
  // Backstop: no click inside the sheet ever reaches the closer.
  $("pip-settings-sheet").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", (e) => {
    if (!S.settingsOpen) return;
    // A paintSettings re-render detaches the clicked node before this
    // handler runs; a detached target is a sheet click, not outside.
    if (!e.target?.isConnected) return;
    if (e.target.closest?.("#pip-settings-sheet, #pip-settings")) return;
    closeSettings();
    wake();
  });
  $("pip-upnext").onclick = () => setPanel("upnext");
  $("pip-expand").onclick = () => returnToMain(true);
  $("pip-close").onclick = () => returnToMain(false);
  $("pip-panel-close").onclick = () => setPanel(S.panel);
  $("pip-play").onclick = () => togglePlay();
  $("pip-prev").onclick = () => step(-1);
  $("pip-next").onclick = () => step(1);
  $("pip-retry").onclick = () => {
    if (S.ctx) loadEpisode(S.ctx, { time: video.currentTime || S.resumeTime, playing: true });
  };
  $("pip-error-return").onclick = () => returnToMain(true);
  $("pip-countdown-cancel").onclick = () => {
    dismissCountdown();
    report();
  };
  $("pip-countdown-now").onclick = () => {
    const ep = S.countdown?.ep;
    dismissCountdown();
    if (ep) playEpisode(ep);
  };

  video.addEventListener("pointerdown", (e) => {
    downAt = { x: e.clientX, y: e.clientY };
  });
  video.addEventListener("click", onVideoClick);
  video.addEventListener("dblclick", () => {
    clearTimeout(clickTimer);
    clickTimer = null;
    returnToMain(true);
  });
  video.addEventListener("play", () => {
    dismissCountdown();
    paintPlay();
    wake();
    report();
  });
  video.addEventListener("pause", () => {
    paintPlay();
    wake(true);
    saveProgressNow(true);
    report();
  });
  video.addEventListener("playing", markReady);
  video.addEventListener("canplay", markReady);
  // A paused handoff may never reach canplay; first frame data counts.
  video.addEventListener("loadeddata", markReady);
  video.addEventListener("waiting", () => {
    // Only a real stall earns the spinner; a seek decode does not.
    setTimeout(() => {
      if (!video.paused && video.readyState < 3) showLoading("Buffering…");
    }, 600);
  });
  video.addEventListener("timeupdate", () => {
    paintTime();
    saveProgressNow(false);
  });
  video.addEventListener("durationchange", paintTime);
  video.addEventListener("seeked", () => {
    paintTime();
    report();
  });
  video.addEventListener("ratechange", () => {
    S.speed = video.playbackRate;
  });
  video.addEventListener("ended", () => {
    saveProgressNow(true);
    flushProgress();
    report();
    const ep = neighbour(1);
    if (ep) startCountdown(ep);
    else toast("This is the last episode.");
  });

  const seek = $("pip-seek");
  seek.addEventListener("input", () => {
    S.scrubbing = true;
    if (video.duration) $("pip-cur").textContent = fmt((seek.value / 1000) * video.duration);
  });
  seek.addEventListener("change", () => {
    if (video.duration) video.currentTime = (seek.value / 1000) * video.duration;
    S.scrubbing = false;
    wake();
  });

  $("pip-mute").onclick = () => {
    video.muted = !video.muted;
    paintMute();
    savePrefs({ muted: video.muted });
    report();
  };
  $("pip-vol").addEventListener("input", (e) => {
    video.volume = e.target.value / 100;
    video.muted = video.volume === 0;
    paintMute();
    savePrefs({ volume: video.volume, muted: video.muted });
  });

  stage.addEventListener("pointermove", () => wake());
  stage.addEventListener("pointerleave", () => wake());

  // Frameless resize: native edge resize still works on Windows, this
  // corner handle is the discoverable one.
  $("pip-resize").addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      window.__TAURI__?.window?.getCurrentWindow?.()?.startResizeDragging?.("SouthEast");
    } catch {
      /* edge resize remains */
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = e.target?.tagName;
    if (tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) return;
    // Typing (custom speed) is not a shortcut; Esc still closes.
    if (tag === "INPUT" && e.target.type !== "range" && e.code !== "Escape") return;
    switch (e.code) {
      case "Space":
        // Swallowed: pause is the button only, and Space must not
        // activate a focused button or scroll either. No KeyK toggle.
        e.preventDefault();
        return;
      case "ArrowRight":
        if (video.duration) video.currentTime = Math.min(video.duration, video.currentTime + 10);
        break;
      case "ArrowLeft":
        video.currentTime = Math.max(0, video.currentTime - 10);
        break;
      case "ArrowUp":
        e.preventDefault();
        video.volume = Math.min(1, video.volume + 0.05);
        video.muted = false;
        paintMute();
        savePrefs({ volume: video.volume, muted: false });
        break;
      case "ArrowDown":
        e.preventDefault();
        video.volume = Math.max(0, video.volume - 0.05);
        paintMute();
        savePrefs({ volume: video.volume });
        break;
      case "KeyM":
        $("pip-mute").click();
        break;
      case "KeyC":
        toggleSubtitles();
        break;
      case "KeyN":
        step(1);
        break;
      case "KeyP":
        step(-1);
        break;
      case "Escape":
        if (S.settingsOpen) closeSettings();
        else if (S.panel) setPanel(S.panel);
        else if (S.countdown) dismissCountdown();
        else returnToMain(true);
        break;
    }
    wake();
  });

  window.addEventListener("beforeunload", () => {
    saveProgressNow(true);
    report();
  });
}

/* -------------------------------- boot --------------------------------- */

function applyHandoff(state) {
  // The window is hidden and reused across PiP sessions: a returning
  // flag left set by the last return would guard report()/close and
  // make the second open dead. Every new handoff starts clean.
  S.returning = false;
  S.ready = false;
  closeSettings();
  if (S.panel) setPanel(S.panel);
  if (!state?.ctx) {
    showError("Nothing is playing. Open an episode in AniFam, then pop it out to PiP.");
    $("pip-retry").hidden = true;
    return;
  }
  $("pip-retry").hidden = false;
  S.serverIndex = state.serverIndex || 0;
  S.qualityHeight = state.qualityHeight || null;
  S.startHeight = state.startHeight || state.qualityHeight || null;
  S.subOnLabel = state.subOnLabel || state.subLabel || null;
  S.wantSubsOff = state.subLabel == null && !!state.subOnLabel;
  if (typeof state.volume === "number") video.volume = state.volume;
  video.muted = !!state.muted;
  if (state.speed) {
    S.speed = state.speed;
    video.preservesPitch = true;
    video.defaultPlaybackRate = state.speed;
    video.playbackRate = state.speed;
  }
  S.castActive = null;
  S.castPaused = false;
  paintCast();
  paintMute();
  loadEpisode(state.ctx, { time: state.time || 0, playing: state.playing !== false });
}

wire();
paintNav();
showLoading("Loading episode…");

window.desktop?.onPipHandoff?.((state) => applyHandoff(state));
window.desktop?.onPipReturnRequest?.(() => returnToMain(true));

(async () => {
  let state = null;
  try {
    state = await window.desktop?.pipGetHandoff?.();
  } catch {
    state = null;
  }
  applyHandoff(state);
})();

// Heartbeat: the main player's resume point if this window dies, and
// its cue to suspend itself once PiP has the episode.
setInterval(report, 2000);

import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, empty, img, quietEmpty, skeletonRowItems, toast } from "./dom.js";
import { icon } from "./icons.js";
import { closeModal, openModal, openSignIn } from "./modal.js";
import { sortDownloadedQueue } from "./queue-logic.js";
import { createVirtualList } from "./virtual-list.js";

const QUALITY = 1080;
const QUALITIES = [1080, 720, 480, 360];
const DEFAULT_SUB_LANG = "en";

// What the user gets when they just press Download: the sub track, best
// quality, English subtitles.
const DEFAULTS = { quality: QUALITY, subLangs: [DEFAULT_SUB_LANG] };

/* In-flight downloads, keyed by download id, so the list can show live progress. */
const active = new Map();
let offs = [];
let repaint = null;
/* Round 80: the Downloads list is windowed (virtual-list.js) once it
   grows past the threshold; the live instance is tracked so leaving
   the page tears its scroll listeners down with the rest. */
let currentVList = null;
/* Round 93: last dl_list snapshot, kept across visits. Re-entering
   Downloads paints this immediately instead of flashing skeleton
   rows (which showed even when the list was empty), then refreshes
   in the background and repaints only if something changed. */
let lastCached = null;

function subscribe() {
  if (!window.desktop?.onDownloadProgress) return;
  teardown();
  offs = [
    window.desktop.onDownloadProgress((p) => {
      // "paused" arrives from dl_pause / dl_resume, restating the last
      // known progress with the new state (round 15, item 7). "queued"
      // is the engine's waiting state: at most 2 grabs run at once
      // (round 30), the rest wait their turn. Both are live downloads,
      // not errors — keep the card, with Pause/Cancel still offered.
      if (p?.state !== "downloading" && p?.state !== "paused" && p?.state !== "queued") return;
      const prev = active.get(String(p.id)) || {};
      active.set(String(p.id), {
        ...prev,
        state: p.state,
        done: p.done ?? prev.done ?? 0,
        total: p.total ?? prev.total ?? 0,
        bytes: p.bytes ?? prev.bytes ?? 0,
        doneBytes: p.done_bytes ?? prev.doneBytes ?? 0,
        // Smooth the engine's already-smoothed speed once more so the
        // number glides instead of stepping (round 30).
        speed:
          p.state === "downloading"
            ? prev.speed
              ? prev.speed * 0.5 + (p.speed_bps || 0) * 0.5
              : p.speed_bps || 0
            : 0,
        lastAt: Date.now(),
        meta: p.meta || prev.meta,
        confirmed: true,
      });
      repaint?.(false);
    }),
    window.desktop.onDownloadDone((p) => {
      active.delete(String(p.id));
      repaint?.(true);
    }),
    window.desktop.onDownloadError((p) => {
      // Round 30: a failed download does NOT vanish. The engine parked
      // it in the error state with its saved segments; dropping the
      // live card and repainting from disk shows it with the error and
      // a Resume button.
      active.delete(String(p.id));
      repaint?.(true);
      toast("Download failed — saved progress kept, resume it from Downloads");
    }),
  ];
}

export function teardown() {
  offs.forEach((off) => off?.());
  offs = [];
  repaint = null;
  currentVList?.destroy();
  currentVList = null;
}

/* --------------------------------- helpers -------------------------------- */

function fmtBytes(n) {
  if (!n || n <= 0) return "0 MB";
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  const mb = n / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return mb < 100 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(0)} MB`;
}

/** Live speed, Microsoft-Store style: continuous values, KB/s when slow. */
function fmtSpeed(bps) {
  if (!bps || bps <= 0) return "0 KB/s";
  const kb = bps / 1024;
  if (kb < 1024) return kb < 100 ? `${kb.toFixed(1)} KB/s` : `${Math.round(kb)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

/**
 * Estimated full size from finished segments (the true total is only
 * known at the end). Null until at least one segment has landed.
 */
function estTotalBytes(p) {
  if (!p.total || !p.done || !p.doneBytes) return null;
  if (p.done >= p.total) return p.doneBytes;
  return Math.round((p.doneBytes / p.done) * p.total);
}

/** Smooth percent: live bytes (incl. in-flight) over the estimated total. */
function pctOf(p) {
  const est = estTotalBytes(p);
  if (est && p.bytes) return Math.min(99, (p.bytes / est) * 100);
  if (p.total) return Math.min(99, (p.done / p.total) * 100);
  return 0;
}

function shortError(error) {
  const text = String(error || "network error")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 90 ? `${text.slice(0, 90)}…` : text;
}

/** The one-line status under a download card, per state (round 30). */
function progressMeta(p, queuePos = 0) {
  const pct = Math.floor(pctOf(p));
  const est = estTotalBytes(p);
  const sizeBit = est ? `${fmtBytes(p.bytes)} of ~${fmtBytes(est)}` : fmtBytes(p.bytes);
  const segBit = p.total ? `${p.done}/${p.total} segments` : "preparing";
  switch (p.state) {
    case "queued":
      return `Waiting${queuePos ? ` · #${queuePos} in line` : ""}${
        p.done ? ` · ${p.done}/${p.total || "?"} segments saved` : ""
      }`;
    case "paused":
      return `Paused · ${pct}% · ${sizeBit} · ${segBit}`;
    case "error":
      return p.total
        ? `Failed — ${shortError(p.error)} · ${segBit} saved, Resume continues from here`
        : `Failed — ${shortError(p.error)} · Resume tries again`;
    case "interrupted":
      return p.total
        ? `Interrupted · ${pct}% · ${sizeBit} · ${segBit} saved`
        : "Interrupted · was waiting, Resume continues";
    default:
      return p.total
        ? `${pct}% · ${sizeBit} · ${fmtSpeed(p.speed)} · ${segBit}`
        : `Starting · ${fmtSpeed(p.speed)}`;
  }
}

/** A persisted incomplete entry as a progress-card model. */
function entryToProgress(e) {
  return {
    state: e.state === "error" ? "error" : e.state === "paused" ? "paused" : "interrupted",
    done: e.done || 0,
    total: e.segments || 0,
    bytes: e.bytes || 0,
    doneBytes: e.bytes || 0,
    speed: 0,
    error: e.error || null,
    entry: e,
    meta: {
      animeTitle: e.animeTitle,
      poster: e.poster,
      epId: e.epId,
      epNumber: e.epNumber,
      epTitle: e.epTitle,
      track: e.track,
      quality: e.quality,
    },
  };
}

function fmtDay(value) {
  const d = new Date(value);
  return isNaN(d) ? "" : d.toLocaleDateString();
}

async function fetchEntries() {
  const res = await window.desktop.downloadList();
  return {
    port: res.port || 0,
    root: res.root || "",
    entries: res.entries || [],
    active: res.active || [],
  };
}

/**
 * Round 30: reconcile the live map with the engine's snapshot. This is
 * what makes the page truthful when it is opened after a batch was
 * queued — progress events are only heard while the page is open, so
 * without the snapshot every waiting episode showed as
 * "downloading · 0/? segments". Locally-started downloads the engine
 * has not confirmed yet (grant request still in flight) are kept.
 */
function syncActive(snapshot) {
  const seen = new Set();
  for (const a of snapshot) {
    const id = String(a.id);
    seen.add(id);
    const prev = active.get(id) || {};
    active.set(id, {
      ...prev,
      state: a.state,
      done: a.done ?? prev.done ?? 0,
      total: a.total ?? prev.total ?? 0,
      bytes: a.bytes ?? prev.bytes ?? 0,
      doneBytes: a.done_bytes ?? prev.doneBytes ?? 0,
      speed: a.state === "downloading" ? prev.speed || a.speed_bps || 0 : 0,
      lastAt: prev.lastAt || Date.now(),
      meta: a.meta || prev.meta,
      confirmed: true,
      addedAt: prev.addedAt || Date.now(),
    });
  }
  for (const [id, p] of [...active]) {
    if (seen.has(id)) continue;
    // Confirmed before, gone now: it finished or failed — the entries
    // list carries the result. Unconfirmed entries are still starting.
    if (p.confirmed || Date.now() - (p.addedAt || 0) > 60000) active.delete(id);
  }
}

/** Downloads grouped the way the catalogue is browsed: anime, then episodes. */
function groupByAnime(entries) {
  const groups = new Map();
  for (const e of entries) {
    const key = String(e.animeId ?? e.animeTitle ?? "unknown");
    if (!groups.has(key)) {
      groups.set(key, { key, animeId: e.animeId, title: e.animeTitle || "Unknown anime", poster: e.poster, items: [] });
    }
    groups.get(key).items.push(e);
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.items.sort((a, b) => (a.epNumber ?? 0) - (b.epNumber ?? 0));
    g.bytes = g.items.reduce((n, e) => n + (e.bytes || 0), 0);
  }
  return out.sort((a, b) => String(b.items[0].downloadedAt).localeCompare(String(a.items[0].downloadedAt)));
}

/**
 * Resume an incomplete download (round 30): ask the API for a fresh
 * grant first (the stored one may have expired) and restart the same
 * folder with it, so saved segments are skipped; if that fails, fall
 * back to the engine's stored-grant resume. Either way the download
 * continues from the saved point, never from zero.
 */
export async function resumeEntry(entry) {
  const id = String(entry.id);
  const meta = {
    animeId: entry.animeId,
    animeTitle: entry.animeTitle,
    poster: entry.poster,
    slug: entry.slug,
    epId: entry.epId,
    epNumber: entry.epNumber,
    epTitle: entry.epTitle,
    track: entry.track || "sub",
    quality: entry.quality || QUALITY,
  };
  active.set(id, {
    state: "queued",
    done: entry.done || 0,
    total: entry.segments || 0,
    bytes: entry.bytes || 0,
    doneBytes: entry.bytes || 0,
    speed: 0,
    lastAt: Date.now(),
    meta,
    addedAt: Date.now(),
    confirmed: false,
  });
  repaint?.(false);

  if (entry.epId && auth.isSignedIn()) {
    try {
      const grant = await api.requestDownload(entry.epId, meta.track, meta.quality);
      const subLangs = entry.grant?.subLangs || DEFAULTS.subLangs;
      // The grabber reads the quality off the grant alone (round 54):
      // if the server ever omits it, the chosen quality rides along so
      // the rendition saved is the one the size estimate promised.
      const res = await window.desktop.downloadStart(
        { ...grant, quality: grant.quality || meta.quality, subLangs },
        meta,
        id
      );
      if (res && res.ok === false) throw new Error(res.error || "could not resume");
      return { ok: true };
    } catch {
      // Fall through to the stored grant.
    }
  }
  try {
    const res = await window.desktop.downloadResume(id);
    if (res && res.ok) return { ok: true };
  } catch {
    /* reported below */
  }
  active.delete(id);
  repaint?.(true);
  toast("Could not resume that download — check your connection and try again");
  return { ok: false };
}

export async function startDownload(ep, anime, opts = {}) {
  if (!auth.isSignedIn()) {
    openSignIn("Sign in to download episodes for offline watching.");
    return { ok: false };
  }
  const track = opts.track || (ep.has_sub === false && ep.has_dub ? "dub" : "sub");
  const quality = QUALITIES.includes(opts.quality) ? opts.quality : DEFAULTS.quality;
  const subLangs = Array.isArray(opts.subLangs) ? opts.subLangs : DEFAULTS.subLangs;

  const existing = (await window.desktop.downloadList().catch(() => null))?.entries || [];
  if (existing.some((e) => e.epId === ep.id && e.track === track && e.quality === quality && e.ready)) {
    if (!opts.quiet) toast("That episode is already downloaded");
    return { ok: false, already: true };
  }
  // Round 30: an incomplete copy of this episode resumes from its
  // saved segments instead of starting a second download from zero.
  const incomplete = existing.find(
    (e) => e.epId === ep.id && e.track === track && e.quality === quality && !e.ready && e.state
  );
  if (incomplete) {
    if (!opts.quiet) toast("Resuming that download from where it stopped");
    return resumeEntry(incomplete);
  }

  let grant;
  try {
    grant = await api.requestDownload(ep.id, track, quality);
  } catch (e) {
    toast(e.message || "Could not start the download");
    return { ok: false };
  }
  const id = String(grant.download_id);
  active.set(id, {
    // "queued" (Waiting) until the engine reports it actually
    // downloading — with a batch, most episodes wait (round 30).
    state: "queued",
    done: 0,
    total: 0,
    bytes: 0,
    doneBytes: 0,
    speed: 0,
    lastAt: Date.now(),
    addedAt: Date.now(),
    confirmed: false,
    meta: {
      animeTitle: anime?.title,
      poster: anime?.poster,
      epId: ep.id,
      epNumber: ep.number,
      epTitle: ep.title,
      track,
      quality,
    },
  });
  repaint?.(false);
  // `subLangs` rides along with the grant: the grabber downloads only those
  // tracks, in this order, and treats the first as the one to show by default.
  // The chosen quality rides along too when the grant omits it (round 54):
  // the grabber reads quality off the grant alone, and a missing one means
  // "no limit" there — the tallest rendition whatever chip was picked,
  // which is not what the size estimate promised. A quality the server
  // does send stays authoritative.
  const res = await window.desktop
    .downloadStart(
      { ...grant, quality: grant.quality || quality, subLangs },
      {
        animeId: anime?.id,
        animeTitle: anime?.title,
        poster: anime?.poster,
        slug: anime?.slug,
        epId: ep.id,
        epNumber: ep.number,
        epTitle: ep.title,
        track,
        quality,
      }
    )
    .catch(() => null);
  if (!res || res.ok === false) {
    active.delete(id);
    repaint?.(false);
    if (!opts.quiet) toast("Could not start the download");
    return { ok: false };
  }
  if (!opts.quiet) toast("Download started");
  return { ok: true };
}

/* --------------------------------- options --------------------------------- */

/** Which subtitle languages the server actually offers for this episode + track. */
function subLangsFrom(resp) {
  const seen = new Map();
  for (const source of resp?.sources || []) {
    for (const s of source.subtitles || []) {
      const lang = String(s.lang || "").toLowerCase();
      if (!lang || seen.has(lang)) continue;
      seen.set(lang, { lang, label: s.label || lang.toUpperCase() });
    }
  }
  const all = [...seen.values()];
  // English first: it is both the default pick and the one shown during playback.
  all.sort((a, b) => (a.lang === DEFAULT_SUB_LANG ? -1 : b.lang === DEFAULT_SUB_LANG ? 1 : 0));
  return all;
}

/* --------------------------- size estimate (r53) --------------------------- */

/* What each quality will roughly cost on disk, shown on the quality
   chips before anything downloads. The download grant is a playback
   source (see anifam-core downloads.rs), so the estimate reads the
   same stream the grabber will: the play response the dialog already
   fetches for subtitle languages names the HLS master, each variant
   in it declares a BANDWIDTH, and one variant playlist's EXTINF lines
   sum to the episode's duration. Estimated bytes per quality =
   bitrate of the variant the grabber would pick for that quality
   (pick_variant's rule, mirrored below) × duration / 8.
   BANDWIDTH is a peak rate, so where a master also declares
   AVERAGE-BANDWIDTH that is used instead — it tracks the real file
   size far more closely. A variant with no declared bitrate, a
   master that is really a lone media playlist, or any fetch failure
   yields no number at all rather than an invented one.

   Round 54: plenty of sources carry a SINGLE rendition (probed live
   2026-12-14: e.g. a lone 1080p variant at 5.3 Mbps, ~934 MB an
   episode — the exact figure in the user's screenshot, identical on
   the 360p and 720p chips). pick_variant's fallback then saves that
   same file for every quality, so the estimate was truthful and the
   label was not: "360p · ~934 MB" reads as a bug. The estimate now
   also reports WHICH rendition each quality will save and which
   renditions the source has, so the dialog can say so plainly
   instead of pretending the chips differ. The same applies in
   miniature when a chip has no exact rendition (480p saving the
   360p file, 1080p saving a 720p-only source's file). */
const sizeCache = new Map(); // `${epId}:${track}` -> Promise<Estimate|null>
// Estimate: { bytes: Map<quality, bytes|null>,
//             saved: Map<quality, {height, url}>,
//             renditions: number[] }  // distinct labelled heights, tallest first

/** `KEY=VALUE,KEY="QUOTED VALUE"` attribute lists, as in the grabber. */
function parseAttrs(line) {
  const out = {};
  for (const m of line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) {
    out[m[1]] = m[2].replace(/^"|"$/g, "");
  }
  return out;
}

/** The variants a master playlist declares, URLs resolved against it. */
function parseVariants(master, baseUrl) {
  const lines = master.split("\n").map((l) => l.trim());
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith("#"));
    if (!uri) continue;
    let url;
    try {
      url = new URL(uri, baseUrl).href;
    } catch {
      continue;
    }
    const attrs = parseAttrs(lines[i]);
    const height = Number((attrs.RESOLUTION || "").split("x")[1]) || 0;
    const bitrate = Number(attrs["AVERAGE-BANDWIDTH"]) || Number(attrs.BANDWIDTH) || 0;
    variants.push({ url, height, bitrate });
  }
  return variants;
}

/** The variant the grabber saves for a quality: tallest at or under
    it, else the tallest there is (anifam-core `pick_variant`). */
function pickVariantFor(variants, quality) {
  const under = variants.filter((v) => v.height <= quality);
  const pool = under.length ? under : variants;
  return pool.reduce((a, b) => (b.height > a.height ? b : a), pool[0]);
}

/** Playlist text through the same proxy route playback uses, so the
    CDN sees the media headers it asked for. Bounded: an estimate
    that hangs is worse than none. */
async function fetchPlaylist(url) {
  const proxied = (await window.__anifamProxy?.urlFor(url)) || url;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 12000);
  try {
    const res = await fetch(proxied, { signal: abort.signal });
    if (!res.ok) throw new Error(`playlist ${res.status}`);
    return { text: await res.text(), url: proxied };
  } finally {
    clearTimeout(timer);
  }
}

/** Per-quality estimate for one episode (see Estimate above), or null. */
async function estimateFromPlay(resp) {
  const source = (resp?.sources || []).find((s) => s.kind === "hls" && s.url);
  if (!source) return null;
  try {
    window.desktop?.setMediaHeaders(new URL(source.url).host, source.media_headers || {});
  } catch {
    return null;
  }
  const master = await fetchPlaylist(source.url);
  const variants = parseVariants(master.text, master.url);
  if (!variants.length) return null;
  // Duration is the same on every rendition; read it off the tallest
  // one's playlist, falling back to another variant if that fails.
  let duration = 0;
  const candidates = [...new Set([pickVariantFor(variants, QUALITY).url, variants[0].url])];
  for (const url of candidates) {
    try {
      const media = await fetchPlaylist(url);
      duration = [...media.text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((n, m) => n + Number(m[1]), 0);
      if (duration > 0) break;
    } catch {
      /* try the next candidate */
    }
  }
  if (!(duration > 0)) return null;
  const bytes = new Map();
  const saved = new Map();
  for (const q of QUALITIES) {
    const v = pickVariantFor(variants, q);
    bytes.set(q, v.bitrate > 0 ? Math.round((v.bitrate * duration) / 8) : null);
    saved.set(q, { height: v.height, url: v.url });
  }
  const renditions = [...new Set(variants.map((v) => v.height).filter((h) => h > 0))].sort(
    (a, b) => b - a
  );
  return { bytes, saved, renditions };
}

/** Cached estimate for an episode + track; failures are not cached,
    so reopening the dialog retries instead of remembering a blip. */
function estimateSizes(epId, track, playPromise) {
  const key = `${epId}:${track}`;
  if (!sizeCache.has(key)) {
    const promise = playPromise.then(estimateFromPlay).catch(() => null);
    sizeCache.set(key, promise);
    promise.then((sizes) => {
      if (!sizes && sizeCache.get(key) === promise) sizeCache.delete(key);
    });
  }
  return sizeCache.get(key);
}

/** Asks for audio track, quality and subtitle languages before anything downloads. */
export function openDownloadOptions(ep, anime) {
  openDownloadForm([ep], anime);
}

/** The same form, with a checklist, so a whole season can be queued in one go. */
export function openDownloadPicker(episodes, anime) {
  openDownloadForm(episodes, anime);
}

/** Audio tracks a single episode can be fetched in. */
function tracksFor(ep) {
  return [...(ep.has_sub !== false ? ["sub"] : []), ...(ep.has_dub ? ["dub"] : [])];
}

// Grant requests for a batch run 3 at a time; the engine itself runs at
// most 2 episode downloads at once and queues the rest as Waiting
// (round 30), so queueing a season no longer splits the bandwidth
// sixteen ways.
const MAX_PARALLEL = 3;

function openDownloadForm(episodes, anime) {
  if (!auth.isSignedIn()) {
    openSignIn("Sign in to download episodes for offline watching.");
    return;
  }
  if (!episodes.length) return;

  const many = episodes.length > 1;
  const usable = [...new Set(episodes.flatMap(tracksFor))];
  let track = usable[0] || "sub";
  let quality = DEFAULTS.quality;
  let subsOn = true;
  let langs = null;
  let askedTrack = null;
  // Round 53: per-quality size estimate for the current track —
  // undefined while it is being worked out, null when there is no
  // honest number, else an Estimate (bytes + saved rendition per
  // quality, round 54).
  let sizes = undefined;
  const chosen = new Set(DEFAULTS.subLangs);
  const langCache = new Map();
  const sizesByTrack = new Map();
  const playByTrack = new Map();

  /* One episode stands in for the rest: a season carries the same
     subtitle files and near-identical rendition bitrates on every
     episode, so the language list and the size estimate both read
     the first episode that has the chosen track. The play response
     is fetched once per track and shared by the two. */
  const sampleFor = (t) => episodes.find((e) => tracksFor(e).includes(t)) || episodes[0];
  function playFor(t) {
    if (!playByTrack.has(t)) playByTrack.set(t, api.play(sampleFor(t).id, t));
    return playByTrack.get(t);
  }

  /** A row of choices where exactly one stays lit. */
  function segmented(items, initial, onPick) {
    const row = el("div", { class: "opt-pills" });
    const btns = new Map();
    for (const it of items) {
      const b = el(
        "button",
        {
          class: `opt-pill${it.value === initial ? " on" : ""}`,
          type: "button",
          "data-value": String(it.value),
        },
        el("span", { class: "opt-pill-label" }, it.label)
      );
      b.onclick = () => {
        if (b.classList.contains("on")) return;
        for (const other of btns.values()) other.classList.remove("on");
        b.classList.add("on");
        onPick(it.value);
      };
      btns.set(it.value, b);
      row.append(b);
    }
    return row;
  }

  /* ------------------------- episode checklist (many) ------------------------ */

  /* Nothing starts ticked: which episodes someone wants is theirs to say, and a
     season that arrives fully selected makes it one slip of the wheel to queue
     the lot. "Select all" is one press away for the times that is the answer.
     A single-episode dialog has no checklist to tick, so its one box is on. */
  const boxes = episodes.map(() => el("input", { type: "checkbox", checked: !many }));
  const picks = episodes.map((ep, i) =>
    el(
      "label",
      { class: "pick" },
      boxes[i],
      el("span", { class: "pick-box", html: icon("check", 12) }),
      el("span", { class: "pick-no" }, ep.number ?? "–"),
      el("span", { class: "pick-name" }, ep.title || `Episode ${ep.number}`),
      el(
        "span",
        { class: "pick-tags", "data-ep": String(ep.id) },
        tracksFor(ep).map((t) => el("span", { class: "pick-tag" }, t.toUpperCase()))
      )
    )
  );

  const countEl = el("span", { class: "pick-count" });
  const pickList = el("div", { class: "pick-list" }, many ? picks : []);
  const error = el("div", { class: "form-error", hidden: true });
  const goBtn = el("button", { class: "btn primary", type: "button" }, "Download");
  const summary = el("div", { class: "dlf-sum" });
  // Round 53: the estimated-size line under the quality chips. Its
  // height is reserved from the first paint (round 46 pattern) so the
  // dialog does not jump when the estimate lands.
  const sizeLine = el("div", { class: "dl-size-line" }, "Estimating size…");
  // Round 54: the hint under it names the renditions the source
  // actually has once the estimate lands (see paintSizes).
  const qualityHint = el(
    "div",
    { class: "fhint" },
    "Saves the best rendition up to this height. Sizes are estimates."
  );

  /** What the queued job will actually be, so the choice is visible before the press. */
  function paintSummary() {
    const on = boxes.filter((b) => b.checked).length;
    const bits = [];
    if (many) bits.push(`${on} selected`);
    bits.push(`${quality}p`);
    if (usable.length > 1) bits.push(track.toUpperCase());
    // "SUB" above is the audio track, so name the subtitle languages instead.
    if (!subsOn || !chosen.size) bits.push("no subs");
    else {
      const langs = [...chosen].map((l) => l.toUpperCase());
      bits.push(langs.slice(0, 2).join(" ") + (langs.length > 2 ? " +" : ""));
    }
    summary.textContent = bits.join(" · ");
    paintSizeLine(on);
  }

  /** Round 53: what the current choice will roughly cost on disk —
      per episode, and the total for everything ticked. Round 54:
      when the chip has no exact rendition, the line names the file
      that will really be saved ("360p → saves 1080p file · …"), so
      identical sizes across chips read as the source's doing, not
      a bug. */
  function paintSizeLine(on = boxes.filter((b) => b.checked).length) {
    if (sizes === undefined) {
      sizeLine.textContent = "Estimating size…";
      return;
    }
    const per = sizes?.bytes.get(quality);
    if (!per) {
      sizeLine.textContent = "Size estimate unavailable.";
      return;
    }
    const saved = sizes.saved.get(quality);
    let label = `${quality}p`;
    if (saved && saved.height !== quality) {
      label =
        saved.height > 0
          ? `${quality}p → saves ${saved.height}p file`
          : `${quality}p → same file at every quality`;
    }
    if (!many) {
      sizeLine.textContent =
        label === `${quality}p`
          ? `~${fmtBytes(per)} for this episode at ${quality}p`
          : `${label} · ~${fmtBytes(per)} for this episode`;
    } else if (on === 0) sizeLine.textContent = `${label} · ~${fmtBytes(per)} each`;
    else if (on === 1) sizeLine.textContent = `${label} · ~${fmtBytes(per)} each · 1 episode ~${fmtBytes(per)} total`;
    else sizeLine.textContent = `${label} · ~${fmtBytes(per)} each · ${on} episodes ~${fmtBytes(per * on)} total`;
  }

  /** Round 53: size lives in one place only — the line under the
      quality chips; the chips themselves stay clean labels.
      Round 54: the hint under it states which renditions this
      source offers, so a single-rendition source (every quality
      saving the same file) is explained before the size is read. */
  function paintSizes() {
    if (sizes) {
      const r = sizes.renditions;
      qualityHint.textContent =
        r.length === 1
          ? `Only ${r[0]}p is available from this source, so every quality saves the same file. Sizes are estimates.`
          : r.length > 1
            ? `Available renditions: ${r.map((h) => `${h}p`).join(" · ")}. Sizes are estimates.`
            : "This source does not label its renditions, so every quality saves the same file. Sizes are estimates.";
    } else {
      qualityHint.textContent = "Saves the best rendition up to this height. Sizes are estimates.";
    }
    paintSizeLine();
  }

  /** Round 53: work out the current track's sizes without holding
      the dialog up; a track switch mid-flight just drops the answer. */
  async function loadSizes(t) {
    if (sizesByTrack.has(t)) {
      sizes = sizesByTrack.get(t);
      paintSizes();
      return;
    }
    sizes = undefined;
    paintSizes();
    const result = await estimateSizes(sampleFor(t).id, t, playFor(t));
    sizesByTrack.set(t, result);
    if (track !== t) return;
    sizes = result;
    paintSizes();
  }

  function paintCount() {
    const on = boxes.filter((b) => b.checked).length;
    countEl.textContent = `${on} of ${episodes.length} selected`;
    goBtn.textContent = on > 1 ? `Download ${on} episodes` : "Download";
    goBtn.disabled = on === 0;
    paintSummary();
  }
  const setAll = (on) => {
    // Episodes already on disk stay unticked: re-fetching them is never what
    // "select all" is meant to do.
    boxes.forEach((b) => {
      if (on && b.dataset.have) return;
      b.checked = on;
    });
    paintCount();
  };
  boxes.forEach((b) => b.addEventListener("change", paintCount));

  const langBox = el("div", { class: "opt-langs" });
  const subsSwitch = el("button", {
    class: "opt-switch",
    type: "button",
    role: "switch",
    "aria-checked": "true",
    "aria-label": "Download subtitles",
  });
  subsSwitch.append(el("i"));
  subsSwitch.onclick = () => {
    subsOn = !subsOn;
    subsSwitch.setAttribute("aria-checked", String(subsOn));
    paintLangs();
    paintSummary();
  };

  function paintLangs() {
    clear(langBox);
    if (!subsOn) return;
    if (langs === null) {
      // Round 46: reserve the loaded list's height (two rows of
      // language chips) so the dialog does not grow/jump when the
      // languages land.
      langBox.append(
        el("div", { class: "opt-hint" }, "Checking available subtitle languages…"),
        el("div", { class: "opt-lang sk" }), el("div", { class: "opt-lang sk" }),
        el("div", { class: "opt-lang sk" }), el("div", { class: "opt-lang sk" })
      );
      return;
    }
    if (!langs.length) {
      langBox.append(el("div", { class: "opt-hint" }, "This episode has no subtitle files to download."));
      return;
    }
    for (const l of langs) {
      const box = el("input", { type: "checkbox" });
      box.checked = chosen.has(l.lang);
      box.onchange = () => {
        box.checked ? chosen.add(l.lang) : chosen.delete(l.lang);
        paintSummary();
      };
      langBox.append(el("label", { class: "opt-lang" }, box, el("span", {}, l.label)));
    }
  }

  async function loadLangs(t) {
    askedTrack = t;
    if (langCache.has(t)) {
      langs = langCache.get(t);
      paintLangs();
      return;
    }
    langs = null;
    paintLangs();
    let list;
    try {
      list = subLangsFrom(await playFor(t));
    } catch {
      // Without a language list the English default is still the right guess;
      // the grabber just skips it if this episode has no English track.
      list = [{ lang: DEFAULT_SUB_LANG, label: "English" }];
    }
    langCache.set(t, list);
    if (askedTrack !== t) return;
    langs = list;
    paintLangs();
  }

  goBtn.onclick = async () => {
    const picked = episodes.filter((_, i) => boxes[i].checked);
    if (!picked.length) return;
    error.hidden = true;
    goBtn.disabled = true;
    goBtn.textContent = "Starting...";

    const queue = picked.slice();
    let started = 0;
    let already = 0;
    let failed = 0;
    const run = async () => {
      while (queue.length) {
        const ep = queue.shift();
        const res = await startDownload(ep, anime, {
          // An episode without the chosen audio track falls back to the one it has.
          track: tracksFor(ep).includes(track) ? track : undefined,
          quality,
          subLangs: subsOn ? [...chosen] : [],
          quiet: true,
        });
        if (res.ok) started++;
        else if (res.already) already++;
        else failed++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, run));

    if (!started) {
      error.textContent = already ? "Everything you picked is already saved." : "Could not start the download.";
      error.hidden = false;
      paintCount();
      return;
    }
    closeModal();
    flashStarted(started, { already, failed });
  };

  const audioRow =
    usable.length > 1
      ? el(
          "div",
          { class: "opt-field" },
          el("div", { class: "opt-label" }, "Audio"),
          segmented(
            usable.map((t) => ({ value: t, label: t.toUpperCase() })),
            track,
            (t) => {
              track = t;
              loadLangs(t);
              loadSizes(t);
              paintSummary();
            }
          )
        )
      : null;

  const qualityPills = segmented(
    QUALITIES.map((q) => ({ value: q, label: `${q}p` })),
    quality,
    (q) => {
      quality = q;
      paintSummary();
    }
  );
  const qualityRow = el(
    "div",
    { class: "opt-field" },
    el("div", { class: "opt-label" }, "Quality"),
    qualityPills,
    sizeLine,
    qualityHint
  );

  const subsRow = el(
    "div",
    { class: "opt-field" },
    el(
      "div",
      { class: "opt-label" },
      "Subtitles",
      el("span", { class: "opt-note" }, many ? "with every episode" : "with this episode"),
      el("span", { class: "grow" }),
      subsSwitch
    ),
    langBox
  );

  const dlg = el(
    "div",
      { class: `modal dl-options${many ? " wide" : ""}`, role: "dialog", "aria-modal": "true" },
      el(
        "div",
        { class: "dl-opt-head" },
        el("h2", { class: "m-title" }, many ? "Download episodes" : "Download episode"),
        el(
          "p",
          { class: "m-sub" },
          many
            ? `${anime?.title || "This anime"} · ${episodes.length} episodes`
            : `${anime?.title || "This anime"} · ${epLabelFor(episodes[0].number, episodes[0].title)}`
        )
      ),
      el(
        "div",
        { class: "dl-opt-body" },
        many
          ? el(
              "div",
              { class: "opt-field" },
              el(
                "div",
                { class: "opt-label" },
                "Episodes",
                countEl,
                el("span", { class: "grow" }),
                el("button", { class: "link-btn", type: "button", onclick: () => setAll(true) }, "Select all"),
                el("button", { class: "link-btn", type: "button", onclick: () => setAll(false) }, "Clear")
              ),
              pickList
            )
          : null,
        audioRow,
        qualityRow,
        subsRow,
        error
      ),
      el(
        "div",
        { class: "dl-opt-foot" },
        summary,
        el("span", { class: "grow" }),
        el("button", { class: "btn small", type: "button", onclick: () => closeModal() }, "Cancel"),
        goBtn
      )
  );

  openModal(dlg);

  loadLangs(track);
  loadSizes(track);
  paintCount();
  if (many) markAlreadySaved().then(paintCount);
}

/**
 * One short beat after the press: the tick draws itself, holds for a moment,
 * and the page comes back. Long enough to register, short enough not to block.
 */
function flashStarted(count, { already = 0, failed = 0 } = {}) {
  const done = count === 1 ? "Download started" : `${count} downloads queued`;
  const extra = [already ? `${already} already saved` : null, failed ? `${failed} failed` : null]
    .filter(Boolean)
    .join(" · ");

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    toast(done + (extra ? ` · ${extra}` : ""));
    return;
  }

  const tick = el("div", { class: "df-disc" });
  tick.innerHTML =
    '<svg viewBox="0 0 52 52" aria-hidden="true"><circle class="df-ring" cx="26" cy="26" r="23"/><path class="df-tick" d="M15 27.5 22.5 35 37 19.5"/></svg>';

  const node = el(
    "div",
    { class: "dl-flash", role: "status" },
    tick,
    el("div", { class: "df-text" }, done),
    extra ? el("div", { class: "df-sub" }, extra) : null
  );
  document.body.append(node);
  requestAnimationFrame(() => node.classList.add("in"));
  setTimeout(() => {
    node.classList.remove("in");
    setTimeout(() => node.remove(), 240);
  }, 1500);
}

/** Unticks episodes that are already on disk, and says so on the row. */
async function markAlreadySaved() {
  const entries = (await window.desktop.downloadList().catch(() => null))?.entries || [];
  const have = new Set(entries.filter((e) => e.ready).map((e) => String(e.epId)));
  if (!have.size) return;
  for (const tags of document.querySelectorAll(".dl-options .pick-tags[data-ep]")) {
    if (!have.has(tags.dataset.ep)) continue;
    const box = tags.closest(".pick")?.querySelector("input");
    if (box) {
      box.checked = false;
      box.dataset.have = "1";
    }
    clear(tags);
    tags.append(el("span", { class: "pick-tag have" }, "SAVED"));
  }
}

/* ----------------------------------- view ---------------------------------- */

/**
 * Round 37: the downloaded-episode queue for the player's Next/Previous,
 * resolved from the local download library — never the online details
 * page (which may not be loaded, or may name a different series).
 * Returns { port, queue } with queue in Downloads-page order across
 * series (see queue-logic.js); empty when the backend is unavailable.
 */
export async function downloadedQueueData(trackPref) {
  const { port, entries } = await fetchEntries().catch(() => ({ port: 0, entries: [] }));
  return { port, queue: port ? sortDownloadedQueue(entries, trackPref) : [] };
}

/** A downloaded entry ready for playOffline (loopback source attached). */
export function withOfflineSource(entry, port) {
  return { ...entry, offline: offlineSource(entry, port) };
}

function offlineSource(entry, port) {
  const base = `http://127.0.0.1:${port}/${entry.id}/`;
  return {
    kind: "hls",
    url: base + (entry.playlist || "index.m3u8"),
    server: "Downloaded",
    media_headers: {},
    // The port is picked at launch, so subtitle URLs are built here, not stored.
    subtitles: (entry.subtitles || []).map((s) => ({ ...s, url: base + s.file })),
    skip: entry.skip || null,
    duration: entry.duration || null,
  };
}

/** "Episode 4" is already the label, so only add a title that says something more. */
function epLabelFor(n, title) {
  const base = n ? `Episode ${n}` : "";
  if (!title || title === base) return base;
  return base ? `${base} · ${title}` : title;
}

/**
 * One in-flight or parked download (round 30 states): downloading
 * (live percent, size, speed), Waiting (queued for a slot), Paused,
 * Failed (error shown, Resume continues from saved segments) and
 * Interrupted (app restarted mid-download). The bar fill and meta line
 * carry classes so progress ticks can update them in place — a full
 * list rebuild per tick would kill the bar's smooth transition.
 * `queuePos` is the 1-based place among waiting downloads.
 */
function progressCard(id, p, onPause, onResume, onCancel, queuePos = 0) {
  const meta = p.meta || {};
  const epLabel = meta.epNumber ? epLabelFor(meta.epNumber, meta.epTitle) : "Preparing…";
  const waiting = p.state === "queued";
  const resumable = p.state === "paused" || p.state === "error" || p.state === "interrupted";
  return el(
    "div",
    {
      class: `dl-card busy ${p.state === "queued" ? "queued" : p.state}`,
      "data-dl-id": id,
      "data-dl-state": p.state,
    },
    meta.poster
      ? img(api.assetUrl(meta.poster), meta.animeTitle, "dl-thumb")
      : el("div", { class: "dl-thumb placeholder", html: icon("download", 20) }),
    el(
      "div",
      { class: "dl-body" },
      el("div", { class: "dl-title" }, meta.animeTitle || "Downloading"),
      el("div", { class: "dl-sub" }, epLabel),
      waiting && !p.done
        ? el("div", { class: "bar queued", role: "progressbar", "aria-label": "Waiting" }, el("i"))
        : el("div", { class: "bar" }, el("i", { class: "dl-fill", style: `width:${pctOf(p).toFixed(1)}%` })),
      el("div", { class: "dl-meta dl-progress-meta" }, progressMeta(p, queuePos))
    ),
    el(
      "div",
      { class: "dl-actions" },
      resumable
        ? el("button", { class: "btn small", onclick: onResume, html: `${icon("play", 12)} Resume` })
        : el("button", { class: "btn small", onclick: onPause, html: `${icon("pause", 12)} Pause` }),
      el("button", { class: "btn small danger", onclick: onCancel }, "Cancel")
    )
  );
}

/**
 * Update a card's bar + status line in place for a progress tick.
 * Returns false when the card is missing or its state changed (the
 * caller then does a structural render).
 */
function updateCardInPlace(cardEl, p, queuePos = 0) {
  if (!cardEl || cardEl.dataset.dlState !== p.state) return false;
  const fill = cardEl.querySelector(".dl-fill");
  if (fill) fill.style.width = `${pctOf(p).toFixed(1)}%`;
  const metaEl = cardEl.querySelector(".dl-progress-meta");
  if (metaEl) metaEl.textContent = progressMeta(p, queuePos);
  return true;
}

function animeTile(group, onOpen) {
  return el(
    "button",
    { class: "dl-anime", onclick: onOpen },
    group.poster
      ? img(api.assetUrl(group.poster), group.title, "dl-thumb")
      : el("div", { class: "dl-thumb placeholder", html: icon("play", 20) }),
    el(
      "div",
      { class: "dl-body" },
      el("div", { class: "dl-title" }, group.title),
      el(
        "div",
        { class: "dl-meta" },
        `${group.items.length} episode${group.items.length === 1 ? "" : "s"} · ${fmtBytes(group.bytes)}`
      )
    ),
    el("span", { class: "mi-arrow" }, "›")
  );
}

function episodeRow(entry, onPlay, onDelete) {
  const meta = [
    entry.quality ? `${entry.quality}p` : null,
    entry.track ? entry.track.toUpperCase() : null,
    fmtBytes(entry.bytes),
  ]
    .filter(Boolean)
    .join(" · ");

  return el(
    "div",
    { class: "dl-ep" },
    el("div", { class: "dl-ep-no" }, entry.epNumber ?? "–"),
    el(
      "div",
      { class: "dl-body" },
      el("div", { class: "dl-ep-title" }, epLabelFor(entry.epNumber, entry.epTitle) || "Episode"),
      el("div", { class: "dl-meta" }, meta),
      entry.keepUntil ? el("div", { class: "dl-meta" }, `Available until ${fmtDay(entry.keepUntil)}`) : null
    ),
    el(
      "div",
      { class: "dl-actions" },
      el("button", { class: "btn small", onclick: onPlay }, "▶  Play"),
      el("button", { class: "btn small danger", onclick: onDelete }, "Delete")
    )
  );
}

/**
 * Bulk controls for downloads in flight or parked (round 22, item 6;
 * round 30 adds waiting/failed counts and Resume all / Cancel all
 * covering parked downloads too). One row above the cards — a plain
 * count of each state, then Pause all / Resume all / Cancel all.
 * Cancel all asks first, with the same small-modal pattern as clearing
 * Continue Watching — a batch is a lot to lose to one stray press.
 * Returns null when nothing is in flight or parked.
 */
function bulkActionsRow(render, incomplete) {
  const parked = incomplete.filter((e) => !active.has(String(e.id)));
  if (!active.size && !parked.length) return null;
  const counts = { downloading: 0, queued: 0, paused: 0, failed: 0, interrupted: 0 };
  for (const p of active.values()) if (counts[p.state] != null) counts[p.state]++;
  for (const e of parked) {
    if (e.state === "paused") counts.paused++;
    else if (e.state === "error") counts.failed++;
    else counts.interrupted++;
  }
  const summary = [
    counts.downloading ? `${counts.downloading} downloading` : null,
    counts.queued ? `${counts.queued} waiting` : null,
    counts.paused ? `${counts.paused} paused` : null,
    counts.failed ? `${counts.failed} failed` : null,
    counts.interrupted ? `${counts.interrupted} interrupted` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const pauseBtn = el(
    "button",
    { class: "btn small", type: "button", disabled: !(counts.downloading || counts.queued) },
    "Pause all"
  );
  const resumeBtn = el(
    "button",
    { class: "btn small", type: "button", disabled: !(counts.paused || counts.failed || counts.interrupted) },
    "Resume all"
  );
  const cancelBtn = el("button", { class: "btn small danger", type: "button" }, "Cancel all");
  const lock = () => [pauseBtn, resumeBtn, cancelBtn].forEach((b) => (b.disabled = true));

  pauseBtn.onclick = async () => {
    const ids = [...active.entries()]
      .filter(([, p]) => p.state === "downloading" || p.state === "queued")
      .map(([id]) => id);
    if (!ids.length) return;
    lock();
    const results = await Promise.allSettled(ids.map((id) => window.desktop.downloadPause(id)));
    let done = 0;
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") return;
      done++;
      const cur = active.get(ids[i]);
      if (cur) active.set(ids[i], { ...cur, state: "paused", speed: 0 });
    });
    toast(`Paused ${done} download${done === 1 ? "" : "s"}`);
    render();
  };

  resumeBtn.onclick = async () => {
    lock();
    let done = 0;
    // Paused live grabs unpause in place; parked ones resume from
    // their saved segments (fresh grant when possible).
    for (const [id, p] of [...active]) {
      if (p.state !== "paused") continue;
      const res = await window.desktop.downloadResume(id).catch(() => null);
      if (res?.ok) {
        active.set(id, { ...p, state: "downloading" });
        done++;
      }
    }
    const inOrder = [...parked].sort(
      (a, b) => (a.epNumber ?? 1e9) - (b.epNumber ?? 1e9)
    );
    for (const e of inOrder) {
      const res = await resumeEntry(e);
      if (res.ok) done++;
    }
    toast(`Resumed ${done} download${done === 1 ? "" : "s"}`);
    render();
  };

  cancelBtn.onclick = () => {
    // The ids the dialog counts are the ids it cancels — a download
    // that starts while the dialog is open is not swept up by it.
    const ids = [...active.keys(), ...parked.map((e) => String(e.id))];
    const n = ids.length;
    const go = el("button", { class: "btn primary", type: "button" }, "Cancel all");
    go.onclick = async () => {
      closeModal();
      lock();
      const results = await Promise.allSettled(
        ids.map(async (id) => {
          await window.desktop.downloadRemove(id);
          await api.releaseDownload(id).catch(() => {});
          active.delete(id);
        })
      );
      const done = results.filter((r) => r.status === "fulfilled").length;
      toast(`Cancelled ${done} download${done === 1 ? "" : "s"}`);
      render();
    };
    openModal(
      el(
        "div",
        { class: "modal small", role: "dialog", "aria-modal": "true" },
        el("h2", { class: "m-title" }, "Cancel all downloads?"),
        el(
          "p",
          { class: "m-sub" },
          `${n} download${n === 1 ? "" : "s"} in progress or paused will stop and ${n === 1 ? "its" : "their"} partial files will be removed. Episodes already downloaded stay saved.`
        ),
        el(
          "div",
          { class: "m-row right" },
          el("button", { class: "btn", type: "button", onclick: () => closeModal() }, "Keep downloading"),
          go
        )
      )
    );
  };

  return el(
    "div",
    { class: "dl-bulk" },
    el("span", { class: "dl-bulk-ico", html: icon("download", 16) }),
    el("span", { class: "dl-bulk-sum" }, summary),
    el("span", { class: "grow" }),
    pauseBtn,
    resumeBtn,
    cancelBtn
  );
}

export async function downloadsView(target, { play, animeId }) {
  clear(target);

  if (!auth.isSignedIn()) {
    lastCached = null;
    target.append(
      quietEmpty({
        iconName: "download",
        title: "Downloads need an account",
        sub: "Episodes are granted per account and kept for 30 days, so sign in to save them here.",
        actionLabel: "Sign in",
        onAction: () => openSignIn("Sign in to download episodes."),
      })
    );
    return;
  }

  // Round 93: no placeholder heading — on the empty page it flashed
  // above the quiet state, then vanished when the fetch landed.
  const headWrap = el("div", {});
  const body = el("div", { class: "dl-list" });
  target.append(headWrap, body);
  subscribe();

  /* Round 80: the heading element is reused across structural renders,
     only its children change. It carries .section's
     content-visibility, whose intrinsic-size estimate (360px) is far
     taller than the real heading (64px): a fresh heading built while
     the user is scrolled to the bottom of a long list inflated the
     page by ~324px and shoved the scroll position with it. The reused
     element keeps its remembered real height while offscreen. */
  let headEl = null;
  function setHead(children) {
    if (!headEl) headEl = el("div", { class: "section head-row" });
    headEl.replaceChildren(...children.filter(Boolean));
    if (headEl.parentNode !== headWrap) {
      clear(headWrap);
      headWrap.append(headEl);
    }
  }

  let booted = false;
  // The entries on disk only change when a download finishes, fails or is
  // deleted. Progress ticks (several a second now, round 30) update the
  // existing cards in place; a structural change (state flip, new or
  // finished download) re-renders from the cached entries, and done /
  // error / button actions fetch fresh.
  let cached = lastCached;
  let renderGen = 0;
  let repaintQueued = false;
  let repaintFull = false;
  let repaintToken = 0;
  let cardEls = new Map();
  // Round 80: state each progress card was last structurally rendered
  // with, including cards currently windowed out of the DOM. A tick
  // whose state differs (pause landed, a new download appeared) needs
  // a structural render even when that card is offscreen, or the bulk
  // row's counts would go stale.
  let cardStates = new Map();

  /* Round 80: windowed list (see virtual-list.js). Items are
     descriptors { key, height, render } built by render() below; the
     row element itself is only created when the row is near the
     viewport. Heights are the measured row heights (88px thumb +
     padding/borders for cards/tiles; the episode row grows a line
     when it carries an "Available until" date) and the module
     corrects them from the real row once rendered. cardEls tracks
     just the progress cards currently in the DOM, for tick updates. */
  currentVList?.destroy();
  const vlist = createVirtualList({
    container: body,
    estimateHeight: (item) => item.height,
    renderItem: (item) => item.render(),
    keyOf: (item) => item.key,
    onWindow: (rendered) => {
      cardEls = new Map();
      for (const [key, rec] of rendered) {
        if (key.startsWith("dl:")) cardEls.set(key.slice(3), rec.el);
      }
    },
  });
  currentVList = vlist;

  // Cards read in state order — downloading, waiting, paused — then by
  // episode number. (Map insertion order is event-arrival order, which
  // put waiting episodes above the downloading ones.)
  function sortedActive() {
    const rank = { downloading: 0, queued: 1, paused: 2 };
    return [...active.entries()].sort(
      (a, b) =>
        (rank[a[1].state] ?? 3) - (rank[b[1].state] ?? 3) ||
        (a[1].meta?.epNumber ?? 1e9) - (b[1].meta?.epNumber ?? 1e9)
    );
  }

  function queuePositions() {
    const pos = new Map();
    let n = 0;
    for (const [id, p] of sortedActive()) if (p.state === "queued") pos.set(id, ++n);
    return pos;
  }

  /** Progress-tick repaint: bar + status line only, no rebuild.
      Round 80: a card windowed out of the DOM is skipped — it is
      built from the live state when scrolled to — but a state change
      or a brand-new download still forces the structural render, so
      the bulk row and card order stay truthful. */
  function updateInPlace() {
    const pos = queuePositions();
    for (const [id, p] of active) {
      if (cardStates.get(id) !== p.state) return false;
      const card = cardEls.get(id);
      if (card && !updateCardInPlace(card, p, pos.get(id) || 0)) return false;
    }
    return true;
  }

  function scheduleRepaint(full) {
    repaintFull = repaintFull || full;
    if (repaintQueued) return;
    repaintQueued = true;
    const token = ++repaintToken;
    requestAnimationFrame(() => {
      if (token !== repaintToken || !body.isConnected) return; // superseded, or page left
      repaintQueued = false;
      const f = repaintFull;
      repaintFull = false;
      if (!f && booted && updateInPlace()) return;
      render(f);
    });
  }

  // Speed decay: if no progress event has arrived for a while the
  // transfer has stalled, and the shown speed must fall to 0 instead
  // of freezing at its last value.
  const decayTick = setInterval(() => {
    if (!body.isConnected) {
      clearInterval(decayTick);
      return;
    }
    const now = Date.now();
    let changed = false;
    for (const p of active.values()) {
      if (p.state === "downloading" && p.speed > 0 && now - (p.lastAt || 0) > 1200) {
        p.speed = p.speed < 1024 ? 0 : p.speed * 0.55;
        changed = true;
      }
    }
    if (changed) updateInPlace();
  }, 500);

  async function render(full = true) {
    // A direct render (button, bulk action, first paint) supersedes any
    // queued progress repaint, so a stale frame can never paint over it.
    repaintToken++;
    repaintQueued = false;
    repaintFull = false;
    const gen = ++renderGen;
    // Round 93: skeleton only when the local fetch is genuinely slow
    // and there is no cached paint — dl_list normally answers in a
    // few ms, so instant skeleton rows were pure flash.
    let skelTimer = null;
    if (!booted && !cached) {
      skelTimer = setTimeout(() => {
        if (gen === renderGen && !booted && body.isConnected) {
          clear(body);
          body.append(...skeletonRowItems(5));
        }
      }, 300);
    }

    if (full || !cached) {
      let fresh;
      try {
        fresh = await fetchEntries();
      } catch (e) {
        if (skelTimer) clearTimeout(skelTimer);
        if (gen !== renderGen) return;
        if (!booted) {
          clear(body);
          body.append(empty("Could not read your downloads: " + (e.message || e)));
        }
        return;
      }
      if (skelTimer) clearTimeout(skelTimer);
      // A newer render started while the fetch was in flight; it owns
      // the paint, this one must not overwrite it with older state.
      if (gen !== renderGen) return;
      syncActive(fresh.active);
      // Background refresh after a cached paint: identical snapshot
      // means the paint on screen is already truthful — repainting
      // would rebuild the empty state / rows for nothing.
      if (booted && cached && JSON.stringify(fresh) === JSON.stringify(cached)) {
        cached = fresh;
        lastCached = fresh;
        return;
      }
      cached = fresh;
      lastCached = fresh;
    }
    booted = true;
    const { port, root, entries } = cached;
    const ready = entries.filter((e) => e.ready);
    const incomplete = entries.filter((e) => !e.ready && e.state);
    const groups = groupByAnime(ready);
    const totalBytes = ready.reduce((n, e) => n + (e.bytes || 0), 0);
    // Round 80: rows are descriptors handed to the windowed list; only
    // the rows near the viewport become DOM. A structural render
    // rebuilds the visible window (forceRerender) exactly as it used
    // to rebuild the whole list, and leaves scroll position alone.
    cardStates = new Map();

    /* ------------------------- one anime's episodes ------------------------- */
    if (animeId != null && animeId !== "") {
      const group = groups.find((g) => String(g.animeId) === String(animeId));
      const back = el("button", { class: "btn small" }, "‹  All downloads");
      back.onclick = () => (location.hash = "#/downloads");
      setHead([
        back,
        group?.poster ? img(api.assetUrl(group.poster), group.title, "dl-head-poster") : null,
        el(
          "div",
          {},
          el("h2", { style: "margin:0" }, group?.title || "Downloaded episodes"),
          el("div", { class: "dl-meta" }, `${(group?.items.length || 0)} episode${group?.items.length === 1 ? "" : "s"} · ${fmtBytes(group?.bytes || 0)}`)
        ),
        el("span", { class: "grow" }),
        el("button", { class: "btn small", onclick: () => window.desktop.downloadReveal(String(animeId)) }, "Open folder"),
      ]);

      if (!group?.items.length) {
        body.classList.remove("dl-empty");
        vlist.setItems([], {
          prefix: [
            quietEmpty({
              iconName: "download",
              title: "No downloaded episodes",
              sub: "Episodes you download for this anime will appear here.",
            }),
          ],
          forceRerender: true,
        });
        return;
      }
      vlist.setItems(
        group.items.map((e) => ({
          key: `ep:${e.id}`,
          // 68px plain; the "Available until" line adds 21px.
          height: e.keepUntil ? 89 : 68,
          render: () =>
            episodeRow(
              e,
              () => play({ ...e, offline: offlineSource(e, port) }),
              async () => {
                await api.releaseDownload(e.id).catch(() => {});
                await window.desktop.downloadRemove(e.id);
                toast("Deleted " + (e.epTitle || `episode ${e.epNumber}`));
                render();
              }
            ),
        })),
        { forceRerender: true }
      );
      return;
    }

    /* ----------------------------- all downloads ---------------------------- */
    setHead([
      el("h2", { style: "margin:0" }, "Downloads"),
      ready.length ? el("span", { class: "dl-meta" }, `${ready.length} episode${ready.length === 1 ? "" : "s"} · ${fmtBytes(totalBytes)}`) : null,
      el("span", { class: "grow" }),
      entries.length ? el("button", { class: "btn small", onclick: () => window.desktop.downloadReveal() }, "Open folder") : null,
    ]);

    body.classList.toggle("dl-empty", !groups.length && !active.size && !incomplete.length);
    const bulk = bulkActionsRow(render, incomplete);
    const prefix = bulk ? [bulk] : [];
    const items = [];

    const addCard = (id, p) => {
      cardStates.set(id, p.state);
      items.push({
        key: `dl:${id}`,
        height: 114,
        // Built when the row scrolls near, so read the live progress
        // then — a card windowed out during ticks must not appear
        // with the numbers from when the list last rendered.
        render: () =>
          progressCard(
            id,
            active.get(id) || p,
            async () => {
              await window.desktop.downloadPause(id).catch(() => {});
              const cur = active.get(id);
              if (cur) active.set(id, { ...cur, state: "paused", speed: 0 });
              render(false);
            },
            async () => {
              const cur = active.get(id);
              if (cur && cur.state === "paused" && cur.confirmed) {
                const res = await window.desktop.downloadResume(id).catch(() => null);
                if (res?.ok) {
                  active.set(id, { ...cur, state: "downloading" });
                  render(false);
                  return;
                }
              }
              const entry =
                p.entry ||
                incomplete.find((e) => String(e.id) === id) ||
                { id, ...(p.meta || {}), done: p.done, segments: p.total, bytes: p.doneBytes };
              await resumeEntry(entry);
              render(false);
            },
            async () => {
              try {
                await window.desktop.downloadRemove(id);
                await api.releaseDownload(id).catch(() => {});
                active.delete(id);
              } catch {
                toast("Could not cancel that download");
              }
              render();
            },
            queuePositions().get(id) || 0
          ),
      });
    };
    for (const [id, p] of sortedActive()) addCard(id, p);
    // Parked downloads (failed / paused / interrupted, not running):
    // always listed, with Resume continuing from the saved segments.
    const parked = incomplete
      .filter((e) => !active.has(String(e.id)))
      .sort((a, b) => (a.epNumber ?? 1e9) - (b.epNumber ?? 1e9));
    for (const e of parked) addCard(String(e.id), entryToProgress(e));

    if (!groups.length && !active.size && !incomplete.length) {
      // Design A: the empty page is just the centred quiet state, no
      // heading above it (the nav already says where you are).
      clear(headWrap);
      body.classList.add("dl-empty");
      prefix.push(
        quietEmpty({
          iconName: "download",
          title: "No downloads yet",
          sub: "Episodes you download will appear here.",
          actionLabel: "Browse anime",
          onAction: () => (location.hash = "#/"),
        })
      );
    }
    for (const g of groups) {
      items.push({
        key: `tile:${g.animeId}`,
        height: 114,
        render: () => animeTile(g, () => (location.hash = `#/downloads/${g.animeId}`)),
      });
    }

    const suffix =
      root && (groups.length || active.size || incomplete.length)
        ? [el("p", { class: "muted small-note" }, `Stored in ${root}`)]
        : [];
    vlist.setItems(items, { prefix, suffix, forceRerender: true });
  }

  repaint = scheduleRepaint;
  // Round 93: cached snapshot paints synchronously (render(false)
  // has no await on that path), then a background refresh replaces
  // it only if the disk state actually changed.
  if (cached) {
    render(false);
    render(true);
  } else {
    render();
  }
}

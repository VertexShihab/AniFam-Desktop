// Most-replayed seekbar heatmap (feature 3).
//
// HONESTY: there is no server/global "most replayed" data for AniFam, and
// none is faked here. The graph is derived only from this user's own
// playback on this PC: every time the playhead actually traverses a
// slice of an episode (dwell, not just a seek landing on it) that slice's
// pass count grows, persisted per episode in localStorage. The heatmap
// shows passes BEYOND the first watch, above the episode's median — so a
// first watch shows nothing, a plain full rewatch shows (almost) nothing,
// and the parts the user keeps going back to stand out as peaks. Saved
// progress is deliberately NOT used as a seed: it only knows the furthest
// point reached, and inventing segment data from it would be fake.
//
// Storage: anifam.replayed.v1 = { [epId]: { d, b, at } }
//   d  = duration seconds when recorded (a different cut resets the row)
//   b  = 100 bucket pass counts (1 bucket = 1% of the episode), cap 99
//   at = last-played stamp, for LRU pruning to 60 episodes (~25 KB max)

const KEY = "anifam.replayed.v1";
export const REPLAYED_BUCKETS = 100;
const MAX_EPISODES = 60;
const MAX_COUNT = 99;
const MIN_DURATION = 60; // trailers/shorts get no graph
const DWELL_S = 2.5; // seconds actually played inside a bucket to count a pass

function readStore() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function writeStore(store) {
  try {
    const ids = Object.keys(store);
    if (ids.length > MAX_EPISODES) {
      ids
        .sort((a, b) => (store[b]?.at || 0) - (store[a]?.at || 0))
        .slice(MAX_EPISODES)
        .forEach((id) => delete store[id]);
    }
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* quota/blocked storage: the graph just stays session-only */
  }
}

/** Normalised peak heights 0..1 per bucket, or null when there is
    nothing honest to draw (no replays beyond the median yet). Pure —
    unit-tested from the harness. */
export function replayedHeights(passes) {
  if (!Array.isArray(passes) || passes.length !== REPLAYED_BUCKETS) return null;
  const excess = passes.map((n) => Math.max(0, (Number(n) || 0) - 1));
  const sorted = [...excess].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const peak = Math.max(...excess) - median;
  if (peak <= 0) return null;
  // Smooth over neighbours (a replayed scene spans several buckets; raw
  // per-bucket steps would read as noise), then sqrt so a single extra
  // replay still registers next to a five-times-replayed peak.
  const w = [1, 2, 3, 2, 1];
  return excess.map((_, i) => {
    let sum = 0;
    let norm = 0;
    for (let k = -2; k <= 2; k++) {
      const j = i + k;
      if (j < 0 || j >= excess.length) continue;
      sum += Math.max(0, excess[j] - median) * w[k + 2];
      norm += w[k + 2];
    }
    const v = Math.sqrt(sum / norm / peak);
    return v <= 0 ? 0 : 0.14 + 0.86 * Math.min(1, v);
  });
}

/** SVG area path for heights, in a 1000x100 box (stretched to the track). */
export function replayedPath(heights) {
  const step = 1000 / (heights.length - 1);
  const pts = heights.map((h, i) => [i * step, 100 - h * 96]);
  let d = `M0,100 L${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const mx = ((x0 + x1) / 2).toFixed(1);
    d += ` C${mx},${y0.toFixed(1)} ${mx},${y1.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
  }
  return d + " L1000,100 Z";
}

let stylesIn = false;
function ensureStyles() {
  if (stylesIn || typeof document === "undefined") return;
  stylesIn = true;
  const s = document.createElement("style");
  s.id = "anifam-replayed-styles";
  s.textContent = `
    .seek-replayed{position:absolute;left:0;right:0;bottom:12px;height:20px;
      cursor:pointer;opacity:.85;transition:opacity var(--fast) var(--ease)}
    .seek-track:hover .seek-replayed,.seek-track.drag .seek-replayed{opacity:1}
    .seek-replayed[hidden]{display:none}
    .seek-replayed svg{display:block;width:100%;height:100%}
    .seek-replayed .sr-fill{fill:rgba(255,255,255,.30)}
    .seek-replayed .sr-line{fill:none;stroke:rgba(255,255,255,.55);stroke-width:1}
    .seek-replayed-label{position:absolute;left:0;bottom:22px;pointer-events:none;
      padding:2px 7px;border-radius:999px;background:rgba(20,16,23,.82);
      color:rgba(255,255,255,.85);font-size:10.5px;font-weight:700;letter-spacing:.2px;
      white-space:nowrap;opacity:0;transition:opacity var(--fast) var(--ease)}
    .seek-track:hover .seek-replayed-label{opacity:1}
    body.reduce-motion .seek-replayed,body.reduce-motion .seek-replayed-label{transition:none}
    @media (prefers-reduced-motion:reduce){
      .seek-replayed,.seek-replayed-label{transition:none}}
  `;
  document.head.append(s);
}

/**
 * Attach the heatmap to the player's seek track. The element lives
 * INSIDE the track, so hover/drag events bubble to the track's existing
 * listeners and the storyboard seek preview keeps working over the
 * peaks untouched. Clicking/dragging on a peak seeks through the exact
 * same range-input machinery as the bar itself (synthetic pointerdown /
 * input / pointerup on #p-seek), never a parallel seek path.
 */
export function attachReplayed({ trackEl, seek, video }) {
  ensureStyles();
  const node = document.createElement("div");
  node.className = "seek-replayed";
  node.hidden = true;
  node.title = "Most replayed by you on this PC";
  node.setAttribute("aria-hidden", "true");
  node.innerHTML =
    `<svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">` +
    `<path class="sr-fill"/><path class="sr-line" vector-effect="non-scaling-stroke"/></svg>` +
    `<span class="seek-replayed-label">Most replayed · your replays on this PC</span>`;
  // Under the fill/thumb/tip in paint order, above the track groove:
  // first child paints first; the range input stays on top for the bar
  // itself, this layer only receives the strip above the bar.
  trackEl.prepend(node);
  const fillPath = node.querySelector(".sr-fill");
  const linePath = node.querySelector(".sr-line");

  let epId = null;
  let passes = null;
  let counted = new Set(); // buckets counted in the current continuous run
  let pending = null; // { bucket, since } dwell tracking
  let lastT = null;
  let dirty = false;
  let saveTimer = null;

  const render = () => {
    const heights = passes ? replayedHeights(passes) : null;
    if (!heights) {
      node.hidden = true;
      return;
    }
    const d = replayedPath(heights);
    fillPath.setAttribute("d", d);
    linePath.setAttribute("d", d);
    node.hidden = false;
  };

  const flush = () => {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dirty || epId == null || !passes) return;
    dirty = false;
    const store = readStore();
    store[String(epId)] = {
      d: Math.round(video.duration || store[String(epId)]?.d || 0),
      b: passes,
      at: Date.now(),
    };
    writeStore(store);
  };
  const scheduleSave = () => {
    if (saveTimer) return;
    saveTimer = setTimeout(flush, 5000);
  };

  const resetRun = () => {
    counted = new Set();
    pending = null;
    lastT = null;
  };

  function setEpisode(id) {
    if (id === epId) return; // track/server switch: same episode, keep counting
    flush();
    epId = id ?? null;
    resetRun();
    passes = null;
    if (epId != null) {
      const row = readStore()[String(epId)];
      if (row && Array.isArray(row.b) && row.b.length === REPLAYED_BUCKETS) {
        passes = row.b.map((n) => Math.min(MAX_COUNT, Math.max(0, Number(n) || 0)));
      }
    }
    render();
  }

  video.addEventListener("loadedmetadata", () => {
    if (epId == null || !video.duration) return;
    const row = readStore()[String(epId)];
    // A materially different duration is a different cut: old buckets
    // would point at the wrong scenes, so the row starts over.
    if (row?.d && Math.abs(row.d - video.duration) > Math.max(10, video.duration * 0.05)) {
      passes = null;
      dirty = true;
      flush();
      render();
    }
  });

  video.addEventListener("seeking", resetRun);
  video.addEventListener("pause", flush);
  video.addEventListener("ended", flush);

  video.addEventListener("timeupdate", () => {
    if (epId == null || video.paused || video.seeking) return;
    const dur = video.duration;
    if (!dur || dur < MIN_DURATION) return;
    const t = video.currentTime;
    if (lastT != null) {
      const dt = t - lastT;
      // A jump the clock did not play through (seek the event missed,
      // stall recovery) starts a new run, same as a seek.
      if (dt < 0 || dt > 3.5 * (video.playbackRate || 1)) resetRun();
    }
    lastT = t;
    const bucket = Math.min(REPLAYED_BUCKETS - 1, Math.floor((t / dur) * REPLAYED_BUCKETS));
    if (counted.has(bucket)) {
      pending = null;
      return;
    }
    if (!pending || pending.bucket !== bucket) {
      pending = { bucket, since: t };
      return;
    }
    if (t - pending.since >= DWELL_S) {
      if (!passes) passes = new Array(REPLAYED_BUCKETS).fill(0);
      passes[bucket] = Math.min(MAX_COUNT, passes[bucket] + 1);
      counted.add(bucket);
      pending = null;
      dirty = true;
      scheduleSave();
      render();
    }
  });

  // Peak click/drag = seek, via the bar's own input events.
  node.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !video.duration) return;
    e.preventDefault();
    const rect = trackEl.getBoundingClientRect();
    const apply = (clientX) => {
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      seek.value = String(Math.round(ratio * 1000));
      seek.dispatchEvent(new Event("input", { bubbles: true }));
    };
    seek.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: e.clientX }));
    apply(e.clientX);
    const move = (ev) => apply(ev.clientX);
    const up = (ev) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      seek.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, clientX: ev.clientX }));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });

  return { setEpisode, flush, node, _passes: () => passes };
}

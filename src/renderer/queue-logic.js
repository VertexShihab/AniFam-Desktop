// Playback queue ordering for downloaded episodes, pure so it can be
// unit-tested (round 37).
//
// Downloaded episodes form one queue across series: series groups in
// the same order the Downloads page shows them (groupByAnime in
// downloads.js — most recently downloaded series first, keyed on the
// group's lowest episode), episodes ascending inside a series. Next
// at a series' last downloaded episode therefore rolls into the next
// series' first downloaded episode, and Previous mirrors it.

export function sortDownloadedQueue(entries, trackPref) {
  const groups = new Map();
  for (const e of entries || []) {
    if (!e || e.ready === false) continue;
    const key = String(e.animeId ?? e.animeTitle ?? "unknown");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const out = [...groups.values()];
  for (const items of out) {
    items.sort((a, b) => (a.epNumber ?? 0) - (b.epNumber ?? 0));
  }
  out.sort((a, b) =>
    String(b[0]?.downloadedAt || "").localeCompare(String(a[0]?.downloadedAt || ""))
  );
  // One entry per episode: the same episode can be downloaded in two
  // tracks/qualities, and stepping onto the other copy of the episode
  // already playing would look like a dead Next button. Prefer the
  // track being watched, then the higher quality.
  const seen = new Map();
  for (const e of out.flat()) {
    const key = String(e.epId ?? `${e.animeId}:${e.epNumber}`);
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, e);
      continue;
    }
    const score = (x) =>
      (trackPref && x.track === trackPref ? 2 : 0) + ((x.quality || 0) / 10000);
    if (score(e) > score(prev)) seen.set(key, e);
  }
  const keep = new Set(seen.values());
  return out.flat().filter((e) => keep.has(e));
}

/** Index of the playing entry: epId first, animeId+epNumber fallback
 *  (ids can differ in type between download meta and player ctx). */
export function queueIndex(queue, ctx) {
  if (!queue?.length || !ctx) return -1;
  const i = queue.findIndex((e) => String(e.epId) === String(ctx.epId));
  if (i >= 0) return i;
  return queue.findIndex(
    (e) =>
      String(e.animeId) === String(ctx.animeId) &&
      Number(e.epNumber) === Number(ctx.epNumber)
  );
}

export function stepDownloadedQueue(queue, ctx, delta) {
  const i = queueIndex(queue, ctx);
  if (i < 0) return null;
  return queue[i + delta] || null;
}

/** The downloaded copy of one episode, if it is on disk. A copy in a
 *  different audio track only counts when allowAnyTrack — streaming
 *  the track being watched beats an offline copy in the other one,
 *  unless there is no stream to fall back on. */
export function findDownloaded(queue, epId, trackPref, allowAnyTrack = false) {
  const copies = (queue || []).filter((e) => String(e.epId) === String(epId));
  if (!copies.length) return null;
  return (
    copies.find((e) => trackPref && e.track === trackPref) ||
    (allowAnyTrack || !trackPref ? copies[0] : null)
  );
}

/** Downloaded series in queue order, each with its first/last episode. */
export function downloadedSeries(queue) {
  const out = [];
  const byKey = new Map();
  for (const e of queue || []) {
    const key = String(e.animeId ?? e.animeTitle ?? "unknown");
    if (!byKey.has(key)) {
      const s = {
        animeId: e.animeId,
        title: e.animeTitle || "Unknown anime",
        poster: e.poster,
        slug: e.slug,
        items: [],
      };
      byKey.set(key, s);
      out.push(s);
    }
    byKey.get(key).items.push(e);
  }
  for (const s of out) {
    s.first = s.items[0];
    s.last = s.items[s.items.length - 1];
  }
  return out;
}

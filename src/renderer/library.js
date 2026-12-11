import * as api from "./api.js";
import * as auth from "./auth.js";
import * as store from "./store.js";

export const LIST_STATUSES = [
  { key: "watching", label: "Watching" },
  { key: "planning", label: "Plan to watch" },
  { key: "completed", label: "Completed" },
  { key: "on_hold", label: "On hold" },
  { key: "dropped", label: "Dropped" },
  // AniStation parity (My List chips): Rewatching is a real status here too.
  { key: "rewatching", label: "Rewatching" },
];

export const statusLabel = (key) =>
  LIST_STATUSES.find((s) => s.key === key)?.label || "In list";

/* --------------------------------- my list -------------------------------- */

/**
 * Server-backed once signed in; local-only for guests. Guests filter on the
 * status stored with each local item (see store.setListStatus).
 */
export async function loadList(page = 1, status) {
  if (!auth.isSignedIn()) {
    const items = store.getList();
    // Items saved before statuses were stored carry no status field; they
    // read as "watching", the same default listStatus() reports for guests.
    const withStatus = (i) => i.status || "watching";
    return { items: status ? items.filter((i) => withStatus(i) === status) : items, hasMore: false, page: 1 };
  }
  const resp = await api.watchlist(status, page);
  return { items: resp?.data || [], hasMore: !!resp?.meta?.has_more, page };
}

/** Total titles in My List, from the same source the My List page
 *  reads: the server when signed in (all pages), the local list for
 *  guests. Round 46: History stats counted only the local list, so a
 *  signed-in user saw "In My List: 0" beside an 8-title list. */
export async function listCount() {
  if (!auth.isSignedIn()) return store.getList().length;
  let total = 0;
  for (let page = 1; page <= 50; page++) {
    const resp = await loadList(page);
    total += resp.items.length;
    if (!resp.hasMore) break;
  }
  return total;
}

export async function listStatus(animeId) {
  if (!auth.isSignedIn()) return store.getListStatus(animeId) || (store.inList(animeId) ? "watching" : null);
  try {
    return (await api.watchlistStatus(animeId))?.status || null;
  } catch {
    return null;
  }
}

export async function listSet(anime, status) {
  if (!auth.isSignedIn()) {
    if (!store.inList(anime.id)) store.addToList(anime);
    // Guests keep their status in the local list, so the My List chips can
    // filter on it — the server round-trip below is the signed-in path only.
    store.setListStatus(anime.id, status);
    return status;
  }
  await api.watchlistPut(anime.id, status);
  return status;
}

export async function listRemove(animeId) {
  if (!auth.isSignedIn()) {
    store.removeFromList(animeId);
    return;
  }
  await api.watchlistRemove(animeId);
}

/* ------------------------- new episodes (round 15) ------------------------ */
/* Item 5: the API has no "what is new for my list" route and no push
   feed the app could poll. What it does offer is the current episode
   count per anime — getAnime() reports sub/dub, and the signed-in
   watchlist returns the same fields fresh. So the check is a comparison:
   the count now against the count stored the last time My List was
   looked at (store.js: epseen). A count that grew means new episodes.
   The server's own notifications endpoint (me/notifications) is a
   different thing — account-wide notices, not per-anime episode counts —
   and it needs a signed-in account, which the VM cannot verify. */

const releasedOf = (a) => Math.max(Number(a?.sub) || 0, Number(a?.dub) || 0);

// One request per anime, cached for ten minutes so a boot check and the
// My List visit right after it do not fetch the same counts twice.
const epCountCache = new Map();
const EP_COUNT_TTL_MS = 10 * 60 * 1000;

async function fetchCounts(animeId) {
  const hit = epCountCache.get(animeId);
  if (hit && Date.now() - hit.at < EP_COUNT_TTL_MS) return hit.counts;
  const a = await api.getAnime(animeId);
  const counts = { sub: Number(a?.sub) || 0, dub: Number(a?.dub) || 0, released: releasedOf(a) };
  epCountCache.set(animeId, { at: Date.now(), counts });
  return counts;
}

async function fetchCountsMany(ids, limit = 4) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += limit) {
    const batch = await Promise.all(
      ids.slice(i, i + limit).map((id) =>
        fetchCounts(id)
          .then((counts) => [id, counts])
          .catch(() => null)
      )
    );
    for (const row of batch) if (row) out.set(row[0], row[1]);
  }
  return out;
}

/**
 * Which of `items` (My List entries) gained episodes since they were last
 * seen. Returns { grown: [{ id, title, grownBy, now }], now: Map(id, counts) }.
 * Signed-in items already carry fresh counts from the server, so they are
 * compared as-is; guest items are local snapshots, so each one is fetched.
 * Items seen for the first time only set a baseline in `now` — they never
 * badge. A failed fetch just skips that anime; it never fails the check.
 */
export async function checkNewEpisodes(items) {
  const seen = store.getSeenCounts();
  const fresh = auth.isSignedIn();
  let now;
  if (fresh) {
    now = new Map(items.map((it) => [it.id, { sub: Number(it.sub) || 0, dub: Number(it.dub) || 0, released: releasedOf(it) }]));
  } else {
    now = await fetchCountsMany(items.map((it) => it.id));
  }
  const grown = [];
  for (const it of items) {
    const counts = now.get(it.id);
    if (!counts) continue;
    const prev = seen[String(it.id)];
    if (!prev) continue; // first sighting: baseline only, no badge
    const grewBy = counts.released - (Number(prev.released) || 0);
    if (grewBy > 0) grown.push({ id: it.id, title: it.title, grownBy: grewBy, now: counts });
  }
  return { grown, now };
}

/** Records the counts just checked as "seen" — the badge clears because
 *  the user has now looked at the list. Call after painting the dots, so
 *  this visit still shows them. */
export function acknowledgeEpisodes(now) {
  store.markEpisodesSeenMany(now);
}

/** Boot check: how many list anime have new episodes, without marking
 *  anything seen — that happens on the My List visit itself. Returns the
 *  grown list (empty when there is nothing to badge, or no list at all). */
export async function newEpisodeCount() {
  let items = [];
  try {
    items = (await loadList(1)).items || [];
  } catch {
    return [];
  }
  if (!items.length) return [];
  try {
    return (await checkNewEpisodes(items)).grown;
  } catch {
    return [];
  }
}

/* ---------------------------- continue watching --------------------------- */

function fromServer(e) {
  const a = e.anime || {};
  return {
    animeId: a.id,
    animeTitle: a.title,
    poster: a.poster,
    slug: a.slug,
    epId: e.episode_id,
    epNumber: e.episode_number,
    epTitle: null,
    track: e.track || "sub",
    time: e.position,
    duration: e.duration,
    ts: e.updated_at ? Date.parse(e.updated_at) : 0,
    server: true,
  };
}

/**
 * Merged view of what to resume: the server's record when signed in, the local
 * one otherwise. Local entries win on ties so an in-flight episode is not
 * clobbered by a round trip that has not landed yet.
 */
/** Round 46: one Continue Watching row per anime — the latest
 *  episode only. Four unfinished One Piece episodes used to take
 *  four slots; History keeps the full per-episode log. Rows arrive
 *  newest-first, so the first row per anime is the latest. */
export function dedupeByAnime(rows) {
  const seen = new Set();
  return rows.filter((r) => {
    const key = String(r.animeId ?? r.epId ?? r.episodeId);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function continueWatching(limit = 14) {
  const cap = (rows) => dedupeByAnime(rows).slice(0, limit > 0 ? limit : rows.length);
  // The store keys episodes as `episodeId`; the server shape calls it `epId`,
  // and the merge below needs one name.
  const local = store
    .continueWatching(0)
    .map((e) => ({ ...e, epId: e.episodeId }));
  if (!auth.isSignedIn()) return cap(local);

  let remote = [];
  try {
    remote = (await api.serverContinueWatching())
      .filter((e) => e.duration > 0 && e.position > 5 && e.position < e.duration - 15)
      .map(fromServer);
  } catch {
    return cap(local);
  }

  const byEp = new Map(remote.map((e) => [e.epId, e]));
  for (const l of local) if (!byEp.has(l.epId)) byEp.set(l.epId, l);
  return cap([...byEp.values()].sort((a, b) => (b.ts || 0) - (a.ts || 0)));
}

/**
 * Removes a show from Continue Watching, here and on the account. The API drops
 * by anime, so this is one call however many episodes were watched.
 */
export async function forgetShow(animeId) {
  store.clearAnimeProgress(animeId);
  if (auth.isSignedIn()) await api.removeContinueWatching(animeId);
}

/* ------------------------------- progress sync ---------------------------- */

let queue = new Map();
let flushTimer = null;

/** Batches progress writes so a long episode does not spam the API. */
export function queueProgress(entry) {
  if (!auth.isSignedIn()) return;
  queue.set(entry.episodeId, entry);
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flushProgress, 20000);
}

export async function flushProgress() {
  if (!auth.isSignedIn() || !queue.size) return;
  const items = [...queue.values()];
  queue = new Map();
  try {
    await api.pushProgress(items);
  } catch {
    /* the local copy is still the source of truth; the next flush retries */
  }
}

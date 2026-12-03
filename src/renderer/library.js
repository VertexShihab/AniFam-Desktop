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
export async function continueWatching(limit = 14) {
  const cap = (rows) => (limit > 0 ? rows.slice(0, limit) : rows);
  // The store keys episodes as `episodeId`; the server shape calls it `epId`,
  // and the merge below needs one name.
  const local = store
    .continueWatching(limit > 0 ? limit * 2 : 0)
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

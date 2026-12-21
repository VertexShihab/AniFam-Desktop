// Side effect only: themes.js reapplies a persisted theme
// preset's surface vars at boot and on theme flips. It rides on
// store.js because app.js boot-loads this module while
// settings.js (where presets are picked) is lazy — see themes.js.
import "./themes.js";
import { mergeList } from "./listio.js";

const PKEY = "anifam.progress";
const LKEY = "anifam.list";

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

/* Parsed snapshots for the hot paths. Every poster card asks
   animeProgress(), every episode row asks getProgress(), and the player
   saves progress every few seconds; all of them used to re-parse the
   whole progress JSON (100+ KB once a few hundred episodes are saved)
   on every call — a home shelf of cards cost more in parsing than in
   building the cards, and each playback save hitched on parse +
   stringify + write of the full DB. The snapshot is keyed by the raw
   stored string, so any write — through write() below or straight to
   localStorage — is picked up on the next read; nothing can go stale.
   Writers copy the top level before changing it, so a failed write
   (quota) never leaves the snapshot holding unpersisted state, and
   read() stays a fresh parse for callers that mutate what they get
   (backup import). */
const snapshots = new Map();
const animeIndex = new WeakMap();

function write(key, value) {
  const raw = JSON.stringify(value);
  localStorage.setItem(key, raw);
  snapshots.set(key, { raw, value });
  if (key === PKEY) animeIndex.delete(value);
}

function snapshot(key, fallback) {
  let raw = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return fallback;
  }
  const hit = snapshots.get(key);
  if (hit && hit.raw === raw) return hit.value;
  let value;
  try {
    value = JSON.parse(raw) ?? fallback;
  } catch {
    value = fallback;
  }
  snapshots.set(key, { raw, value });
  return value;
}

/* ------------------------------- progress ------------------------------- */

export function allProgress() {
  return read(PKEY, {});
}

/** Read-only view of the progress map for callers that never mutate it
    (history, stats, the detail Play target): the shared snapshot,
    instead of a fresh parse of the whole map on every visit. */
export function progressSnapshot() {
  return snapshot(PKEY, {});
}

export function getProgress(episodeId) {
  return snapshot(PKEY, {})[String(episodeId)] || null;
}

export function saveProgress(episodeId, patch) {
  const db = snapshot(PKEY, {});
  const prev = db[String(episodeId)] || {};
  // Shallow copy: the snapshot object itself is never mutated, so the
  // per-anime index keyed by its identity stays valid until write()
  // swaps the snapshot for the new object.
  write(PKEY, { ...db, [String(episodeId)]: { ...prev, ...patch, ts: Date.now() } });
}

export function clearProgress(episodeId) {
  const db = { ...snapshot(PKEY, {}) };
  delete db[String(episodeId)];
  write(PKEY, db);
}

/** Drops every episode of one anime — what "remove from Continue Watching" means. */
export function clearAnimeProgress(animeId) {
  const db = snapshot(PKEY, {});
  let next = null;
  for (const [id, v] of Object.entries(db)) {
    if (v.animeId !== animeId) continue;
    if (!next) next = { ...db };
    delete next[id];
  }
  if (next) write(PKEY, next);
}

/** Most recently watched entries, newest first. Pass 0 for the whole list. */
export function continueWatching(limit = 20) {
  const rows = Object.entries(snapshot(PKEY, {}))
    .map(([id, v]) => ({ episodeId: Number(id), ...v }))
    .filter((e) => e.duration > 0 && e.time > 5 && e.time < e.duration - 15)
    .sort((a, b) => b.ts - a.ts);
  return limit > 0 ? rows.slice(0, limit) : rows;
}

/** Fraction watched for an anime = furthest episode watched. The
   per-anime index is built once per progress snapshot (keyed by the
   snapshot object's identity, so a write rebuilds it) instead of
   scanning every saved episode for every card on the page. */

export function animeProgress(animeId) {
  const db = snapshot(PKEY, {});
  let index = animeIndex.get(db);
  if (!index) {
    index = new Map();
    for (const [id, e] of Object.entries(db)) {
      if (!e) continue;
      const prev = index.get(e.animeId);
      // Newest saved wins, matching the old sort-by-ts-then-first. The
      // episode id lives only in the storage key — the saved entry itself
      // never carries it — so it is folded back in here, the same way
      // continueWatching() above does. Without it, callers that need to
      // know WHICH episode the progress belongs to (the details page's
      // Play button) silently got undefined and fell back to episode 1.
      if (!prev || (e.ts || 0) > (prev.ts || 0)) index.set(e.animeId, { ...e, episodeId: Number(id) });
    }
    animeIndex.set(db, index);
  }
  return index.get(animeId) || null;
}

/* ------------------------------- my list -------------------------------- */

export function getList() {
  return read(LKEY, []);
}

export function inList(animeId) {
  return snapshot(LKEY, []).some((x) => x.id === animeId);
}

export function addToList(anime) {
  const list = snapshot(LKEY, []);
  if (list.some((x) => x.id === anime.id)) return false;
  const next = [{
    id: anime.id,
    slug: anime.slug,
    title: anime.title,
    poster: anime.poster,
    type: anime.type,
    sub: anime.sub,
    dub: anime.dub,
    // New saves start as "watching" — the same default library.listStatus()
    // reports for guests — until the save menu picks another status.
    status: "watching",
  }, ...list];
  write(LKEY, next);
  return true;
}

/** The status a local list item was saved with, or null when not listed. */
export function getListStatus(animeId) {
  return snapshot(LKEY, []).find((x) => x.id === animeId)?.status || null;
}

/** Persist a new status for a local list item (guest path; no-op if absent). */
export function setListStatus(animeId, status) {
  const list = snapshot(LKEY, []);
  if (!list.some((x) => x.id === animeId)) return false;
  write(LKEY, list.map((x) => (x.id === animeId ? { ...x, status } : x)));
  return true;
}

export function removeFromList(animeId) {
  const list = snapshot(LKEY, []);
  const next = list.filter((x) => x.id !== animeId);
  if (next.length === list.length) return false;
  write(LKEY, next);
  return true;
}

export function toggleList(anime) {
  if (inList(anime.id)) {
    removeFromList(anime.id);
    return false;
  }
  addToList(anime);
  return true;
}

/** Merges imported My List items (CSV/JSON, listio.js) into the
 *  local list, existing entries winning — an import only adds
 *  what is missing, never deletes or overwrites. Local list
 *  only: the signed-in account list lives on the server and is
 *  not written here. Returns { added, skipped }. */
export function mergeImportedList(incoming) {
  const { list, added, skipped } = mergeList(getList(), incoming);
  if (added) write(LKEY, list);
  return { added, skipped };
}

/* ------------------------- new-episode tracking --------------------------- */
/* Round 15 item 5: the last episode counts the app saw for each My List
   anime, so a count that grew since the last look can be badged. The API
   has no "what is new for my list" route — getAnime() reports the current
   sub/dub counts, and that is what the check compares against. A first
   sighting only sets the baseline; it never badges. */

const EKEY = "anifam.epseen";

export function getSeenCounts() {
  return read(EKEY, {});
}

export function markEpisodesSeen(animeId, counts) {
  const db = snapshot(EKEY, {});
  write(EKEY, { ...db, [String(animeId)]: { ...counts, seenAt: Date.now() } });
}

/** Batch form for acknowledgeEpisodes: one write for the whole list,
    instead of re-stringifying the growing map once per anime. */
export function markEpisodesSeenMany(countsById) {
  const db = { ...snapshot(EKEY, {}) };
  const seenAt = Date.now();
  for (const [animeId, counts] of countsById) {
    db[String(animeId)] = { ...counts, seenAt };
  }
  write(EKEY, db);
}

export function clearSeenCounts() {
  try {
    localStorage.removeItem(EKEY);
    snapshots.delete(EKEY);
  } catch {
    /* ignore */
  }
}

/* ---------------------------- recent searches ----------------------------- */
/* Round 15 item 9: the last few searches, newest first, capped so the
   dropdown stays short. Stored as plain strings, nothing else. */

const RKEY = "anifam.recent-searches";
const RECENT_MAX = 8;

export function getRecentSearches() {
  const rows = snapshot(RKEY, []);
  return Array.isArray(rows) ? rows.filter((q) => typeof q === "string") : [];
}

export function addRecentSearch(query) {
  const q = String(query || "").trim();
  if (!q) return getRecentSearches();
  const rows = getRecentSearches().filter((r) => r.toLowerCase() !== q.toLowerCase());
  rows.unshift(q);
  write(RKEY, rows.slice(0, RECENT_MAX));
  return rows.slice(0, RECENT_MAX);
}

export function clearRecentSearches() {
  try {
    localStorage.removeItem(RKEY);
    snapshots.delete(RKEY);
  } catch {
    /* ignore */
  }
}

/* ------------------------------ backup (r15) ------------------------------ */
/* Round 15 item 8: everything that lives only on this PC — My List, watch
   progress, episode-seen counts, recent searches — plus the two device
   preferences (theme, reduce motion), so a backup restores the account
   exactly as it was. Nothing signed-in is in here: the server already
   keeps the list and the progress for an account. */

export function exportBackup() {
  let theme = null;
  let reduceMotion = false;
  try {
    theme = localStorage.getItem("anifam.theme");
    reduceMotion = localStorage.getItem("anifam.reduce-motion") === "1";
  } catch {
    /* ignore */
  }
  return {
    app: "anifam",
    kind: "backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    list: getList(),
    progress: allProgress(),
    seenCounts: getSeenCounts(),
    recentSearches: getRecentSearches(),
    settings: { theme, reduceMotion },
  };
}

/**
 * Merges a backup into the local data. Existing entries always win on a
 * conflict — an import can add what is missing, never overwrite or delete
 * what is already here. Returns the counts, so the UI can say exactly
 * what happened. Throws on a file that is not an AniFam backup.
 */
export function importBackup(data) {
  if (!data || typeof data !== "object" || data.app !== "anifam" || data.kind !== "backup") {
    throw new Error("That file is not an AniFam backup.");
  }
  const result = {
    addedList: 0,
    skippedList: 0,
    addedProgress: 0,
    skippedProgress: 0,
    addedRecent: 0,
    addedSeen: 0,
  };

  if (Array.isArray(data.list)) {
    const list = getList();
    for (const item of data.list) {
      if (!item || typeof item.id !== "number") continue;
      if (list.some((x) => x.id === item.id)) {
        result.skippedList += 1;
        continue;
      }
      list.unshift({
        id: item.id,
        slug: item.slug,
        title: item.title,
        poster: item.poster,
        type: item.type,
        sub: item.sub,
        dub: item.dub,
        status: item.status || "watching",
      });
      result.addedList += 1;
    }
    write(LKEY, list);
  }

  if (data.progress && typeof data.progress === "object") {
    const db = allProgress();
    for (const [id, entry] of Object.entries(data.progress)) {
      if (!entry || typeof entry !== "object") continue;
      if (db[String(id)]) {
        result.skippedProgress += 1;
        continue;
      }
      db[String(id)] = entry;
      result.addedProgress += 1;
    }
    write(PKEY, db);
  }

  if (data.seenCounts && typeof data.seenCounts === "object") {
    const db = getSeenCounts();
    for (const [id, entry] of Object.entries(data.seenCounts)) {
      if (!entry || typeof entry !== "object" || db[String(id)]) continue;
      db[String(id)] = entry;
      result.addedSeen += 1;
    }
    write(EKEY, db);
  }

  if (Array.isArray(data.recentSearches)) {
    const rows = getRecentSearches();
    for (const q of data.recentSearches) {
      if (typeof q !== "string" || !q.trim()) continue;
      if (rows.some((r) => r.toLowerCase() === q.toLowerCase())) continue;
      rows.push(q);
      result.addedRecent += 1;
    }
    write(RKEY, rows.slice(0, RECENT_MAX));
  }

  // Device preferences stay as they are: the theme and motion switches on
  // this PC are the current choice, and an old backup must not flip them.
  return result;
}

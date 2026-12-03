const PKEY = "anifam.progress";
const LKEY = "anifam.list";

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

/* ------------------------------- progress ------------------------------- */

export function allProgress() {
  return read(PKEY, {});
}

export function getProgress(episodeId) {
  return allProgress()[String(episodeId)] || null;
}

export function saveProgress(episodeId, patch) {
  const db = allProgress();
  const prev = db[String(episodeId)] || {};
  db[String(episodeId)] = { ...prev, ...patch, ts: Date.now() };
  write(PKEY, db);
}

export function clearProgress(episodeId) {
  const db = allProgress();
  delete db[String(episodeId)];
  write(PKEY, db);
}

/** Drops every episode of one anime — what "remove from Continue Watching" means. */
export function clearAnimeProgress(animeId) {
  const db = allProgress();
  let touched = false;
  for (const [id, v] of Object.entries(db)) {
    if (v.animeId !== animeId) continue;
    delete db[id];
    touched = true;
  }
  if (touched) write(PKEY, db);
}

/** Most recently watched entries, newest first. Pass 0 for the whole list. */
export function continueWatching(limit = 20) {
  const rows = Object.entries(allProgress())
    .map(([id, v]) => ({ episodeId: Number(id), ...v }))
    .filter((e) => e.duration > 0 && e.time > 5 && e.time < e.duration - 15)
    .sort((a, b) => b.ts - a.ts);
  return limit > 0 ? rows.slice(0, limit) : rows;
}

/** Fraction watched for an anime = furthest episode watched. */
export function animeProgress(animeId) {
  const entries = Object.values(allProgress()).filter((e) => e.animeId === animeId);
  if (!entries.length) return null;
  return entries.sort((a, b) => b.ts - a.ts)[0];
}

/* ------------------------------- my list -------------------------------- */

export function getList() {
  return read(LKEY, []);
}

export function inList(animeId) {
  return getList().some((x) => x.id === animeId);
}

export function addToList(anime) {
  const list = getList();
  if (list.some((x) => x.id === anime.id)) return false;
  list.unshift({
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
  });
  write(LKEY, list);
  return true;
}

/** The status a local list item was saved with, or null when not listed. */
export function getListStatus(animeId) {
  return getList().find((x) => x.id === animeId)?.status || null;
}

/** Persist a new status for a local list item (guest path; no-op if absent). */
export function setListStatus(animeId, status) {
  const list = getList();
  const item = list.find((x) => x.id === animeId);
  if (!item) return false;
  item.status = status;
  write(LKEY, list);
  return true;
}

export function removeFromList(animeId) {
  const list = getList();
  const i = list.findIndex((x) => x.id === animeId);
  if (i < 0) return false;
  list.splice(i, 1);
  write(LKEY, list);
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
  const db = getSeenCounts();
  db[String(animeId)] = { ...counts, seenAt: Date.now() };
  write(EKEY, db);
}

export function clearSeenCounts() {
  try {
    localStorage.removeItem(EKEY);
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
  const rows = read(RKEY, []);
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

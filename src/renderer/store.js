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

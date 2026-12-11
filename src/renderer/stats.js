import * as api from "./api.js";
import * as store from "./store.js";
import * as library from "./library.js";
import { clear, el, img } from "./dom.js";
import { icon } from "./icons.js";

/* Round 22, item 5: watch stats, computed only from what is already stored
   on this PC — the progress map (store.allProgress) and My List
   (store.getList). Nothing is estimated beyond the definitions below, and
   the labels say what the numbers actually are:

   - started:  an episode with saved progress past 5s, or a finished one
     (a hand-marked episode has time 1 / duration 1, so it needs the
     finished clause to count at all).
   - finished: duration >= 60 and time within the last 15s, OR the
     mark-watched sentinel shape (duration <= 60 and time >= duration).
   - watch time: sum of min(time, duration) over duration >= 60 only.
     That is each episode's furthest saved position added up — a floor,
     not cumulative viewing time. Rewatches and hand-marked episodes do
     not add to it, and the UI says so.
   - activity: started episodes bucketed by the local day of their saved
     timestamp, last 14 days. It is "recently watched per day", not a
     viewing diary: an episode re-saved today moves to today. */

const GENRE_CACHE_KEY = "anifam.genre-cache";
const GENRE_MAX_REQUESTS = 12;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isFinished(time, duration) {
  if (duration >= 60) return time >= duration - 15;
  return duration > 0 && time >= duration;
}

/**
 * Pure stats over a progress map + list. `now` is injectable so the
 * 14-day activity window can be tested against a fixed clock; the app
 * calls it with the real one.
 */
export function computeStats(progress, list, now = Date.now()) {
  const rows = Object.entries(progress || {}).map(([id, v]) => ({ episodeId: id, ...(v || {}) }));
  const listById = new Map((Array.isArray(list) ? list : []).map((x) => [String(x?.id), x]));

  let started = 0;
  let finished = 0;
  let watchTimeSec = 0;
  const byAnime = new Map();

  // Activity buckets: local midnights for today and the 13 days before.
  const today = new Date(now);
  const activity = [];
  const dayIndex = new Map();
  for (let back = 13; back >= 0; back--) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back);
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    dayIndex.set(key, activity.length);
    activity.push({
      date: d,
      label: d.toLocaleDateString(undefined, { weekday: "short" }),
      day: d.getDate(),
      count: 0,
    });
  }

  for (const e of rows) {
    const time = num(e.time);
    const duration = num(e.duration);
    const done = isFinished(time, duration);
    if (!(time > 5 || done)) continue;
    started++;
    if (done) finished++;
    const timeSec = duration >= 60 ? Math.min(time, duration) : 0;
    watchTimeSec += timeSec;

    if (e.ts) {
      const d = new Date(e.ts);
      if (!isNaN(d)) {
        const i = dayIndex.get(`${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
        if (i != null) activity[i].count++;
      }
    }

    if (e.animeId == null || e.animeId === "") continue;
    const key = String(e.animeId);
    let a = byAnime.get(key);
    if (!a) {
      const listed = listById.get(key);
      a = {
        animeId: e.animeId,
        title: e.animeTitle || listed?.title || "Unknown anime",
        poster: e.poster || listed?.poster || null,
        slug: e.slug || listed?.slug || null,
        started: 0,
        finished: 0,
        watchTimeSec: 0,
        lastTs: 0,
      };
      byAnime.set(key, a);
    }
    a.started++;
    if (done) a.finished++;
    a.watchTimeSec += timeSec;
    // Title/poster from the most recently saved episode: a mark-watched
    // entry may carry neither, and an older entry may carry both.
    if ((e.ts || 0) >= a.lastTs) {
      a.lastTs = e.ts || 0;
      if (e.animeTitle) a.title = e.animeTitle;
      if (e.poster) a.poster = e.poster;
      if (e.slug) a.slug = e.slug;
    }
  }

  const anime = [...byAnime.values()].sort(
    (x, y) => y.finished - x.finished || y.watchTimeSec - x.watchTimeSec || y.started - x.started
  );

  const listByStatus = {};
  for (const x of Array.isArray(list) ? list : []) {
    const s = x?.status || "watching";
    listByStatus[s] = (listByStatus[s] || 0) + 1;
  }

  return {
    started,
    finished,
    watchTimeSec,
    animeCount: byAnime.size,
    completionRate: started ? finished / started : 0,
    topAnime: anime.filter((a) => a.finished > 0).slice(0, 5),
    // Wider than the display list: genre weighting looks at up to
    // GENRE_MAX_REQUESTS anime by finished count.
    byAnime: anime,
    activity,
    listCount: Array.isArray(list) ? list.length : 0,
    listByStatus,
  };
}

/** "12h 34m" / "34m" / "<1m" — watch time is a floor, so floor it too. */
export function fmtWatchTime(sec) {
  const totalMin = Math.floor((sec || 0) / 60);
  if (totalMin < 1) return sec > 0 ? "<1m" : "0m";
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/* --------------------------------- genres -------------------------------- */

function readGenreCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(GENRE_CACHE_KEY));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

/**
 * Finished-episode-weighted genre counts for the most-finished anime.
 * Genres come from getAnime (the same data the details hero shows),
 * cached in localStorage so the section does not refetch on every visit.
 * At most GENRE_MAX_REQUESTS requests, only for anime not already cached.
 * Any failure just leaves that anime out — no invented genres.
 */
async function loadGenres(byAnime) {
  const candidates = byAnime.filter((a) => a.finished > 0).slice(0, GENRE_MAX_REQUESTS);
  if (!candidates.length) return [];
  const cache = readGenreCache();
  const missing = candidates.filter((a) => !Array.isArray(cache[String(a.animeId)]));

  if (missing.length) {
    const results = await Promise.allSettled(missing.map((a) => api.getAnime(a.animeId)));
    let dirty = false;
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") return;
      const genres = (r.value?.genres || [])
        .map((g) => (typeof g === "string" ? g : g?.name))
        .filter(Boolean);
      cache[String(missing[i].animeId)] = genres;
      dirty = true;
    });
    if (dirty) {
      try {
        localStorage.setItem(GENRE_CACHE_KEY, JSON.stringify(cache));
      } catch {
        /* cache is an optimisation, not a requirement */
      }
    }
  }

  const counts = new Map();
  for (const a of candidates) {
    for (const name of cache[String(a.animeId)] || []) {
      counts.set(name, (counts.get(name) || 0) + a.finished);
    }
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((x, y) => y.count - x.count || x.name.localeCompare(y.name))
    .slice(0, 6);
}

/* --------------------------------- section -------------------------------- */

function statCard(value, label, sub = null) {
  return el(
    "div",
    { class: "st-card" },
    el("div", { class: "st-card-value" }, value),
    el("div", { class: "st-card-label" }, label),
    sub ? el("div", { class: "st-card-sub" }, sub) : null
  );
}

function barRow(label, countLabel, pct) {
  return el(
    "div",
    { class: "st-bar-row" },
    el("span", { class: "st-bar-label" }, label),
    el("span", { class: "st-bar-track" }, el("i", { style: `width:${Math.max(2, Math.min(100, pct))}%` })),
    el("span", { class: "st-bar-count" }, countLabel)
  );
}

function topAnimeBlock(stats) {
  const max = stats.topAnime[0]?.finished || 1;
  const rows = stats.topAnime.map((a) => {
    const meta = `${a.finished} finished${a.watchTimeSec ? ` · ${fmtWatchTime(a.watchTimeSec)}` : ""}`;
    return el(
      "button",
      {
        class: "st-top-row",
        type: "button",
        title: a.title,
        onclick: () => (location.hash = `#/anime/${a.animeId}`),
      },
      a.poster
        ? img(api.assetUrl(a.poster), a.title, "st-top-poster")
        : el("span", { class: "st-top-poster placeholder", html: icon("film", 18) }),
      el(
        "span",
        { class: "st-top-body" },
        el("span", { class: "st-top-title" }, a.title),
        el("span", { class: "st-top-meta" }, meta),
        el("span", { class: "st-bar-track" }, el("i", { style: `width:${Math.max(2, (a.finished / max) * 100)}%` }))
      )
    );
  });
  return el(
    "div",
    { class: "st-block" },
    el("h3", { class: "st-block-title" }, "Most finished"),
    el("div", { class: "st-top-list" }, rows)
  );
}

function activityBlock(stats) {
  const max = Math.max(1, ...stats.activity.map((d) => d.count));
  const bars = stats.activity.map((d, i) => {
    const isToday = i === stats.activity.length - 1;
    const when = d.date.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
    return el(
      "div",
      {
        class: `st-day${isToday ? " today" : ""}`,
        title: `${when} · ${d.count} episode${d.count === 1 ? "" : "s"}`,
      },
      el("span", { class: "st-day-count" }, d.count ? String(d.count) : ""),
      el(
        "span",
        { class: "st-day-track" },
        el("i", { style: `height:${d.count ? Math.max(8, (d.count / max) * 100) : 0}%` })
      ),
      el("span", { class: "st-day-label" }, d.label.slice(0, 2)),
      el("span", { class: "st-day-num" }, String(d.day))
    );
  });
  return el(
    "div",
    { class: "st-block st-activity" },
    el(
      "div",
      { class: "st-block-head" },
      el("h3", { class: "st-block-title" }, "Recently watched"),
      el("span", { class: "st-block-sub" }, "Episodes per day · last 14 days")
    ),
    el("div", { class: "st-days" }, bars)
  );
}

function genresBlock(stats) {
  const body = el("div", { class: "st-genres" }, el("div", { class: "st-genres-note" }, "Loading genres…"));
  const block = el(
    "div",
    { class: "st-block" },
    el(
      "div",
      { class: "st-block-head" },
      el("h3", { class: "st-block-title" }, "Top genres"),
      el("span", { class: "st-block-sub" }, "By finished episodes")
    ),
    body
  );
  loadGenres(stats.byAnime)
    .then((genres) => {
      if (!genres.length) {
        // Offline, or the API had no genres for these anime: hide the
        // block rather than show an empty or invented chart.
        block.remove();
        return;
      }
      const max = genres[0].count || 1;
      clear(body);
      for (const g of genres) {
        body.append(barRow(g.name, `${g.count} ep${g.count === 1 ? "" : "s"}`, (g.count / max) * 100));
      }
    })
    .catch(() => block.remove());
  return block;
}

/**
 * The Watch stats section for the History view. Self-contained: reads the
 * stored progress and list itself, returns a <section> the caller appends.
 */
export function statsSection() {
  const stats = computeStats(store.progressSnapshot(), store.getList());
  const section = el("section", { class: "st-section", "aria-label": "Watch stats" });

  section.append(
    el(
      "div",
      { class: "st-head" },
      el("span", { class: "st-head-ico", html: icon("chart", 20) }),
      el("h2", { class: "st-title" }, "Watch stats")
    )
  );

  if (!stats.started) {
    section.append(
      el(
        "div",
        { class: "st-empty" },
        el("b", {}, "No watch stats yet"),
        el(
          "span",
          {},
          stats.listCount
            ? `You have ${stats.listCount} anime in My List. Watch an episode and your finished count, watch time and top genres will show up here.`
            : "Watch an episode and your finished count, watch time and top genres will show up here."
        )
      )
    );
    library.listCount().then((n) => {
      const span = section.querySelector(".st-empty span");
      if (span && section.isConnected && n)
        span.textContent = `You have ${n} anime in My List. Watch an episode and your finished count, watch time and top genres will show up here.`;
    }).catch(() => {});
    return section;
  }

  section.append(
    el(
      "div",
      { class: "st-cards" },
      statCard(fmtWatchTime(stats.watchTimeSec), "Watch time", "from saved progress"),
      statCard(String(stats.finished), "Episodes finished"),
      statCard(String(stats.started), "Episodes started"),
      statCard(`${Math.round(stats.completionRate * 100)}%`, "Completion rate", "finished of started"),
      statCard(String(stats.animeCount), "Anime watched"),
      statCard(String(stats.listCount), "In My List")
    )
  );
  // Round 46: the card above starts from the local list; replace it
  // with the My List page's own source (server when signed in).
  const listCard = section.querySelector(".st-cards").lastElementChild;
  library.listCount().then((n) => {
    const b = listCard?.querySelector(".st-card-value");
    if (b && listCard.isConnected) b.textContent = String(n);
  }).catch(() => {});

  const columns = el("div", { class: "st-columns" });
  if (stats.topAnime.length) columns.append(topAnimeBlock(stats));
  if (stats.byAnime.some((a) => a.finished > 0)) columns.append(genresBlock(stats));
  if (columns.childElementCount) section.append(columns);

  section.append(activityBlock(stats));
  section.append(
    el(
      "p",
      { class: "st-note" },
      "Watch time adds up the furthest point saved in each episode, so rewatches and episodes marked watched by hand do not add to it."
    )
  );
  return section;
}

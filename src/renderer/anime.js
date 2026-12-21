import * as api from "./api.js";
import * as auth from "./auth.js";
import * as library from "./library.js";
import * as store from "./store.js";
import { card } from "./cards.js";
import { commentsPanel } from "./comments.js";
import { clear, closeMenus, el, empty, img, isNavCurrent, navToken, openAt, skeletonDetail, toast } from "./dom.js";
import { openDownloadOptions, openDownloadPicker } from "./downloads.js";
import { icon } from "./icons.js";
import { openSignIn } from "./modal.js";
import { applyAnimeAccent, applyDefaultTint } from "./accent.js";
import { openWatchTogether } from "./watchparty.js";

let current = { anime: null, episodes: [] };

export const currentAnime = () => current.anime;
export const currentEpisodes = () => current.episodes;

let openPlayer = () => {};

export function playEpisode(ep, trackOverride, extra = {}) {
  const anime = extra.animeOverride || current.anime;
  if (!ep || !anime) return;
  const track = trackOverride || (ep.has_sub === false && ep.has_dub ? "dub" : "sub");
  openPlayer({
    animeId: anime.id,
    animeTitle: anime.title,
    poster: anime.poster,
    slug: anime.slug,
    // Detail fields in hand: the Family-mode play gate in app.js
    // decides from these without an extra fetch.
    rating: anime.rating,
    genres: anime.genres,
    epId: ep.id,
    epNumber: ep.number,
    epTitle: ep.title,
    track,
    tracks: [...(ep.has_sub ? ["sub"] : []), ...(ep.has_dub ? ["dub"] : [])],
    party: extra.party || null,
  });
}

export function stepEpisode(delta, activeCtx) {
  if (!activeCtx || !current.episodes.length) return null;
  const i = current.episodes.findIndex((e) => e.id === activeCtx.epId);
  if (i < 0) return null;
  const next = current.episodes[i + delta];
  if (!next) return null;
  let track = activeCtx.track || "sub";
  if (track === "dub" && next.has_dub === false) track = "sub";
  if (track === "sub" && next.has_sub === false) track = "dub";
  return { ep: next, track };
}

/* --------------------------------- status -------------------------------- */

function savedStatus(animeId) {
  return library.listStatus(animeId);
}

const SAVE_ITEMS = [
  { key: "watching", label: "Watching", hint: "Currently watching" },
  { key: "on_hold", label: "On hold", hint: "Paused for now" },
  { key: "planning", label: "Plan to watch", hint: "Saved for later" },
  { key: "dropped", label: "Dropped", hint: "Stopped watching" },
  { key: "completed", label: "Completed", hint: "Finished it" },
  { key: "rewatching", label: "Rewatching", hint: "Watching it again" },
];

/* ---------------------------------- view --------------------------------- */

export async function animeView(host, id, hooks) {
  const gen = navToken();
  openPlayer = hooks.openPlayer;
  if (!host.firstElementChild?.classList.contains("page-shell"))
    host.replaceChildren(skeletonDetail());

  let anime;
  let resp;
  try {
    [anime, resp] = await Promise.all([api.getAnime(id), api.getEpisodes(id)]);
  } catch (e) {
    if (String(e?.status) === "404") throw e;
    throw e;
  }
  // A newer route may have taken over while the detail was loading; never
  // paint over the page the user is actually on now.
  if (!isNavCurrent(gen)) return;

  current = { anime, episodes: resp?.data || [] };
  clear(host);
  host.append(render(anime));
  // Page tint: sample the poster — the whole page (not just sidebar + top
  // bar) takes the anime's colour, in dark and (softly) in light.
  applyAnimeAccent(anime);
}

function render(anime) {
  const page = el("div", { class: "an-page" });
  page.append(hero(anime));
  page.append(episodesSection(anime));
  if (anime.characters?.length) page.append(charactersSection(anime));
  page.append(tabsSection(anime));
  return page;
}

/* ---------------------------------- hero --------------------------------- */

function hero(anime) {
  const banner = api.assetUrl(anime.banner || anime.poster);

  const title = el("h1", { class: "an-title" }, anime.title);
  const alt = anime.title_romaji && anime.title_romaji !== anime.title ? el("div", { class: "an-alt" }, anime.title_romaji) : null;

  const meta = el("div", { class: "an-meta" });
  if (anime.score) {
    meta.append(
      el("span", { class: "an-score" }, el("span", { class: "star", html: icon("starSolid", 16) }), String(anime.score))
    );
  }
  if (anime.season) meta.append(el("span", { class: "pill ghost" }, anime.season));
  if (anime.type) meta.append(el("span", { class: "an-type" }, anime.type));
  if (anime.sub) meta.append(el("span", { class: "an-chip sub", title: `${anime.sub} subtitled episodes` }, `CC ${anime.sub}`));
  if (anime.dub) meta.append(el("span", { class: "an-chip dub", title: `${anime.dub} dubbed episodes` }, `♪ ${anime.dub}`));
  if (anime.status) meta.append(el("span", { class: "pill ghost" }, anime.status === "airing" ? "Airing" : anime.status));

  const genres = el(
    "div",
    { class: "an-genres" },
    (anime.genres || []).map((g) =>
      el(
        "button",
        { class: "an-genre", onclick: () => (location.hash = `#/browse?genre=${encodeURIComponent(g.slug)}`) },
        g.name
      )
    )
  );

  const syn = el("p", { class: "an-syn clamp" }, anime.synopsis || "No synopsis yet.");
  const moreBtn =
    (anime.synopsis || "").length > 260
      ? el(
          "button",
          {
            class: "an-viewmore",
            onclick: () => {
              const open = syn.classList.toggle("clamp");
              moreBtn.textContent = open ? "View more" : "View less";
            },
          },
          "View more"
        )
      : null;

  /* actions */
  const firstEp = current.episodes[0];
  // The label names what a press will actually do — resume the episode
  // left unfinished, start the next one after a finished episode, or
  // plain Play from episode 1 — instead of always saying "Play" while
  // quietly starting over. The target is recomputed on click, so marking
  // an episode watched from its kebab menu is honoured even though the
  // label was painted when the page loaded.
  const playBtn = el(
    "button",
    { class: "an-cta primary", disabled: !firstEp },
    el("span", { class: "cta-ico", html: icon("play", 18) }),
    playTarget(anime.id).label
  );
  playBtn.onclick = () => {
    const target = playTarget(anime.id);
    if (target.ep) playEpisode(target.ep, target.track);
  };

  const dlBtn = el(
    "button",
    { class: "an-cta", disabled: !firstEp },
    el("span", { class: "cta-ico", html: icon("download", 18) }),
    "Download"
  );
  // One episode at a time is a slog, so the page button opens the season
  // checklist; the per-episode icon on a card still goes straight to that one.
  dlBtn.onclick = () => current.episodes.length && openDownloadPicker(current.episodes, anime);

  const saveBtn = el("button", { class: "an-round", title: "Save to My List" });
  const partyBtn = el("button", { class: "an-round", title: "Watch together" });
  partyBtn.innerHTML = icon("users", 20);
  partyBtn.onclick = () => openWatchTogether({ anime, episodes: current.episodes, playEpisode });
  paintSave();

  async function paintSave() {
    const st = await savedStatus(anime.id);
    saveBtn.dataset.status = st || "";
    saveBtn.classList.toggle("on", !!st);
    saveBtn.innerHTML = icon(st ? "bookmarkFill" : "bookmark", 20);
    saveBtn.title = st ? `My List · ${library.statusLabel(st)}` : "Save to My List";
  }

  saveBtn.onclick = () => {
    if (!auth.isSignedIn()) {
      openSignIn("Sign in to save anime to your list and sync it across devices.");
      return;
    }
    saveMenu(anime, saveBtn, paintSave);
  };

  const actions = el("div", { class: "an-actions" }, playBtn, dlBtn, el("span", { class: "grow" }), saveBtn, partyBtn);

  const rate = ratingRow(anime);

  const info = el(
    "div",
    { class: "an-info" },
    el("div", { class: "an-titlerow" }, el("div", {}, title, alt)),
    meta,
    genres,
    syn,
    moreBtn,
    actions,
    rate,
    anime.studios?.length
      ? el("div", { class: "an-kv" }, el("b", {}, "Studio · "), anime.studios.map((s) => s.name || s).join(", "))
      : null
  );

  return el(
    "section",
    { class: "an-hero" },
    el("div", { class: "an-banner", style: `background-image:url('${banner}')` }),
    el("div", { class: "an-banner-fade" }),
    el(
      "div",
      { class: "an-hero-body" },
      el("div", { class: "an-poster-wrap" }, img(api.assetUrl(anime.poster), anime.title, "an-poster", { loading: "eager", fetchpriority: "high" })),
      info
    )
  );
}

/* What the hero Play button should start, from the saved progress.
   The old resumeEntry() read prog.episodeId off store.animeProgress(),
   but a stored progress entry never carries its episode id — it is the
   storage key — so the lookup always missed and Play always fell back
   to episode 1 (animeProgress folds the id back in now; this reads the
   whole per-anime set because the finished case needs every episode).
   The anchor is the most recently saved progress among episodes still
   listed, and the same thresholds the player and Continue Watching use
   decide what it means: left unfinished (time > 5, more than 15s from
   the end) resumes that episode at its saved position — the player
   does the seek on load — in the track it was left in; barely started
   restarts that episode; finished (including the mark-watched 1s/1s
   sentinel) moves to the next episode that is not finished, wrapping
   to earlier skipped episodes, and to episode 1 when the whole series
   is finished, so Play always starts something watchable. No progress
   at all is plain episode 1, as before. */
function playTarget(animeId) {
  const eps = current.episodes;
  const first = eps[0] || null;
  if (!first) return { ep: null, track: undefined, label: "Play" };

  const byEp = new Map();
  for (const [id, prog] of Object.entries(store.progressSnapshot())) {
    if (prog && prog.animeId === animeId) byEp.set(String(id), prog);
  }
  const progOf = (ep) => byEp.get(String(ep.id)) || null;
  const resumable = (p) => !!p && p.duration > 0 && p.time > 5 && p.time < p.duration - 15;
  const finished = (p) => !!p && p.duration > 0 && p.time >= p.duration - 15;
  const make = (ep, prog, resume) => {
    // Carry the track the show was left in, unless this episode does
    // not have it — then playEpisode's own sub/dub default decides.
    let track = prog?.track;
    if (track === "dub" && !ep.has_dub) track = undefined;
    if (track === "sub" && ep.has_sub === false) track = undefined;
    return {
      ep,
      track,
      label: resume ? `Resume Ep ${ep.number}` : ep === first ? "Play" : `Play Ep ${ep.number}`,
    };
  };

  let anchor = null;
  eps.forEach((ep, i) => {
    const prog = progOf(ep);
    if (prog && (!anchor || (prog.ts || 0) >= (anchor.prog.ts || 0))) anchor = { ep, prog, i };
  });
  if (!anchor) return make(first, null, false);
  if (resumable(anchor.prog)) return make(anchor.ep, anchor.prog, true);
  if (!finished(anchor.prog)) return make(anchor.ep, anchor.prog, false);

  for (let k = 1; k <= eps.length; k++) {
    const ep = eps[(anchor.i + k) % eps.length];
    const prog = progOf(ep);
    if (!finished(prog)) return make(ep, prog || anchor.prog, resumable(prog));
  }
  return make(first, anchor.prog, false);
}

/* --------------------------------- rating -------------------------------- */

function ratingRow(anime) {
  const saved = Number(localStorage.getItem("anifam.rating." + anime.id) || 0);
  let value = saved;
  const stars = el("div", { class: "an-stars", role: "radiogroup", "aria-label": "Rate this anime" });
  // Live hint: hover preview ("7 / 10") or the saved rating ("You rated 8 / 10").
  const hint = el("span", { class: "an-rate-hint" });

  // Each star button is rendered ONCE with both glyphs stacked; paint only
  // flips classes, so the fill crossfades via CSS instead of re-rendering
  // the SVG on every hover (the old paint() swapped innerHTML each time,
  // which killed any transition).
  const paint = (hover = 0) => {
    [...stars.children].forEach((s, i) => {
      s.classList.toggle("on", i < value);
      s.classList.toggle("preview", !!hover && i < hover);
      s.setAttribute("aria-checked", String(i + 1 === value));
    });
    hint.textContent = hover ? `${hover} / 10` : value ? `You rated ${value} / 10` : "";
  };

  for (let i = 1; i <= 10; i++) {
    const b = el("button", {
      class: "an-star",
      title: `${i} / 10`,
      role: "radio",
      "aria-label": `${i} out of 10`,
      html: `<span class="st-outline">${icon("star", 22)}</span><span class="st-solid">${icon("starSolid", 22)}</span>`,
      onmouseenter: () => paint(i),
      onmouseleave: () => paint(0),
      onfocus: () => paint(i),
      onblur: () => paint(0),
      onclick: async () => {
        if (!auth.isSignedIn()) return openSignIn("Sign in to rate anime.");
        const prev = value;
        value = i;
        paint();
        try {
          await api.rateAnime(anime.id, i);
          localStorage.setItem("anifam.rating." + anime.id, String(i));
          toast(`Rated ${i} / 10`);
        } catch (e) {
          value = prev;
          paint();
          toast(e.message || "Could not save your rating");
        }
      },
    });
    stars.append(b);
  }
  // Moving off the whole row clears the preview even between buttons.
  stars.addEventListener("mouseleave", () => paint(0));
  paint();

  // The anime's average score, from the same real data the hero shows
  // (anime.score) — only rendered when the data actually has one.
  const avg = anime.score
    ? el(
        "span",
        { class: "an-rate-avg", title: "Average score" },
        el("span", { class: "star", html: icon("starSolid", 14) }),
        String(anime.score)
      )
    : null;

  return el("div", { class: "an-rate" }, el("span", { class: "an-rate-label" }, "Rate this anime"), stars, avg, hint);
}

/* ------------------------------ save menu -------------------------------- */

function saveMenu(anime, anchor, refresh) {
  closeMenus();
  const currentStatus = anchor.dataset.status || "";
  const menu = el("div", { class: "an-menu" });
  menu.append(el("div", { class: "an-menu-title" }, "Save to My List"));

  for (const s of SAVE_ITEMS) {
    const row = el(
      "button",
      { class: "an-menu-item" + (s.key === currentStatus ? " on" : "") },
      el("span", { class: "mi-dot", html: icon(s.key === currentStatus ? "check" : "bookmark", 16) }),
      el("span", { class: "mi-body" }, el("b", {}, s.label), el("i", {}, s.hint))
    );
    row.onclick = async () => {
      closeMenus();
      try {
        await library.listSet(anime, s.key);
        toast(`Saved · ${s.label}`);
        refresh();
      } catch (e) {
        toast(e.message || "Could not update your list");
      }
    };
    menu.append(row);
  }

  if (currentStatus) {
    const rm = el(
      "button",
      { class: "an-menu-item danger" },
      el("span", { class: "mi-dot", html: icon("trash", 16) }),
      el("span", { class: "mi-body" }, el("b", {}, "Remove from My List"))
    );
    rm.onclick = async () => {
      closeMenus();
      try {
        await library.listRemove(anime.id);
        toast("Removed from My List");
        refresh();
      } catch (e) {
        toast(e.message || "Could not update your list");
      }
    };
    menu.append(rm);
  }

  openAt(menu, anchor);
}

/* -------------------------------- episodes ------------------------------- */

/* Episode ranges: 1-99, then 100-199, 200-299… generated from the real
   episode count, so a new episode can add a range on its own. The last
   range is clamped to the highest episode number — a 10-episode anime
   shows a single "1-10" range. */
function episodeRanges(episodes) {
  if (!episodes.length) return [];
  const max = Math.max(...episodes.map((e) => e.number));
  const ranges = [];
  let start = 1;
  while (start <= max) {
    const end = Math.min(start === 1 ? 99 : start + 99, max);
    ranges.push({ start, end, label: `${start}-${end}` });
    start = end + 1;
  }
  return ranges;
}

const RANGE_KEY = (animeId) => `anifam.eprange.${animeId}`;

/* Round 22, item 4: episode order is a global preference, not per anime —
   someone who reads a long series newest-first wants that everywhere.
   "asc" (oldest first) is the default and the order the API returns. */
const SORT_KEY = "anifam.ep-sort";

export function episodesSection(anime, opts = {}) {
  const episodes = opts.episodes || current.episodes;
  let currentEpId = opts.currentEpId ?? null;
  const play = opts.onPlay || ((e) => playEpisode(e));
  const wrap = el("section", { class: "an-section" });
  let query = "";
  // Last chosen range, remembered per anime; falls back to 1-99 when the
  // saved range no longer exists (episode list changed). On the watch
  // page the range containing the playing episode wins, so Continue
  // Watching lands on the right range.
  const ranges = episodeRanges(episodes);
  const saved = Number(localStorage.getItem(RANGE_KEY(anime.id)) || 0);
  const currentEp = episodes.find((e) => String(e.id) === String(currentEpId));
  let range =
    (opts.rangeRail && currentEp
      ? ranges.find((r) => currentEp.number >= r.start && currentEp.number <= r.end)
      : null) ||
    ranges.find((r) => r.start === saved) ||
    ranges[0];

  // Watch page order puts the playing episode near the top of its
  // range: newest-first when it sits in the range's upper half (the
  // One Piece 1180 case), oldest-first in the lower half (Continue
  // Watching episode 5 of 1-99 must not bury Now Playing under 94
  // rows). An explicit saved order still wins everywhere.
  let sortDesc = !!opts.sortDescDefault;
  if (opts.sortDescDefault && currentEp && range) {
    const span = Math.max(1, range.end - range.start);
    sortDesc = (currentEp.number - range.start) / span >= 0.5;
  }
  try {
    const savedSort = localStorage.getItem(SORT_KEY);
    if (savedSort) sortDesc = savedSort === "desc";
  } catch {
    /* storage unavailable: keep the default above */
  }

  const search = el("input", {
    class: "an-search",
    type: "search",
    placeholder: "Search episode",
    oninput: (e) => {
      query = e.target.value.trim().toLowerCase();
      paint();
    },
  });

  const rangeLabel = el("span", {}, range ? range.label : "");
  const rangeBtn = ranges.length
    ? el(
        "button",
        {
          class: "an-range-btn",
          type: "button",
          title: "Episode range",
          onclick: () => openRangeMenu(),
        },
        rangeLabel,
        el("span", { class: "an-range-chev", html: icon("chevronDown", 16) })
      )
    : null;

  // Watch page (Concept A): the ranges sit as a rail under the head,
  // like the One Piece mock — 1-99 ... 1100-1180 in one row that
  // scrolls sideways (scrollbar hidden) when it cannot fit. The detail
  // page keeps its dropdown picker.
  const rangeRail = opts.rangeRail && ranges.length > 1
    ? el("div", { class: "wp-ranges", role: "tablist", "aria-label": "Episode range" })
    : null;
  function paintRangeRail() {
    if (!rangeRail) return;
    rangeRail.replaceChildren(...ranges.map((r) => {
      const on = range && r.start === range.start;
      const b = el("button", {
        class: "wp-range" + (on ? " on" : ""), type: "button",
        role: "tab", "aria-selected": String(!!on),
      }, r.label);
      b.onclick = () => {
        if (range && r.start === range.start) return;
        range = r;
        try { localStorage.setItem(RANGE_KEY(anime.id), String(r.start)); } catch {}
        rangeLabel.textContent = r.label;
        paintRangeRail();
        paintRangeDownload();
        paint();
      };
      return b;
    }));
    // Centre the live range inside the rail only — scrollIntoView
    // would also scroll the page, which must stay at the player.
    requestAnimationFrame(() => {
      const on = rangeRail.querySelector(".wp-range.on");
      if (on) rangeRail.scrollLeft = on.offsetLeft - (rangeRail.clientWidth - on.offsetWidth) / 2;
    });
  }

  // The range menu is the same anchored-menu pattern as "Save to My List".
  function openRangeMenu() {
    closeMenus();
    const menu = el("div", { class: "an-menu an-range-menu" });
    menu.append(el("div", { class: "an-menu-title" }, "Episode range"));
    for (const r of ranges) {
      const on = r.start === range.start;
      const item = el(
        "button",
        { class: "an-menu-item" + (on ? " on" : "") },
        el("span", { class: "mi-dot", html: on ? icon("check", 16) : "" }),
        el("span", { class: "mi-body" }, el("b", {}, r.label))
      );
      item.onclick = () => {
        closeMenus();
        if (r.start === range.start) return;
        range = r;
        localStorage.setItem(RANGE_KEY(anime.id), String(r.start));
        rangeLabel.textContent = r.label;
        paintRangeRail();
        paintRangeDownload();
        paint();
      };
      menu.append(item);
    }
    openAt(menu, rangeBtn, { width: 168 });
  }

  /* Round 22, item 4: reverse-sort toggle. The title names what a press
     gives you; aria-pressed carries the current state (pressed = newest
     first). Reversing repaints the same list at the same height, so the
     page does not jump — the same repaint a range switch already does. */
  const sortBtn = el("button", {
    class: "an-icon-btn ep-sort-btn",
    type: "button",
    html: icon("sort", 18),
  });
  function paintSort() {
    sortBtn.classList.toggle("on", sortDesc);
    sortBtn.setAttribute("aria-pressed", String(sortDesc));
    sortBtn.title = sortDesc ? "Oldest first" : "Newest first";
    sortBtn.setAttribute("aria-label", sortBtn.title);
  }
  sortBtn.onclick = () => {
    sortDesc = !sortDesc;
    try {
      localStorage.setItem(SORT_KEY, sortDesc ? "desc" : "asc");
    } catch {
      /* the toggle still works for this visit */
    }
    paintSort();
    paint();
  };
  paintSort();

  /* Round 22, item 6: batch-download just the current range, through the
     same checklist the hero Download button opens for every episode.
     Always the range, even while searching — predictable beats clever
     here, and the title says exactly which episodes it means. Hidden
     when there is a single range, where it would only duplicate the
     hero button. */
  const rangeDlBtn =
    ranges.length > 1
      ? el(
          "button",
          { class: "an-range-dl-btn", type: "button" },
          el("span", { class: "an-range-dl-ico", html: icon("download", 16) }),
          "Download range"
        )
      : null;
  function paintRangeDownload() {
    if (!rangeDlBtn || !range) return;
    rangeDlBtn.title = `Download episodes ${range.label}`;
    rangeDlBtn.setAttribute("aria-label", rangeDlBtn.title);
  }
  if (rangeDlBtn) {
    rangeDlBtn.onclick = () => {
      if (!range) return;
      const inRange = episodes.filter((e) => e.number >= range.start && e.number <= range.end);
      if (inRange.length) openDownloadPicker(inRange, anime);
    };
    paintRangeDownload();
  }

  const body = el("div", { class: "an-eps" });

  wrap.append(
    el(
      "div",
      { class: "an-sec-head" },
      el("div", { class: "an-sec-title" }, el("h2", {}, "Episodes"), el("span", { class: "an-count" }, `${episodes.length} episodes`)),
      el("span", { class: "grow" }),
      el("div", { class: "an-search-wrap" }, el("span", { class: "an-search-ico", html: icon("search", 16) }), search),
      sortBtn,
      rangeRail ? null : rangeBtn,
      rangeDlBtn
    )
  );
  // Native append() stringifies null into a visible "null" text node
  // (single-range titles have no rail) — only append a real rail.
  if (rangeRail) wrap.append(rangeRail);
  wrap.append(body);

  function paint() {
    clear(body);
    // Search still spans every episode, as before — the range only pages
    // the unfiltered list. Clearing the search returns to the range.
    // Newest-first reverses whichever list that produced, in place of
    // re-sorting: the API order is episode order.
    const list = query
      ? episodes.filter(
          (e) => String(e.number).includes(query) || (e.title || "").toLowerCase().includes(query)
        )
      : episodes.filter((e) => !range || (e.number >= range.start && e.number <= range.end));
    if (sortDesc) list.reverse();

    if (!list.length) {
      body.append(empty(episodes.length ? "No episode matches that search." : "No episodes are listed yet."));
      return;
    }
    // One connected append for the whole list: appending row by row to a
    // live grid makes the browser re-run style/layout bookkeeping (and
    // the page-enter observer) for every row of a 99-episode range.
    const frag = document.createDocumentFragment();
    for (const e of list) frag.append(episodeNode(e, anime, paint, { current: String(e.id) === String(currentEpId), onPlay: play }));
    body.append(frag);
  }

  paintRangeRail();
  paint();
  // Watch page: stepping to another episode moves the Now Playing
  // card without rebuilding the section (sort state stays). The
  // panel must always show the playing episode — Continue Watching
  // opens here, and Next/Previous or a change below has to stay
  // visible and changeable. So when the new episode falls outside
  // the current range, the range follows it; when an episode search
  // is narrowing the list and hides it, the search clears instead
  // of leaving no Now Playing card at all.
  wrap._setCurrentEpisode = (epId, epNumber) => {
    currentEpId = epId;
    const ep = episodes.find((e) => String(e.id) === String(epId)) ||
      episodes.find((e) => Number(e.number) === Number(epNumber));
    if (ep) {
      const matchesQuery =
        !query ||
        String(ep.number).includes(query) ||
        (ep.title || "").toLowerCase().includes(query);
      if (!matchesQuery) {
        query = "";
        search.value = "";
      }
      if (range && (ep.number < range.start || ep.number > range.end)) {
        const r = ranges.find((x) => ep.number >= x.start && ep.number <= x.end);
        if (r) {
          range = r;
          rangeLabel.textContent = r.label;
          paintRangeRail();
          paintRangeDownload();
        }
      }
    }
    paint();
  };
  return wrap;
}

/* The kebab and play glyphs are identical on every episode row; parse
   each SVG once and clone it, instead of innerHTML-parsing both for
   every row of a 99-episode range (and again on every search keystroke). */
let epIconTemplates = null;
function episodeIconTemplates() {
  if (!epIconTemplates) {
    epIconTemplates = {
      kebab: el("button", { class: "eprow-kebab", type: "button", title: "More options", html: icon("more", 16) }),
      play: el("span", { class: "eprow-play", html: icon("play", 18) }),
    };
  }
  return epIconTemplates;
}

/* Two-column compact rows (new style): small square thumb, bold
   "Episode N" only — the API carries no episode names, so no subtitle
   line is invented — real SUB/DUB/FILLER/watched chips underneath,
   kebab menu + play circle on the right. The whole row plays. */
function episodeNode(e, anime, refresh, opts = {}) {
  const isCurrent = !!opts.current;
  const play = opts.onPlay || ((ep) => playEpisode(ep));
  const p = store.getProgress(e.id);
  const pct = p && p.duration ? Math.min(100, (p.time / p.duration) * 100) : 0;
  const thumb = api.assetUrl(e.thumbnail || anime.banner || anime.poster);
  const hasBadges = e.has_sub || e.has_dub || e.is_filler || pct > 2 || isCurrent;

  // Kebab menu, same anchored-menu pattern as the range picker: Download
  // opens the download sheet, Mark watched/unwatched toggles the row's
  // watched state and repaints the list.
  function openEpisodeMenu(anchor) {
    closeMenus();
    const watched = pct > 2;
    const menu = el("div", { class: "an-menu" });
    const dl = el(
      "button",
      { class: "an-menu-item", type: "button" },
      el("span", { class: "mi-dot", html: icon("download", 16) }),
      el("span", { class: "mi-body" }, el("b", {}, "Download episode"))
    );
    dl.onclick = () => {
      closeMenus();
      openDownloadOptions(e, anime);
    };
    const mark = el(
      "button",
      { class: "an-menu-item", type: "button" },
      el("span", { class: "mi-dot", html: icon("check", 16) }),
      el("span", { class: "mi-body" }, el("b", {}, watched ? "Mark unwatched" : "Mark watched"))
    );
    mark.onclick = () => {
      closeMenus();
      if (watched) {
        store.clearProgress(e.id);
      } else {
        // Watched means time at the end: the real duration when the player
        // has already saved one, else the 1s/1s sentinel (episode data
        // carries no duration). Neither resumes — the player only resumes
        // when time > 5 and time < duration - 15 — and neither lands in
        // Continue Watching, which filters the same way. animeId is kept
        // so the card's furthest-watched progress still counts it.
        const dur = p?.duration;
        store.saveProgress(
          e.id,
          dur ? { time: dur, duration: dur, animeId: anime.id } : { time: 1, duration: 1, animeId: anime.id }
        );
      }
      refresh?.();
    };
    menu.append(dl, mark);
    openAt(menu, anchor, { width: 220 });
  }

  const kebab = episodeIconTemplates().kebab.cloneNode(true);
  kebab.onclick = (ev) => {
    ev.stopPropagation();
    openEpisodeMenu(kebab);
  };

  const node = el("div", {
    class: "eprow" + (pct > 2 ? " seen" : "") + (isCurrent ? " current" : ""),
    "data-ep-id": String(e.id),
    role: "button",
    tabindex: "0",
    title: `Play episode ${e.number}`,
    onclick: () => play(e),
    onkeydown: (ev) => {
      // A keypress on the kebab (or any inner control) is that control's,
      // not the row's — without this, Enter on the kebab would both open
      // the menu and play the episode.
      if (ev.target !== node) return;
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        play(e);
      }
    },
  });
  node.append(
    el("div", { class: "eprow-thumb" }, el("img", { src: thumb, loading: "lazy", decoding: "async", alt: "" })),
    el(
      "div",
      { class: "eprow-body" },
      el("div", { class: "eprow-title" }, `Episode ${e.number}`),
      hasBadges
        ? el(
            "div",
            { class: "eprow-badges" },
            e.has_sub ? el("span", { class: "eb sub" }, "SUB") : null,
            e.has_dub ? el("span", { class: "eb dub" }, "DUB") : null,
            e.is_filler ? el("span", { class: "eb fill" }, "FILLER") : null,
            pct > 2 && !isCurrent ? el("span", { class: "eb watched" }, `${Math.round(pct)}%`) : null,
            isCurrent ? el("span", { class: "eb now" }, "NOW PLAYING") : null
          )
        : null
    ),
    kebab,
    episodeIconTemplates().play.cloneNode(true)
  );
  // Native append() stringifies a null child as the text "null" — the
  // el() helper skips nulls, but this is a direct append, so only append
  // the progress bar when there is progress to show.
  if (pct > 2) node.append(el("div", { class: "eprow-prog" }, el("i", { style: `width:${pct}%` })));
  return node;
}

/* ------------------------------- characters ------------------------------ */

function charactersSection(anime) {
  const strip = el(
    "div",
    { class: "an-chars" },
    anime.characters.map((c) =>
      el(
        "div",
        { class: "an-char" },
        el("div", { class: "char-face" }, img(c.image, c.name)),
        el("div", { class: "char-name" }, c.name),
        c.role ? el("div", { class: "char-role " + (c.role === "main" ? "main" : "") }, c.role) : null,
        c.voice_actor?.name
          ? el("div", { class: "char-va" }, `${c.voice_actor.name}`)
          : null
      )
    )
  );
  return el(
    "section",
    { class: "an-section" },
    el("div", { class: "an-sec-head" }, el("div", { class: "an-sec-title" }, el("h2", {}, "Characters"))),
    strip
  );
}

/* ---------------------------------- tabs --------------------------------- */

function tabsSection(anime) {
  const body = el("div", { class: "an-tabbody" });
  const moreTab = el("button", { class: "an-tab on" }, "More like this");
  const cmtTab = el("button", { class: "an-tab" }, `Comments${anime.comments_count ? ` (${anime.comments_count})` : ""}`);

  const showMore = () => {
    moreTab.classList.add("on");
    cmtTab.classList.remove("on");
    clear(body);
    body.append(moreLikeThis(anime));
  };
  const showComments = () => {
    cmtTab.classList.add("on");
    moreTab.classList.remove("on");
    clear(body);
    body.append(
      commentsPanel({
        animeId: anime.id,
        episodeId: null,
        initialCount: anime.comments_count,
        onCount: (n) => (cmtTab.textContent = `Comments (${n})`),
      })
    );
  };
  moreTab.onclick = showMore;
  cmtTab.onclick = showComments;

  const wrap = el(
    "section",
    { class: "an-section an-tabsec" },
    el("div", { class: "an-tabbar" }, moreTab, cmtTab),
    body
  );
  showMore();
  return wrap;
}

function moreLikeThis(anime) {
  const wrap = el("div", {});
  const rec = anime.recommended || [];
  const related = anime.related || [];

  if (rec.length) {
    wrap.append(el("h3", { class: "an-sub" }, "Recommended"));
    wrap.append(el("div", { class: "grid an-grid" }, rec.map((it) => card(it))));
  }
  if (related.length) {
    wrap.append(el("h3", { class: "an-sub" }, "Related"));
    wrap.append(el("div", { class: "grid an-grid" }, related.map((it) => card(it))));
  }
  if (!rec.length && !related.length) wrap.append(empty("Nothing similar was found for this title."));
  return wrap;
}
export function clearAnimeAccent() {
  // Leaving an anime page returns to the default tint, not to untinted.
  applyDefaultTint();
}

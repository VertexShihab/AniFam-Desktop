import * as api from "./api.js";
import { card } from "./cards.js";
import { familyFilter } from "./family.js";
import { clear, el, empty, isNavCurrent, navToken, skeletonCards } from "./dom.js";
import { icon } from "./icons.js";
import { closeModal, openModal } from "./modal.js";

/* The API has no route that returns more of a single home row — those rows are a
   fixed size. So every "See all" maps onto the closest thing /browse can express,
   and the filter sheet adjusts from there. */
export const SOURCES = {
  trending: { title: "Trending Now", params: { sort: "popular" } },
  latest: { title: "Latest Episodes", params: { sort: "recent" } },
  new_releases: { title: "New Releases", params: { sort: "recent" } },
  top_airing: { title: "Top Airing", params: { status: "airing", sort: "popular" } },
  most_popular: { title: "Most Popular", params: { sort: "popular" } },
  completed: { title: "Completed", params: { status: "completed" } },
  top_movies: { title: "Top Movies", params: { type: "Movie", sort: "score" } },
};

const SORTS = [
  ["recent", "Recently updated"],
  ["popular", "Most popular"],
  ["score", "Top rated"],
  ["title", "Title A to Z"],
];
const TYPES = ["TV", "Movie", "OVA", "ONA", "Special", "Music"];
const STATUSES = [
  ["airing", "Airing"],
  ["completed", "Completed"],
  ["upcoming", "Upcoming"],
];
const SEASONS = [
  ["WINTER", "Winter"],
  ["SPRING", "Spring"],
  ["SUMMER", "Summer"],
  ["FALL", "Fall"],
];

const FACETS = ["sort", "type", "status", "season", "year", "genre"];
const GENRE_CAP = 12;

const thisYear = new Date().getFullYear();
const YEARS = Array.from({ length: 11 }, (_, i) => String(thisYear + 1 - i));

const facetsFor = (f) => {
  const q = {};
  for (const key of FACETS) if (f[key]) q[key] = f[key];
  return q;
};

const countChanges = (f, base) => FACETS.filter((k) => (f[k] || "") !== (base[k] || "")).length;

/* ------------------------------ filter sheet ------------------------------ */

/* Single-select chips that toggle back off, the way the app's own filter panel
   behaves — tapping the live chip clears it rather than trapping the user in a
   selection they cannot undo. Nothing is fetched until Apply. */
function filterSheet(base, genres, current, onApply) {
  const draft = { ...current };
  const chips = [];

  function group(key, label, options) {
    const nodes = options.map(([value, text]) => {
      const b = el("button", { class: "opt-pill", type: "button", onclick: () => toggle(key, value) }, text);
      chips.push([key, value, b]);
      return b;
    });
    return el("div", { class: "fs-group" }, el("div", { class: "fs-label" }, label), el("div", { class: "fs-chips" }, nodes));
  }

  function toggle(key, value) {
    draft[key] = draft[key] === value ? "" : value;
    paint();
  }

  function paint() {
    for (const [key, value, node] of chips) node.classList.toggle("on", draft[key] === value);
    resetBtn.disabled = countChanges(draft, base) === 0;
  }

  const genreNodes = genres.map((g) => {
    const b = el("button", { class: "opt-pill", type: "button", onclick: () => toggle("genre", g.slug) }, g.name);
    chips.push(["genre", g.slug, b]);
    return b;
  });

  let expanded = false;
  const genreMore = el("button", { class: "link-btn fs-more", type: "button" });
  const setExpanded = (on) => {
    expanded = on;
    genreNodes.forEach((n, i) => (n.hidden = !on && i >= GENRE_CAP));
    genreMore.textContent = on ? "Show fewer" : `All ${genreNodes.length} genres`;
  };

  const body = el(
    "div",
    { class: "fs-body" },
    group("sort", "Sort by", SORTS),
    group("type", "Type", TYPES.map((t) => [t, t])),
    group("status", "Status", STATUSES),
    group("season", "Season", SEASONS),
    group("year", "Year", YEARS.map((y) => [y, y])),
    genres.length
      ? el(
          "div",
          { class: "fs-group" },
          el("div", { class: "fs-label" }, "Genre"),
          el("div", { class: "fs-chips" }, genreNodes),
          genreNodes.length > GENRE_CAP ? genreMore : null
        )
      : null
  );

  if (genreNodes.length > GENRE_CAP) {
    setExpanded(false);
    genreMore.onclick = () => setExpanded(!expanded);
  }

  const resetBtn = el("button", { class: "btn", type: "button" }, "Reset");
  resetBtn.onclick = () => {
    Object.assign(draft, base);
    paint();
  };

  const applyBtn = el("button", { class: "btn primary", type: "button" }, "Apply");
  applyBtn.onclick = () => {
    closeModal();
    onApply({ ...draft });
  };

  const node = el(
    "div",
    { class: "modal fs-sheet", role: "dialog", "aria-modal": "true" },
    el(
      "div",
      { class: "fs-head" },
      el("h2", { class: "m-title" }, "Filters"),
      el("button", { class: "fs-x", type: "button", title: "Close", html: icon("close", 16), onclick: closeModal })
    ),
    body,
    el("div", { class: "fs-foot" }, resetBtn, el("span", { class: "grow" }), applyBtn)
  );

  paint();
  return node;
}

/* ------------------------------- list page ------------------------------- */

export async function listView(view, params) {
  const gen = navToken();
  const src = SOURCES[params.get("src")] || null;
  const genreSlug = params.get("genre") || "";

  /* Where "Reset" in the filter sheet returns to. Not an unfiltered list: a
     "Top Movies" page that resets to every title on the site reads as a bug. */
  const build = () => {
    const f = { sort: "", type: "", status: "", season: "", year: "", genre: "" };
    if (src) Object.assign(f, src.params);
    if (genreSlug) f.genre = genreSlug;
    return f;
  };
  const base = build();
  let filters = { ...base };

  // Speed round: the first browse page does not depend on the genre
  // list (filters come from the route), so both run together instead
  // of genres-then-browse serially. The router's shell skeleton
  // stays up meanwhile (round 46: no second loading shape).
  const firstPage = api.browse({ ...facetsFor(filters), page: 1 });
  firstPage.catch(() => {}); // load() below owns the error paint
  const genres = (await api.getGenres().catch(() => [])) || [];
  // A newer route may have taken over while the genres were loading.
  if (!isNavCurrent(gen)) return;
  const genreName = genreSlug ? genres.find((g) => g.slug === genreSlug)?.name : "";
  const title = src?.title || genreName || "Browse";

  let page = 1;
  let shown = 0;
  let hasMore = false;

  const count = el("div", { class: "fw-count" });
  const grid = el("div", { class: "fw-grid" });
  const foot = el("div", { class: "pager" });

  const badge = el("span", { class: "cnt" });
  const filterBtn = el("button", { class: "fw-filter", type: "button", title: "Filter this list" });
  filterBtn.append(
    el("span", { class: "fw-ico", html: icon("filter", 16) }),
    el("span", {}, "Filter"),
    badge
  );
  filterBtn.onclick = () =>
    openModal(
      filterSheet(base, genres, filters, (next) => {
        filters = next;
        paintFilter();
        load(true);
      })
    );

  function paintFilter() {
    const n = countChanges(filters, base);
    badge.textContent = String(n);
    badge.hidden = !n;
  }

  clear(view);
  view.append(
    el(
      "div",
      { class: "fw-wrap" },
      el(
        "div",
        { class: "fw-head" },
        el("button", {
          class: "fw-back",
          type: "button",
          title: "Back to Home",
          html: icon("chevronLeft", 18),
          onclick: () => (location.hash = "#/"),
        }),
        el("div", { class: "fw-heading" }, el("h2", {}, title), count),
        filterBtn
      ),
      grid,
      foot
    )
  );

  async function load(reset, prefetched = null) {
    if (reset) {
      page = 1;
      shown = 0;
      clear(grid);
      grid.append(...skeletonCards(16));
      clear(foot);
    }
    let resp;
    try {
      resp = await (prefetched || api.browse({ ...facetsFor(filters), page }));
    } catch (e) {
      if (!reset) return;
      clear(grid);
      grid.append(empty("Could not load this list: " + (e?.message || e)));
      return;
    }
    const got = familyFilter(Array.isArray(resp) ? resp : resp?.data || resp?.items || []);
    const meta = Array.isArray(resp) ? {} : resp?.meta || resp || {};
    if (reset) clear(grid);
    if (reset && !got.length) grid.append(empty("Nothing here with these filters."));
    // One connected append for the page of cards, not one live append
    // per card (same pattern as the episode list).
    const frag = document.createDocumentFragment();
    got.forEach((it, i) => frag.append(card(it, { eager: reset && page === 1 && i < 12 })));
    grid.append(frag);
    shown += got.length;
    hasMore = !!meta.has_more;

    count.textContent = shown ? (hasMore ? `${shown}+ titles` : `${shown} titles`) : "";

    clear(foot);
    if (hasMore) {
      const btn = el("button", { class: "btn", type: "button" }, "Load more");
      btn.onclick = () => {
        btn.disabled = true;
        btn.textContent = "Loading...";
        page += 1;
        load(false);
      };
      foot.append(btn);
    }
  }

  paintFilter();
  load(true, firstPage);
}

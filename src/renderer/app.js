import * as api from "./api.js";
import * as auth from "./auth.js";
import * as library from "./library.js";
import { card, rankedRow, row } from "./cards.js";
import { FAMILY_BLOCK_MESSAGE, familyFilter, familyPlayBlocked, isBlockedGenre, isFamilyMode } from "./family.js";
import { continueView } from "./continue.js";
import { downloadedSeries, findDownloaded, stepDownloadedQueue } from "./queue-logic.js";
import {
  clear,
  el,
  empty,
  errorState,
  fmtDate,
  fmtTime,
  img,
  isNavCurrent,
  navToken,
  nextNav,
  offlineState,
  pageLoading,
  skeletonCards,
  skeletonGenres,
  skeletonGrid,
  skeletonHome,
  toast,
} from "./dom.js";
import { icon, winGlyph } from "./icons.js";
import { listView } from "./list.js";
import { closeModal, openSignIn, requireSignIn } from "./modal.js";
import { initMediaKeys } from "./mediakeys.js";
import { initGamepad } from "./gamepad.js";
import * as store from "./store.js";
import { setTheme, resolvedTheme, onThemeChange } from "./theme.js";
import { applyAnimeAccent, applyDefaultTint, reapplyStoredTint } from "./accent.js";
import { paintAppVersion, autoCheckForUpdates } from "./updater.js";
import { installDiagnostics } from "./diagnostics.js";
import { WatchPage } from "./watch.js";

// Diagnostics ring buffers (Settings → About → Export logs): capture
// uncaught errors / console error+warn from the first paint on.
installDiagnostics();

/* Native-app surface, not a web page (user report 2026-12-20): no
   right-click browser menu ("Save image as", "Copy image link", …)
   and no dragging text or poster art around the window, anywhere in
   the app. Text fields keep both — paste / select / drag text there
   is real work. Bubble phase and preventDefault only, so handlers
   that own a right-click still run: the player's picture right-click
   (clean mode toggle, player.js) fires first on the video element. */
const isTextField = (t) =>
  t instanceof Element &&
  (t.isContentEditable ||
    !!t.closest(
      'textarea, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"])'
    ));
document.addEventListener("contextmenu", (e) => {
  if (!isTextField(e.target)) e.preventDefault();
});
document.addEventListener("dragstart", (e) => {
  if (!isTextField(e.target)) e.preventDefault();
});
/* Whole-app drag lock, JS half (CSS half at the end of styles.css):
   no stray text selection smearing across a page/dialog, and no
   dropping dragged text/files onto the app surface. Text fields keep
   select + drop, same exception as above. */
document.addEventListener("selectstart", (e) => {
  if (!isTextField(e.target)) e.preventDefault();
});
for (const type of ["dragover", "drop"]) {
  document.addEventListener(type, (e) => {
    if (!isTextField(e.target)) e.preventDefault();
  });
}
/* scrollLeft snap: every scroller except the intentional horizontal
   shelves/rails (and text fields, which scroll sideways while typing)
   is locked to scrollLeft 0, so no pane can sit shifted sideways even
   if a wide child, a horizontal wheel or a scrollbar drag gets it
   there. Scroll does not bubble, so listen in the capture phase;
   setting it back fires one more scroll event with scrollLeft 0,
   which the guard lets through. */
const HORIZONTAL_SCROLLER =
  ".row-items, .rank-row, .an-chars, .av-tabs, .sf-chips, .ml-chip-row, .wp-ranges";
document.addEventListener(
  "scroll",
  (e) => {
    const t = e.target;
    if (!(t instanceof Element) || !t.scrollLeft) return;
    if (isTextField(t) || t.closest(HORIZONTAL_SCROLLER)) return;
    t.scrollLeft = 0;
  },
  true
);

/* Round 38: the heavy route/player modules load on first use, not at
   boot. Together player+anime+downloads(+comments/watchparty)+
   community+profile+settings+stats are over half the renderer's JS;
   parsing them all before the first home paint taxed every cold
   start for pages the user may not open. The core flows (player,
   anime, downloads) are prefetched in idle time after boot so the
   first click is still warm; the rest load on their route. Each
   loader caches its module, so teardown hooks and the detail page's
   current-anime state stay reachable exactly as with static imports. */
let playerMod = null;
let animeMod = null;
let downloadsMod = null;
let communityMod = null;
let settingsMod = null;
const loadPlayer = async () => (playerMod ??= await import("./player.js"));
const loadAnime = async () => (animeMod ??= await import("./anime.js"));
const loadDownloads = async () => (downloadsMod ??= await import("./downloads.js"));
const loadCommunity = async () => (communityMod ??= await import("./community.js"));
const loadSettings = async () => (settingsMod ??= await import("./settings.js"));
const currentAnime = () => animeMod?.currentAnime() || null;

const view = document.getElementById("view");
const suggestBox = document.getElementById("suggest");
const searchBox = document.getElementById("searchbox");
const accountBtn = document.getElementById("account");

/* ------------------------------ helpers ------------------------------ */

function showSkeleton(node) {
  // Round 46: the router already painted this route's skeleton as
  // the shell; repainting it would be a second loading shape.
  if (view.firstElementChild?.classList.contains("page-shell")) return;
  clear(view);
  view.append(node);
}

function fail(err, gen) {
  clear(view);
  if (api.isOffline()) {
    view.append(offlineState(() => route()));
    startOfflineRetry(gen);
  } else {
    view.append(
      errorState({ title: "Could not load this page", message: err?.message || String(err), retry: () => route() })
    );
  }
}

/* Round 14 — offline auto-retry: when a page fails because the API is
   unreachable, the app retries by itself, again and again, with a growing
   wait (5s, 10s, 15s, 20s, then 30s) instead of sitting on the offline
   screen until the user presses Try again. The countdown is painted into
   the offline state's [data-retry] line. The loop ends the moment a newer
   navigation runs — the user clicking anywhere, the Try again button, or
   the network coming back all bump the nav token, and the interval checks
   it every second — so a retry can never paint over the page the user is
   actually on. A successful load resets the wait via onNetworkChange. */
let offlineRetryTimer = null;
let offlineRetryCount = 0;
const OFFLINE_RETRY_DELAYS = [5, 10, 15, 20, 30]; // seconds, capped at 30

function stopOfflineRetry() {
  if (offlineRetryTimer !== null) {
    clearInterval(offlineRetryTimer);
    offlineRetryTimer = null;
  }
}

function startOfflineRetry(gen) {
  stopOfflineRetry();
  const delay = OFFLINE_RETRY_DELAYS[Math.min(offlineRetryCount, OFFLINE_RETRY_DELAYS.length - 1)];
  let left = delay;
  const paint = () => {
    const node = view.querySelector("[data-retry]");
    if (node) node.textContent = `Retrying automatically in ${left}s…`;
  };
  paint();
  offlineRetryTimer = setInterval(() => {
    if (navToken() !== gen || !view.querySelector("[data-retry]")) {
      stopOfflineRetry();
      return;
    }
    left -= 1;
    if (left <= 0) {
      stopOfflineRetry();
      offlineRetryCount += 1;
      route();
      return;
    }
    paint();
  }, 1000);
}

const paged = (resp) => (Array.isArray(resp) ? resp : resp?.data || resp?.items || []);
const pagedMeta = (resp) => (Array.isArray(resp) ? {} : resp?.meta || resp || {});

/* --------------------------- page-enter (round 18) ---------------------------
   ytm-rs's page entry, two layers (the CSS lives in styles-glass.css):
   the whole page fades/rises over 320ms while its cards, rows and
   headers cascade in staggered by index. No crossfade — the old page
   is already gone when this runs.

   The engine arms on every route() and watches #view. Views paint in
   stages (shell, skeleton, then content, sometimes header first and
   cards after a fetch), so the animation starts when real content is
   painted, not at the click: skeleton-only states never trigger it,
   and a container that is still skeleton/empty when the page triggers
   cascades its items when they land. Grouping follows ytm-rs: each
   shelf/grid/list container is its own group, its header is index 0
   and its items 1,2,3… left to right (capped at 14); standalone
   blocks (hero, page header, profile cards' wrapper…) form a loose
   sequence of their own. A group below the fold does not start until
   it first scrolls into view — ytm-rs's arrive groups behave the
   same ("what's laid out off screen isn't seen arriving").

   In-place re-renders must not replay it: a repaint that replaces the
   page's top-level blocks (profile/settings refresh, history and
   continue-watching paint) stands the engine down, a container that
   already cascaded never cascades its replacement items (My List
   filter chips, episode search/range, list filters, Community tab
   switches, downloads progress re-renders), and the observer disarms
   a few seconds after the page lands. After the first scan only
   pending containers and groups inside a newly landed top-level
   block may still join. */

const ARRIVE_CARD_CONTAINERS = ".row-items, .rank-row, .grid, .fw-grid, .genre-grid, .an-chars, .pf-cols";
const ARRIVE_ROW_CONTAINERS = ".cw-list, .posts, .an-eps, .dl-list, .ml-chip-row, .tabs, .menu";
const ARRIVE_CONTAINERS = `${ARRIVE_CARD_CONTAINERS}, ${ARRIVE_ROW_CONTAINERS}`;
const ARRIVE_HEADERS = ".sec-head, .an-sec-head, .an-tabbar, .cw-head, .fw-head, .head-row, .filters, .section > h2";
// What counts as real content rather than a skeleton-only state.
const PAGE_REAL =
  ".sec-head, .head-row, .hero:not(.sk), .an-hero, .pf, .tabs, .ml-chip-row, .fw-head, .cw-head, " +
  ".filters, .state, .empty, .quiet-empty, .guest-card, .genre-grid, .section > h2, h1";
// How long after the page lands late parts (a fetch filling a pending
// container, home's shelves after Continue Watching) may still join.
const PAGE_ENTER_WINDOW_MS = 3000;

let pageEnter = null;

function reduceMotionOn() {
  return (
    document.body.classList.contains("reduce-motion") ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function armPageEnter() {
  disarmPageEnter();
  // Reduce motion: no transition, no cascade — content is simply there.
  // (The CSS also forces animation:none, for a mid-flight toggle.)
  if (reduceMotionOn()) return;
  const st = {
    triggered: false,
    pageTagged: new WeakSet(),
    arriveTagged: new WeakSet(),
    doneContainers: new WeakSet(),
    pendingContainers: new Set(),
    claimedHeaders: new WeakSet(),
    headerByContainer: new WeakMap(),
    topChildren: new Set(),
    deferred: new Map(),
    cleanupAt: new WeakMap(),
    scanQueued: false,
    addedTop: [],
    timer: null,
    observer: null,
    io: null,
  };
  st.observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.target !== view) continue;
      // A repaint replacing the landed page (profile refresh, history
      // paint…) is not a navigation: stand down without animating it.
      if (st.triggered && [...r.removedNodes].some((n) => st.topChildren.has(n))) {
        disarmPageEnter();
        return;
      }
      for (const n of r.addedNodes) if (n instanceof Element) st.addedTop.push(n);
    }
    queuePageEnterScan(st);
  });
  st.observer.observe(view, { childList: true, subtree: true });
  st.io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        st.io.unobserve(e.target);
        const items = st.deferred.get(e.target);
        st.deferred.delete(e.target);
        if (items && pageEnter === st && e.target.isConnected) tagArriveItems(st, items);
      }
    },
    { root: view, threshold: 0 }
  );
  pageEnter = st;
  queuePageEnterScan(st);
}

function disarmPageEnter() {
  if (!pageEnter) return;
  pageEnter.observer.disconnect();
  pageEnter.io.disconnect();
  clearTimeout(pageEnter.timer);
  pageEnter = null;
}

function queuePageEnterScan(st) {
  if (st.scanQueued) return;
  st.scanQueued = true;
  requestAnimationFrame(() => {
    st.scanQueued = false;
    if (pageEnter === st) scanPageEnter(st);
  });
}

/* Remove the animation classes once both layers have finished, so no
   element keeps a transform that could break fixed positioning, menus
   or the card hover lift. One deadline per element, extended if the
   second layer is tagged after the first — removing a class early
   would restart the surviving animation. */
function scheduleEnterCleanup(st, node, ms) {
  const at = Date.now() + ms;
  if ((st.cleanupAt.get(node) || 0) >= at) return;
  st.cleanupAt.set(node, at);
  setTimeout(() => {
    if (st.cleanupAt.get(node) > Date.now()) return;
    node.classList.remove("page-enter", "arrive", "arrive-row");
    node.style.removeProperty("--arrive-i");
  }, ms + 80);
}

function tagPageLayer(st, node) {
  if (st.pageTagged.has(node)) return;
  st.pageTagged.add(node);
  node.classList.add("page-enter");
  scheduleEnterCleanup(st, node, 320);
}

function tagArriveItems(st, items) {
  if (reduceMotionOn()) return;
  for (const { node, kind, index } of items) {
    if (!node.isConnected || node.classList.contains("arrive")) continue;
    const i = Math.min(index, 14);
    node.style.setProperty("--arrive-i", String(i));
    node.classList.add("arrive");
    if (kind === "row") node.classList.add("arrive-row");
    scheduleEnterCleanup(st, node, i * 45.5 + 559);
  }
}

/* The header that belongs to a container: the nearest preceding
   sibling (of the container, then of each ancestor up to #view's
   child) that is a header or wraps one — a shelf's .sec-head, the
   section above a search grid, the head wrap above the downloads
   list. Claimed once, so two groups never share a header. */
function arriveHeaderFor(st, container) {
  // Remembered per container: a pending container's header is claimed
  // on the first scan, and its items must keep their index offset
  // when they land on a later scan.
  if (st.headerByContainer.has(container)) return st.headerByContainer.get(container);
  let found = null;
  let node = container;
  while (node && node !== view && !found) {
    let sib = node.previousElementSibling;
    while (sib && !found) {
      if (!sib.matches(ARRIVE_CONTAINERS)) {
        const head = sib.matches(ARRIVE_HEADERS) ? sib : sib.querySelector(":scope > .head-row, :scope > h2");
        if (head && !st.claimedHeaders.has(head) && !head.closest(".sk")) {
          st.claimedHeaders.add(head);
          found = head;
        }
      }
      sib = sib.previousElementSibling;
    }
    node = node.parentElement;
  }
  st.headerByContainer.set(container, found);
  return found;
}

/* Round 38: only the first screenful of a group can be seen arriving —
   the stagger index already caps at 14, so item 25 and item 778 of a
   history list animate identically, off screen. Tagging every row of
   an 800-row list cost a style recalc + animation + cleanup timer per
   row for nothing visible; cap each group at a generous screenful
   (a full 22-card shelf still cascades whole).
   Round 46: that cap left a hole in the 66-tile genre grid — tiles
   1-23 were delayed invisible while 24+ showed at once, so rows 2-3
   were blank with row 4 visible under them. Groups up to 96 items
   now cascade whole, with the delay counted by ROW (plus a small
   per-column step) and capped, so nothing below a blank row is
   visible first. Huge lists (800-row history) keep the 24 cap. */
const ARRIVE_MAX_ITEMS = 24;
const ARRIVE_WHOLE_MAX = 96;

/* Collect the cascade groups currently in #view: one per container
   (header index 0, items after it), plus the loose standalone blocks
   in document order. A container still holding skeleton/loader
   children (or nothing) is pending: its header cascades now, its
   items when they land. */
function collectArriveGroups(st) {
  const groups = [];
  const containers = [...view.querySelectorAll(ARRIVE_CONTAINERS)].filter((c) => !c.closest(".sk"));
  for (const container of containers) {
    const kind = container.matches(ARRIVE_CARD_CONTAINERS) ? "card" : "row";
    const header = arriveHeaderFor(st, container);
    const items = [];
    if (header) items.push({ node: header, kind: "row", index: 0 });
    let realKids = 0;
    let skeletonKids = 0;
    const kids = [...container.children];
    const whole = kids.length <= ARRIVE_WHOLE_MAX;
    // Columns in the first row, for the row-based delay below.
    let cols = 1;
    if (whole && kids.length > ARRIVE_MAX_ITEMS) {
      const top0 = kids[0].offsetTop;
      const firstNextRow = kids.findIndex((k) => k.offsetTop > top0 + 2);
      cols = firstNextRow > 0 ? firstNextRow : kids.length;
    }
    for (const k of kids) {
      // A skeleton child is either marked itself or is a skeleton
      // wrapper (a .grid/.eps of .sk rows appended into the real
      // container); real cards/rows never match a container class,
      // so the deep check only runs for those wrappers.
      const isSkeleton =
        k.classList.contains("sk") ||
        k.classList.contains("loader") ||
        (k.matches(ARRIVE_CONTAINERS) && k.querySelector(".sk"));
      if (isSkeleton) {
        skeletonKids++;
        continue;
      }
      if (whole || items.length < ARRIVE_MAX_ITEMS) {
        const index = whole && kids.length > ARRIVE_MAX_ITEMS
          ? Math.min(8, Math.floor(realKids / cols) * 1.1 + (realKids % cols) * 0.08) + (header ? 0.5 : 0)
          : realKids + (header ? 1 : 0);
        items.push({ node: k, kind, index });
      }
      realKids++;
    }
    const pending = realKids === 0 || skeletonKids > 0;
    groups.push({ anchor: header || container, container, items, pending, hasItems: realKids > 0 });
  }
  // Loose blocks: walk the page's structure; wrappers that contain a
  // group or a claimed header are recursed into, everything else that
  // is a real block cascades as one item of the loose sequence.
  const loose = [];
  const claimed = new Set(groups.flatMap((g) => g.items.map((i) => i.node)));
  const walk = (parent) => {
    for (const child of parent.children) {
      if (child.classList.contains("page-shell") || child.classList.contains("sk")) continue;
      // Pagers and bare buttons (Load more) are furniture, not blocks.
      if (child.matches(".pager, button")) continue;
      if (child.matches(ARRIVE_CONTAINERS) || claimed.has(child)) continue;
      if (child.querySelector(ARRIVE_CONTAINERS) || child.querySelector(ARRIVE_HEADERS)) {
        walk(child);
        continue;
      }
      if (child.children.length || child.textContent.trim()) loose.push(child);
    }
  };
  walk(view);
  loose.forEach((node, i) =>
    groups.push({ anchor: node, container: null, items: [{ node, kind: "row", index: i }], pending: false, hasItems: true })
  );
  return groups;
}

function scanPageEnter(st) {
  if (reduceMotionOn()) return disarmPageEnter();
  const addedTop = st.addedTop.splice(0);
  const firstScan = !st.triggered;
  if (firstScan) {
    // Wait for real content: the router's shell and skeleton-only
    // states do not count, so the animation plays when the new page
    // is painted, not while it is still loading.
    const ready = [...view.children].some(
      (child) =>
        !child.classList.contains("page-shell") &&
        (child.children.length || child.textContent.trim()) &&
        !(child.querySelector(".sk, .loader") && !child.querySelector(PAGE_REAL))
    );
    if (!ready) return;
    st.triggered = true;
    st.topChildren = new Set(view.children);
    for (const child of view.children) {
      if (!child.classList.contains("page-shell")) tagPageLayer(st, child);
    }
    st.timer = setTimeout(() => {
      // The observer stands down; below-fold groups already deferred
      // to the IntersectionObserver still cascade when scrolled to.
      st.observer.disconnect();
    }, PAGE_ENTER_WINDOW_MS);
  } else {
    // Late top-level blocks (home's shelves landing after Continue
    // Watching) join the page layer; replacements never reach here —
    // the observer stands down on those first.
    for (const node of addedTop) {
      if (node.isConnected && node.parentElement === view && !node.classList.contains("page-shell")) {
        st.topChildren.add(node);
        tagPageLayer(st, node);
      }
    }
  }

  const viewBottom = view.getBoundingClientRect().bottom;
  for (const group of collectArriveGroups(st)) {
    const { container } = group;
    if (container && st.doneContainers.has(container)) continue;
    if (!firstScan) {
      // After the page has landed, only a pending container filling
      // in or a group inside a newly landed top-level block may still
      // join. Anything else first seen now is an in-place re-render
      // (a filter chip, a tab switch, a progress repaint) and is
      // left exactly as it painted.
      const joinsLate =
        (container && st.pendingContainers.has(container)) ||
        addedTop.some((top) => top === group.anchor || top.contains(group.anchor));
      if (!joinsLate) continue;
    }
    if (container) {
      if (group.pending) st.pendingContainers.add(container);
      else if (group.hasItems) {
        st.pendingContainers.delete(container);
        st.doneContainers.add(container);
      }
    }
    const fresh = group.items.filter((i) => !st.arriveTagged.has(i.node));
    if (!fresh.length) continue;
    for (const i of fresh) st.arriveTagged.add(i.node);
    // Below the fold: hold the group until it first shows, like
    // ytm-rs. The anchor is the header when there is one.
    if (group.anchor.getBoundingClientRect().top > viewBottom + 40) {
      // Merge with anything already deferred for this anchor (a
      // pending container below the fold whose items land before it
      // is scrolled to: header first, cards after).
      st.deferred.set(group.anchor, [...(st.deferred.get(group.anchor) || []), ...fresh]);
      st.io.observe(group.anchor);
    } else {
      tagArriveItems(st, fresh);
    }
  }
}

/* ------------------------------ cards ------------------------------ */

/* ---------------------------- my list control ---------------------------- */

function closePopovers() {
  document.querySelectorAll(".popover, .an-menu").forEach((n) => n.remove());
  document.removeEventListener("click", closePopovers);
}

/* ------------------------------ home ------------------------------ */

/* Every shelf opens onto more of itself. Top 10 is the odd one out: it is ten
   items by definition, so it carries its own Today/Week/Month switch instead of
   a "See all" that would lead nowhere. */
const HOME_ROWS = [
  { key: "trending", title: "Trending Now", ranked: true },
  { key: "latest", title: "Latest Episodes" },
  { key: "new_releases", title: "New Releases" },
  { key: "top_airing", title: "Top Airing" },
  { key: "most_popular", title: "Most Popular" },
  { key: "completed", title: "Completed" },
  { key: "top_movies", title: "Top Movies" },
];

const TOP10_TABS = [
  ["today", "Today"],
  ["week", "Week"],
  ["month", "Month"],
];

function shelfHead(title, ...trailing) {
  return el("div", { class: "sec-head" }, el("h2", {}, title), ...trailing);
}

function top10Section(byPeriod) {
  const wrap = el("div", { class: "rank-slot" });
  let period = "today";

  // The API sends the same ten titles for all three periods, so a switch over
  // them changes nothing on screen. It comes back the moment the lists differ.
  const sig = (key) => (byPeriod[key] || []).map((a) => a.id).join();
  const periodsDiffer = TOP10_TABS.some(([key]) => sig(key) !== sig(TOP10_TABS[0][0]));

  if (!periodsDiffer) {
    const list = byPeriod.today || [];
    if (list.length) wrap.append(rankedRow(list));
    return el("div", { class: "section" }, shelfHead("Top 10"), wrap);
  }
  const tabs = TOP10_TABS.map(([key, label]) => {
    const b = el("button", { class: "opt-pill", type: "button" }, label);
    b.onclick = () => {
      period = key;
      paint();
    };
    b.dataset.period = key;
    return b;
  });

  function paint() {
    for (const b of tabs) b.classList.toggle("on", b.dataset.period === period);
    clear(wrap);
    const list = byPeriod[period] || [];
    if (list.length) wrap.append(rankedRow(list));
  }

  paint();
  return el(
    "div",
    { class: "section" },
    shelfHead("Top 10", el("div", { class: "opt-pills top10-tabs" }, tabs)),
    wrap
  );
}

/* The spotlight is the server's list, in the server's order — eleven titles at
   the moment, re-ranked whenever the site's staff change it. It pages through
   the first eight on its own, and arrows and dots move it by hand.
   Two stacked layers let a slide cross-fade without the hero going black while
   the next banner is still downloading. */
const HERO_MS = 7000;
const HERO_POLL = 2000;

// The slide the hero is showing — the page tint follows it, and the player
// close restores it. Updated in paint() even while the player is open, so a
// close lands on the slide that is actually showing.
let heroCurrent = null;

// The hero has no episode list; fetch it, then open the same download sheet
// the detail page and the player use, for episode 1. With no episodes (or a
// failed fetch) the detail page is the sensible fallback — its Download
// button opens the season checklist.
async function downloadHero(a) {
  try {
    const resp = await api.getEpisodes(a.id);
    const eps = resp?.data || [];
    if (eps.length) return (await loadDownloads()).openDownloadOptions(eps[0], a);
  } catch {
    /* fall through to the detail page */
  }
  location.hash = `#/anime/${a.id}`;
}

function heroCarousel(items) {
  const slides = items.filter((a) => a.banner || a.poster).slice(0, 8);
  if (!slides.length) return null;

  const art = (a) => api.assetUrl(a.banner || a.poster);
  const layers = [el("div", { class: "hero-bg" }), el("div", { class: "hero-bg" })];
  const info = el("div", { class: "hero-info" });
  const dots = slides.map((a, i) =>
    el("button", {
      class: "hero-dot",
      type: "button",
      "aria-label": `Show ${a.title}`,
      onclick: () => go(i),
    })
  );

  const warmed = new Set();
  function warm(i) {
    const url = art(slides[(i + slides.length) % slides.length]);
    if (warmed.has(url)) return;
    warmed.add(url);
    new Image().src = url;
  }

  // `index` is what the hero is showing; `want` is where the arrows are counting
  // from. They part company while a banner is still downloading, and without the
  // second one two quick clicks in the same direction would both land on the
  // slide the first one asked for.
  let index = -1;
  let want = 0;
  let front = 0;

  // The timer that walks the hero on its own. Re-armed from paint(), so a
  // hand-paged slide gets the same full turn on screen as an automatic one.
  let timer = null;
  let hold = false;

  function arm() {
    clearTimeout(timer);
    timer = null;
    if (hold || slides.length < 2) return;
    // A minimised window should not keep paging banners nobody can see, but it
    // still has to pick the clock back up when it comes back.
    if (document.hidden) {
      timer = setTimeout(arm, HERO_POLL);
      return;
    }
    timer = setTimeout(() => {
      // Off the home page the hero is detached: stop rather than keep a timer
      // alive behind every later view.
      if (root.isConnected) go(index + 1);
    }, HERO_MS);
  }

  const slideInfo = (a) =>
    el(
      "div",
      { class: "hero-in" },
      el("h1", {}, a.title),
      el(
        "div",
        { class: "meta" },
        a.type ? el("span", { class: "pill accent" }, a.type) : null,
        a.rating ? el("span", { class: "pill" }, a.rating) : null,
        a.sub ? el("span", { class: "pill" }, `Sub ${a.sub}`) : null,
        a.dub ? el("span", { class: "pill" }, `Dub ${a.dub}`) : null,
        ...(a.genres || []).slice(0, 3).map((g) => el("span", { class: "pill" }, g.name))
      ),
      el("p", {}, (a.synopsis || "").slice(0, 320)),
      el(
        "div",
        { class: "btns" },
        el(
          "button",
          { class: "btn primary", onclick: () => (location.hash = `#/anime/${a.id}`) },
          el("span", { html: icon("play", 16) }),
          "Watch Now"
        ),
        el(
          "button",
          { class: "btn", onclick: () => downloadHero(a) },
          el("span", { html: icon("download", 16) }),
          "Download"
        )
      )
    );

  function paint() {
    const a = slides[index];
    layers[front].style.backgroundImage = `url('${art(a)}')`;
    layers[front].classList.add("on");
    layers[1 - front].classList.remove("on");
    front = 1 - front;
    // Round 46: crossfade the text — the outgoing block fades over
    // the incoming one instead of vanishing, then the new text
    // fading up from a blank gap.
    const prev = info.querySelector(".hero-in:not(.leaving)");
    info.replaceChildren(slideInfo(a));
    if (prev && !reduceMotionOn()) {
      prev.classList.add("leaving");
      info.append(prev);
      setTimeout(() => prev.remove(), 340);
    }
    heroCurrent = a;
    // The page tint follows the slide's poster, like ytm-rs follows the
    // playing track's cover. The player overlay sits over home and the hero
    // keeps rotating behind it, so its paint must not steal the playing
    // anime's tint — the close restores the hero slide (see restorePageTint).
    if (!player || player.root.hidden) applyAnimeAccent(a);
    dots.forEach((d, i) => d.classList.toggle("on", i === index));
    warm(index + 1);
    warm(index - 1);
    arm();
  }

  function go(next) {
    const i = (next + slides.length) % slides.length;
    if (i === want) return;
    want = i;
    const url = art(slides[i]);
    if (warmed.has(url)) {
      index = i;
      paint();
      return;
    }
    // First visit: hold the cross-fade until the banner exists, so the layer
    // never fades up empty.
    const probe = new Image();
    probe.onload = probe.onerror = () => {
      warmed.add(url);
      if (want !== i) return;
      index = i;
      paint();
    };
    probe.src = url;
  }

  index = 0;
  want = 0;
  paint();

  const root = el(
    "div",
    {
      class: "hero",
      // Hovering the hero is the moment someone is about to page through it;
      // that is soon enough to fetch the banners beyond the next one. It also
      // stops the auto-advance, so a banner never changes under a pointer that
      // is resting on the arrows.
      onpointerenter: () => {
        hold = true;
        slides.forEach((_, i) => warm(i));
        arm();
      },
      onpointerleave: () => {
        hold = false;
        arm();
      },
    },
    ...layers,
    info,
    // One control cluster in the corner rather than arrows on both edges: a
    // two-line title reaches the middle of the hero, where an edge arrow would
    // sit on top of it.
    slides.length > 1
      ? el(
          "div",
          { class: "hero-ctrl" },
          el("button", {
            class: "hero-nav",
            type: "button",
            "aria-label": "Previous",
            html: icon("chevronLeft", 18),
            onclick: () => go(index - 1),
          }),
          el("button", {
            class: "hero-nav",
            type: "button",
            "aria-label": "Next",
            html: icon("chevronRight", 18),
            onclick: () => go(index + 1),
          }),
          el("div", { class: "hero-dots" }, dots)
        )
      : null
  );

  return root;
}

async function homeView() {
  const gen = navToken();
  showSkeleton(skeletonHome());
  // Round 46: hero, Continue Watching and shelves paint in ONE
  // frame. The old order painted the hero, left a blank gap, then
  // popped Continue Watching in when its fetch landed. Both fetches
  // run together and the skeleton (hero + shelf shapes) holds the
  // space until everything is ready.
  const contPromise = library.continueWatching(14).catch(() => []);
  const data = await api.getHome();
  const cont = await contPromise;
  // A newer route may have taken over while this was loading; never paint
  // over the page the user is actually on now.
  if (!isNavCurrent(gen)) return;
  clear(view);

  const spot = familyFilter(data.spotlight || []);
  const hero = spot.length ? heroCarousel(spot) : null;
  if (hero) view.append(hero);
  if (cont.length) {
    view.append(
      el(
        "div",
        { class: "section" },
        el(
          "div",
          { class: "sec-head" },
          el("h2", {}, "Continue Watching"),
          el("a", { class: "sec-link", href: "#/continue" }, "See all")
        ),
        el(
          "div",
          { class: "row-items" },
          cont.map((e) => {
            const resume = () =>
              openPlayerFor({ animeId: e.animeId, animeTitle: e.animeTitle, poster: e.poster, slug: e.slug, epId: e.epId, epNumber: e.epNumber, epTitle: e.epTitle, track: e.track });
            return el(
              "div",
              {
                class: "card",
                role: "link",
                tabindex: "0",
                "aria-label": `${e.animeTitle}, episode ${e.epNumber ?? ""}`,
                onclick: resume,
                onkeydown: (ev) => {
                  if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    resume();
                  }
                },
              },
              el("div", { class: "art" }, img(api.assetUrl(e.poster), "", "")),
              el("div", { class: "t" }, e.animeTitle),
              el("div", { class: "s" }, `EP ${e.epNumber ?? ""}`),
              el("div", { class: "progress" }, el("i", { style: `width:${Math.min(100, (e.time / e.duration) * 100)}%` }))
            );
          })
        )
      )
    );
  }

  const shelves = document.createDocumentFragment();
  for (const { key, title, ranked } of HOME_ROWS) {
    const items = data[key];
    if (!items?.length) continue;
    shelves.append(
      el(
        "div",
        { class: "section" },
        shelfHead(title, el("a", { class: "sec-link", href: `#/list?src=${key}` }, "See all")),
        ranked ? rankedRow(items) : row(items)
      )
    );
    if (key === "new_releases" && data.top10) shelves.append(top10Section(data.top10));
  }
  view.append(shelves);
}

/* ------------------------------ player ------------------------------ */

/* Round 38: built on first play (or idle prefetch), not at boot — see
   the lazy-module note at the top. Every path that touches `player`
   either goes through ensurePlayer() or only runs while an episode
   is playing, when the player necessarily exists. */
let player = null;
let mediaKeys = null;
let playerReady = null;
function ensurePlayer() {
  if (player) return Promise.resolve(player);
  playerReady ??= loadPlayer().then((mod) => {
    player = new mod.Player({
      onClose: () => {
        mediaKeys?.clear();
        handleWatchClose();
        restorePageTint();
      },
      onEnterMini: () => watchSession?.page.setMini(true),
      onExitMini: () => {
        remountWatch();
        watchSession?.page.setMini(false);
      },
      // Feature 8 shell sync: PiP placeholder wording, and on return
      // the shell follows whichever episode PiP ended on (Up next may
      // have moved it). Returning false lets the player resume and
      // decide full-player vs mini by where the user is browsing.
      onEnterPip: () => watchSession?.page.setMini(true, "pip"),
      onExitPip: () => {
        remountWatch();
        watchSession?.page.setMini(false);
      },
      onPipReturn: (ctx) => {
        activeCtx = ctx;
        if (watchSession && sameAnime(watchSession.ctx?.animeId, ctx.animeId)) {
          watchSession.ctx = ctx;
          watchSession.page.setData({
            ctx,
            anime: watchSession.anime || partialAnime(ctx),
            episodes: watchSession.episodes,
          });
        }
        return false;
      },
      onOpen: (ctx) => mediaKeys?.update(ctx),
      onNext: () => stepEpisode(1),
      onPrev: () => stepEpisode(-1),
      onEnded: () => onEpisodeEnded(),
    });
    // Round 22 item 13: OS media keys / media session. Stepping goes
    // through the same stepEpisode as the Next button and the N key.
    mediaKeys = initMediaKeys(player, {
      onNext: () => stepEpisode(1),
      onPrev: () => stepEpisode(-1),
    });
    return player;
  });
  return playerReady;
}

/* Round 22 item 19: gamepad navigation. Browsing focus/A/B live in
   gamepad.js; the player actions are the same ones the keys and buttons
   take. The poll loop only runs while a controller is connected. */
initGamepad({
  isPlayerOpen: () => !!player?.isOpen,
  isMini: () => !!player?.isMini,
  playerToggle: () => player?.togglePlayback(),
  playerSeek: (sec) => player?.nudge(sec),
  playerVolume: (delta) => player?.volumeBy(delta),
  playerNext: () => stepEpisode(1),
  playerPrev: () => stepEpisode(-1),
  playerFullscreen: () => player?.toggleFullscreen(),
  playerClose: () => player?.close(),
  playerSubs: () => player?.toggleSubtitles(),
  playerSettings: () => player?.openSettings(),
  goBack: () => history.back(),
});

/* Round 37: Next/Previous + auto-next resolution.
   Before this round, stepping from a downloaded episode was dead unless
   the show's detail page happened to be loaded: player.sibling() names
   neighbours only from an online play response (null offline), and the
   detail-page episode list is empty when playback started from
   Downloads — so Next on a downloaded episode toasted "This is the
   last episode." even with the next episode sitting on disk.
   Resolution order for one step (delta = +1 Next / -1 Previous):
   1. The neighbouring episode of the same series, when it is known
      (play-response sibling, the detail page's list for THIS anime, or
      the downloaded queue): downloaded copy plays offline; otherwise
      it streams when online. When the network is down and it is not
      downloaded, the step rolls on to (2)/(3) instead of opening a
      player that can only error, and toasts clearly if nothing else
      can play.
   2. The downloaded queue neighbour (Downloads-page series order,
      episodes ascending): at a series' last/first downloaded episode
      this is the next/previous downloaded series. A gap in the
      downloads (ep1 + ep3 on disk, ep2 missing) streams ep2 when
      online and plays ep3 when offline — never a dead button.
   3. At a confirmed series boundary (last episode Next / first
      episode Previous / auto-next at the end): another series starts.
      Candidate order: downloaded series (queue order), then Continue
      Watching (its resume episode), then My List (watching/planning/
      on-hold/rewatching, from episode 1), first playable in that
      order for either direction. Auto-next never rolls back into a
      series already rolled through this session (no A->B->A loop);
      a manual Next/Previous press is deliberate and may. Opening an
      episode by hand resets that memory.
   If nothing can play, the current episode stays and a toast says why. */

let activeCtx = null;
// Series auto-next has rolled through since the last manual open/step.
let crossVisited = new Set();

async function openPlayerFor(ctx, { viaStep = false } = {}) {
  if (!viaStep) crossVisited = new Set();
  const prevCtx = activeCtx;
  activeCtx = ctx;
  // Family mode direct-play gate: every play path (detail page,
  // Continue Watching, Downloads, next/prev and cross-series steps)
  // funnels through here, so an adult title reached directly — not
  // through a filtered catalogue — is stopped here too.
  if (await familyPlayBlocked(ctx, api.getAnime)) {
    if (activeCtx === ctx) activeCtx = prevCtx;
    toast(FAMILY_BLOCK_MESSAGE);
    return;
  }
  // A newer manual open may have taken over while the gate checked;
  // the stale open must not paint over it.
  if (activeCtx !== ctx) return;
  const p = await ensurePlayer();
  // A newer manual open may have taken over while the player module
  // loaded; the stale open must not paint over it.
  if (activeCtx !== ctx) return;
  p.serverIndex = 0;
  mountWatch(ctx);
  p.open(ctx);
  // The theme follows the playing anime's poster, like ytm-rs follows the
  // playing track's cover.
  if (ctx?.poster) applyAnimeAccent({ poster: ctx.poster, title: ctx.animeTitle });
}


/* ------------------------- watch page (Concept A) -------------------------
   Playing an episode opens the YouTube-style watch page in #view:
   player in its slot, title/actions + episode cards below,
   Recommended right. The hash does not change — the page underneath
   (detail/home/…) is preserved detached and restored on close, so
   Back lands exactly where the user was, scroll included. Navigating
   away (sidebar, search, history) shrinks to the mini player instead
   of stopping playback; restoring mini re-mounts the watch page. */
let watchSession = null;
let watchDataGen = 0;

const partialAnime = (ctx) => ({
  id: ctx.animeId,
  title: ctx.animeTitle,
  poster: ctx.poster,
  slug: ctx.slug,
  rating: ctx.rating,
  genres: ctx.genres,
});

function attachPlayerToWatch() {
  if (!player || !watchSession) return;
  watchSession.page.slot.append(player.root);
  player.root.classList.add("watch-page");
  watchSession.page.setMini(player.miniMode);
}

function detachPlayerRoot() {
  if (!player) return;
  player.root.classList.remove("watch-page");
  // Moving the fullscreen element mid-exit can strand the app black;
  // hand it back to <body> once fullscreen is actually given back.
  if (document.fullscreenElement === player.root) {
    document.addEventListener(
      "fullscreenchange",
      () => {
        if (!watchSession) document.body.append(player.root);
      },
      { once: true }
    );
  } else {
    document.body.append(player.root);
  }
}

function mountWatch(ctx) {
  const sameShow =
    watchSession && sameAnime(watchSession.ctx?.animeId, ctx.animeId);
  if (sameShow && watchSession.mounted && view.contains(watchSession.page.node)) {
    watchSession.ctx = ctx;
    watchSession.page.setData({
      ctx,
      anime: watchSession.anime || partialAnime(ctx),
      episodes: watchSession.episodes,
    });
    attachPlayerToWatch();
    return;
  }
  if (sameShow && !watchSession.mounted) {
    // Stepping while browsing in mini: the watch page comes back over
    // the page being browsed, which becomes the preserved page.
    watchSession.preserved = { nodes: [...view.childNodes], scroll: view.scrollTop };
    watchSession.returnHash = location.hash || "#/";
    watchSession.ctx = ctx;
    watchSession.mounted = true;
    view.replaceChildren(watchSession.page.node);
    watchSession.page.setData({
      ctx,
      anime: watchSession.anime || partialAnime(ctx),
      episodes: watchSession.episodes,
    });
    attachPlayerToWatch();
    view.scrollTop = 0;
    if (!watchSession.episodes) fetchWatchData(ctx);
    return;
  }

  const old = watchSession;
  const preserved =
    old?.mounted && view.contains(old.page.node)
      ? old.preserved
      : { nodes: [...view.childNodes], scroll: view.scrollTop };
  const returnHash =
    old?.mounted && view.contains(old.page.node) ? old.returnHash : location.hash || "#/";
  const cachedAnime =
    sameAnime(currentAnime()?.id, ctx.animeId) ? currentAnime() : null;
  const cachedEpisodes =
    cachedAnime && animeMod?.currentEpisodes?.().length
      ? animeMod.currentEpisodes()
      : null;

  const page = new WatchPage({
    playEpisode: (ep, anime) => playWatchEpisode(ep, anime),
    playRecommended: (item) => playRecommended(item),
    openDetails: (animeId) => {
      if (player && !player.miniMode) player.enterMini();
      const target = `#/anime/${animeId}`;
      if (location.hash === target) route();
      else location.hash = target;
    },
    restoreMini: () => player?.exitMini(),
  });
  watchSession = {
    page,
    ctx,
    anime: cachedAnime || partialAnime(ctx),
    episodes: cachedEpisodes,
    returnHash,
    preserved,
    mounted: true,
    scroll: 0,
  };
  view.replaceChildren(page.node);
  page.setData({ ctx, anime: watchSession.anime, episodes: cachedEpisodes });
  attachPlayerToWatch();
  view.scrollTop = 0;
  topbar.classList.remove("lifted");
  fetchWatchData(ctx);
}

/* Detail record + episode list for the watch page, without blocking
   playback. Offline copies fall back to the downloaded episodes of
   the series when the network cannot answer. */
async function fetchWatchData(ctx) {
  const gen = ++watchDataGen;
  const session = watchSession;
  if (!session) return;
  if (ctx.animeId == null) {
    session.episodes = [];
    session.page.setData({
      ctx: session.ctx, anime: session.anime, episodes: [],
      episodesError: "Episodes are not available for this playback.",
      animeError: "Recommendations are not available for this playback.",
    });
    return;
  }
  const [animeRes, epsRes] = await Promise.allSettled([
    api.getAnime(ctx.animeId),
    api.getEpisodes(ctx.animeId),
  ]);
  if (gen !== watchDataGen || watchSession !== session) return;
  if (!sameAnime(session.ctx?.animeId, ctx.animeId)) return;
  let episodes =
    epsRes.status === "fulfilled" ? epsRes.value?.data || [] : null;
  let error = null;
  if (!episodes?.length && ctx.offline) {
    try {
      const { queue } = await (await loadDownloads()).downloadedQueueData(ctx.track || "sub");
      const mine = queue.filter((e) => sameAnime(e.animeId, ctx.animeId));
      if (mine.length) {
        episodes = mine.map((e) => ({
          id: e.epId,
          number: e.epNumber,
          title: e.epTitle,
          thumbnail: e.poster,
          has_sub: (e.track || "sub") === "sub",
          has_dub: e.track === "dub",
          _offlineEntry: e,
        }));
      }
    } catch {
      /* the empty state below says it plainly */
    }
  }
  if (!episodes) {
    episodes = [];
    error = "Episodes could not be loaded. Next and Previous still work.";
  }
  session.anime =
    animeRes.status === "fulfilled" && animeRes.value ? animeRes.value : session.anime;
  session.episodes = episodes;
  session.page.setData({
    ctx: session.ctx, anime: session.anime, episodes, episodesError: error,
    animeError: animeRes.status === "fulfilled" ? null : "Recommendations could not be loaded.",
  });
  if (animeRes.status === "fulfilled" && animeRes.value && player && !player.root.hidden) {
    applyAnimeAccent(session.anime);
  }
}

function playWatchEpisode(ep, anime) {
  if (ep._offlineEntry) return playOffline(ep._offlineEntry);
  const track = ep.has_sub === false && ep.has_dub ? "dub" : "sub";
  return openPlayerFor({
    animeId: anime.id,
    animeTitle: anime.title,
    poster: anime.poster,
    slug: anime.slug,
    rating: anime.rating,
    genres: anime.genres,
    epId: ep.id,
    epNumber: ep.number,
    epTitle: ep.title,
    track,
    tracks: [...(ep.has_sub ? ["sub"] : []), ...(ep.has_dub ? ["dub"] : [])],
  });
}

let recommendedToken = 0;
async function playRecommended(item) {
  const token = ++recommendedToken;
  let episodes = [];
  try {
    episodes = (await api.getEpisodes(item.id))?.data || [];
  } catch {
    /* toast below */
  }
  if (token !== recommendedToken) return;
  if (!episodes.length) {
    toast("No episodes are listed for that title yet.");
    return;
  }
  // Resume where this show was left, else episode 1 — the detail
  // page's Play rule, in miniature.
  const progress = store.progressSnapshot();
  let target = episodes[0];
  let bestTs = -1;
  for (const ep of episodes) {
    const p = progress[String(ep.id)];
    if (p && p.duration > 0 && p.time > 5 && p.time < p.duration - 15 && (p.ts || 0) > bestTs) {
      bestTs = p.ts || 0;
      target = ep;
    }
  }
  playWatchEpisode(target, item);
}

/* Feature 5: card hover preview Play — direct play (resume episode,
   else episode 1) through the same path as Recommended. */
window.addEventListener("anifam:play-anime", (e) => {
  const anime = e.detail?.anime;
  if (!anime?.id) return;
  e.preventDefault();
  playRecommended(anime);
});

function remountWatch() {
  if (!watchSession || !player) return;
  if (watchSession.mounted && view.contains(watchSession.page.node)) {
    attachPlayerToWatch();
    return;
  }
  watchSession.preserved = { nodes: [...view.childNodes], scroll: view.scrollTop };
  watchSession.returnHash = location.hash || "#/";
  watchSession.mounted = true;
  view.replaceChildren(watchSession.page.node);
  watchSession.page.setData({
    ctx: watchSession.ctx,
    anime: watchSession.anime || partialAnime(watchSession.ctx),
    episodes: watchSession.episodes,
  });
  attachPlayerToWatch();
  view.scrollTop = watchSession.scroll || 0;
}

function handleWatchClose() {
  if (!watchSession) return;
  const session = watchSession;
  watchSession = null;
  watchDataGen++;
  detachPlayerRoot();
  if (session.mounted && view.contains(session.page.node)) {
    if (session.preserved?.nodes?.length) {
      view.replaceChildren(...session.preserved.nodes);
      view.scrollTop = session.preserved.scroll || 0;
    } else {
      route();
    }
  }
  // Closed from mini while browsing: the page underneath stays.
}

// Closing the player restores the preserved page; its tint follows:
// the detail anime, the hero slide, or the default.
function restorePageTint() {
  const parts = location.hash.replace(/^#\/?/, "").split("/");
  if (parts[0] === "anime") {
    const a = currentAnime();
    if (a) return applyAnimeAccent(a);
  }
  if (!parts[0] && heroCurrent) return applyAnimeAccent(heroCurrent);
  applyDefaultTint();
}

function playOffline(entry, opts) {
  const track = entry.track || "sub";
  return openPlayerFor(
    {
      offline: entry.offline,
      animeId: entry.animeId,
      animeTitle: entry.animeTitle,
      poster: entry.poster,
      slug: entry.slug,
      epId: entry.epId,
      epNumber: entry.epNumber,
      epTitle: entry.epTitle,
      track,
      tracks: [track],
    },
    opts
  );
}

const sameAnime = (a, b) => a != null && b != null && String(a) === String(b);

function epLabel(no, title) {
  const named = title && title !== `Episode ${no}` && title !== String(no);
  return `Episode ${no ?? ""}${named ? " · " + title : ""}`;
}

/* A resolved step: { kind: "offline", entry, cross, label } |
   { kind: "online", ctx, cross, label } | { kind: "none", message }.
   `cross` names the other series when the step leaves this one. */
function offlineStep(entry, port, ctx) {
  const cross = sameAnime(entry.animeId, ctx.animeId) ? null : entry.animeTitle;
  return {
    kind: "offline",
    entry: downloadsMod.withOfflineSource(entry, port),
    cross,
    label: cross
      ? `${entry.animeTitle} · ${epLabel(entry.epNumber, entry.epTitle)}`
      : epLabel(entry.epNumber, entry.epTitle),
  };
}

function onlineStep(ctx, ep, track, cross = null) {
  return {
    kind: "online",
    cross,
    label: cross
      ? `${ctx.animeTitle} · ${epLabel(ep.number, ep.title)}`
      : epLabel(ep.number, ep.title),
    ctx: {
      animeId: ctx.animeId,
      animeTitle: ctx.animeTitle,
      poster: ctx.poster,
      slug: ctx.slug,
      rating: ctx.rating,
      genres: ctx.genres,
      epId: ep.id,
      epNumber: ep.number,
      epTitle: ep.title ?? null,
      track: track || "sub",
      tracks:
        ep.has_sub != null || ep.has_dub != null
          ? [...(ep.has_sub ? ["sub"] : []), ...(ep.has_dub ? ["dub"] : [])]
          : ctx.tracks,
    },
  };
}

/* The episode list for one anime, plus whether the network actually
   answered. api.js serves a cached list when every mirror fails but
   still marks itself offline, so isOffline() after the call is the
   reachability probe — a cached list can name the next episode while
   proving it cannot stream right now. */
async function fetchEpisodeList(animeId) {
  if (animeId == null) return { list: null, online: !api.isOffline() };
  try {
    const resp = await api.getEpisodes(animeId);
    return { list: resp?.data || [], online: !api.isOffline() };
  } catch {
    return { list: null, online: false };
  }
}

async function resolveStep(delta, { auto = false } = {}) {
  const ctx = activeCtx;
  if (!ctx) return { kind: "none", message: null };
  const track = ctx.track || "sub";
  const { port, queue } = await (await loadDownloads()).downloadedQueueData(track);
  const queueNext = stepDownloadedQueue(queue, ctx, delta);
  const sameSeriesDl =
    queueNext && sameAnime(queueNext.animeId, ctx.animeId) ? queueNext : null;

  // The neighbouring episode of this series, when already known. The
  // detail list only counts when it is THIS anime's page — stepping a
  // download of another show must not read a stale page's episodes.
  let known = player?.sibling(delta);
  if (!known && sameAnime(currentAnime()?.id, ctx.animeId)) {
    known = animeMod?.stepEpisode(delta, ctx);
  }
  if (!known && watchSession?.episodes?.length && sameAnime(watchSession.ctx?.animeId, ctx.animeId)) {
    const list = watchSession.episodes;
    const i = list.findIndex((e) => String(e.id) === String(ctx.epId));
    const target = i >= 0 ? list[i + delta] : null;
    if (target) {
      let track = ctx.track || "sub";
      if (track === "dub" && target.has_dub === false) track = "sub";
      if (track === "sub" && target.has_sub === false) track = "dub";
      known = { ep: target, track };
    }
  }
  // An exact downloaded neighbour needs no network at all.
  if (
    sameSeriesDl &&
    Number(sameSeriesDl.epNumber) === Number(ctx.epNumber) + delta &&
    (!known || String(sameSeriesDl.epId) === String(known.ep.id))
  ) {
    return offlineStep(sameSeriesDl, port, ctx);
  }
  if (known) {
    const dl = findDownloaded(queue, known.ep.id, track, !!ctx.offline);
    if (dl) return offlineStep(dl, port, ctx);
    if (!ctx.offline) return onlineStep(ctx, known.ep, known.track);
    // Downloaded episode, undownloaded neighbour: stream it when the
    // network is really there, else fall through to the queue/ring.
    const probe = await fetchEpisodeList(ctx.animeId);
    if (probe.online) return onlineStep(ctx, known.ep, known.track);
    return crossSeriesStep(delta, { auto, ctx, port, queue, queueNext, knownEp: known.ep });
  }

  if (sameSeriesDl) {
    // A gap in the downloads: the exact neighbour may exist online.
    const { list, online } = await fetchEpisodeList(ctx.animeId);
    const exact = list?.find((e) => Number(e.number) === Number(ctx.epNumber) + delta);
    if (exact && online) {
      const dl = findDownloaded(queue, exact.id, track, !!ctx.offline);
      return dl ? offlineStep(dl, port, ctx) : onlineStep(ctx, exact, track);
    }
    // Offline (or no such episode): the next downloaded one plays.
    return offlineStep(sameSeriesDl, port, ctx);
  }

  // No neighbour known and none downloaded in this series: ask the API
  // whether this series has another episode before calling it finished.
  const { list, online } = await fetchEpisodeList(ctx.animeId);
  if (list?.length) {
    let i = list.findIndex((e) => String(e.id) === String(ctx.epId));
    if (i < 0) i = list.findIndex((e) => Number(e.number) === Number(ctx.epNumber));
    const target = i >= 0 ? list[i + delta] : null;
    if (target) {
      const dl = findDownloaded(queue, target.id, track, !!ctx.offline);
      if (dl) return offlineStep(dl, port, ctx);
      if (online) return onlineStep(ctx, target, track);
      return crossSeriesStep(delta, { auto, ctx, port, queue, queueNext, knownEp: target });
    }
    if (i >= 0) {
      // Confirmed boundary: first/last episode of the series.
      return crossSeriesStep(delta, { auto, ctx, port, queue, queueNext, boundary: true });
    }
  }
  // The list could not be read (offline, nothing cached): a downloaded
  // neighbour in another series still plays; otherwise say so plainly.
  return crossSeriesStep(delta, { auto, ctx, port, queue, queueNext, boundary: false });
}

/* Series-boundary step: downloaded queue neighbour first, then the
   candidate ring (downloaded series, Continue Watching, My List). */
async function crossSeriesStep(delta, { auto, ctx, port, queue, queueNext, knownEp = null, boundary = true }) {
  const blocked = (animeId) =>
    sameAnime(animeId, ctx.animeId) || (auto && crossVisited.has(String(animeId)));
  if (queueNext && !sameAnime(queueNext.animeId, ctx.animeId) && !blocked(queueNext.animeId)) {
    return offlineStep(queueNext, port, ctx);
  }

  const candidates = [];
  const seen = new Set();
  const add = (c) => {
    if (c.animeId == null || seen.has(String(c.animeId))) return;
    seen.add(String(c.animeId));
    candidates.push(c);
  };
  for (const s of downloadedSeries(queue)) add({ kind: "downloaded", ...s });
  try {
    for (const e of await library.continueWatching(30)) {
      add({
        kind: "continue",
        animeId: e.animeId,
        title: e.animeTitle,
        poster: e.poster,
        slug: e.slug,
        ep: { id: e.epId, number: e.epNumber, title: e.epTitle },
        track: e.track,
      });
    }
  } catch {
    /* Continue Watching unavailable: My List may still answer */
  }
  try {
    const { items } = await library.loadList(1);
    for (const it of items || []) {
      if (it.status === "completed" || it.status === "dropped") continue;
      add({ kind: "mylist", animeId: it.id, title: it.title, poster: it.poster, slug: it.slug });
    }
  } catch {
    /* offline with no local list: downloaded candidates already tried */
  }

  // Candidates are priority-ordered (downloaded, Continue Watching,
  // My List), not a spatial ring: both directions take the first
  // playable series in that order, so Previous on a first episode
  // prefers a downloaded series over a My List one just as Next does.
  const order = candidates;

  for (const c of order) {
    if (!c || blocked(c.animeId)) continue;
    if (c.kind === "downloaded") return offlineStep(c.first, port, ctx);
    if (c.kind === "continue") {
      const dl = findDownloaded(queue, c.ep.id, c.track || ctx.track, true);
      if (dl) return offlineStep(dl, port, ctx);
      if (api.isOffline()) continue;
      return onlineStep(
        { animeId: c.animeId, animeTitle: c.title, poster: c.poster, slug: c.slug },
        c.ep,
        c.track || ctx.track,
        c.title
      );
    }
    // My List: start that series at episode 1 (a downloaded copy of it
    // would already have made the series a downloaded candidate).
    const { list, online } = await fetchEpisodeList(c.animeId);
    if (!online || !list?.length) continue;
    const first = list[0];
    const dl = findDownloaded(queue, first.id, ctx.track, true);
    if (dl) return offlineStep(dl, port, ctx);
    return onlineStep(
      { animeId: c.animeId, animeTitle: c.title, poster: c.poster, slug: c.slug },
      first,
      ctx.track,
      c.title
    );
  }

  if (knownEp) {
    return {
      kind: "none",
      message: `Episode ${knownEp.number} isn't downloaded and you're offline.`,
    };
  }
  return {
    kind: "none",
    message: boundary
      ? delta > 0
        ? "This is the last episode. No other series to start."
        : "This is the first episode. No other series to start."
      : delta > 0
        ? "No next episode available offline."
        : "No previous episode available offline.",
  };
}

async function playResolvedStep(desc, { auto = false, fromCtx } = {}) {
  if (!desc || desc.kind === "none") {
    if (desc?.message && player?.ctx) player.notify(desc.message);
    return;
  }
  const toAnimeId = desc.kind === "offline" ? desc.entry.animeId : desc.ctx.animeId;
  if (desc.cross) {
    // Auto-next accumulates the series it rolled through so it can
    // never bounce back; a manual cross starts that memory fresh.
    if (auto) {
      if (fromCtx?.animeId != null) crossVisited.add(String(fromCtx.animeId));
      crossVisited.add(String(toAnimeId));
    } else {
      crossVisited = new Set(
        [fromCtx?.animeId, toAnimeId].filter((x) => x != null).map(String)
      );
    }
  }
  if (desc.kind === "offline") await playOffline(desc.entry, { viaStep: true });
  else await openPlayerFor(desc.ctx, { viaStep: true });
  if (desc.cross) player?.notify(`Next series: ${desc.cross}`);
}

/* Steps run one at a time: resolution is async now (download library,
   maybe the episode list), and a double press must land two episodes
   on, not resolve both presses against the same starting episode. */
let stepChain = Promise.resolve();
function stepEpisode(delta, opts = {}) {
  stepChain = stepChain
    .then(async () => {
      const fromCtx = activeCtx;
      if (!fromCtx) return;
      const desc = opts.resolved || (await resolveStep(delta, opts));
      // The user opened something else by hand while this resolved:
      // their choice wins, the stale step is dropped.
      if (activeCtx !== fromCtx) return;
      await playResolvedStep(desc, { auto: opts.auto, fromCtx });
    })
    .catch(() => {
      if (player?.ctx) player.notify("Could not load the next episode.");
    });
  return stepChain;
}

/* Round 22 item 3: what ending an episode means. The auto_next setting
   (signed-in, settings sheet) is finally consumed: explicitly off means
   stay on the ended frame; guest/unknown keeps the old behaviour of
   rolling on — through the 5-second countdown, naming what will play
   (round 37: including the next series at a series boundary, resolved
   by the same resolveStep the Next button uses, so the countdown can
   never promise an episode that is not there). Cancel stays put. */
async function onEpisodeEnded() {
  if (auth.getUser()?.settings?.auto_next === false) {
    player.notify("Auto next is off.");
    return;
  }
  const fromCtx = activeCtx;
  let desc;
  try {
    desc = await resolveStep(1, { auto: true });
  } catch {
    desc = { kind: "none", message: "This is the last episode." };
  }
  if (activeCtx !== fromCtx || !player.ctx) return;
  if (desc.kind === "none") {
    if (desc.message) player.notify(desc.message);
    return;
  }
  player.showAutoNextCountdown(desc.label, () =>
    stepEpisode(1, { auto: true, resolved: desc })
  );
}

/* ------------------------------ search ------------------------------ */

/* Search filters (2026-12-20): genre / year / rating over the results.
   Probed live: /search ignores genre/year params and its items carry
   `score` but no genres or year; /browse takes genre/year but ignores
   q. So rating filters on the real `score` in hand, and genre/year
   check each result's detail record (genres[] + season year — real API
   fields, fetched in parallel and cached for the session) only when
   one of those filters is picked. Nothing is invented. */
const searchDetailCache = new Map();
async function searchDetail(id) {
  if (!searchDetailCache.has(id)) {
    searchDetailCache.set(
      id,
      api.getAnime(id).catch(() => null)
    );
  }
  return searchDetailCache.get(id);
}

async function searchView(q) {
  const gen = navToken();
  showSkeleton(el("div", {}, el("div", { class: "section head-row" }, el("h2", { style: "margin:0" }, "Search")), skeletonGrid(16)));
  const [resp, genres] = await Promise.all([
    api.search(q, 1),
    api.getGenres().catch(() => []),
  ]);
  if (!isNavCurrent(gen)) return;
  let items = familyFilter(paged(resp));
  let page = 1;
  let hasMore = !!pagedMeta(resp).has_more;
  const filters = { genre: "", year: "", minScore: 0 };
  const thisYear = new Date().getFullYear();
  const years = Array.from({ length: 16 }, (_, i) => String(thisYear + 1 - i));

  clear(view);
  const count = el("span", { class: "sf-count" });
  view.append(
    el("div", { class: "section head-row" }, el("h2", { style: "margin:0" }, `Results for “${q}”`), count)
  );

  const chipRow = (label, options, get, set) => {
    const row = el("div", { class: "sf-row" }, el("span", { class: "sf-label" }, label));
    const chips = el("div", { class: "sf-chips" });
    const paint = () => {
      for (const b of chips.children) b.classList.toggle("on", b.dataset.value === String(get()));
    };
    for (const [value, text] of options) {
      const b = el(
        "button",
        {
          class: "opt-pill sf-chip",
          type: "button",
          "data-value": String(value),
          onclick: () => {
            set(get() === value ? (typeof value === "number" ? 0 : "") : value);
            paint();
            apply();
          },
        },
        text
      );
      chips.append(b);
    }
    paint();
    row.append(chips);
    return row;
  };

  const bar = el(
    "div",
    { class: "sf-bar" },
    chipRow(
      "Rating",
      [[0, "Any"], [6, "6+"], [7, "7+"], [8, "8+"], [9, "9+"]],
      () => filters.minScore,
      (v) => (filters.minScore = v)
    ),
    chipRow(
      "Year",
      [["", "Any"], ...years.map((y) => [y, y])],
      () => filters.year,
      (v) => (filters.year = v)
    ),
    (genres || []).length
      ? chipRow(
          "Genre",
          [["", "Any"], ...genres.filter((g) => !isFamilyMode() || !isBlockedGenre(g)).map((g) => [g.slug, g.name])],
          () => filters.genre,
          (v) => (filters.genre = v)
        )
      : null
  );
  view.append(bar);

  const grid = el("div", { class: "grid" });
  const pager = el("div", { class: "pager" });
  view.append(grid, pager);

  async function apply() {
    let shown = items.filter(
      (it) => !filters.minScore || (typeof it.score === "number" && it.score >= filters.minScore)
    );
    if (filters.genre || filters.year) {
      count.textContent = "Checking details…";
      const details = await Promise.all(shown.map((it) => searchDetail(it.id)));
      if (!isNavCurrent(gen)) return;
      shown = shown.filter((it, i) => {
        const d = details[i];
        if (!d) return false;
        if (filters.genre && !(d.genres || []).some((g) => g.slug === filters.genre)) return false;
        if (filters.year) {
          const year = String(d.season || d.aired || "").match(/(\d{4})/)?.[1] || "";
          if (year !== filters.year) return false;
        }
        return true;
      });
    }
    clear(grid);
    if (!shown.length) {
      grid.append(
        el(
          "div",
          { class: "empty" },
          items.length ? "No results with these filters." : "No results."
        )
      );
    }
    grid.append(...shown.map((it, i) => card(it, { eager: i < 12 })));
    count.textContent = items.length
      ? `${shown.length} of ${items.length}${hasMore ? "+" : ""} titles`
      : "";
    clear(pager);
    if (hasMore) {
      const btn = el("button", { class: "btn", type: "button" }, "Load more");
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = "Loading…";
        try {
          const more = await api.search(q, page + 1);
          if (!isNavCurrent(gen)) return;
          page += 1;
          items = items.concat(familyFilter(paged(more)));
          hasMore = !!pagedMeta(more).has_more;
          apply();
        } catch {
          btn.disabled = false;
          btn.textContent = "Load more";
        }
      };
      pager.append(btn);
    }
  }
  apply();
}

/* ------------------------------ my list ------------------------------ */

async function myListView() {
  clear(view);
  let status = "";

  view.append(el("div", { class: "section head-row" }, el("h2", { style: "margin:0" }, "My List")));

  // AniStation-style filter chips (All + every status, Rewatching included)
  // instead of the old dropdown select.
  const chipRow = el("div", { class: "ml-chip-row" });
  const paintChips = () => {
    for (const b of chipRow.children) b.classList.toggle("active", b.dataset.status === status);
  };
  const chip = (value, label) => {
    // el() sets unknown props as attributes, so data-status is the way to
    // carry the value — dataset.status then reads it back in paintChips().
    const b = el("button", { class: "ml-chip", type: "button", "data-status": value }, label);
    b.onclick = () => {
      status = value;
      paintChips();
      load(true);
    };
    return b;
  };
  chipRow.append(chip("", "All"));
  library.LIST_STATUSES.forEach((s) => chipRow.append(chip(s.key, s.label)));
  paintChips();
  view.append(chipRow);

  const grid = el("div", { class: "grid" });
  const pager = el("div", { class: "pager" });
  view.append(grid, pager);

  let page = 1;
  // Round 15 item 5: anime on this page with new episodes since the last
  // look at the list, keyed by anime id. Rebuilt on every reset load.
  let grownById = new Map();
  async function load(reset) {
    if (reset) {
      page = 1;
      clear(grid);
      grid.append(...skeletonCards(16));
      clear(pager);
    }
    let resp;
    try {
      resp = await library.loadList(page, status || undefined);
    } catch (e) {
      clear(grid);
      grid.append(empty("Could not load your list: " + (e.message || e)));
      return;
    }
    if (reset) {
      clear(grid);
      grownById = new Map();
      try {
        const { grown, now } = await library.checkNewEpisodes(resp.items);
        grownById = new Map(grown.map((g) => [g.id, g]));
        paintListBadge(grown.length);
        // Paint first, persist after: this visit still shows the dots,
        // the next visit (and the boot badge) stays quiet until more land.
        library.acknowledgeEpisodes(now);
      } catch {
        /* a failed check just means no dots this visit */
      }
    }
    if (reset && !resp.items.length) {
      // AniStation's empty state, centered title + subtitle.
      grid.append(
        el(
          "div",
          { class: "ml-empty" },
          el("div", { class: "ml-empty-title" }, "Time to Start Watching!"),
          el(
            "div",
            { class: "ml-empty-sub" },
            "Your list is a blank canvas. Discover trending shows and save them here for later."
          )
        )
      );
    }
    grid.append(
      ...resp.items.map((it) => {
        const c = card(it, { familyCheck: false });
        const g = grownById.get(it.id);
        if (g) {
          // The dot sits on the poster corner, over the art, so it reads at a
          // glance without changing the card's text rows.
          c.classList.add("has-new");
          c.querySelector(".art")?.append(el("span", { class: "new-ep-dot" }, `+${g.grownBy} new`));
        }
        return c;
      })
    );

    clear(pager);
    if (resp.hasMore) {
      const btn = el("button", { class: "btn" }, "Load more");
      btn.onclick = () => {
        page++;
        btn.disabled = true;
        btn.textContent = "Loading…";
        load(false);
      };
      pager.append(btn);
    }
  }
  load(true);
}

/* ------------------------------ history ------------------------------ */
/* Round 15 item 6: every episode ever watched on this PC, newest first.
   Continue Watching is the resumable subset (unfinished, one row per
   show); History is the full log — finished episodes included, one row
   per episode — read straight from the stored progress. Clicking a row
   resumes it; a finished episode starts over from the beginning, because
   the player only seeks back into an episode left unfinished. */

async function historyView(gen) {
  // Keep the router's history skeleton up while the stats module
  // loads; paint() clears and replaces it in one frame.
  const rows = Object.entries(store.progressSnapshot())
    .map(([id, v]) => ({ episodeId: Number(id), ...v }))
    .filter((e) => e.duration > 0 && e.animeId)
    .sort((a, b) => (b.ts || 0) - (a.ts || 0));

  const wrap = el("div", { class: "cw-wrap" });
  const list = el("div", { class: "cw-list" });
  // Round 22 item 5: watch stats above the history list, computed from
  // the same stored progress. Built once per visit; the empty-history
  // state below already explains itself, so no stats block then.
  const stats = rows.length ? (await import("./stats.js")).statsSection() : null;
  if (gen != null && !isNavCurrent(gen)) return;
  // Round 80 (feature 10): windowed rendering for very large history
  // lists — only rows near the viewport exist in the DOM, spacers keep
  // the scrollbar identical. Below the threshold every row renders
  // exactly as before. See virtual-list.js.
  const { createVirtualList } = await import("./virtual-list.js");
  if (gen != null && !isNavCurrent(gen)) return;
  const vlist = createVirtualList({
    container: list,
    estimateHeight: () => 108, // 82px poster + padding/borders
    renderItem: (entry) => buildRow(entry),
    keyOf: (entry) => entry.episodeId,
  });

  function paint() {
    clear(view);
    clear(list);
    const head = el(
      "div",
      { class: "cw-head" },
      el("button", {
        class: "cw-back",
        type: "button",
        title: "Back to Home",
        html: icon("chevronLeft", 18),
        onclick: () => (location.hash = "#/"),
      }),
      el(
        "div",
        { class: "cw-heading" },
        el("h2", {}, "History"),
        rows.length ? el("div", { class: "cw-count" }, `${rows.length} episode${rows.length === 1 ? "" : "s"}`) : null
      )
    );
    view.append(wrap);
    wrap.replaceChildren(...[head, stats, list].filter(Boolean));

    if (!rows.length) {
      vlist.destroy();
      list.append(
        el(
          "div",
          { class: "cw-empty" },
          el("div", { class: "cw-empty-ico", html: icon("clock", 24) }),
          el("b", {}, "No watch history yet"),
          el("span", {}, "Episodes you watch will show up here, newest first.")
        )
      );
      return;
    }

    vlist.setItems(rows);
  }

  function buildRow(entry) {
    const done = entry.time >= entry.duration - 15;
    const pct = Math.min(100, Math.round(((entry.time || 0) / entry.duration) * 100));
    const meta = [
      entry.epNumber ? `Episode ${entry.epNumber}` : null,
      done ? "Watched" : `${fmtTime(entry.time || 0)} of ${fmtTime(entry.duration)}`,
      entry.ts ? fmtDate(entry.ts) : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const resume = () =>
      openPlayerFor({
        animeId: entry.animeId,
        animeTitle: entry.animeTitle,
        poster: entry.poster,
        slug: entry.slug,
        epId: entry.episodeId,
        epNumber: entry.epNumber,
        epTitle: entry.epTitle,
        track: entry.track,
      });
    const remove = histRemoveTemplate().cloneNode(true);
    const rowEl = el(
      "div",
      {
        class: "cw-row hist-row",
        role: "button",
        tabindex: "0",
        "aria-label": `${entry.animeTitle || "Unknown anime"}, episode ${entry.epNumber ?? ""}`,
        onclick: resume,
        onkeydown: (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            resume();
          }
        },
      },
      el(
        "div",
        { class: "cw-poster" },
        img(api.assetUrl(entry.poster), entry.animeTitle || "", ""),
        entry.epNumber ? el("span", { class: "cw-ep" }, `EP ${entry.epNumber}`) : null
      ),
      el(
        "div",
        { class: "cw-body" },
        el("div", { class: "cw-title" }, entry.animeTitle || "Unknown anime"),
        el("div", { class: "cw-meta" }, meta),
        done ? null : el("div", { class: "cw-bar" }, el("i", { style: `width:${pct}%` }))
      ),
      done ? el("span", { class: "hist-done" }, "Watched") : null,
      remove
    );
    remove.onclick = (e) => {
      e.stopPropagation();
      store.clearProgress(entry.episodeId);
      rows.splice(rows.indexOf(entry), 1);
      // Round 38: drop just this row. The old paint() rebuilt every
      // row (800 of them) to remove one; the stats block above was
      // built once and reused by paint() anyway, so nothing else on
      // screen changes except the count. The last row falls back to
      // paint() for the empty state.
      if (!rows.length) {
        paint();
      } else {
        // Round 80: hand the shortened list back to the windowed
        // renderer — surviving rows are reused, the window refills
        // from below, and the scroll position stays put.
        vlist.setItems(rows);
        const count = wrap.querySelector(".cw-count");
        if (count) count.textContent = `${rows.length} episode${rows.length === 1 ? "" : "s"}`;
      }
      toast("Removed from history");
    };
    return rowEl;
  }

  paint();
}

/* The remove glyph is identical on every history row; parse it once and
   clone, instead of innerHTML-parsing the same SVG for every episode
   ever watched. */
let histRemoveTpl = null;
function histRemoveTemplate() {
  if (!histRemoveTpl) {
    histRemoveTpl = el("button", {
      class: "hist-remove",
      type: "button",
      title: "Remove from history",
      html: icon("trash", 16),
    });
  }
  return histRemoveTpl;
}

/* ------------------------------ genres ------------------------------ */

/* Round 42: the server's genre list carries curated artwork for most
   genres, but some come back with image:null (11 of 66 when probed:
   Adult Cast, Crossdressing, Detective, Educational, Gore,
   High Stakes Game, Mythology, Performing Arts, Reincarnation,
   Strategy Game, Urban Fantasy — the newer theme genres, each with
   only a title or two tagged). Those tiles rendered as plain dark
   plates next to artwork tiles, which reads as broken thumbnails.
   The catalogue itself has art for them, though: every one of those
   genres has at least one tagged anime with a poster. So a tile the
   server gave no image (or whose image fails to load) borrows the
   poster of a representative title from that genre's own browse
   list. The lookup runs after the grid paints — the page never waits
   on it — a few requests at a time so the mirrors are not stampeded,
   and the result is remembered so repeat visits paint with art
   immediately. A genre that later gains curated artwork uses that
   instead: the fallback only ever fills a tile the server left bare,
   and a failed lookup is not remembered, so the next visit retries. */
const GENRE_ART_KEY = "anifam.genre-art";

function readGenreArt() {
  try {
    const map = JSON.parse(localStorage.getItem(GENRE_ART_KEY));
    return map && typeof map === "object" ? map : {};
  } catch {
    return {};
  }
}

function rememberGenreArt(slug, art) {
  const map = readGenreArt();
  if (art) map[slug] = art;
  else delete map[slug];
  try {
    localStorage.setItem(GENRE_ART_KEY, JSON.stringify(map));
  } catch {
    /* a full quota just means the lookup repeats next visit */
  }
}

/** Paint borrowed artwork into a bare genre tile, trying each
    candidate poster in turn if one turns out to be dead. */
function paintGenreArt(tile, genre, candidates, onExhausted) {
  const [art, ...rest] = candidates;
  if (!art) {
    onExhausted?.();
    return;
  }
  const node = img(api.assetUrl(art), genre.name, "gt-bg");
  node.addEventListener(
    "error",
    () => {
      node.remove();
      rememberGenreArt(genre.slug, null);
      paintGenreArt(tile, genre, rest, onExhausted);
    },
    { once: true }
  );
  node.addEventListener("load", () => rememberGenreArt(genre.slug, art), { once: true });
  tile.prepend(node);
}

/** Fill every bare tile in `jobs` ([{ tile, genre }]) from that
    genre's browse list, three lookups at a time. */
function fillGenreArt(gen, jobs) {
  const queue = jobs.filter(({ tile }) => !tile.dataset.artLookup);
  queue.forEach(({ tile }) => (tile.dataset.artLookup = "1"));
  const worker = async () => {
    while (queue.length) {
      const { tile, genre } = queue.shift();
      let candidates = [];
      try {
        const resp = await api.browse({ genre: genre.slug, page: 1, sort: "popular" });
        const items = Array.isArray(resp) ? resp : resp?.data || resp?.items || [];
        candidates = items.map((it) => it.banner || it.poster).filter(Boolean);
      } catch {
        /* offline or a dead mirror: the dark plate stays, unremembered */
      }
      if (!isNavCurrent(gen) || !tile.isConnected) continue;
      paintGenreArt(tile, genre, candidates);
    }
  };
  for (let i = 0; i < Math.min(3, queue.length); i++) worker();
}

async function genresView() {
  const gen = navToken();
  showSkeleton(el("div", {}, el("div", { class: "section head-row" }, el("h2", { style: "margin:0" }, "Genres")), skeletonGenres()));
  let genres = [];
  try {
    genres = (await api.getGenres()) || [];
  } catch (e) {
    if (!isNavCurrent(gen)) return;
    clear(view);
    view.append(
      errorState({
        title: "Could not load genres",
        message: e.message || String(e),
        offline: api.isOffline(),
        retry: () => route(),
      })
    );
    return;
  }
  if (!isNavCurrent(gen)) return;
  clear(view);
  view.append(el("div", { class: "section head-row" }, el("h2", { style: "margin:0" }, "Genres")));
  if (!genres.length) {
    view.append(empty("No genres returned."));
    return;
  }
  const remembered = readGenreArt();
  const bare = [];
  view.append(
    el(
      "div",
      { class: "genre-grid" },
      genres.filter((g) => !isFamilyMode() || !isBlockedGenre(g)).map((g) => {
        const tile = el(
          "button",
          { class: "genre-tile", onclick: () => (location.hash = `#/browse?genre=${encodeURIComponent(g.slug)}`) },
          el("span", { class: "gt-name" }, g.name)
        );
        if (g.image) {
          const node = img(api.assetUrl(g.image), g.name, "gt-bg");
          // A curated image that has died on the server leaves the
          // same bare plate as a missing one — borrow art the same way.
          node.addEventListener(
            "error",
            () => {
              node.remove();
              if (isNavCurrent(gen) && tile.isConnected) fillGenreArt(gen, [{ tile, genre: g }]);
            },
            { once: true }
          );
          tile.prepend(node);
        } else if (remembered[g.slug]) {
          paintGenreArt(tile, g, [remembered[g.slug]], () => {
            if (isNavCurrent(gen) && tile.isConnected) fillGenreArt(gen, [{ tile, genre: g }]);
          });
        } else {
          bare.push({ tile, genre: g });
        }
        return tile;
      })
    )
  );
  if (bare.length) fillGenreArt(gen, bare);
}

/* ------------------------------ router ------------------------------ */

/* Navigation is instant and never waits on the network. The old router queued
   routes: while one page's request was still in flight (offline, one request
   walks four mirrors at 15 s each), a click on Genres or Community only set a
   flag and the view stayed put — the click looked dead. Now every navigation
   takes a fresh generation token, paints the new page's shell synchronously,
   and starts loading; a route whose token is stale when its request finally
   settles bails out instead of painting over the current page (each view
   checks isNavCurrent after its awaits; the router checks before fail()). */
const ROUTE_TITLES = {
  "": "Home",
  continue: "Continue Watching",
  history: "History",
  genres: "Genres",
  list: "My List",
  browse: "Browse",
  community: "Community",
  profile: "Profile",
  settings: "Settings",
  mylist: "My List",
  downloads: "Downloads",
  search: "Search",
  anime: "",
};

function route() {
  // Round 18: every navigation arms the page-enter animation; it plays
  // when the new page's content is painted (see armPageEnter above).
  armPageEnter();
  runRoute(nextNav());
}

/* Settings is a sheet over the app, not a page (settings.js): the
   #/settings route opens it over whatever page is mounted and leaves
   that page — DOM, scroll, tint, nav highlight — exactly as it was.
   settingsReturnHash is where closing goes back to;
   settingsBackdropHash is the page actually mounted behind the
   sheet. They differ only on a cold start straight into #/settings,
   where Home is mounted as the backdrop. Closing restores the hash
   with the route suppressed, so the backdrop is not re-rendered —
   unless a setting changed that the backdrop would show differently
   (family mode, a backup import, a reset), which settings.js flags
   as backdropDirty and which does re-route. */
let settingsReturnHash = "#/";
let settingsBackdropHash = null;
let suppressHashRoute = null;

async function openSettingsRoute(gen) {
  closePopovers();
  const mod = await loadSettings();
  if (!isNavCurrent(gen)) return;
  // No real page behind the sheet yet: a cold start into #/settings,
  // or the gear clicked while the previous page was still its loading
  // shell (that load's token is now stale, so it will never paint).
  // Home becomes the backdrop and the return target.
  const shellOnly =
    !view.firstElementChild ||
    !!view.querySelector(":scope > .loader, :scope > .page-shell");
  const needsBackdrop = !settingsBackdropHash || shellOnly;
  if (needsBackdrop) {
    settingsReturnHash = "#/";
    settingsBackdropHash = "#/";
    document
      .querySelectorAll("#nav a")
      .forEach((a) => a.classList.toggle("active", a.dataset.nav === "#/"));
  }
  mod.openSettings();
  if (needsBackdrop) {
    // Home loads behind the dimmed sheet; closing before it lands
    // still returns to it, because the suppressed hash restore does
    // not bump the nav token this load is checked against.
    homeView().catch((e) => {
      if (isNavCurrent(gen)) fail(e, gen);
    });
  }
}

async function runRoute(gen) {
  const hash = location.hash || "#/";
  const [path, query] = hash.slice(2).split("?");
  const parts = path.split("/").filter(Boolean);
  const params = new URLSearchParams(query);

  // Settings opens over the mounted page; every other route is a page
  // the sheet can later return to, and closes the sheet on its way in
  // (back/forward, a top-bar search, a nav click).
  if (parts[0] === "settings") return openSettingsRoute(gen);
  settingsMod?.closeSettings({ notify: false });
  settingsReturnHash = hash;
  settingsBackdropHash = hash;

  // The chat poller and download listeners belong to their views alone.
  if (parts[0] !== "community") communityMod?.stopCommunity();
  if (parts[0] !== "downloads") downloadsMod?.teardown();
  closePopovers();

  document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === hash));
  // Pages that are drilled into from a tab light that tab; ones reached from
  // anywhere light nothing.
  const PAGES = { anime: null, search: null, list: null, browse: null, continue: "#/", history: "#/history" };
  const activeNav = !parts.length ? "#/" : parts[0] in PAGES ? PAGES[parts[0]] : "#/" + parts[0];
  if (activeNav) {
    document.querySelectorAll("#nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === activeNav));
  }

  // Page tint follows the page: anime detail pages tint to the poster's
  // colour, Home follows the hero slide's poster (round 6), and everything
  // else (My List, Genres, …) uses the default near-black, so the whole
  // app — not just sidebar + top bar — reads as one coloured room, like
  // the Music-app reference (user, 2026-11-28).
  if (parts[0] !== "anime") applyDefaultTint();

  // Watch page: a route back to the hash underneath it (reload, or
  // the settings sheet closing dirty) refreshes the watch data and
  // keeps playing — it must never clear the player out of the view.
  // Navigating anywhere else shrinks to mini and browses under it.
  if (player?.isOpen && watchSession?.mounted && view.contains(watchSession.page.node)) {
    if (hash === watchSession.returnHash) {
      fetchWatchData(watchSession.ctx);
      return;
    }
    watchSession.scroll = view.scrollTop;
    watchSession.preserved = null;
    watchSession.mounted = false;
    if (!player.miniMode) player.enterMini();
    detachPlayerRoot();
  } else if (player?.isOpen && view.contains(player.root)) {
    // Mini card whose root still sits in the slot: hand it to <body>
    // before the view clears, or the video element dies with the page.
    if (watchSession) {
      watchSession.mounted = false;
      watchSession.preserved = null;
    }
    detachPlayerRoot();
  }

  // The switch itself happens here, synchronously, before any data loads:
  // the old page is gone and the new page's shell is on screen the moment
  // the click lands, online or offline. The view replaces the shell with
  // its own content (or an offline state with a retry button) when ready.
  clear(view);
  const SHELL_KINDS = { "": "home", genres: "genres", anime: "detail", continue: "rows",
    history: "history", downloads: "downloads", profile: "profile",
    community: "community", mylist: "mylist" };
  const shell = pageLoading(ROUTE_TITLES[parts[0]] ?? "Home", SHELL_KINDS[parts[0] ?? ""] || "grid");
  // The shell is a loading state, not the page: the page-enter engine
  // ignores it and animates the real content when the view paints it.
  shell.classList.add("page-shell");
  view.append(shell);

  try {
    if (!parts.length) return await homeView();
    if (parts[0] === "continue") return await continueView(view, { play: openPlayerFor });
    if (parts[0] === "history") return await historyView(gen);
    if (parts[0] === "genres") return await genresView();
    if (parts[0] === "list") return await listView(view, params);
    if (parts[0] === "browse") return await listView(view, params);
    // Lazy routes: if the import outlived this navigation, the stale
    // route must not call the view at all (it would paint over the
    // page the user actually went to).
    if (parts[0] === "community") {
      const mod = await loadCommunity();
      if (isNavCurrent(gen)) return await mod.communityView(view);
      return;
    }
    if (parts[0] === "profile") {
      const mod = await import("./profile.js");
      if (isNavCurrent(gen)) return await mod.profileView(view);
      return;
    }
    if (parts[0] === "mylist") return await myListView();
    if (parts[0] === "downloads") {
      const mod = await loadDownloads();
      if (isNavCurrent(gen)) return await mod.downloadsView(view, { play: playOffline, animeId: parts[1] });
      return;
    }
    if (parts[0] === "anime") {
      const anime = await loadAnime();
      // The import may have outlived this navigation; animeView takes
      // its own nav token, so a stale route must not call it at all.
      if (!isNavCurrent(gen)) return;
      await anime.animeView(view, parts[1], { openPlayer: openPlayerFor });
      if (!isNavCurrent(gen)) return;
      // animeView already applied the accent; re-apply in case the theme
      // flipped while the page was loading.
      const a = currentAnime();
      if (a) applyAnimeAccent(a);
      // The detail page is where Play lives: warm the 624 KB hls.js
      // fetch+parse in idle time so the first open() does not pay it.
      // Fire-and-forget and idempotent (player.js); no visual change.
      const warmHls = () => loadPlayer().then((m) => m.prefetchHls()).catch(() => {});
      if (window.requestIdleCallback) requestIdleCallback(warmHls, { timeout: 3000 });
      else setTimeout(warmHls, 1000);
      return;
    }
    if (parts[0] === "search") return await searchView(params.get("q") || "");
    return await homeView();
  } catch (e) {
    if (isNavCurrent(gen)) fail(e, gen);
  }
}

/* Speed round (2026-12-26): instant back. The data layer now paints
   revisits from its memory/disk cache (api.js SWR), so a back
   navigation's content is back in the same frame; what was still
   missing is the place on the page. Track a hash stack mirroring
   the browser history the top-bar back/forward buttons walk, save
   each page's scroll as it is left, and restore it on back/forward
   only — a fresh nav click still lands at the top, as before.
   Settings is a sheet over the page, never a stack entry. */
const navStack = [location.hash || "#/"];
let navIndex = 0;
let currentHash = location.hash || "#/";
const scrollByHash = new Map();
let scrollRestoreGen = 0;

function restoreScroll(target) {
  if (!target) return;
  const gen = navToken();
  const mine = ++scrollRestoreGen;
  const deadline = performance.now() + 2000;
  let userMoved = false;
  const cancel = () => { userMoved = true; };
  view.addEventListener("wheel", cancel, { once: true, passive: true });
  view.addEventListener("touchstart", cancel, { once: true, passive: true });
  const step = () => {
    if (userMoved || mine !== scrollRestoreGen || navToken() !== gen) return;
    // Content paints in stages (shell, then rows); keep aiming until
    // the page is tall enough to hold the saved position.
    const max = view.scrollHeight - view.clientHeight;
    if (max >= target - 4 || performance.now() > deadline) {
      view.scrollTop = Math.min(target, Math.max(0, max));
      if (Math.abs(view.scrollTop - target) > 4 && performance.now() <= deadline) {
        requestAnimationFrame(step);
      }
      return;
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

window.addEventListener("hashchange", () => {
  // Closing the settings sheet restores the backdrop's hash; the
  // backdrop never unmounted, so that one change must not re-route
  // (or reset its scroll).
  if (suppressHashRoute !== null && location.hash === suppressHashRoute) {
    suppressHashRoute = null;
    return;
  }
  suppressHashRoute = null;
  // Opening the settings sheet is not a page change: the backdrop
  // keeps its scroll (and lifted top bar) under the sheet.
  if (location.hash === "#/settings") {
    route();
    return;
  }
  const hash = location.hash || "#/";
  scrollByHash.set(currentHash, view.scrollTop);
  let restore = 0;
  if (hash === navStack[navIndex - 1]) {
    navIndex -= 1;
    restore = scrollByHash.get(hash) || 0;
  } else if (hash === navStack[navIndex + 1]) {
    navIndex += 1;
    restore = scrollByHash.get(hash) || 0;
  } else if (hash !== currentHash) {
    navStack.length = navIndex + 1;
    navStack.push(hash);
    navIndex += 1;
  }
  currentHash = hash;
  view.scrollTop = 0;
  topbar.classList.remove("lifted");
  offlineRetryCount = 0;
  route();
  if (restore) restoreScroll(restore);
});

// The sheet announces its close (scrim, X, Esc); the router puts the
// hash back to the page behind it. A backdropDirty close re-routes
// that page instead, so e.g. a family-mode change shows at once.
window.addEventListener("anifam:settings-closed", (e) => {
  if (location.hash !== "#/settings") return;
  const target = settingsReturnHash || "#/";
  if (e.detail?.backdropDirty) {
    location.hash = target;
    return;
  }
  suppressHashRoute = target;
  location.hash = target;
});

// Clicking the nav item for the page you are already on must still re-route:
// an anchor whose href equals the current hash fires no hashchange, so
// without this, clicking Home while on Home would do nothing at all.
document.querySelectorAll("#nav a").forEach((a) => {
  a.addEventListener("click", () => {
    if (a.getAttribute("href") === location.hash) route();
  });
});

const topbar = document.getElementById("topbar");
/* Round 60 scroll smoothness: one passive listener, rAF-coalesced.
   While the page is moving, body.is-scrolling pauses the full-screen
   blurred backdrop drift and card hover transitions (styles-glass.css)
   — both repaint/composite work that competes with the scroll itself
   in WebView2. The resting design is byte-for-byte the same.
   Round 71 (scroll freeze): the idle drop is 350ms, not 140 — on a
   slow frame the class fell off between scroll events and every
   re-add toggled backdrop blur/drift/will-change, a repaint thrash
   loop. A passive wheel listener raises the class BEFORE the first
   scroll frame (blur relief is already in place when motion starts)
   and also covers nested scrollers inside #view (Recommended
   column, shelves) whose scroll events never reach this listener —
   wheel bubbles, scroll does not. */
let scrollRaf = 0;
let scrollIdleTimer = 0;
const markScrolling = () => {
  if (!document.body.classList.contains("is-scrolling")) {
    document.body.classList.add("is-scrolling");
  }
  clearTimeout(scrollIdleTimer);
  scrollIdleTimer = setTimeout(() => document.body.classList.remove("is-scrolling"), 350);
};
view.addEventListener("wheel", markScrolling, { passive: true });
view.addEventListener(
  "scroll",
  () => {
    markScrolling();
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      topbar.classList.toggle("lifted", view.scrollTop > 6);
    });
  },
  { passive: true }
);

/* ------------------------------ search box ------------------------------ */

const searchForm = document.getElementById("searchform");
const searchToggle = document.getElementById("search-toggle");
const searchCloseBtn = document.getElementById("search-close");
searchToggle.innerHTML = icon("search", 18);
searchCloseBtn.innerHTML = icon("close", 14);

// The search is an icon until opened: the bar expands from the magnifier
// (and collapses back) with a width transition. Esc, the X, and clicking
// the magnifier again all close it; the query is kept, so reopening
// restores what was typed.
function openSearch() {
  if (searchForm.classList.contains("open")) return;
  searchForm.classList.add("open");
  searchBox.focus();
  searchBox.select();
}
function closeSearch() {
  if (!searchForm.classList.contains("open")) return;
  searchForm.classList.remove("open");
  suggestBox.hidden = true;
  searchBox.blur();
}
searchToggle.addEventListener("click", () => {
  if (searchForm.classList.contains("open")) closeSearch();
  else openSearch();
});
searchCloseBtn.addEventListener("click", closeSearch);

// Ctrl/Cmd+K opens the search from anywhere, the way every other app
// does it; the visible hint chip is gone, the shortcut itself stays.
// Escape first dismisses the suggestions, then closes the bar. The
// preventDefault matters: a search input clears itself natively on Esc,
// which would eat the query the bar is supposed to keep.
window.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openSearch();
  } else if (e.key === "Escape" && document.activeElement === searchBox) {
    e.preventDefault();
    if (!suggestBox.hidden) suggestBox.hidden = true;
    else closeSearch();
  }
});

/* Round 15 item 9 — recent searches: the last few searches, newest
   first, shown in the dropdown while the query is still too short for
   live suggestions. Clicking one runs it; Clear drops the whole list. */
function renderRecentSearches() {
  const recent = store.getRecentSearches();
  if (!recent.length) {
    suggestBox.hidden = true;
    return false;
  }
  clear(suggestBox);
  const clearBtn = el("button", { class: "recent-clear", type: "button" }, "Clear");
  clearBtn.onclick = (e) => {
    e.stopPropagation();
    store.clearRecentSearches();
    suggestBox.hidden = true;
    searchBox.focus();
  };
  suggestBox.append(el("div", { class: "suggest-head" }, el("span", {}, "Recent searches"), clearBtn));
  recent.forEach((q) =>
    suggestBox.append(
      el(
        "div",
        {
          class: "s recent",
          onclick: () => {
            suggestBox.hidden = true;
            searchBox.value = q;
            location.hash = `#/search?q=${encodeURIComponent(q)}`;
          },
        },
        el("span", { class: "recent-ico", html: icon("clock", 16) }),
        el("div", {}, q)
      )
    )
  );
  suggestBox.hidden = false;
  return true;
}

let suggestTimer;
searchBox.addEventListener("input", () => {
  clearTimeout(suggestTimer);
  const q = searchBox.value.trim();
  if (q.length < 2) {
    // Too short for live suggestions — offer the recent searches instead.
    renderRecentSearches();
    return;
  }
  suggestTimer = setTimeout(async () => {
    try {
      const items = await api.suggest(q);
      // The fetch is debounced: by the time it lands the bar may have
      // been closed. Never re-show the dropdown over a closed bar — it
      // would render as a narrow strip the width of the collapsed icon.
      if (!searchForm.classList.contains("open")) {
        suggestBox.hidden = true;
        return;
      }
      if (!items?.length) {
        suggestBox.hidden = true;
        return;
      }
      clear(suggestBox);
      familyFilter(items).slice(0, 8).forEach((it) =>
        suggestBox.append(
          el(
            "div",
            { class: "s", onclick: () => { suggestBox.hidden = true; searchBox.value = ""; location.hash = `#/anime/${it.id}`; } },
            el("img", { src: api.assetUrl(it.poster), decoding: "async", alt: "" }),
            el("div", {}, el("div", {}, it.title), el("small", {}, [it.type, it.sub ? `${it.sub} sub` : null].filter(Boolean).join(" · ")))
          )
        )
      );
      suggestBox.hidden = false;
    } catch {
      suggestBox.hidden = true;
    }
  }, 220);
});

document.getElementById("searchform").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = searchBox.value.trim();
  if (!q) return;
  store.addRecentSearch(q);
  suggestBox.hidden = true;
  location.hash = `#/search?q=${encodeURIComponent(q)}`;
});

// Opening the bar (or focusing it) with nothing typed shows the recent
// searches, so the last search is one click away instead of a retype.
searchBox.addEventListener("focus", () => {
  if (searchBox.value.trim().length < 2) renderRecentSearches();
});

document.addEventListener("click", (e) => {
  if (!e.target.closest("#searchform")) suggestBox.hidden = true;
});

/* ------------------------------ account chip ------------------------------ */

function renderAccount() {
  const user = auth.getUser();
  if (auth.isSignedIn() && user) {
    const url = user.avatar ? api.assetUrl(user.avatar) : null;
    accountBtn.replaceChildren(
      url
        ? img(url, user.name, "ac-mini")
        : el("span", { class: "ac-mini fallback" }, (user.name || "?").charAt(0).toUpperCase())
    );
    accountBtn.classList.add("on");
    accountBtn.title = `${user.name} · ${(user.zrc?.points ?? 0).toLocaleString()} ZRC`;
  } else {
    // Signed out, the chip is a neutral guest avatar — a glyph on a disc,
    // never the user's photo. Clicking it opens the same sign-in view the
    // old "Sign in" text button opened (accountBtn.onclick below).
    accountBtn.replaceChildren(el("span", { class: "ac-mini guest", html: icon("user", 16) }));
    accountBtn.classList.remove("on");
    accountBtn.title = "Sign in to anifam.net";
  }
}

accountBtn.onclick = () => {
  if (auth.isSignedIn()) location.hash = "#/profile";
  else openSignIn();
};

// Re-route only when the sign-in STATE flips (sign in / sign out / session
// expired). The old code re-routed on every auth emit — including the
// profile refresh that fires at boot and after every profile edit — which
// rebuilt the current page (and replayed its fade-in) underneath the user.
// That was the second half of the profile flicker (user video, 2026-11-28).
// Profile edits repaint in place via profile.js's repaint() instead.
let lastSignedIn = auth.isSignedIn();
auth.onChange(() => {
  renderAccount();
  const now = auth.isSignedIn();
  if (now !== lastSignedIn) {
    lastSignedIn = now;
    route();
  }
});

/* ------------------------------ connectivity ------------------------------ */

const netChip = document.getElementById("net");

function renderNet() {
  netChip.hidden = !api.isOffline();
}

api.onNetworkChange((up) => {
  renderNet();
  if (up) {
    offlineRetryCount = 0;
    route();
  }
});

/* ------------------------------ boot ------------------------------ */

renderAccount();
renderNet();
api.getConfig().catch(() => {});
if (auth.isSignedIn()) auth.refresh();
route();

// Round 15 item 5: badge the My List icon with new-episode counts once at
// boot, in the background — it never blocks the first paint, and it marks
// nothing seen. The counts are only acknowledged when My List is opened.
// Round 38: for a guest this is one anime fetch per list item (120 items
// = 120 IPC round trips), which used to compete with the home load for
// the same backend and main thread. The badge is furniture, not content:
// run the check in idle time, after the first page has painted.
const bootBadgeCheck = () =>
  library.newEpisodeCount().then((grown) => paintListBadge(grown.length)).catch(() => {});
if (window.requestIdleCallback) requestIdleCallback(bootBadgeCheck, { timeout: 5000 });
else setTimeout(bootBadgeCheck, 2000);

// Round 38: warm the lazy core modules in idle time, one per idle
// slice, so the first detail/player/downloads open does not pay the
// parse the cold start saved. Profile/settings/community/stats stay
// on-demand — small, and not every session opens them.
/* Round 60: stagger the three warm-ups — registering all three idle
   callbacks at once let them land in the same idle slice and parse
   ~280 KB of JS in one long task right after first paint. */
const idlePrefetch = (fn, delay = 0) => {
  const run = () => {
    if (window.requestIdleCallback) requestIdleCallback(fn, { timeout: 8000 });
    else setTimeout(fn, 3000);
  };
  if (delay) setTimeout(run, delay);
  else run();
};
idlePrefetch(() => loadAnime().catch(() => {}));
idlePrefetch(() => loadDownloads().catch(() => {}), 1500);
idlePrefetch(() => ensurePlayer().catch(() => {}), 3000);

/* ------------------------- glass shell wiring ------------------------- */
/* Round 43: sidebar collapse/expand, ported from MovieLinkBD (app2).
   Expanded (default): 208px, logo + AniFam + labels + Collapse +
   Settings. Collapsed: the old fixed 68px icon-only rail, logo mark
   only, title-attr tooltips. The state class is html.sidebar-collapsed
   (theme.js restores it pre-paint from anifam.sidebar-state; the
   toggle below owns writes). No narrow-window auto-collapse, same as
   the source. */

// Top-bar navigation: back / forward / reload (Music-app style).
document.getElementById("nav-back")?.addEventListener("click", () => history.back());
document.getElementById("nav-fwd")?.addEventListener("click", () => history.forward());
document.getElementById("nav-reload")?.addEventListener("click", () => route());

// Theme: the top-bar icon is a direct Light <-> Dark flip — every click must
// visibly change the page. It used to cycle Auto -> Light -> Dark, and the
// step onto Auto looked like nothing happened whenever Auto resolved to the
// theme already on screen (Dark -> Auto on a dark system, Auto -> Light on
// a light one), so one click in three appeared dead. Auto still exists, but
// only in the Settings sheet, in the Appearance section.
const themeBtn = document.getElementById("theme-btn");
function paintThemeBtn() {
  const resolved = resolvedTheme();
  if (themeBtn) {
    themeBtn.innerHTML = icon(resolved === "dark" ? "sun" : "moon", 16);
    themeBtn.title = `Theme: ${resolved} (click or Ctrl+D for ${resolved === "dark" ? "light" : "dark"})`;
  }
  // Tint survives a theme flip in both themes now (light = soft pastel
  // wash); with no stored tint, fall back to the default violet.
  if (!reapplyStoredTint()) applyDefaultTint();
}
themeBtn?.addEventListener("click", () => {
  setTheme(resolvedTheme() === "dark" ? "light" : "dark");
});
onThemeChange(paintThemeBtn);
paintThemeBtn();

// Sidefix: the logo at the top of the rail is the home button now (it
// already carried data-nav="#/" and a pointer cursor). It is also a drag
// region (data-tauri-drag-region in index.html), so a real drag must not
// navigate: a click whose pointer moved more than a few pixels is a drag,
// not a click, and is ignored here.
const brandEl = document.querySelector(".side-brand");
let brandDown = null;
brandEl?.addEventListener("mousedown", (e) => {
  brandDown = [e.clientX, e.clientY];
});
brandEl?.addEventListener("click", (e) => {
  if (brandDown && Math.hypot(e.clientX - brandDown[0], e.clientY - brandDown[1]) > 5) return;
  if (location.hash === "#/") route();
  else location.hash = "#/";
});

// Round 43: sidebar collapse toggle (MovieLinkBD mechanism). The
// chevron flips with the state, the label reads Collapse/Expand, and
// aria-expanded/title/aria-label always name the action's result.
// The stored value is restored pre-paint in theme.js; this only
// paints the button to match and handles clicks.
const sidebarToggle = document.getElementById("sidebar-toggle");
function paintSidebarToggle() {
  const collapsed = document.documentElement.classList.contains("sidebar-collapsed");
  const ico = document.getElementById("sidebar-toggle-ico");
  if (ico) ico.innerHTML = icon(collapsed ? "chevronRight" : "chevronLeft", 18);
  if (sidebarToggle) {
    sidebarToggle.title = collapsed ? "Expand sidebar (Ctrl+B)" : "Collapse sidebar (Ctrl+B)";
    sidebarToggle.setAttribute("aria-label", collapsed ? "Expand sidebar" : "Collapse sidebar");
    sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
    const label = sidebarToggle.querySelector(".nav-label");
    if (label) label.textContent = collapsed ? "Expand" : "Collapse";
  }
}
paintSidebarToggle();
function toggleSidebar() {
  const collapsed = document.documentElement.classList.toggle("sidebar-collapsed");
  try { localStorage.setItem("anifam.sidebar-state", collapsed ? "collapsed" : "expanded"); } catch { /* ignore */ }
  paintSidebarToggle();
}
sidebarToggle?.addEventListener("click", toggleSidebar);
// Ctrl/Cmd+B toggles the sidebar from anywhere in the app (the VS Code
// convention; no other app or player shortcut uses it — the player's
// _key ignores Ctrl/Cmd combos entirely). Plain B stays free for
// typing, and Shift/Alt combos belong to the OS/browser. In player
// fullscreen the sidebar is not on screen, so the press is ignored
// rather than silently flipping the persisted state behind the video.
window.addEventListener("keydown", (e) => {
  if (e.code !== "KeyB" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  if (document.fullscreenElement) return;
  e.preventDefault();
  if (e.repeat) return;
  toggleSidebar();
});

// The sidebar gear opens the Settings sheet over the current page:
// every setting lives on #/settings, in one place, and closing the
// sheet returns to the page behind it.
const settingsBtn = document.getElementById("settings-btn");
settingsBtn?.addEventListener("click", () => {
  if (location.hash === "#/settings") route();
  else location.hash = "#/settings";
});

/* Round 77: app shortcuts (Settings > Shortcuts lists them all).
   Ctrl/Cmd+1..7 jump to the sidebar pages in sidebar order,
   Ctrl/Cmd+, toggles Settings, Ctrl/Cmd+D flips the theme,
   Ctrl/Cmd+R reloads the current page (the top-bar reload button),
   and Ctrl/Cmd+W closes the top layer: dialog, then Settings, then
   the player — from the watch page that is Back to the preserved
   page, from the mini card it closes playback. It never closes the
   app window. Plain Esc closes one layer at a time in the same
   order (popover, dialog, Settings, search suggestions/bar), then
   the player's own Esc takes over (menu, countdown, mini restore,
   close). The player's _key ignores Ctrl/Cmd combos, so none of
   these fight playback keys; Shift/Alt combos stay with the OS.
   In element fullscreen the page shortcuts are ignored (their
   surfaces are not on screen), except Ctrl+W, which closes the
   player and leaves fullscreen with it. A dialog owns the screen
   the same way: only Esc and Ctrl+W answer while one is open. */
const PAGE_SHORTCUTS = ["#/", "#/genres", "#/community", "#/mylist", "#/history", "#/downloads", "#/profile"];
const modalIsOpen = () => !document.getElementById("modal-root").hidden;
const settingsIsOpen = () => !!settingsMod?.isSettingsOpen?.();
const watchIsMounted = () =>
  !!player?.isOpen && !!watchSession?.mounted && view.contains(watchSession.page.node);

function goToPage(hash) {
  if (settingsIsOpen()) {
    // Already on that page behind the sheet: just close the sheet,
    // no reload. Any other page routes normally, which closes the
    // sheet on its way in (and shrinks a watch page to mini).
    if (settingsBackdropHash === hash && !watchIsMounted()) settingsMod.closeSettings();
    else location.hash = hash;
    return;
  }
  if (watchIsMounted()) {
    if (hash !== watchSession.returnHash) {
      location.hash = hash;
      return;
    }
    // Deliberate jump to the page underneath the watch page (the
    // Home-from-watch case): route() alone would only refresh the
    // watch data, so unmount to mini first, then route for real.
    watchSession.scroll = view.scrollTop;
    watchSession.preserved = null;
    watchSession.mounted = false;
    if (!player.miniMode) player.enterMini();
    detachPlayerRoot();
    route();
    return;
  }
  if (location.hash === hash) route();
  else location.hash = hash;
}

window.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  const digit = /^Digit([1-7])$/.exec(e.code) || /^Numpad([1-7])$/.exec(e.code);
  const action = digit ? "page" : { Comma: "settings", KeyD: "theme", KeyR: "reload", KeyW: "close" }[e.code];
  if (!action) return;
  // preventDefault even when the layer guards below ignore the
  // press: Ctrl+R/W/D must never reload, close or bookmark the
  // WebView itself.
  e.preventDefault();
  if (e.repeat) return;
  if (action === "close") {
    closePopovers();
    suggestBox.hidden = true;
    if (modalIsOpen()) closeModal();
    else if (settingsIsOpen()) settingsMod.closeSettings();
    else if (player?.isOpen) player.close();
    return;
  }
  if (modalIsOpen() || document.fullscreenElement) return;
  if (action === "page") goToPage(PAGE_SHORTCUTS[Number(digit[1]) - 1]);
  else if (action === "settings") {
    if (settingsIsOpen()) settingsMod.closeSettings();
    else if (location.hash === "#/settings") route();
    else location.hash = "#/settings";
  } else if (action === "theme") {
    setTheme(resolvedTheme() === "dark" ? "light" : "dark");
  } else if (action === "reload" && !settingsIsOpen()) {
    route();
  }
});

/* Esc, one layer at a time. Capture on window so this runs before
   the player's document-capture handler and the modal/settings
   bubble handlers; layers it does not own are left untouched: a
   Settings dropdown and the Settings search text answer first
   (settings.js), and with nothing above the player the player's
   own Esc runs (menu, countdown, mini restore, close). */
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (document.querySelector(".stg-dd-menu:not([hidden])")) return;
    const stgSearch = document.querySelector(".stg-search-input");
    if (settingsIsOpen() && document.activeElement === stgSearch && stgSearch.value) return;
    const closeLayer = (fn) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    };
    if (document.querySelector(".popover, .an-menu")) return closeLayer(closePopovers);
    // closeModal also clears the community post dialog, which
    // mounts into #modal-root without openModal and had no Esc.
    if (modalIsOpen()) return closeLayer(closeModal);
    // Settings over the watch page / mini card is the top layer:
    // Esc closes the sheet, not the player behind it.
    if (settingsIsOpen()) return closeLayer(() => settingsMod.closeSettings());
    if (!suggestBox.hidden) return closeLayer(() => { suggestBox.hidden = true; });
    if (document.activeElement === searchBox && searchForm.classList.contains("open")) {
      return closeLayer(closeSearch);
    }
    // A text field (episode search and friends) owns the first Esc:
    // blur it, so the next Esc reaches the player/page. Range
    // inputs are not text fields here — seek/volume Esc stays the
    // player's, as before.
    if (isTextField(e.target)) return closeLayer(() => e.target.blur?.());
  },
  true
);

// Reduce motion is read from storage on startup; the switch itself lives in
// the Settings sheet (motion.md: motion is optional, never the only signal).
try {
  if (localStorage.getItem("anifam.reduce-motion") === "1") document.body.classList.add("reduce-motion");
} catch { /* ignore */ }

// Custom window controls (frameless window, main.js). Round 18: these
// are the notch buttons, with ytm-rs's 1px / 10px glyphs (winGlyph in
// icons.js) and a maximize/restore swap. The glyph follows the real
// window state: the toggle's own answer first, then a re-query on
// resize, so double-click maximise, drag-snap and Win+arrow all land
// on the right glyph too. The player's slim title bar keeps its own
// buttons and glyphs, untouched.
const winMaxBtn = document.getElementById("win-max");
function paintWinMax(maximized) {
  if (!winMaxBtn || typeof maximized !== "boolean") return;
  winMaxBtn.innerHTML = winGlyph(maximized ? "restore" : "maximize");
  winMaxBtn.title = maximized ? "Restore" : "Maximise";
  winMaxBtn.setAttribute("aria-label", maximized ? "Restore" : "Maximise");
}
function syncWinMax() {
  window.desktop?.windowIsMaximized?.().then(paintWinMax).catch(() => {});
}
/* The window manager's maximized flag lags the resize itself (seen on
   the VM: the first query after maximising still answered false), so
   a state change re-queries a few times over the next second instead
   of trusting one answer. */
function syncWinMaxSoon() {
  syncWinMax();
  setTimeout(syncWinMax, 200);
  setTimeout(syncWinMax, 600);
}
document.getElementById("win-min")?.addEventListener("click", () => window.desktop?.windowMinimize?.());
winMaxBtn?.addEventListener("click", async () => {
  const maximized = await window.desktop?.windowMaximize?.().catch(() => undefined);
  if (typeof maximized === "boolean") paintWinMax(maximized);
  syncWinMaxSoon();
});
document.getElementById("win-close")?.addEventListener("click", () => window.desktop?.windowClose?.());
/* Round 40: F11 toggles WHOLE-WINDOW fullscreen (title bar, sidebar and
   all), on every page — the player's F key stays element fullscreen on
   the player root only, so the two never conflict and can stack: F11
   over player fullscreen fills the screen, F11 again restores the
   window exactly (size, position, maximised state — the Rust command
   owns that) with the player still fullscreen inside it, and Esc/F
   leave the player layer unchanged. Mini-player mode is untouched too:
   the card is an in-window overlay, so it simply floats over the
   fullscreen page. Browser-like in inputs: F11 is not a text key, so it
   toggles while typing in search/forms as well, and preventDefault
   keeps WebView2 from treating it as its own accelerator. Plain F11
   only — Ctrl/Alt/Shift+F11 belong to the OS and other shortcuts — and
   key auto-repeat is ignored so holding F11 does not strobe the window.
   Capture phase so no page, modal or player handler can swallow it
   first; nothing is persisted, fullscreen is session state only. */
window.addEventListener(
  "keydown",
  (e) => {
    if (e.code !== "F11" && e.key !== "F11") return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    e.preventDefault();
    if (e.repeat) return;
    window.desktop?.windowToggleFullscreen?.().catch(() => {});
  },
  true
);
let winMaxSyncTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(winMaxSyncTimer);
  winMaxSyncTimer = setTimeout(syncWinMaxSoon, 120);
});
syncWinMax();
// Round 14: NO top-bar dblclick handler here — the top bar is a
// data-tauri-drag-region, and Tauri's injected drag script already
// maximises on double-click. A handler here as well would toggle maximise
// twice (once per handler) and net out to nothing. (Verified on the VM:
// with both handlers the double-click was a no-op; with the app handler
// alone it still did not fire at all — xdotool's synthetic clicks do not
// produce a dblclick event in WebKitGTK, so double-click maximise is not
// verifiable on the VM and needs the user's PC test. The win-max button
// itself works, proven live.)

/* ------------------------- round 15: history nav + badge ------------------------- */
/* History joins the sidebar the same way the other pages did — one
   anchor, one SVG, a label (round 43) and the native title tooltip.
   It is built here rather than in index.html, as before. */
const myListNav = document.querySelector('#nav a[data-nav="#/mylist"]');
const historyNav = el("a", { href: "#/history", "data-nav": "#/history", "data-icon": "clock", title: "History (Ctrl+5)" }, el("span", { class: "nav-ico" }), el("span", { class: "nav-label" }, "History"));
historyNav.addEventListener("click", () => {
  if (historyNav.getAttribute("href") === location.hash) route();
});
if (myListNav?.nextSibling) myListNav.parentNode.insertBefore(historyNav, myListNav.nextSibling);
else document.getElementById("nav")?.append(historyNav);

/* Round 15 item 5: the count of My List anime with new episodes, badged
   onto the My List rail icon. Zero (or a failed check) hides it. */
function paintListBadge(count) {
  const anchor = document.querySelector('#nav a[data-nav="#/mylist"]');
  if (!anchor) return;
  let badge = anchor.querySelector(".nav-badge");
  if (!badge) {
    badge = el("span", { class: "nav-badge", "aria-hidden": "true" });
    anchor.append(badge);
  }
  badge.textContent = count > 99 ? "99+" : String(count);
  badge.hidden = count <= 0;
  anchor.title = count > 0 ? `My list — ${count} show${count === 1 ? "" : "s"} with new episodes (Ctrl+4)` : "My list (Ctrl+4)";
}

// Sidebar + top-bar icons (icons.js). data-icon on each nav link.
// Each link's title attribute is its tooltip (the only label when collapsed).
document.querySelectorAll("#nav a[data-icon]").forEach((a) => {
  const ico = a.querySelector(".nav-ico");
  if (ico) ico.innerHTML = icon(a.dataset.icon, 20);
});
const setIco = (id, name, size = 18) => {
  const n = document.getElementById(id);
  if (n) n.innerHTML = icon(name, size);
};
setIco("nav-back", "chevronLeft");
setIco("nav-fwd", "chevronRight");
setIco("nav-reload", "refresh");
setIco("settings-ico", "gear", 20);
// Notch window controls: ytm-rs's 1px / 10px glyphs (winGlyph in
// icons.js), not typed glyphs. The maximize glyph is repainted by
// paintWinMax above whenever the window state changes.
document.getElementById("win-min").innerHTML = winGlyph("minimize");
document.getElementById("win-max").innerHTML = winGlyph("maximize");
document.getElementById("win-close").innerHTML = winGlyph("close");

// Sidefix: the sidebar version badge is gone with the expanded sidebar —
// paintAppVersion now only paints Settings → About — but the update check
// itself is unchanged.
paintAppVersion();
autoCheckForUpdates();

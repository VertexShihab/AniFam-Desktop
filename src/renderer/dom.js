import { icon } from "./icons.js";


export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "html") node.innerHTML = v;
    else if (k === "style") node.setAttribute("style", v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

export function clear(node) {
  node.replaceChildren();
}

/* ------------------------- navigation generation --------------------------
   A route's network calls can outlive the visit — offline, one request walks
   four mirrors at 15 s each. When the user clicks somewhere else mid-flight,
   the new route must start at once and the old one must never paint over it
   afterwards. Every route run takes a token (nextNav); a view checks
   isNavCurrent(token) after each await and bails out when a newer route has
   taken over. */
let navGen = 0;
export const nextNav = () => ++navGen;
export const navToken = () => navGen;
export const isNavCurrent = (t) => t === navGen;

/** The shell painted the instant a nav click lands, before any data loads:
   the new page's heading plus a skeleton, so the switch itself never waits
   on the network. The view replaces it with its own content when ready. */
/* Round 46: the shell is route-specific from the first frame. The old
   generic title + 6 poster cards flashed on every route, then the
   view's own skeleton replaced it — two different loading shapes in
   a row. Each route now paints the skeleton shaped like its final
   layout immediately, and the view re-painting the same skeleton is
   a no-op visually. */
export function pageLoading(title, kind = "grid") {
  const head = title
    ? el("div", { class: "section head-row" }, el("h2", { style: "margin:0" }, title))
    : null;
  switch (kind) {
    case "home": return skeletonHome();
    case "genres": return el("div", {}, head, skeletonGenres());
    case "detail": return skeletonDetail();
    case "rows": return skeletonContinue(title);
    // Round 93 (user report): Downloads data is local IPC, so the
    // skeleton rows only flashed for a moment — even when the list
    // was empty, it looked like a download queue serial. Blank shell;
    // the view paints from cache / fast fetch, skeleton only if the
    // fetch is genuinely slow (downloads.js).
    case "downloads": return el("div", {});
    case "profile": return skeletonProfile();
    case "community": return skeletonCommunity();
    case "history": return skeletonContinue(title);
    case "mylist":
      return el("div", {}, head,
        el("div", { class: "ml-chip-row sk" }, Array.from({ length: 7 }, () => sk("sk-chip sk"))),
        skeletonGrid(16));
    default: return el("div", {}, head, skeletonGrid(16));
  }
}

export function loader(text = "Loading...") {
  return el("div", { class: "loader" }, text);
}

export function empty(text) {
  return el("div", { class: "empty" }, text);
}

/* Design A (2026-12-20, user pick): the quiet empty state. One muted
   line icon, a plain title, one sentence, one solid action — centred,
   no card, no glow, nothing competing. Used by Downloads (empty and
   guest) and the guest Profile so both pages speak the same language. */
export function quietEmpty({ iconName, title, sub, actionLabel, onAction }) {
  return el(
    "div",
    { class: "quiet-empty" },
    el("div", { class: "qe-icon", html: icon(iconName, 24) }),
    el("h2", {}, title),
    sub ? el("p", {}, sub) : null,
    actionLabel
      ? el("button", { class: "btn primary", type: "button", onclick: onAction }, actionLabel)
      : null
  );
}

export function toast(msg, ms = 3400) {
  const node = el("div", { class: "toast" }, msg);
  document.body.append(node);
  setTimeout(() => node.remove(), ms);
}

export function img(src, alt = "", cls = "", opts = {}) {
  const node = el("img", {
    src,
    loading: opts.loading || "lazy",
    decoding: "async",
    fetchpriority: opts.fetchpriority,
    alt,
    class: cls,
  });
  // Round 46: art fades in on load instead of popping over its plate
  // (poster cards, genre tiles incl. borrowed art). Cached art is
  // already complete and shows at once; a dead URL leaves the shaped
  // box behind, not a broken glyph, and must not stay invisible.
  node.classList.add("img-fade");
  const done = () => node.classList.add("loaded");
  node.addEventListener("load", done, { once: true });
  node.addEventListener("error", () => { node.classList.add("img-broken"); done(); }, { once: true });
  if (node.complete && node.naturalWidth) done();
  return node;
}

/* ------------------------------- skeletons -------------------------------- */

const sk = (cls) => el("div", { class: cls });

/** Poster cards as direct grid children (round 46: appending a whole
   skeleton .grid inside the real grid made one narrow column of
   cards instead of the final 8-across layout). */
export function skeletonCards(count = 16) {
  return Array.from({ length: count }, () =>
    el("div", { class: "card sk" }, sk("sk-poster"), sk("sk-line"), sk("sk-line short")));
}

/** Poster grid placeholder, shaped like the real cards. */
export function skeletonGrid(count = 16) {
  return el("div", { class: "grid" }, skeletonCards(count));
}

/** Horizontal poster shelf placeholder. */
export function skeletonRow(count = 8) {
  return el(
    "div",
    { class: "row-items" },
    Array.from({ length: count }, () => el("div", { class: "card sk" }, sk("sk-poster"), sk("sk-line"), sk("sk-line short")))
  );
}

/** Full-width list rows (Continue Watching / History / Downloads):
   poster thumb + two lines, the real rows' shape and width. */
export function skeletonRowItems(count = 6) {
  return Array.from({ length: count }, () =>
    el("div", { class: "cw-row sk" }, sk("sk-thumb sk"), el("div", { class: "cw-body" }, sk("sk-line"), sk("sk-line short"))));
}

export function skeletonRows(count = 6) {
  return el("div", { class: "cw-list" }, skeletonRowItems(count));
}

/** Continue Watching / History: centred column, header, full rows. */
export function skeletonContinue(title = "Continue Watching") {
  return el("div", { class: "cw-wrap" },
    el("div", { class: "cw-head" }, sk("sk-back sk"),
      el("div", { class: "cw-heading" }, el("h2", {}, title), sk("sk-line short"))),
    skeletonRows(6));
}

/** Downloads: full-width rows inside the real list container. */
export function skeletonDownloads() {
  return el("div", { class: "dl-list" }, skeletonRowItems(5));
}

/** Genre tiles: the real 88px landscape tiles in the real grid. */
export function skeletonGenres(count = 24) {
  return el("div", { class: "genre-grid" },
    Array.from({ length: count }, () => el("div", { class: "genre-tile sk" }, sk("sk-line"))));
}

/** Mimics the home page while its data is on the way: hero, then a
   Continue Watching shelf and a poster shelf, so hero + shelves
   landing together cause no blank gap or pop (round 46). */
export function skeletonHome() {
  return el(
    "div",
    {},
    el("div", { class: "hero sk" }, el("div", { class: "hero-info" }, sk("sk-line wide"), sk("sk-line"), sk("sk-line short"))),
    el("div", { class: "section" }, sk("sk-line title"), skeletonRow()),
    el("div", { class: "section" }, sk("sk-line title"), skeletonRow())
  );
}

/** Mimics an anime page: banner area, poster + info overlapping it,
   then the two-column episode grid (round 46 — was 6 narrow bars). */
export function skeletonDetail() {
  return el(
    "div",
    { class: "an-page" },
    el("div", { class: "an-hero sk" },
      sk("sk-banner sk"),
      el("div", { class: "an-hero-body" },
        sk("sk-poster an-poster"),
        el("div", { class: "an-info" }, sk("sk-line wide"), sk("sk-line"), sk("sk-line"), sk("sk-line short")))),
    el("div", { class: "an-section" },
      sk("sk-line title"),
      el("div", { class: "an-eps" },
        Array.from({ length: 8 }, () =>
          el("div", { class: "eprow sk" }, sk("sk-epthumb sk"),
            el("div", { class: "eprow-body" }, sk("sk-line"), sk("sk-line short"))))))
  );
}

/** Profile: hero card, two columns, menu rows — no pop-in. */
export function skeletonProfile() {
  return el("div", { class: "section pf" },
    sk("sk-block tall sk"),
    el("div", { class: "pf-cols" }, sk("sk-block sk"), sk("sk-block sk")),
    el("div", { class: "menu sk" }, Array.from({ length: 4 }, () => sk("sk-menurow sk"))));
}

/** Community: tab pills, filter row, post cards in the centred pane. */
export function skeletonCommunity() {
  return el("div", {},
    el("div", { class: "tabs sk" }, sk("sk-chip sk"), sk("sk-chip sk")),
    el("div", { class: "pane" },
      el("div", { class: "posts" },
        Array.from({ length: 4 }, () =>
          el("div", { class: "post sk" }, sk("sk-line short"), sk("sk-line wide"), sk("sk-line"))))));
}

/* ------------------------------ error states ------------------------------- */

/**
 * A dead end the user can act on: what failed, and a way to try again.
 * `retry` re-runs the same view.
 */
/* Round 15, item 4: the error page. The title stays exactly as it was
   ("Something went wrong" by default) — the user was asked about it twice
   and never answered, so it is not renamed here. What changes is the
   presentation: a drawn alert mark (same 24px grid / 1.75 stroke as the
   icon set in icons.js, which has no alert glyph) instead of a typed "!",
   a message is always shown — callers pass the failure detail, and when
   they pass none a plain fallback explains what happened — and the Retry
   button carries a refresh glyph and a real label. Retry still re-runs
   the failed route/fetch through the `retry` callback the caller passed
   (app.js passes () => route()); it never reloads the whole app. */
const ALERT_ICON =
  `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<path d="M12 3.5 22 20H2z" /><path d="M12 9.5v5" /><path d="M12 17.5h.01" /></svg>`;

export function errorState({ title = "Something went wrong", message = "", retry, offline = false } = {}) {
  const btn = el(
    "button",
    { class: "btn primary state-retry" },
    el("span", { class: "state-retry-ico", html: icon("refresh", 16) }),
    el("span", {}, "Retry")
  );
  if (retry) {
    btn.onclick = () => {
      btn.disabled = true;
      btn.lastChild.textContent = "Retrying…";
      retry();
    };
  }
  return el(
    "div",
    { class: "state", role: "alert" },
    offline
      ? el("div", { class: "state-icon", html: icon("bolt", 24) })
      : el("div", { class: "state-icon", html: ALERT_ICON }),
    el("h2", {}, title),
    el("p", { class: "muted" }, message || "This page couldn't load. Check your connection and try again."),
    retry ? btn : null
  );
}

/** What the user sees when the API cannot be reached at all. The empty
 * [data-retry] line is where app.js paints the auto-retry countdown
 * (round 14); without it the line is just blank space. */
export function offlineState(retry) {
  const node = errorState({
    title: "You're offline",
    message: "AniFam couldn't reach anifam.net. Downloaded episodes still play from the Downloads tab.",
    retry,
    offline: true,
  });
  node.append(el("p", { class: "muted", "data-retry": "" }, ""));
  return node;
}

/* ----------------------------- anchored menus ----------------------------- */

let openMenu = null;

export function closeMenus() {
  openMenu?.remove();
  openMenu = null;
  document.removeEventListener("click", closeMenus);
}

/** Drops `menu` under `anchor`, aligned to its right edge and kept on screen. */
export function openAt(menu, anchor, { width = 252 } = {}) {
  closeMenus();
  const r = anchor.getBoundingClientRect();
  menu.style.position = "fixed";
  menu.style.width = width + "px";
  menu.style.left = Math.max(12, Math.min(r.right - width, window.innerWidth - width - 12)) + "px";
  // Round 46: a menu taller than the viewport was cut at the edge
  // with no way to reach its last items; contain it and scroll.
  menu.style.maxHeight = Math.max(160, window.innerHeight - 24) + "px";
  menu.style.overflowY = "auto";
  // Drag lock (styles.css): anchored menus never shift sideways or
  // chain a wheel past their ends to the page behind them.
  menu.style.overflowX = "hidden";
  menu.style.overscrollBehavior = "contain";
  document.body.append(menu);
  menu.style.top = Math.max(12, Math.min(r.bottom + 8, window.innerHeight - menu.offsetHeight - 16)) + "px";
  openMenu = menu;
  // The click that opened the menu is still travelling; let it finish first.
  setTimeout(() => document.addEventListener("click", closeMenus), 0);
}

/** Renders seconds as h:mm:ss or m:ss. */
export function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return (h ? `${h}:${String(m).padStart(2, "0")}` : m) + ":" + String(sec).padStart(2, "0");
}

export function fmtDate(value) {
  if (!value) return "";
  const d = new Date(value);
  if (isNaN(d)) return "";
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  return d.toLocaleDateString();
}

/* Official brand marks, drawn in each provider's own colours. Every one of
   these is the asset the provider ships on a light ground, so the chip behind
   them stays light; the MyAnimeList mark is its wordmark only — the blue tile
   the logo normally sits in is too heavy at this size. */
const PROVIDER_MARKS = {
  google: {
    viewBox: "0 0 48 48",
    w: 15,
    body:
      '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5Z"/>' +
      '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65Z"/>' +
      '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19Z"/>' +
      '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48Z"/>',
  },
  discord: {
    viewBox: "0 0 24 24",
    w: 15,
    body:
      '<path fill="#5865F2" d="M20.317 4.3698a19.7913 19.7913 0 0 0-4.8851-1.5152.0741.0741 0 0 0-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 0 0-.0785-.037 19.7363 19.7363 0 0 0-4.8852 1.515.0699.0699 0 0 0-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 0 0 .0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 0 0 .0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 0 0-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 0 1-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 0 1 .0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 0 1 .0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 0 1-.0066.1276 12.2986 12.2986 0 0 1-1.873.8914.0766.0766 0 0 0-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 0 0 .0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 0 0 .0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 0 0-.0312-.0286ZM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189Zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/>',
  },
  mal: {
    // Cropped to the wordmark: the full logo is a 192px tile we already supply.
    viewBox: "9.8 57.48 174.4 67.5",
    w: 17,
    body:
      '<g fill="#2F52A2">' +
      '<polygon points="9.8 124.96 9.8 57.81 25.93 57.81 40.27 78.35 54.7 57.81 70.92 57.81 70.92 124.96 54.62 124.96 54.62 84.3 40.36 102.8 26.18 84.21 26.18 124.96 9.8 124.96"/>' +
      '<path d="M132,57.48h-14.13c-5.73,0-25.68,0-34.51,22.03-4.62,11.53-6.88,33.57,6.11,55.01l13.5-9.85s-5.35-7.64-7.55-22.24h20.2l.17,22.24h18.16v-50.76h-18v14.26l-17.15-.17s2.89-16.81,20.08-16.3h17.1l-3.99-14.22Z"/>' +
      '<polygon points="145.48 57.97 161.65 57.97 161.65 110.56 184.2 110.56 180.51 124.8 145.48 124.8 145.48 57.97"/>' +
      "</g>",
  },
  anilist: {
    viewBox: "0 0 24 24",
    w: 15,
    body:
      '<path fill="#02A9FF" d="M24 17.53v2.421c0 .71-.391 1.101-1.1 1.101h-5l-.057-.165L11.84 3.736c.106-.502.46-.788 1.053-.788h2.422c.71 0 1.1.391 1.1 1.1v12.38H22.9c.71 0 1.1.392 1.1 1.101ZM11.034 2.947l6.337 18.104h-4.918l-1.052-3.131H6.019l-1.077 3.131H0L6.361 2.948h4.673Zm-.66 10.96-1.69-5.014-1.541 5.015h3.23Z"/>',
  },
};

/** The provider's own logo on the light chip it was drawn for. */
export function providerBadge(id) {
  const mark = PROVIDER_MARKS[id];
  if (!mark) return el("span", { class: "pbadge" });
  const [, , vw, vh] = mark.viewBox.split(" ").map(Number);
  const h = Math.round(((mark.w * vh) / vw) * 100) / 100;
  return el("span", {
    class: "pbadge",
    "aria-hidden": "true",
    html: `<svg viewBox="${mark.viewBox}" width="${mark.w}" height="${h}">${mark.body}</svg>`,
  });
}

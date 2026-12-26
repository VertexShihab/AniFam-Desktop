// Card hover preview (feature 5): resting the pointer on a poster card
// for ~320ms opens a floating preview — backdrop art, title, score /
// rating / type / sub-dub meta, genres and synopsis when the detail
// record has them, and Play + My List quick actions.
//
// Contract:
//  - Pointer only (mouse/pen). Touch never triggers it, scrolling /
//    resizing / leaving / Esc / navigating cancels it, and it is a
//    position:fixed overlay so it can never shift layout.
//  - Family mode: a sync-adult title never previews, and an R+ title
//    with no genre data in hand only previews after its detail record
//    clears it (the same rule cards.js applies to the card itself).
//  - Detail data is prefetched during the hover wait (after a short
//    intent pause, so sweeping across cards fetches nothing), once per
//    title per session, cached in a Map; the banner art is preloaded
//    and decoded in the same window, so the preview opens complete.
//    The card's own fields still paint first if detail is slow.
//  - Moving the pointer off the card + preview removes it instantly:
//    no leave grace, no fade-out. Moving onto the preview itself
//    (Play / My List) keeps it, as the pointer is still on it.
//  - Play follows the hero's established pattern ("Watch Now" opens the
//    title page, where Play lives) because openPlayerFor is app.js
//    private — cards have no direct-play hook. A cancelable
//    "anifam:play-anime" event is dispatched first so app.js can take
//    over direct play later without touching this file; if nothing
//    handles it, Play opens the title page exactly like the hero.
//  - The overlay is aria-hidden with tabindex=-1 buttons: it duplicates
//    the card for the pointer, and must not disturb keyboard flow
//    (card Enter/Space still opens the title).

import * as api from "./api.js";
import * as auth from "./auth.js";
import * as library from "./library.js";
import { isAdultTitle, isFamilyMode, needsFamilyCheck } from "./family.js";
import { el, toast } from "./dom.js";
import { icon } from "./icons.js";
import { openSignIn } from "./modal.js";

const HOVER_MS = 320;
const PREFETCH_MS = 90; // intent pause before prefetching detail/art
const detailCache = new Map(); // id -> Promise<detail|null>
const detailValue = new Map(); // id -> detail|null once resolved
const artCache = new Map(); // url -> Promise, decoded ahead of paint
const failedArt = new Set(); // banner URLs that errored: poster next time
const statusCache = new Map(); // id -> Promise<status|null>

function preloadArt(url) {
  if (!url || artCache.has(url)) return;
  const img = new Image();
  img.decoding = "async";
  img.fetchPriority = "high";
  img.src = url;
  artCache.set(url, img.decode?.().catch(() => {}) || Promise.resolve());
}

function detailFor(id) {
  if (!detailCache.has(id)) {
    detailCache.set(
      id,
      api
        .getAnime(id)
        .then((d) => d?.anime || d || null)
        .catch(() => null)
        .then((d) => {
          detailValue.set(id, d);
          if (d) preloadArt(api.assetUrl(d.banner || d.poster));
          return d;
        })
    );
  }
  return detailCache.get(id);
}

function statusFor(id) {
  if (!statusCache.has(id)) {
    statusCache.set(id, library.listStatus(id).catch(() => null));
  }
  return statusCache.get(id);
}

/** Overlay top-left for a card rect, clamped inside the viewport.
    Pure — unit-tested from the harness. */
export function previewPosition(rect, w, h, vw, vh) {
  const left = Math.max(8, Math.min(vw - w - 8, rect.left + rect.width / 2 - w / 2));
  // Sit over the poster's top third, Netflix-style, but never off-screen:
  // a card low in the viewport pulls the preview up over itself.
  const top = Math.max(8, Math.min(vh - h - 8, rect.top - 24));
  return { left, top };
}

let stylesIn = false;
function ensureStyles() {
  if (stylesIn) return;
  stylesIn = true;
  const s = document.createElement("style");
  s.id = "anifam-hover-preview-styles";
  s.textContent = `
    .card-preview{position:fixed;z-index:90;width:min(320px,calc(100vw - 16px));
      background:var(--card);color:var(--text);border:1px solid var(--line-2);
      border-radius:var(--r-lg);box-shadow:var(--shadow-lg);overflow:hidden;
      opacity:0;transform:scale(.97);transform-origin:50% 30%;pointer-events:none}
    /* Transition lives on .on only: opening eases in, removing .on
       (pointer moved away) disappears instantly, no fade-out. */
    .card-preview.on{opacity:1;transform:scale(1);pointer-events:auto;
      transition:opacity 110ms var(--ease),transform 110ms var(--ease)}
    .card-preview .cp-art{position:relative;aspect-ratio:16/9;background:var(--raised)}
    .card-preview .cp-art img{width:100%;height:100%;object-fit:cover;display:block}
    .card-preview .cp-art::after{content:"";position:absolute;inset:0;
      background:linear-gradient(180deg,transparent 55%,var(--card) 100%)}
    .card-preview .cp-body{padding:2px 14px 14px}
    .card-preview .cp-title{font-size:15.5px;font-weight:700;line-height:1.3;
      display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .card-preview .cp-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;
      margin-top:6px;font-size:12px;font-weight:600;color:var(--muted)}
    .card-preview .cp-score{display:inline-flex;align-items:center;gap:4px;
      color:var(--text);font-weight:800}
    .card-preview .cp-score svg{color:var(--warn)}
    .card-preview .cp-rating{border:1px solid var(--line-2);border-radius:4px;
      padding:0 5px;font-size:11px;line-height:1.7}
    .card-preview .cp-genres{display:flex;flex-wrap:wrap;gap:6px;margin-top:9px}
    .card-preview .cp-genre{font-size:11.5px;font-weight:600;color:var(--text-2);
      border:1px solid var(--line);border-radius:999px;padding:2px 8px}
    .card-preview .cp-syn{margin-top:9px;font-size:12.5px;line-height:1.55;color:var(--text-2);
      display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
    .card-preview .cp-actions{display:flex;gap:8px;margin-top:12px}
    .card-preview .cp-btn{display:inline-flex;align-items:center;gap:7px;border:0;
      border-radius:999px;padding:8px 16px;font:inherit;font-size:13px;font-weight:700;
      cursor:pointer;background:var(--ov-2);color:var(--text);
      transition:background-color var(--fast) var(--ease)}
    .card-preview .cp-btn:hover{background:var(--ov-3)}
    .card-preview .cp-btn.primary{background:var(--accent);color:#fff}
    .card-preview .cp-btn.primary:hover{background:var(--accent-soft)}
    .card-preview .cp-btn[disabled]{opacity:.55;cursor:default}
    body.reduce-motion .card-preview{transition:none;transform:none}
    @media (prefers-reduced-motion:reduce){.card-preview{transition:none;transform:none}}
  `;
  document.head.append(s);
}

/* One overlay for the whole app: cards come and go, the preview does not
   accumulate DOM or listeners per card. */
let overlay = null;
let current = null; // { item, card, gen }
let gen = 0;
let hoverTimer = null;
let prefetchTimer = null;
let lastScrollAt = 0;

function buildOverlay() {
  ensureStyles();
  overlay = el("div", { class: "card-preview", "aria-hidden": "true" });
  overlay.addEventListener("pointerleave", (e) => {
    // Back onto the card keeps it; anywhere else, instant remove.
    // Coordinate check, not relatedTarget: some webviews report a
    // stale relatedTarget when the overlay appears under the pointer.
    const r = current?.cardRect;
    if (r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) return;
    hide();
  });
  // Instant remove: any pointer move outside both the card and the
  // preview closes it on that same move — no grace timer, no fade.
  // Rects are cached at show time, so this is two comparisons, no
  // layout read per move. Scroll/resize hide anyway, so the cached
  // rects can never go stale while open.
  document.addEventListener("pointermove", (e) => {
    if (!current || e.pointerType === "touch") return;
    const { x, y } = { x: e.clientX, y: e.clientY };
    const inRect = (r) => r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    if (!inRect(current.cardRect) && !inRect(current.overlayRect)) hide();
  }, { passive: true });
  window.addEventListener("blur", () => hide());
  // A click anywhere on the preview that is not a button opens the
  // title, same as clicking the card under it.
  overlay.addEventListener("click", (e) => {
    if (e.target.closest(".cp-btn") || !current) return;
    const id = current.item.id;
    hide();
    location.hash = `#/anime/${id}`;
  });
  document.body.append(overlay);
  // Scrolling (page or shelf), resizing or navigating dismisses it:
  // the card it describes is no longer under the pointer.
  window.addEventListener("scroll", () => { lastScrollAt = Date.now(); hide(); }, { capture: true, passive: true });
  window.addEventListener("resize", () => hide(), { passive: true });
  window.addEventListener("hashchange", () => hide());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hide();
  });
  return overlay;
}

function hide() {
  clearTimeout(hoverTimer);
  clearTimeout(prefetchTimer);
  hoverTimer = prefetchTimer = null;
  gen++;
  current = null;
  overlay?.classList.remove("on");
}

function metaNodes(item) {
  const nodes = [];
  if (item.score) {
    nodes.push(
      el("span", { class: "cp-score" }, el("span", { html: icon("starSolid", 12) }), String(item.score))
    );
  }
  if (item.rating) nodes.push(el("span", { class: "cp-rating" }, item.rating));
  const season = item.season || String(item.aired || "").match(/\d{4}/)?.[0];
  for (const part of [season, item.type, item.sub ? `${item.sub} sub` : null, item.dub ? `${item.dub} dub` : null]) {
    if (part) nodes.push(el("span", {}, String(part)));
  }
  return nodes;
}

function paint(item, detail) {
  const d = detail ? { ...item, ...detail } : item;
  const banner = api.assetUrl(d.banner);
  const art = banner && !failedArt.has(banner) ? banner : api.assetUrl(d.poster);
  const genres = (d.genres || []).slice(0, 4);
  const playBtn = el(
    "button",
    { class: "cp-btn primary", type: "button", tabindex: "-1" },
    el("span", { html: icon("play", 14) }),
    "Play"
  );
  playBtn.onclick = () => {
    const ev = new CustomEvent("anifam:play-anime", {
      detail: { anime: d },
      cancelable: true,
    });
    const handled = !window.dispatchEvent(ev);
    hide();
    if (!handled) location.hash = `#/anime/${item.id}`;
  };
  const listBtn = el(
    "button",
    { class: "cp-btn", type: "button", tabindex: "-1" },
    el("span", { html: icon("bookmark", 14) }),
    "My List"
  );
  const paintList = (status) => {
    listBtn.replaceChildren(
      el("span", { html: icon(status ? "check" : "bookmark", 14) }),
      status ? "In My List" : "My List"
    );
    listBtn.dataset.status = status || "";
  };
  statusFor(item.id).then((st) => {
    if (current?.item.id === item.id && listBtn.isConnected) paintList(st);
  });
  listBtn.onclick = async () => {
    if (!auth.isSignedIn()) {
      hide();
      openSignIn("Sign in to save anime to your list and sync it across devices.");
      return;
    }
    listBtn.disabled = true;
    try {
      if (listBtn.dataset.status) {
        await library.listRemove(item.id);
        statusCache.set(item.id, Promise.resolve(null));
        paintList(null);
        toast("Removed from My List");
      } else {
        await library.listSet(d, "watching");
        statusCache.set(item.id, Promise.resolve("watching"));
        paintList("watching");
        toast("Added to My List");
      }
    } catch (e) {
      toast(e.message || "Could not update My List");
    } finally {
      listBtn.disabled = false;
    }
  };
  const artImg = art
    ? el("img", { src: art, alt: "", decoding: "async", fetchpriority: "high", draggable: "false" })
    : null;
  // Banner CDN can 403/block: fall back to the poster once instead of
  // a blank art box.
  const poster = api.assetUrl(d.poster);
  if (artImg && poster && poster !== art) {
    artImg.onerror = () => { artImg.onerror = null; failedArt.add(art); artImg.src = poster; };
  }
  overlay.replaceChildren(
    el("div", { class: "cp-art" }, artImg),
    el(
      "div",
      { class: "cp-body" },
      el("div", { class: "cp-title" }, d.title || ""),
      el("div", { class: "cp-meta" }, metaNodes(d)),
      genres.length
        ? el("div", { class: "cp-genres" }, genres.map((g) => el("span", { class: "cp-genre" }, g.name || g)))
        : null,
      d.synopsis ? el("div", { class: "cp-syn" }, d.synopsis) : null,
      el("div", { class: "cp-actions" }, playBtn, listBtn)
    )
  );
}

async function show(card, item, myGen) {
  if (myGen !== gen || !card.isConnected) return;
  // Cards sliding under a stationary pointer mid-scroll are not a hover:
  // suppress briefly after any scroll so scrolling never pops a preview.
  if (Date.now() - lastScrollAt < 700) return;
  if (isFamilyMode() && isAdultTitle(item)) return;
  // R+ with no genres in hand: the detail record decides first, exactly
  // like the card's own family check — no preview of a hidden title.
  let detail = null;
  if (needsFamilyCheck(item)) {
    detail = await detailFor(item.id);
    if (myGen !== gen || !card.isConnected) return;
    if (isFamilyMode() && detail && isAdultTitle(detail)) return;
  }
  if (!detail && detailValue.has(item.id)) detail = detailValue.get(item.id);
  if (!overlay) buildOverlay();
  current = { item, card, gen: myGen, cardRect: null, overlayRect: null };
  paint(item, detail);
  // Measure, then place: fixed overlay, clamped, no layout shift.
  overlay.classList.remove("on");
  overlay.style.left = "0px";
  overlay.style.top = "0px";
  const rect = card.getBoundingClientRect();
  const w = overlay.offsetWidth;
  const h = overlay.offsetHeight;
  const pos = previewPosition(rect, w, h, window.innerWidth, window.innerHeight);
  overlay.style.left = pos.left + "px";
  overlay.style.top = pos.top + "px";
  current.cardRect = rect;
  current.overlayRect = overlay.getBoundingClientRect();
  // Force the from-state, then open in the same frame (no rAF wait):
  // the transition still eases in, one frame sooner.
  void overlay.offsetWidth;
  if (current?.gen === myGen) overlay.classList.add("on");
  if (!detail) {
    detailFor(item.id).then((d) => {
      if (!d || current?.gen !== myGen) return;
      if (isFamilyMode() && isAdultTitle(d)) {
        hide();
        return;
      }
      // Repaint with genres/synopsis/banner, keeping the same anchor;
      // height may grow, so re-clamp against the card.
      paint(item, d);
      const r = card.getBoundingClientRect();
      const p = previewPosition(r, overlay.offsetWidth, overlay.offsetHeight, window.innerWidth, window.innerHeight);
      overlay.style.left = p.left + "px";
      overlay.style.top = p.top + "px";
      current.cardRect = r;
      current.overlayRect = overlay.getBoundingClientRect();
    });
  }
}

/** Wire hover preview onto one poster card. */
export function attachHoverPreview(card, item) {
  if (!item?.id) return;
  card.addEventListener("pointerenter", (e) => {
    // pointerType is the gate, not (hover: none): a mouse/pen enter is
    // proof of a hovering pointer, and some webviews report hover:none
    // even with a mouse attached.
    if (e.pointerType === "touch") return;
    clearTimeout(hoverTimer);
    clearTimeout(prefetchTimer);
    const myGen = ++gen;
    // Prefetch inside the hover wait: detail + banner decode + list
    // status are ready before the preview opens, so it paints whole.
    prefetchTimer = setTimeout(() => {
      if (myGen !== gen) return;
      preloadArt(api.assetUrl(item.banner || item.poster));
      detailFor(item.id);
      // The detail page awaits episodes alongside the detail record;
      // warming both here makes the click paint from cache (api.js
      // dedup + SWR), not just the preview.
      api.getEpisodes(item.id).catch(() => {});
      statusFor(item.id);
    }, PREFETCH_MS);
    hoverTimer = setTimeout(() => show(card, item, myGen), HOVER_MS);
  });
  card.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "touch") return;
    clearTimeout(hoverTimer);
    clearTimeout(prefetchTimer);
    // Onto the preview itself keeps it (Play / My List); anywhere
    // else removes it instantly. Coordinate check for the same
    // stale-relatedTarget reason as the overlay leave above.
    const r = current?.overlayRect;
    const ontoPreview = r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (current?.card === card && !ontoPreview) hide();
  });
  // Pressing on the card is a click in progress, not a hover.
  card.addEventListener("pointerdown", () => hide());
}

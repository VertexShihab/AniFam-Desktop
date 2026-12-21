// Card hover preview (feature 5): resting the pointer on a poster card
// for ~600ms opens a floating preview — backdrop art, title, score /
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
//  - Detail data is lazy: fetched once per title per session, only
//    after the preview actually opens, cached in a Map. The card's own
//    fields paint first, so the preview is instant even offline.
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

const HOVER_MS = 600;
const LEAVE_GRACE_MS = 140; // card -> overlay pointer travel
const detailCache = new Map(); // id -> Promise<detail|null>

function detailFor(id) {
  if (!detailCache.has(id)) {
    detailCache.set(
      id,
      api
        .getAnime(id)
        .then((d) => d?.anime || d || null)
        .catch(() => null)
    );
  }
  return detailCache.get(id);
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
      opacity:0;transform:scale(.96);transform-origin:50% 30%;pointer-events:none;
      transition:opacity 160ms var(--ease),transform 160ms var(--ease)}
    .card-preview.on{opacity:1;transform:scale(1);pointer-events:auto}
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
let leaveTimer = null;
let lastScrollAt = 0;

function buildOverlay() {
  ensureStyles();
  overlay = el("div", { class: "card-preview", "aria-hidden": "true" });
  overlay.addEventListener("pointerenter", () => clearTimeout(leaveTimer));
  overlay.addEventListener("pointerleave", () => scheduleHide());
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
  clearTimeout(leaveTimer);
  hoverTimer = leaveTimer = null;
  gen++;
  current = null;
  overlay?.classList.remove("on");
}

function scheduleHide() {
  clearTimeout(leaveTimer);
  leaveTimer = setTimeout(hide, LEAVE_GRACE_MS);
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
  const art = api.assetUrl(d.banner || d.poster);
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
  library.listStatus(item.id).then((st) => {
    if (current?.item.id === item.id && listBtn.isConnected) paintList(st);
  }).catch(() => {});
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
        paintList(null);
        toast("Removed from My List");
      } else {
        await library.listSet(d, "watching");
        paintList("watching");
        toast("Added to My List");
      }
    } catch (e) {
      toast(e.message || "Could not update My List");
    } finally {
      listBtn.disabled = false;
    }
  };
  overlay.replaceChildren(
    el("div", { class: "cp-art" }, art ? el("img", { src: art, alt: "", decoding: "async", draggable: "false" }) : null),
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
  if (!overlay) buildOverlay();
  current = { item, card, gen: myGen };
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
  // Next frame so the scale/opacity transition has a from-state
  // (skipped entirely under reduced motion via CSS).
  requestAnimationFrame(() => {
    if (current?.gen === myGen) overlay.classList.add("on");
  });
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
    clearTimeout(leaveTimer);
    clearTimeout(hoverTimer);
    const myGen = ++gen;
    hoverTimer = setTimeout(() => show(card, item, myGen), HOVER_MS);
  });
  card.addEventListener("pointerleave", (e) => {
    if (e.pointerType === "touch") return;
    clearTimeout(hoverTimer);
    if (current?.card === card) scheduleHide();
  });
  // Pressing on the card is a click in progress, not a hover.
  card.addEventListener("pointerdown", () => hide());
}

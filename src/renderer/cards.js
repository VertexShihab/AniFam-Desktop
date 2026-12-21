import * as api from "./api.js";
import * as store from "./store.js";
import { familyFilter, familyVerdict, isFamilyMode, needsFamilyCheck } from "./family.js";
import { el, img } from "./dom.js";
import { attachHoverPreview } from "./hover-preview.js";

/** The poster card used by every shelf and grid in the app. */
export function card(item, { familyCheck = true } = {}) {
  const prog = store.animeProgress(item.id);
  const pct = prog && prog.duration ? Math.min(100, (prog.time / prog.duration) * 100) : 0;
  const metaLine = [item.type, item.sub ? `${item.sub} sub` : null, item.dub ? `${item.dub} dub` : null]
    .filter(Boolean)
    .join(" · ");
  const open = () => (location.hash = `#/anime/${item.id}`);

  const node = el(
    "div",
    {
      class: "card",
      role: "link",
      tabindex: "0",
      "aria-label": [item.title, metaLine].filter(Boolean).join(", "),
      onclick: open,
      // Every other control in the app is reachable from the keyboard; the
      // posters are the main way around, so they have to be too.
      onkeydown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      },
    },
    el("div", { class: "art" }, img(api.assetUrl(item.poster), "", "")),
    el("div", { class: "t" }, item.title),
    el("div", { class: "s" }, metaLine),
    pct > 2 ? el("div", { class: "progress" }, el("i", { style: `width:${pct}%` })) : null
  );
  /* Family mode: an R+ title with no genre data in hand might be
     hentai/erotica (those hide under R+) or plain action (which must
     stay). Check its detail genres and pull the card only if it is
     really adult. Own-library cards pass familyCheck:false. */
  attachHoverPreview(node, item);
  if (familyCheck && needsFamilyCheck(item)) {
    familyVerdict(item, api.getAnime).then((adult) => {
      if (adult && isFamilyMode()) node.remove();
    });
  }
  return node;
}

export function row(items, limit = 22) {
  return el("div", { class: "row-items" }, familyFilter(items).slice(0, limit).map((it) => card(it)));
}

/** Same shelf, with the chart position drawn behind each poster. */
export function rankedRow(items, limit = 10) {
  return el(
    "div",
    { class: "rank-row" },
    familyFilter(items).slice(0, limit).map((item, i) => {
      const rank = String(i + 1);
      return el(
        "div",
        { class: "rank-item" },
        el("span", { class: "rank-no", "data-two": rank.length > 1 ? "" : null }, rank),
        card(item)
      );
    })
  );
}
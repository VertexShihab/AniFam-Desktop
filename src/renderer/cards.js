import * as api from "./api.js";
import * as store from "./store.js";
import { el } from "./dom.js";

/** The poster card used by every shelf and grid in the app. */
export function card(item) {
  const prog = store.animeProgress(item.id);
  const pct = prog && prog.duration ? Math.min(100, (prog.time / prog.duration) * 100) : 0;
  const metaLine = [item.type, item.sub ? `${item.sub} sub` : null, item.dub ? `${item.dub} dub` : null]
    .filter(Boolean)
    .join(" · ");
  const open = () => (location.hash = `#/anime/${item.id}`);

  return el(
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
    el("div", { class: "art" }, el("img", { src: api.assetUrl(item.poster), loading: "lazy", decoding: "async", alt: "" })),
    el("div", { class: "t" }, item.title),
    el("div", { class: "s" }, metaLine),
    pct > 2 ? el("div", { class: "progress" }, el("i", { style: `width:${pct}%` })) : null
  );
}

export function row(items, limit = 22) {
  return el("div", { class: "row-items" }, items.slice(0, limit).map(card));
}

/** Same shelf, with the chart position drawn behind each poster. */
export function rankedRow(items, limit = 10) {
  return el(
    "div",
    { class: "rank-row" },
    items.slice(0, limit).map((item, i) => {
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
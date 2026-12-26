import * as api from "./api.js";
import * as store from "./store.js";
import { familyFilter, familyVerdict, isFamilyMode, needsFamilyCheck } from "./family.js";
import { el, img } from "./dom.js";
import { attachHoverPreview } from "./hover-preview.js";

/** The poster card used by every shelf and grid in the app. */
export function card(item, { familyCheck = true, onFamilyBlocked = null, eager = false } = {}) {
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
    el("div", { class: "art" }, img(api.assetUrl(item.poster), "", "", eager ? { loading: "eager", fetchpriority: "high" } : {})),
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
      if (!adult || !isFamilyMode()) return;
      /* Round 100 (user screenshot 2026-12-22): removing only the
         card left its .rank-item wrapper + numeral behind, so
         Trending showed orphan numbers paired up (34, 56) with
         empty slots where hidden titles had been. A ranked shelf
         passes onFamilyBlocked to drop the whole slot, renumber
         and backfill; anywhere else, drop a rank wrapper if one
         somehow wraps this card, else just the card. */
      if (onFamilyBlocked) onFamilyBlocked(node);
      else (node.closest(".rank-item") || node).remove();
    });
  }
  return node;
}

export function row(items, limit = 22) {
  // First shelf-full paints eager; the rest stay lazy (speed round).
  return el("div", { class: "row-items" }, familyFilter(items).slice(0, limit).map((it, i) => card(it, { eager: i < 6 })));
}

/** Same shelf, with the chart position drawn behind each poster.
    Family mode can hide a title after the shelf paints (the async
    R+ detail check in card()); the slot must go with it, the rest
    renumber 1..N, and the next title in line backfills so the
    chart still shows `limit` posters when the list has them. */
export function rankedRow(items, limit = 10) {
  const queue = familyFilter(items).slice(limit);
  const rowEl = el("div", { class: "rank-row" });
  const renumber = () => {
    [...rowEl.querySelectorAll(".rank-item")].forEach((slot, i) => {
      const no = slot.querySelector(".rank-no");
      if (!no) return;
      const rank = String(i + 1);
      no.textContent = rank;
      if (rank.length > 1) no.setAttribute("data-two", "");
      else no.removeAttribute("data-two");
    });
  };
  const makeSlot = (item, eager = false) => {
    const slot = el(
      "div",
      { class: "rank-item" },
      el("span", { class: "rank-no" }, ""),
      card(item, {
        eager,
        onFamilyBlocked: () => {
          slot.remove();
          while (rowEl.querySelectorAll(".rank-item").length < limit && queue.length) {
            rowEl.append(makeSlot(queue.shift()));
          }
          renumber();
        },
      })
    );
    return slot;
  };
  familyFilter(items).slice(0, limit).forEach((item, i) => rowEl.append(makeSlot(item, i < 6)));
  renumber();
  return rowEl;
}
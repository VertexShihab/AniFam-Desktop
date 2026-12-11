import * as api from "./api.js";
import * as auth from "./auth.js";
import * as library from "./library.js";
import { clear, el, fmtTime, img, isNavCurrent, navToken, openAt, skeletonContinue, toast } from "./dom.js";
import { icon } from "./icons.js";
import { closeModal, openModal, openSignIn } from "./modal.js";

/** "7 min left" / "1h 12m left", the way the app phrases it. */
function timeLeft(entry) {
  const total = entry.duration || 0;
  if (!total) return "";
  const mins = Math.ceil(Math.max(0, total - (entry.time || 0)) / 60);
  if (!mins) return "";
  return mins < 60 ? `${mins} min left` : `${Math.floor(mins / 60)}h ${mins % 60}m left`;
}

function removeMenu(onRemove) {
  const menu = el("div", { class: "an-menu" });
  const item = el(
    "button",
    { class: "an-menu-item danger" },
    el("span", { class: "mi-dot", html: icon("trash", 16) }),
    el("span", { class: "mi-body" }, el("b", {}, "Remove from Continue Watching"))
  );
  item.onclick = onRemove;
  menu.append(item);
  return menu;
}

function row(entry, { play, remove }) {
  const pct = entry.duration ? Math.min(100, Math.round((entry.time / entry.duration) * 100)) : 0;
  const left = timeLeft(entry);

  const more = el("button", {
    class: "cw-more",
    type: "button",
    title: "More options",
    html: icon("more", 18),
  });
  more.onclick = (e) => {
    e.stopPropagation();
    openAt(removeMenu(() => remove(entry)), more, { width: 304 });
  };

  const card = el(
    "div",
    { class: "cw-row", role: "button", tabindex: "0" },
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
      el("div", { class: "cw-meta" }, left || fmtTime(entry.time || 0) + " watched"),
      el("div", { class: "cw-bar" }, el("i", { style: `width:${pct}%` }))
    ),
    more
  );
  card.onclick = () => play(entry);
  card.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      play(entry);
    }
  };
  return card;
}

export async function continueView(view, { play }) {
  const gen = navToken();
  if (!view.firstElementChild?.classList.contains("page-shell")) {
    clear(view);
    view.append(skeletonContinue());
  }

  let rows;
  try {
    rows = await library.continueWatching(0);
  } catch (e) {
    if (!isNavCurrent(gen)) return;
    clear(view);
    view.append(el("div", { class: "empty" }, "Could not load Continue Watching. " + (e.message || "")));
    return;
  }
  if (!isNavCurrent(gen)) return;

  const gone = new Set();

  function paint() {
    const shown = rows.filter((r) => !gone.has(r.animeId));
    clear(view);

    const wrap = el("div", { class: "cw-wrap" });
    wrap.append(
      el(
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
          el("h2", {}, "Continue Watching"),
          // With nothing to show, the empty block below already carries the
          // message; a second version of it here just reads as noise.
          shown.length ? el("div", { class: "cw-count" }, `${shown.length} show${shown.length === 1 ? "" : "s"}`) : null
        ),
        el("span", { class: "grow" }),
        shown.length
          ? el("button", { class: "btn small", type: "button", onclick: confirmClear }, "Clear all")
          : null
      )
    );
    view.append(wrap);

    if (!shown.length) {
      wrap.append(
        el(
          "div",
          { class: "cw-empty" },
          el("div", { class: "cw-empty-ico", html: icon("clock", 24) }),
          el("b", {}, "Nothing to continue"),
          el(
            "span",
            {},
            auth.isSignedIn()
              ? "Episodes you start watching will show up here."
              : "Sign in to pick up where you left off on any device."
          ),
          auth.isSignedIn()
            ? el("button", { class: "btn", type: "button", onclick: () => (location.hash = "#/") }, "Browse anime")
            : el("button", { class: "btn primary", type: "button", onclick: () => openSignIn() }, "Sign in")
        )
      );
      return;
    }

    const list = el("div", { class: "cw-list" });
    for (const entry of shown) {
      list.append(
        row(entry, {
          play: (e) =>
            play({
              animeId: e.animeId,
              animeTitle: e.animeTitle,
              poster: e.poster,
              slug: e.slug,
              epId: e.epId,
              epNumber: e.epNumber,
              epTitle: e.epTitle,
              track: e.track,
            }),
          remove: forget,
        })
      );
    }
    wrap.append(list);
  }

  async function forget(entry) {
    gone.add(entry.animeId);
    paint();
    try {
      await library.forgetShow(entry.animeId);
      // The server list is stale until the delete lands, so keep the row hidden.
      toast("Removed from Continue Watching");
    } catch (e) {
      gone.delete(entry.animeId);
      paint();
      toast(e.message || "Could not remove that show");
    }
  }

  function confirmClear() {
    const go = el("button", { class: "btn primary", type: "button" }, "Clear all");
    go.onclick = async () => {
      closeModal();
      const ids = [...new Set(rows.map((r) => r.animeId))];
      ids.forEach((id) => gone.add(id));
      paint();
      const results = await Promise.allSettled(ids.map((id) => library.forgetShow(id)));
      results.forEach((r, i) => {
        if (r.status === "rejected") gone.delete(ids[i]);
      });
      paint();
      const failed = results.filter((r) => r.status === "rejected").length;
      toast(
        failed
          ? `${failed} show${failed === 1 ? "" : "s"} could not be cleared`
          : "Continue Watching cleared"
      );
    };
    openModal(
      el(
        "div",
        { class: "modal small", role: "dialog", "aria-modal": "true" },
        el("h2", { class: "m-title" }, "Clear Continue Watching?"),
        el("p", { class: "m-sub" }, "Every show disappears from this list on all your devices. Your watch history stays with the episodes themselves."),
        el("div", { class: "m-row right" }, el("button", { class: "btn", type: "button", onclick: () => closeModal() }, "Cancel"), go)
      )
    );
  }

  paint();
}
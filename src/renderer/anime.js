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
];

/* ---------------------------------- view --------------------------------- */

export async function animeView(host, id, hooks) {
  const gen = navToken();
  openPlayer = hooks.openPlayer;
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

  const back = el("button", { class: "an-back", title: "Back", onclick: () => (location.hash = "#/") });
  back.innerHTML = icon("arrowLeft", 18);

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
  const playBtn = el(
    "button",
    { class: "an-cta primary", disabled: !firstEp },
    el("span", { class: "cta-ico", html: icon("play", 18) }),
    "Play"
  );
  playBtn.onclick = () => {
    const resume = resumeEntry(anime.id);
    if (resume) playEpisode(resume, resume.track);
    else playEpisode(firstEp);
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
    back,
    el(
      "div",
      { class: "an-hero-body" },
      el("div", { class: "an-poster-wrap" }, img(api.assetUrl(anime.poster), anime.title, "an-poster")),
      info
    )
  );
}

function resumeEntry(animeId) {
  const prog = store.animeProgress(animeId);
  if (!prog) return null;
  const ep = current.episodes.find((e) => e.id === prog.episodeId) || null;
  return ep;
}

/* --------------------------------- rating -------------------------------- */

function ratingRow(anime) {
  const saved = Number(localStorage.getItem("anifam.rating." + anime.id) || 0);
  let value = saved;
  const stars = el("div", { class: "an-stars" });

  const paint = (hover = 0) => {
    const shown = hover || value;
    [...stars.children].forEach((s, i) => {
      s.classList.toggle("on", i < shown);
      s.innerHTML = icon(i < shown ? "starSolid" : "star", 22);
    });
  };

  for (let i = 1; i <= 10; i++) {
    const b = el("button", {
      class: "an-star",
      title: `${i} / 10`,
      onmouseenter: () => paint(i),
      onmouseleave: () => paint(0),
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
  paint();

  return el("div", { class: "an-rate" }, el("span", { class: "an-rate-label" }, "Rate this anime"), stars);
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

function episodesSection(anime) {
  const episodes = current.episodes;
  const wrap = el("section", { class: "an-section" });
  let query = "";

  const search = el("input", {
    class: "an-search",
    type: "search",
    placeholder: "Search episode",
    oninput: (e) => {
      query = e.target.value.trim().toLowerCase();
      paint();
    },
  });

  const body = el("div", { class: "an-eps" });

  wrap.append(
    el(
      "div",
      { class: "an-sec-head" },
      el("div", { class: "an-sec-title" }, el("h2", {}, "Episodes"), el("span", { class: "an-count" }, `${episodes.length} episodes`)),
      el("span", { class: "grow" }),
      el("div", { class: "an-search-wrap" }, el("span", { class: "an-search-ico", html: icon("search", 16) }), search)
    ),
    body
  );

  function paint() {
    clear(body);
    const list = query
      ? episodes.filter(
          (e) => String(e.number).includes(query) || (e.title || "").toLowerCase().includes(query)
        )
      : episodes;

    if (!list.length) {
      body.append(empty(episodes.length ? "No episode matches that search." : "No episodes are listed yet."));
      return;
    }
    for (const e of list) body.append(episodeNode(e, anime));
  }

  paint();
  return wrap;
}

/* Two-column compact rows (new style): small square thumb, bold
   "Episode N" only — the API carries no episode names, so no subtitle
   line is invented — real SUB/DUB/FILLER/watched chips underneath,
   download button + play circle on the right. The whole row plays. */
function episodeNode(e, anime) {
  const p = store.getProgress(e.id);
  const pct = p && p.duration ? Math.min(100, (p.time / p.duration) * 100) : 0;
  const thumb = api.assetUrl(e.thumbnail || anime.banner || anime.poster);
  const hasBadges = e.has_sub || e.has_dub || e.is_filler || pct > 2;

  const node = el("div", {
    class: "eprow" + (pct > 2 ? " seen" : ""),
    role: "button",
    tabindex: "0",
    title: `Play episode ${e.number}`,
    onclick: () => playEpisode(e),
    onkeydown: (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        playEpisode(e);
      }
    },
  });
  node.append(
    el("div", { class: "eprow-thumb" }, el("img", { src: thumb, loading: "lazy", alt: "" })),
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
            pct > 2 ? el("span", { class: "eb watched" }, `${Math.round(pct)}%`) : null
          )
        : null
    ),
    el(
      "button",
      {
        class: "eprow-dl",
        title: "Download this episode",
        html: icon("download", 16),
        onclick: (ev) => {
          ev.stopPropagation();
          openDownloadOptions(e, anime);
        },
      }
    ),
    el("span", { class: "eprow-play", html: icon("play", 18) })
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
    wrap.append(el("div", { class: "grid an-grid" }, rec.map(card)));
  }
  if (related.length) {
    wrap.append(el("h3", { class: "an-sub" }, "Related"));
    wrap.append(el("div", { class: "grid an-grid" }, related.map(card)));
  }
  if (!rec.length && !related.length) wrap.append(empty("Nothing similar was found for this title."));
  return wrap;
}
export function clearAnimeAccent() {
  // Leaving an anime page returns to the default tint, not to untinted.
  applyDefaultTint();
}

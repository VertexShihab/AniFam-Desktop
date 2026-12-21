/* YouTube-style watch page (Concept A, user pick 2026-12-20).
 *
 * The player itself stays the one in player.js — app.js moves
 * #player-root into this page's slot, so playback, storyboard seek
 * preview, subtitles, cast, mini/PiP and fullscreen (player only)
 * are the existing machinery, not a second player. This module owns
 * only the page around it: title/meta/actions under the video, the
 * episode card panel below that, and Recommended on the right.
 *
 * Data is the real detail record (genres, recommended, related) and
 * the real episode list, fetched by app.js; while they load the page
 * paints from the play context alone (title, poster, episode) so
 * playback never waits on this page. Nothing here invents a field:
 * no duration badges, no quality claim, no episode names the API
 * does not carry. */

import * as api from "./api.js";
import * as auth from "./auth.js";
import * as library from "./library.js";
import { familyFilter, familyVerdict, isFamilyMode, needsFamilyCheck } from "./family.js";
import { clear, el, empty, img, toast } from "./dom.js";
import { icon } from "./icons.js";
import { openSignIn } from "./modal.js";

const genreNames = (anime) =>
  (anime?.genres || [])
    .map((g) => (typeof g === "string" ? g : g?.name))
    .filter(Boolean);

export class WatchPage {
  /* hooks: playEpisode(ep, anime), playRecommended(item),
     openDetails(animeId), restoreMini() */
  constructor(hooks) {
    this.hooks = hooks;
    this.ctx = null;
    this.anime = null;
    this.episodes = null; // null = still loading
    this.recFilter = "all"; // all | related | more
    this._episodesKey = null;
    this._recKey = null;
    this._listToken = 0;

    this.slot = el("div", { class: "wp-slot" });
    this.miniPlaceholder = el(
      "div",
      { class: "wp-mini-placeholder", hidden: true },
      el("div", { class: "wp-mini-poster" }),
      el(
        "div",
        { class: "wp-mini-copy" },
        el("strong", {}, "Playing in the mini player"),
        el("span", {}, "The episode keeps playing in the corner card."),
        el(
          "button",
          { class: "wp-pill on", type: "button", onclick: () => this.hooks.restoreMini?.() },
          "Back to player"
        )
      )
    );
    this.slot.append(this.miniPlaceholder);

    this.titleEl = el("h1", { class: "wp-title" });
    this.metaEl = el("div", { class: "wp-meta" });
    this.myListBtn = el("button", { class: "wp-pill", type: "button" });
    this.myListBtn.onclick = () => this._toggleMyList();
    this.downloadBtn = el(
      "button",
      { class: "wp-pill", type: "button", onclick: () => this._download() },
      el("span", { class: "wp-pill-ico", html: icon("download", 15) }),
      "Download"
    );
    this.detailsBtn = el(
      "button",
      {
        class: "wp-pill",
        type: "button",
        onclick: () => this.anime?.id != null && this.hooks.openDetails?.(this.anime.id),
      },
      el("span", { class: "wp-pill-ico", html: icon("film", 15) }),
      "Details"
    );
    this.actionsEl = el("div", { class: "wp-actions" }, this.myListBtn, this.downloadBtn, this.detailsBtn);

    this.episodesHost = el("div", { class: "wp-episodes-host" });
    this.recHost = el("div", { class: "wp-rec-host" });

    this.node = el(
      "div",
      { class: "wp" },
      el(
        "div",
        { class: "wp-main" },
        this.slot,
        this.titleEl,
        this.metaEl,
        this.actionsEl,
        this.episodesHost
      ),
      el("aside", { class: "wp-side", "aria-label": "Recommended" }, this.recHost)
    );
  }

  /* ctx: the play context. anime: detail record or a partial
     {id,title,poster,slug,rating,genres}. episodes: array, or null
     while loading. episodesError: string when the list failed. */
  setData({ ctx, anime, episodes, episodesError = null, animeError = null }) {
    const animeChanged = String(anime?.id) !== String(this.anime?.id);
    this.ctx = ctx;
    this.anime = anime;
    this.episodes = episodes;
    this._paintHead();
    if (animeChanged) {
      this.recFilter = "all";
      this._recKey = null;
      this._paintMyList();
    }
    this._paintEpisodes(episodesError);
    this._animeError = animeError;
    this._paintRecommended(animeError);
  }

  /* mode: "mini" (in-page card) or "pip" (feature 8 always-on-top
     window) — same placeholder surface, copy names where playback is.
     The button restores either (player.exitMini asks PiP to return). */
  setMini(on, mode = "mini") {
    this.miniPlaceholder.hidden = !on;
    if (on) {
      const strong = this.miniPlaceholder.querySelector("strong");
      const span = this.miniPlaceholder.querySelector("span");
      if (mode === "pip") {
        if (strong) strong.textContent = "Playing in picture-in-picture";
        if (span) span.textContent = "The episode keeps playing in the always-on-top window.";
      } else {
        if (strong) strong.textContent = "Playing in the mini player";
        if (span) span.textContent = "The episode keeps playing in the corner card.";
      }
      const poster = api.assetUrl(this.anime?.banner || this.anime?.poster || this.ctx?.poster);
      this.miniPlaceholder.querySelector(".wp-mini-poster").style.backgroundImage =
        poster ? `url("${poster.replace(/"/g, "%22")}")` : "";
    }
  }

  _paintHead() {
    const { ctx, anime } = this;
    const no = ctx?.epNumber ?? "";
    const named = ctx?.epTitle && ctx.epTitle !== `Episode ${no}` && ctx.epTitle !== String(no);
    this.titleEl.textContent =
      `${anime?.title || ctx?.animeTitle || ""} — Episode ${no}` + (named ? ` · ${ctx.epTitle}` : "");
    const tracks = (ctx?.tracks?.length ? ctx.tracks : [ctx?.track || "sub"])
      .map((t) => (t === "dub" ? "DUB" : "SUB"))
      .join(" / ");
    const meta = [
      ...genreNames(anime).slice(0, 3),
      anime?.type,
      anime?.score ? `★ ${anime.score}` : null,
      ctx?.offline ? "Downloaded" : tracks,
    ].filter(Boolean);
    this.metaEl.textContent = meta.join(" · ");
    this.downloadBtn.hidden = !!ctx?.offline;
  }

  async _paintMyList() {
    const token = ++this._listToken;
    const id = this.anime?.id;
    this.myListBtn.replaceChildren(
      el("span", { class: "wp-pill-ico", html: icon("bookmark", 15) }),
      document.createTextNode("My List")
    );
    this.myListBtn.classList.remove("on");
    if (id == null) return;
    const status = await library.listStatus(id).catch(() => null);
    if (token !== this._listToken || String(this.anime?.id) !== String(id)) return;
    this._listStatus = status;
    this.myListBtn.classList.toggle("on", !!status);
    this.myListBtn.replaceChildren(
      el("span", { class: "wp-pill-ico", html: icon(status ? "bookmarkFill" : "bookmark", 15) }),
      document.createTextNode(status ? `My List · ${library.statusLabel(status)}` : "My List")
    );
  }

  async _toggleMyList() {
    if (!this.anime?.id) return;
    if (!auth.isSignedIn()) {
      openSignIn("Sign in to save anime to your list and sync it across devices.");
      return;
    }
    try {
      if (this._listStatus) {
        await library.listRemove(this.anime.id);
        toast("Removed from My List");
      } else {
        await library.listSet(this.anime, "watching");
        toast("Saved · Watching");
      }
      this._paintMyList();
    } catch (e) {
      toast(e?.message || "Could not update your list");
    }
  }

  async _download() {
    if (!this.anime?.id) return;
    if (!this.episodes?.length) {
      toast("Episodes are still loading.");
      return;
    }
    const { openDownloadPicker } = await import("./downloads.js");
    openDownloadPicker(this.episodes, this.anime);
  }

  async _paintEpisodes(error) {
    const key = this.episodes
      ? `${this.anime?.id}:${this.episodes.length}:${this.episodes[0]?.id}:${this.episodes.at(-1)?.id}`
      : `loading:${this.anime?.id}:${error || ""}`;
    if (key === this._episodesKey) {
      // Same list: only the Now Playing card moves.
      this.episodesHost.firstElementChild?._setCurrentEpisode?.(this.ctx?.epId, this.ctx?.epNumber);
      return;
    }
    this._episodesKey = key;
    clear(this.episodesHost);
    if (!this.episodes) {
      this.episodesHost.append(
        el(
          "section",
          { class: "wp-panel wp-ep-panel" },
          el("div", { class: "wp-panel-head" }, el("h2", {}, "Episodes")),
          el("div", { class: "wp-loading" }, error || "Loading episodes…")
        )
      );
      return;
    }
    if (!this.episodes.length) {
      this.episodesHost.append(
        el(
          "section",
          { class: "wp-panel wp-ep-panel" },
          el("div", { class: "wp-panel-head" }, el("h2", {}, "Episodes")),
          empty(error || "No episodes are listed yet.")
        )
      );
      return;
    }
    // The detail page's own episode section — same card rows, search,
    // sort, download-range and kebab menus — in its watch-page shape:
    // range rail instead of the dropdown, current episode marked.
    const animeMod = await import("./anime.js");
    if (key !== this._episodesKey) return; // a newer anime took over
    const section = animeMod.episodesSection(this.anime, {
      episodes: this.episodes,
      currentEpId: this.ctx?.epId,
      rangeRail: true,
      sortDescDefault: true,
      onPlay: (ep) => {
        if (String(ep.id) === String(this.ctx?.epId)) {
          this.slot.scrollIntoView({ block: "start", behavior: "smooth" });
          return;
        }
        this.hooks.playEpisode?.(ep, this.anime);
      },
    });
    section.classList.add("wp-panel", "wp-ep-panel");
    this.episodesHost.append(section);
  }

  _paintRecommended(animeError = null) {
    const rec = familyFilter(this.anime?.recommended || []);
    const related = familyFilter(this.anime?.related || []);
    const key = `${this.anime?.id}:${this.recFilter}:${rec.length}:${related.length}:${animeError || ""}`;
    if (key === this._recKey) return;
    this._recKey = key;
    clear(this.recHost);

    const chips = el("div", { class: "wp-chips", role: "tablist", "aria-label": "Recommended filter" });
    for (const [value, label] of [["all", "All"], ["related", "Related"], ["more", "More like this"]]) {
      const chip = el(
        "button",
        {
          class: "wp-chip" + (this.recFilter === value ? " on" : ""),
          type: "button",
          role: "tab",
          "aria-selected": String(this.recFilter === value),
        },
        label
      );
      chip.onclick = () => {
        if (this.recFilter === value) return;
        this.recFilter = value;
        this._recKey = null;
        this._animeError = animeError;
    this._paintRecommended(animeError);
      };
      chips.append(chip);
    }

    const seen = new Set();
    const pool =
      this.recFilter === "related" ? related : this.recFilter === "more" ? rec : [...related, ...rec];
    const items = pool.filter((it) => {
      if (it?.id == null || seen.has(String(it.id))) return false;
      seen.add(String(it.id));
      return String(it.id) !== String(this.anime?.id);
    });

    const panel = el("section", { class: "wp-panel wp-rec-panel" }, chips);
    if (!this.anime?.recommended && !this.anime?.related) {
      panel.append(el("div", { class: "wp-loading" }, animeError || "Loading recommendations…"));
    } else if (!items.length) {
      panel.append(empty("Nothing similar was found for this title."));
    } else {
      for (const item of items.slice(0, 18)) panel.append(this._recRow(item));
    }
    this.recHost.append(panel);
  }

  _recRow(item) {
    const meta = [
      item.type,
      item.sub ? `${item.sub} sub` : null,
      item.dub ? `${item.dub} dub` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    const genres = genreNames(item).slice(0, 2).join(" · ");
    const row = el(
      "button",
      {
        class: "wp-rec",
        type: "button",
        title: `Play ${item.title}`,
        onclick: () => this.hooks.playRecommended?.(item),
      },
      el(
        "span",
        { class: "wp-rec-thumb" },
        img(api.assetUrl(item.banner || item.poster), "", "")
      ),
      el(
        "span",
        { class: "wp-rec-body" },
        el("span", { class: "wp-rec-title" }, item.title),
        meta ? el("span", { class: "wp-rec-meta" }, meta) : null,
        genres ? el("span", { class: "wp-rec-meta" }, genres) : null
      )
    );
    /* Family mode: an R+ row with no genre data might be hentai/erotica
       or plain action — same check the poster cards run. */
    if (needsFamilyCheck(item)) {
      familyVerdict(item, api.getAnime).then((adult) => {
        if (adult && isFamilyMode()) row.remove();
      });
    }
    return row;
  }
}

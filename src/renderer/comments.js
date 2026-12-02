import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, fmtDate, img, toast } from "./dom.js";
import { icon } from "./icons.js";
import { closeModal, openModal, openSignIn } from "./modal.js";

const MAX = 5000;

/**
 * Comment thread for one anime (optionally one episode). Everything the APK's
 * comment screen does: newest/top sorting, votes, replies, spoilers and GIFs.
 */
export function commentsPanel({ animeId, episodeId = null, initialCount = null, onCount }) {
  const state = {
    sort: "newest",
    page: 1,
    total: initialCount,
    loaded: [],
    hasMore: true,
    replyTo: null,
    gif: null,
  };

  const list = el("div", { class: "cmt-list" });
  const footer = el("div", { class: "cmt-footer" });
  let beginReply = () => {};

  const newest = el("button", { class: "cmt-sort on", onclick: () => setSort("newest") }, "Newest");
  const top = el("button", { class: "cmt-sort", onclick: () => setSort("top") }, "Top");
  const countChip = el("span", { class: "cmt-count" }, state.total != null ? `${state.total} comments` : "");

  const panel = el(
    "div",
    { class: "cmt" },
    composer(),
    el("div", { class: "cmt-topbar" }, newest, top, el("span", { class: "grow" }), countChip),
    list,
    footer
  );

  function setSort(sort) {
    if (state.sort === sort) return;
    state.sort = sort;
    newest.classList.toggle("on", sort === "newest");
    top.classList.toggle("on", sort === "top");
    reload();
  }

  async function load(page) {
    const resp = await api.animeComments(animeId, {
      episodeId: episodeId ?? undefined,
      page,
      sort: state.sort,
    });
    const items = resp?.data || [];
    const meta = resp?.meta || {};
    state.page = page;
    state.hasMore = !!meta.has_more;
    if (typeof meta.total === "number") bump(meta.total);
    return items;
  }

  function bump(total) {
    state.total = total;
    countChip.textContent = `${total} comment${total === 1 ? "" : "s"}`;
    onCount?.(total);
  }

  async function reload() {
    clear(list);
    footer.replaceChildren(el("div", { class: "cmt-loading" }, el("i", { class: "spinner" })));
    try {
      const items = await load(1);
      state.loaded = items;
      paint();
    } catch (e) {
      clear(footer);
      list.append(el("div", { class: "cmt-empty" }, "Could not load comments. " + (e.message || "")));
    }
  }

  function paint() {
    clear(list);
    clear(footer);
    if (!state.loaded.length) {
      list.append(el("div", { class: "cmt-empty" }, "No comments yet — be the first to say something."));
      return;
    }
    for (const c of state.loaded) list.append(commentNode(c, 0));

    if (state.hasMore) {
      const more = el("button", { class: "btn cmt-more" }, "Load more comments");
      more.onclick = async () => {
        more.disabled = true;
        more.textContent = "Loading...";
        try {
          const items = await load(state.page + 1);
          state.loaded.push(...items);
          paint();
        } catch (e) {
          more.disabled = false;
          more.textContent = "Load more comments";
          toast(e.message || "Could not load more comments");
        }
      };
      footer.append(more);
    }
  }

  /* ------------------------------- one comment ------------------------------ */

  function commentNode(c, depth) {
    const me = auth.getUser();
    const mine = me && c.user && me.id === c.user.id;
    const body = el("div", { class: "cmt-body" }, c.body || "");

    const likeCount = el("span", {}, c.likes ? String(c.likes) : "");
    const dislikeCount = el("span", {}, c.dislikes ? String(c.dislikes) : "");
    const likeBtn = el(
      "button",
      { class: "cmt-act" + (c.liked ? " on" : ""), title: "Like" },
      el("span", { html: icon("thumbUp", 15) }),
      likeCount
    );
    const dislikeBtn = el(
      "button",
      { class: "cmt-act", title: "Dislike" },
      el("span", { html: icon("thumbDown", 15) }),
      dislikeCount
    );
    let vote = c.liked ? 1 : 0;

    async function sendVote(v) {
      if (!auth.isSignedIn()) return openSignIn("Sign in to vote on comments.");
      const next = vote === v ? 0 : v;
      const before = { likes: c.likes, dislikes: c.dislikes, liked: c.liked, vote };
      try {
        const r = await api.voteComment(c.id, next);
        c.likes = r?.likes ?? c.likes;
        c.dislikes = r?.dislikes ?? c.dislikes;
        c.liked = next === 1;
        vote = next;
        paintVotes();
      } catch (e) {
        Object.assign(c, before);
        paintVotes();
        toast(e.message || "Could not save your vote");
      }
    }

    function paintVotes() {
      likeBtn.classList.toggle("on", vote === 1);
      dislikeBtn.classList.toggle("on", vote === -1);
      likeCount.textContent = c.likes ? String(c.likes) : "";
      dislikeCount.textContent = c.dislikes ? String(c.dislikes) : "";
    }
    likeBtn.onclick = () => sendVote(1);
    dislikeBtn.onclick = () => sendVote(-1);

    const replyBtn = el(
      "button",
      { class: "cmt-act", title: "Reply", html: `${icon("reply", 15)}<span>Reply</span>` }
    );
    replyBtn.onclick = () => beginReply(c);

    const acts = el("div", { class: "cmt-acts" }, likeBtn, dislikeBtn, replyBtn);
    if (mine) {
      const del = el("button", { class: "cmt-act danger", title: "Delete", html: icon("trash", 15) });
      del.onclick = async () => {
        if (!confirm("Delete this comment?")) return;
        try {
          await api.deleteComment(c.id);
          state.loaded = state.loaded.filter((x) => x.id !== c.id);
          bump(Math.max(0, (state.total || 1) - 1));
          paint();
          toast("Comment deleted");
        } catch (e) {
          toast(e.message || "Could not delete the comment");
        }
      };
      acts.append(del);
    }

    const main = el(
      "div",
      { class: "cmt-main" },
      el(
        "div",
        { class: "cmt-head" },
        el("b", { class: "cmt-name" }, c.user?.name || c.user?.username || "Someone"),
        c.user?.rank ? el("span", { class: "cmt-rank" }, c.user.rank) : null,
        el("span", { class: "cmt-time" }, fmtDate(c.created_at)),
        c.is_pinned ? el("span", { class: "cmt-pin" }, "PINNED") : null
      ),
      body
    );
    if (c.spoiler) {
      body.classList.add("spoiler");
      main.append(
        el(
          "button",
          { class: "cmt-spoiler", onclick: (e) => { body.classList.remove("spoiler"); e.currentTarget.remove(); } },
          "Spoiler — click to reveal"
        )
      );
    }
    if (c.gif) main.append(el("img", { class: "cmt-gif", src: c.gif, loading: "lazy", alt: "GIF" }));
    main.append(acts);

    const node = el(
      "div",
      { class: "cmt-item" + (depth ? " reply" : "") },
      avatarNode(c.user, "cmt-avatar"),
      main
    );

    if (c.replies_count > 0) {
      const repliesBox = el("div", { class: "cmt-replies" });
      const open = el(
        "button",
        { class: "cmt-viewreplies" },
        `View ${c.replies_count} ${c.replies_count === 1 ? "reply" : "replies"}`
      );
      open.onclick = async () => {
        open.disabled = true;
        open.textContent = "Loading...";
        try {
          const resp = await api.animeComments(animeId, {
            episodeId: episodeId ?? undefined,
            page: 1,
            sort: "newest",
            parentId: c.id,
          });
          const items = resp?.data || [];
          clear(repliesBox);
          for (const r of items) repliesBox.append(commentNode(r, depth + 1));
          open.remove();
        } catch (e) {
          open.disabled = false;
          open.textContent = "Try again";
        }
      };
      repliesBox.append(open);
      node.append(repliesBox);
    }

    return node;
  }

  /* -------------------------------- composer ------------------------------- */

  function composer() {
    const ta = el("textarea", {
      class: "cmt-input",
      placeholder: "Add a comment",
      rows: "1",
      maxlength: String(MAX),
      oninput: () => {
        counter.textContent = `${ta.value.length} / ${MAX}`;
        send.disabled = !ta.value.trim() && !state.gif;
        ta.style.height = "auto";
        ta.style.height = Math.min(ta.scrollHeight, 160) + "px";
      },
      onkeydown: (e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit();
      },
    });

    const counter = el("span", { class: "cmt-counter" }, `0 / ${MAX}`);
    const spoiler = el("label", { class: "cmt-check" }, el("input", { type: "checkbox" }), el("span", {}, "Contains spoilers"));
    const gifBtn = el("button", { class: "cmt-tool" }, "GIF");
    const send = el("button", { class: "cmt-send", disabled: true, title: "Post comment" });
    send.innerHTML = icon("send", 18);

    const gifPreview = el("div", { class: "cmt-gifpreview", hidden: true });
    const replyChip = el("div", { class: "cmt-replychip", hidden: true });

    gifBtn.onclick = async () => {
      const picked = await pickGif();
      if (!picked) return;
      state.gif = picked.url;
      clear(gifPreview);
      gifPreview.append(
        el("img", { src: picked.preview || picked.url, alt: "GIF" }),
        el("button", { class: "cmt-gifremove", onclick: () => { state.gif = null; gifPreview.hidden = true; send.disabled = !ta.value.trim(); } }, "Remove")
      );
      gifPreview.hidden = false;
      send.disabled = false;
    };

    function startReply(c) {
      state.replyTo = c;
      replyChip.replaceChildren(
        el("span", {}, `Replying to ${c.user?.name || c.user?.username || "comment"}`),
        el("button", { onclick: () => { state.replyTo = null; replyChip.hidden = true; } }, "Cancel")
      );
      replyChip.hidden = false;
      ta.focus();
    }
    beginReply = startReply;

    async function submit() {
      if (!auth.isSignedIn()) return openSignIn("Sign in to join the conversation.");
      const text = ta.value.trim();
      if (!text && !state.gif) return;
      send.disabled = true;
      try {
        const created = await api.postAnimeComment(animeId, {
          body: text || "[GIF]",
          episodeId: episodeId ?? undefined,
          parentId: state.replyTo?.id,
          spoiler: spoiler.querySelector("input").checked,
          gif: state.gif || undefined,
        });
        ta.value = "";
        counter.textContent = `0 / ${MAX}`;
        ta.style.height = "auto";
        spoiler.querySelector("input").checked = false;
        state.gif = null;
        gifPreview.hidden = true;
        state.replyTo = null;
        replyChip.hidden = true;
        toast("Comment posted");
        if (created?.id) {
          state.loaded.unshift(created);
          bump((state.total || 0) + 1);
          paint();
        } else reload();
      } catch (e) {
        toast(e.message || "Could not post your comment");
      } finally {
        send.disabled = !ta.value.trim() && !state.gif;
      }
    }
    send.onclick = submit;

    if (!auth.isSignedIn()) {
      return el(
        "div",
        { class: "cmt-signin" },
        el("span", {}, "Sign in to comment, react and reply."),
        el("button", { class: "btn primary", onclick: () => openSignIn("Sign in to join the conversation.") }, "Sign in")
      );
    }

    return el(
      "div",
      { class: "cmt-composer" },
      avatarNode(auth.getUser(), "cmt-avatar me"),
      el(
        "div",
        { class: "cmt-compose-main" },
        replyChip,
        ta,
        gifPreview,
        el("div", { class: "cmt-tools" }, spoiler, gifBtn, el("span", { class: "grow" }), counter, send)
      )
    );
  }

  reload();
  return panel;
}

/* --------------------------------- helpers -------------------------------- */

function avatarUrl(user) {
  if (!user?.avatar) return "";
  return api.assetUrl(user.avatar);
}

/** Avatar image, falling back to the initial when the account has none. */
function avatarNode(user, cls = "cmt-avatar") {
  const url = avatarUrl(user);
  if (url) return img(url, user?.name || "", cls);
  return el("span", { class: cls + " fallback" }, (user?.name || user?.username || "?").charAt(0).toUpperCase());
}

/** The GIF sheet: a searchable grid backed by the same catalogue the app uses. */
function pickGif() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const grid = el("div", { class: "gif-grid" });
    const search = el("input", { class: "gif-search", type: "search", placeholder: "Search GIFs", autocomplete: "off" });
    const status = el("div", { class: "gif-status" }, "Loading GIFs...");

    let timer;
    search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(() => load(search.value.trim()), 320);
    });

    async function load(q) {
      status.textContent = "Loading GIFs...";
      status.hidden = false;
      clear(grid);
      try {
        const resp = await api.gifs(q || undefined);
        if (resp && resp.enabled === false) {
          status.textContent = "GIFs are turned off right now.";
          return;
        }
        const items = resp?.items || [];
        if (!items.length) {
          status.textContent = "No GIFs found.";
          return;
        }
        status.hidden = true;
        for (const g of items) {
          const b = el(
            "button",
            { class: "gif-cell", onclick: () => { finish(g); closeModal(); } },
            el("img", { src: g.preview || g.url, loading: "lazy", alt: "" })
          );
          grid.append(b);
        }
      } catch (e) {
        status.textContent = "Could not load GIFs. " + (e.message || "");
      }
    }

    const close = el("button", { class: "m-x", title: "Close", onclick: () => { finish(null); closeModal(); } });
    close.innerHTML = icon("close", 16);

    openModal(
      el(
        "div",
        { class: "modal wide gif-modal", role: "dialog", "aria-modal": "true" },
        close,
        el("h2", { class: "m-title" }, "Pick a GIF"),
        el("div", { class: "gif-searchwrap" }, el("span", { html: icon("search", 16) }), search),
        status,
        grid
      )
    );
    load("");
  });
}
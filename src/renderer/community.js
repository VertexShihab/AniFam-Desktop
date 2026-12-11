import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, empty, fmtDate, img, loader, skeletonCommunity, toast } from "./dom.js";
import { openSignIn } from "./modal.js";
import { icon } from "./icons.js";

const POLL_MS = 8000;
const TAGS = ["general", "anime", "manga", "recommendation", "news"];
const SORTS = [
  { key: "hot", label: "Hot" },
  { key: "new", label: "New" },
  { key: "top", label: "Top" },
];

let pollTimer = null;
let generation = 0;

/** Stops the chat poller; every other view calls this on entry. */
export function stopCommunity() {
  generation++;
  clearInterval(pollTimer);
  pollTimer = null;
}

function avatarOf(user, cls = "c-avatar") {
  const url = user?.avatar ? api.assetUrl(user.avatar) : null;
  if (url) return img(url, user.name, cls);
  return el("div", { class: cls + " fallback" }, (user?.name || "?").charAt(0).toUpperCase());
}

/* ---------------------------------- posts --------------------------------- */

function postCard(post, onOpen) {
  const excerpt = (post.body || "").replace(/\s+/g, " ").slice(0, 190);
  return el(
    "div",
    { class: "post", onclick: () => onOpen(post) },
    el(
      "div",
      { class: "p-head" },
      avatarOf(post.user),
      el(
        "div",
        {},
        el("div", { class: "p-name" }, post.user?.name || "Member"),
        el("div", { class: "p-sub" }, `@${post.user?.username || ""} · ${fmtDate(post.created_at)}`)
      ),
      el("span", { class: "grow" }),
      post.is_pinned ? el("span", { class: "pill accent" }, "Pinned") : null,
      post.tag ? el("span", { class: "pill" }, post.tag.name) : null
    ),
    el("h3", { class: "p-title" }, post.title),
    excerpt ? el("p", { class: "p-body" }, excerpt + (post.body.length > 190 ? "…" : "")) : null,
    el(
      "div",
      { class: "p-stats" },
      el("span", { html: icon("chevronUp", 14) }, ` ${post.votes ?? 0}`),
      el("span", { html: icon("comment", 14) }, ` ${post.comments_count ?? 0}`),
      post.is_locked ? el("span", { html: icon("lock", 14) }, " Locked") : null
    )
  );
}

async function openPost(post) {
  const root = document.getElementById("modal-root");
  const body = el("div", { class: "post-detail" }, loader());
  const modal = el(
    "div",
    { class: "modal wide", role: "dialog" },
    el("h2", { class: "m-title" }, post.title),
    el("div", { class: "p-sub" }, `@${post.user?.username || ""} · ${fmtDate(post.created_at)}`),
    body
  );
  root.replaceChildren(el("div", { class: "modal-backdrop", onclick: (e) => {
    if (e.target.classList.contains("modal-backdrop")) {
      root.hidden = true;
      root.replaceChildren();
    }
  } }, modal));
  root.hidden = false;

  const full = await api.communityPost(post.id).catch(() => post);
  clear(body);
  body.append(el("div", { class: "post-text" }, full.body || ""));

  if (full.anime) {
    body.append(
      el(
        "div",
        { class: "post-anime", onclick: () => { location.hash = `#/anime/${full.anime.id}`; root.hidden = true; root.replaceChildren(); } },
        img(api.assetUrl(full.anime.poster), full.anime.title),
        el("span", {}, full.anime.title)
      )
    );
  }

  const commentList = el("div", { class: "comments" }, loader());
  body.append(el("h3", { class: "c-head" }, "Comments"), commentList);

  const input = el("input", { type: "text", placeholder: "Add a comment…", maxlength: 2000 });
  const send = el("button", { class: "btn primary" }, "Post");
  const composer = el("div", { class: "c-composer" }, input, send);

  async function postComment() {
    if (!auth.isSignedIn()) return openSignIn("Sign in to join the conversation");
    const text = input.value.trim();
    if (!text) return;
    send.disabled = true;
    try {
      await api.addPostComment(full.id, text);
      input.value = "";
      await loadComments();
    } catch (e) {
      toast(e.message || "Could not post your comment");
    } finally {
      send.disabled = false;
    }
  }
  send.onclick = postComment;
  input.onkeydown = (e) => {
    if (e.key === "Enter") postComment();
  };
  body.append(composer);

  async function loadComments() {
    clear(commentList);
    commentList.append(loader());
    let resp;
    try {
      resp = await api.postComments(full.id, 1);
    } catch {
      clear(commentList);
      commentList.append(empty("Could not load comments."));
      return;
    }
    const items = resp?.data || [];
    clear(commentList);
    if (!items.length) {
      commentList.append(empty("No comments yet. Be the first."));
      return;
    }
    for (const c of items) {
      commentList.append(
        el(
          "div",
          { class: "comment" },
          avatarOf(c.user, "c-avatar small"),
          el(
            "div",
            { class: "c-body" },
            el("div", { class: "c-meta" }, el("b", {}, c.user?.name || "Member"), " · ", fmtDate(c.created_at)),
            el("div", { class: "c-text" }, c.body)
          )
        )
      );
    }
  }
  loadComments();
}

async function postsTab(container) {
  const state = { page: 1, sort: "hot", tag: "" };
  const list = el("div", { class: "posts" });
  const more = el("button", { class: "btn wide", hidden: true }, "Load more");

  const filters = el(
    "div",
    { class: "filters" },
    el(
      "select",
      { onchange: (e) => { state.sort = e.target.value; state.page = 1; load(true); } },
      SORTS.map((s) => el("option", { value: s.key }, s.label))
    ),
    el(
      "select",
      { onchange: (e) => { state.tag = e.target.value; state.page = 1; load(true); } },
      el("option", { value: "" }, "All topics"),
      TAGS.map((t) => el("option", { value: t }, t.charAt(0).toUpperCase() + t.slice(1)))
    )
  );

  let loading = false;
  let loadGen = 0;
  async function load(reset) {
    // Round 46: "Load more" stayed live while a page was loading, so
    // a second click skipped a page. Hide/disable it until the load
    // settles; the click handler also guards on `loading`. A filter
    // reset still supersedes an in-flight load (generation token).
    if (loading && !reset) return;
    const gen = ++loadGen;
    loading = true;
    more.hidden = true;
    more.disabled = true;
    if (reset) {
      state.page = 1;
      clear(list);
      // Post-shaped skeletons, same as the route shell (round 46).
      for (let i = 0; i < 4; i++)
        list.append(el("div", { class: "post sk" },
          el("div", { class: "sk-line short" }), el("div", { class: "sk-line wide" }), el("div", { class: "sk-line" })));
    }
    let resp;
    try {
      resp = await api.communityPosts(state.page, state.sort, state.tag || undefined);
    } catch (e) {
      if (gen !== loadGen) return;
      clear(list);
      list.append(empty("Could not load posts: " + (e.message || e)));
      more.hidden = true;
      loading = false;
      return;
    }
    if (gen !== loadGen) return;
    if (reset) clear(list);
    const items = resp?.data || [];
    if (reset && !items.length) list.append(empty("No posts yet."));
    const frag = document.createDocumentFragment();
    for (const p of items) frag.append(postCard(p, openPost));
    list.append(frag);
    loading = false;
    more.disabled = false;
    more.hidden = !resp?.meta?.has_more;
  }

  more.onclick = () => {
    if (loading) return;
    state.page++;
    load(false);
  };

  container.append(filters, list, more);
  await load(true);
}

/* ---------------------------------- chat ---------------------------------- */

function messageNode(m) {
  return el(
    "div",
    { class: "msg" + (m.is_pinned ? " pinned" : "") },
    avatarOf(m.user),
    el(
      "div",
      { class: "m-body" },
      el(
        "div",
        { class: "m-meta" },
        el("b", {}, m.user?.name || "Member"),
        m.user?.rank ? el("span", { class: "msg-rank" }, m.user.rank) : null,
        el("span", { class: "muted" }, fmtDate(m.created_at)),
        m.is_pinned ? el("span", { class: "pill" }, "Pinned") : null
      ),
      m.reply ? el("div", { class: "msg-reply" }, `↩ ${m.reply.name}: ${m.reply.excerpt}`) : null,
      el("div", { class: "m-text" }, m.body),
      m.gif ? img(m.gif, "gif", "msg-gif") : null
    )
  );
}

async function chatTab(container) {
  const gen = ++generation;
  const list = el("div", { class: "chat" }, loader());
  const input = el("input", { type: "text", placeholder: "Message the community…", maxlength: 5000 });
  const send = el("button", { class: "btn primary" }, "Send");
  const status = el("div", { class: "chat-status" });
  let settings = null;
  let lastId = 0;

  container.append(el("div", { class: "chat-shell" }, status, list, el("div", { class: "chat-composer" }, input, send)));

  function append(items, replace) {
    // Round 38: the 8s poll used to end with scrollTop = scrollHeight
    // unconditionally — a forced layout of the whole chat list every
    // poll, and a snap to the bottom even when nothing arrived and
    // the user had scrolled up to read. Only follow the tail when
    // new messages actually landed and the user was already there
    // (first load always lands at the bottom, as before).
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
    if (replace) clear(list);
    let added = 0;
    const frag = document.createDocumentFragment();
    for (const m of items) {
      if (m.id <= lastId && !replace) continue;
      frag.append(messageNode(m));
      lastId = Math.max(lastId, m.id);
      added++;
    }
    if (added) list.append(frag);
    if (replace && !items.length) list.append(empty("No messages yet. Say hello."));
    if (replace || (added && nearBottom)) list.scrollTop = list.scrollHeight;
  }

  async function load(first) {
    let data;
    try {
      data = await api.communityChat();
    } catch (e) {
      if (first) {
        clear(list);
        list.append(empty("Could not load chat: " + (e.message || e)));
      }
      return;
    }
    settings = data.settings || settings;
    status.textContent = settings?.enabled
      ? `Live chat · ${settings.slow_mode ? settings.slow_mode + "s slow mode" : "no slow mode"}`
      : "Chat is currently closed.";
    if (settings && !settings.enabled) {
      input.disabled = true;
      send.disabled = true;
    }
    const items = first && data.pinned ? [data.pinned, ...(data.messages || [])] : data.messages || [];
    append(items, first);
  }

  async function submit() {
    if (!auth.isSignedIn()) return openSignIn("Sign in to chat with the community.");
    const text = input.value.trim();
    if (!text) return;
    send.disabled = true;
    try {
      const msg = await api.sendChat(text, null, null);
      input.value = "";
      if (msg?.id) {
        list.append(messageNode(msg));
        lastId = Math.max(lastId, msg.id);
        list.scrollTop = list.scrollHeight;
      }
    } catch (e) {
      toast(e.message || "Message could not be sent");
    } finally {
      send.disabled = false;
    }
  }
  send.onclick = submit;
  input.onkeydown = (e) => {
    if (e.key === "Enter") submit();
  };

  await load(true);

  clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    // A tab switch bumps `generation`; stop quietly rather than keep polling.
    if (gen !== generation) return clearInterval(pollTimer);
    load(false);
  }, POLL_MS);
}

/* ---------------------------------- view ---------------------------------- */

export async function communityView(view) {
  stopCommunity();
  clear(view);

  let active = "posts";
  const pane = el("div", { class: "pane" });
  const tabBar = el("div", { class: "tabs" });
  const tabs = [
    { key: "posts", label: "Posts" },
    { key: "chat", label: "Live Chat" },
  ];

  function select(key) {
    active = key;
    [...tabBar.children].forEach((b) => b.classList.toggle("on", b.dataset.k === key));
    stopCommunity();
    clear(pane);
    if (key === "posts") postsTab(pane);
    else chatTab(pane);
  }

  for (const t of tabs) {
    tabBar.append(el("button", { class: "tab", "data-k": t.key, onclick: () => select(t.key) }, t.label));
  }

  view.append(tabBar, pane);
  select(active);
}

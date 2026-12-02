import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, fmtDate, img, toast } from "./dom.js";
import { icon } from "./icons.js";
import { closeModal, openModal } from "./modal.js";

const TABS = [
  { key: "live", label: "On air" },
  { key: "all", label: "All rooms" },
  { key: "mine", label: "My rooms" },
];

/**
 * Watch2Gether: browse rooms, start one on the episode you're looking at, or
 * join somebody else's. The player takes over from here through `playRoom`.
 */
export function openWatchTogether({ anime, episodes, playEpisode }) {
  if (!auth.isSignedIn()) {
    toast("Sign in to use Watch together");
  }

  let tab = "live";
  const listBox = el("div", { class: "w2g-list" });
  const tabsBar = el("div", { class: "w2g-tabs" });
  let closed = false;

  const tabButtons = TABS.map((t) => {
    const b = el("button", { class: "w2g-tab" + (t.key === tab ? " on" : "") }, t.label);
    b.onclick = () => {
      tab = t.key;
      tabButtons.forEach((x) => x.classList.toggle("on", x === b));
      loadRooms();
    };
    tabsBar.append(b);
    return b;
  });

  const createBtn = el("button", { class: "btn primary" }, "+ Create a room");
  createBtn.onclick = () => showCreate();

  const close = el("button", { class: "m-x", title: "Close", onclick: () => closeModal() });
  close.innerHTML = icon("close", 16);

  const modal = el(
    "div",
    { class: "modal wide w2g-modal", role: "dialog", "aria-modal": "true" },
    close,
    el(
      "div",
      { class: "w2g-head" },
      el("div", {}, el("h2", { class: "m-title" }, "Watch together"), el("p", { class: "m-sub" }, "Start a room or join one that is already on.")),
      createBtn
    ),
    tabsBar,
    listBox
  );

  openModal(modal);

  async function loadRooms() {
    if (closed) return;
    clear(listBox);
    listBox.append(el("div", { class: "w2g-loading" }, el("i", { class: "spinner" }), " Looking for rooms..."));
    try {
      const resp = tab === "mine" ? await api.w2gMine() : await api.w2gRooms(tab, 1);
      const rooms = Array.isArray(resp) ? resp.data || resp : resp?.data || [];
      if (closed) return;
      paintRooms(rooms);
    } catch (e) {
      clear(listBox);
      listBox.append(el("div", { class: "w2g-empty" }, "Could not load rooms. " + (e.message || "")));
    }
  }

  function paintRooms(rooms) {
    clear(listBox);
    if (!rooms.length) {
      listBox.append(
        el(
          "div",
          { class: "w2g-empty" },
          el("div", { class: "w2g-empty-ico", html: icon("users", 28) }),
          el("b", {}, "No rooms here yet"),
          el("span", {}, "Open an episode and choose Watch together to start one.")
        )
      );
      return;
    }
    for (const r of rooms) listBox.append(roomCard(r));
  }

  function roomCard(r) {
    const live = r.status === "live";
    const host = r.host || {};
    const join = el("button", { class: "btn primary w2g-join", disabled: !live }, live ? "Join" : "Ended");

    join.onclick = async () => {
      if (!auth.isSignedIn()) return needAuth();
      join.disabled = true;
      join.textContent = "Joining...";
      try {
        const room = await api.w2gJoin(r.public_id);
        closeModal();
        playRoom(room || r);
      } catch (e) {
        join.disabled = false;
        join.textContent = "Join";
        toast(e.message || "Could not join that room");
      }
    };

    return el(
      "div",
      { class: "w2g-room" },
      el(
        "div",
        { class: "w2g-thumb" },
        img(api.assetUrl(r.anime?.poster), r.anime?.title || "", ""),
        el("span", { class: "w2g-live " + (live ? "on" : "off") }, live ? "LIVE" : "ENDED")
      ),
      el(
        "div",
        { class: "w2g-body" },
        el("div", { class: "w2g-name" }, r.name || `${r.anime?.title || "Room"}`),
        el(
          "div",
          { class: "w2g-meta" },
          r.anime?.title ? el("span", {}, r.anime.title) : null,
          r.episode?.number ? el("span", {}, `Episode ${r.episode.number}`) : null,
          el("span", { class: "w2g-track" }, (r.track || "sub").toUpperCase())
        ),
        el(
          "div",
          { class: "w2g-host" },
          img(api.assetUrl(host.avatar), host.name || "", "w2g-host-av"),
          el("span", {}, host.name || host.username || "Host"),
          el("span", { class: "w2g-dot" }, "·"),
          el("span", {}, `${r.members || 1} watching`)
        )
      ),
      join
    );
  }

  function needAuth() {
    closeModal();
    toast("Sign in to join Watch together rooms");
  }

  /* -------------------------------- create -------------------------------- */

  function showCreate() {
    if (!auth.isSignedIn()) return needAuth();

    const epSel = el(
      "select",
      { class: "w2g-select" },
      episodes.map((e) => {
        const title = e.title && e.title !== `Episode ${e.number}` ? ` · ${e.title}` : "";
        return new Option(`Episode ${e.number}${title}`, String(e.id));
      })
    );
    const nameInput = el("input", {
      class: "w2g-input",
      type: "text",
      maxlength: "60",
      placeholder: "Room name",
      value: `${anime.title}`.slice(0, 60),
    });

    let track = "sub";
    const subBtn = el("button", { class: "w2g-pill on" }, "Sub");
    const dubBtn = el("button", { class: "w2g-pill" }, "Dub");
    subBtn.onclick = () => { track = "sub"; subBtn.classList.add("on"); dubBtn.classList.remove("on"); };
    dubBtn.onclick = () => { track = "dub"; dubBtn.classList.add("on"); subBtn.classList.remove("on"); };

    let visibility = "public";
    const visRow = el("div", { class: "w2g-pills" });
    const visHint = el("p", { class: "w2g-hint" }, "Listed in Watch2Gether for everyone to join");
    const VIS = [
      { key: "public", label: "Everyone", hint: "Listed in Watch2Gether for everyone to join" },
      { key: "friends", label: "Friends only", hint: "Only people on your friends list can join" },
      { key: "private", label: "Link only", hint: "Hidden from the list — anyone with the code can join" },
    ];
    const visBtns = VIS.map((v) => {
      const b = el("button", { class: "w2g-pill" + (v.key === "public" ? " on" : "") }, v.label);
      b.onclick = () => {
        visibility = v.key;
        visBtns.forEach((x) => x.classList.toggle("on", x === b));
        visHint.textContent = v.hint;
      };
      visRow.append(b);
      return b;
    });

    const err = el("div", { class: "form-error", hidden: true });
    const go = el("button", { class: "btn primary wide w2g-create" }, "Create room");

    go.onclick = async () => {
      err.hidden = true;
      go.disabled = true;
      go.textContent = "Creating...";
      try {
        const room = await api.w2gCreateRoom({
          episode_id: Number(epSel.value),
          name: nameInput.value.trim() || anime.title,
          is_private: visibility !== "public",
          track,
          visibility,
        });
        closeModal();
        playRoom(room);
      } catch (e) {
        err.hidden = false;
        err.textContent = e.message || "Could not create the room";
        go.disabled = false;
        go.textContent = "Create room";
      }
    };

    clear(modal);
    modal.append(
      close,
      el(
        "div",
        { class: "w2g-head" },
        el("button", { class: "w2g-backtext", onclick: () => openWatchTogether({ anime, episodes, playEpisode }) }, "← Back to rooms"),
        el("h2", { class: "m-title" }, "Create a room")
      ),
      err,
      el(
        "div",
        { class: "w2g-form" },
        el("label", { class: "w2g-field" }, el("span", {}, "Episode"), epSel),
        el("label", { class: "w2g-field" }, el("span", {}, "Room name"), nameInput),
        el("div", { class: "w2g-field" }, el("span", {}, "Audio"), el("div", { class: "w2g-pills" }, subBtn, dubBtn)),
        el("div", { class: "w2g-field" }, el("span", {}, "Who can join"), visRow, visHint),
        go
      )
    );
  }

  /* --------------------------------- play --------------------------------- */

  function playRoom(room) {
    const ep = episodes.find((e) => e.id === room.episode?.id);
    const track = room.track === "dub" ? "dub" : "sub";
    const ctxEp = ep || {
      id: room.episode?.id,
      number: room.episode?.number,
      has_sub: true,
      has_dub: true,
    };
    const me = auth.getUser();
    const isHost = !room.host || room.host.id === me?.id;
    playEpisode(ctxEp, track, {
      party: { roomId: room.public_id, name: room.name, isHost, members: room.members || 1 },
      animeOverride: room.anime,
    });
  }

  loadRooms();
  return () => {
    closed = true;
  };
}

/* -------------------------------- live sync ------------------------------- */

/**
 * Keeps an open room in step. The host pushes actions; everybody polls the room
 * state and follows it, so a late joiner lands on the right second.
 */
export class PartySync {
  constructor({ roomId, isHost, onChange }) {
    this.roomId = roomId;
    this.isHost = isHost;
    this.onChange = onChange;
    this.room = null;
    this.timer = null;
    this.applying = false;
    this.paused = false;
  }

  start(video) {
    this.video = video;
    this.poll();
    this.timer = setInterval(() => this.poll(), 4000);
    this._off = [
      ["play", () => this.push("play")],
      ["pause", () => this.push("pause")],
      ["seeked", () => this.push("seek")],
    ].map(([ev, fn]) => {
      video.addEventListener(ev, fn);
      return () => video.removeEventListener(ev, fn);
    });
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this._off?.forEach((off) => off());
    this._off = [];
  }

  async poll() {
    if (this.paused) return;
    try {
      const room = await api.w2gRoom(this.roomId);
      if (!room) return;
      this.room = room;
      this.onChange?.(room);
      const st = room.state || {};
      const v = this.video;
      if (!v) return;
      if (typeof st.position === "number" && Math.abs(v.currentTime - st.position) > 4) {
        this.applying = true;
        v.currentTime = st.position;
        setTimeout(() => (this.applying = false), 500);
      }
      if (st.playing === false && !v.paused) {
        this.applying = true;
        v.pause();
        setTimeout(() => (this.applying = false), 500);
      } else if (st.playing === true && v.paused) {
        this.applying = true;
        v.play().catch(() => {});
        setTimeout(() => (this.applying = false), 500);
      }
    } catch {
      /* a dropped poll is not worth interrupting playback for */
    }
  }

  async push(action) {
    if (!this.isHost || this.applying) return;
    const position = Math.floor(this.video?.currentTime || 0);
    try {
      await api.w2gSync(this.roomId, action, position);
    } catch {
      /* the next poll resyncs anyway */
    }
  }

  async leave() {
    this.stop();
    try {
      await api.w2gLeave(this.roomId);
    } catch {
      /* leaving a room that already ended is fine */
    }
  }
}
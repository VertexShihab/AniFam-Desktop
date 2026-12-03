import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, empty, img, skeletonRows, toast } from "./dom.js";
import { icon } from "./icons.js";
import { closeModal, openModal, openSignIn } from "./modal.js";

const QUALITY = 1080;
const QUALITIES = [1080, 720, 480, 360];
const DEFAULT_SUB_LANG = "en";

// What the user gets when they just press Download: the sub track, best
// quality, English subtitles.
const DEFAULTS = { quality: QUALITY, subLangs: [DEFAULT_SUB_LANG] };

/* In-flight downloads, keyed by download id, so the list can show live progress. */
const active = new Map();
let offs = [];
let repaint = null;

function subscribe() {
  if (!window.desktop?.onDownloadProgress) return;
  teardown();
  offs = [
    window.desktop.onDownloadProgress((p) => {
      // "paused" arrives from dl_pause / dl_resume, restating the last
      // known progress with the new state (round 15, item 7).
      if (p?.state !== "downloading" && p?.state !== "paused") return;
      const prev = active.get(String(p.id)) || {};
      active.set(String(p.id), { ...prev, state: p.state, done: p.done, total: p.total, bytes: p.bytes });
      repaint?.();
    }),
    window.desktop.onDownloadDone((p) => {
      active.delete(String(p.id));
      repaint?.();
    }),
    window.desktop.onDownloadError((p) => {
      active.delete(String(p.id));
      repaint?.();
      toast("Download failed: " + (p?.error || "unknown error"));
    }),
  ];
}

export function teardown() {
  offs.forEach((off) => off?.());
  offs = [];
  repaint = null;
}

/* --------------------------------- helpers -------------------------------- */

function fmtBytes(n) {
  if (!n) return "—";
  const mb = n / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(0)} MB`;
}

function fmtDay(value) {
  const d = new Date(value);
  return isNaN(d) ? "" : d.toLocaleDateString();
}

async function fetchEntries() {
  const res = await window.desktop.downloadList();
  return { port: res.port || 0, root: res.root || "", entries: res.entries || [] };
}

/** Downloads grouped the way the catalogue is browsed: anime, then episodes. */
function groupByAnime(entries) {
  const groups = new Map();
  for (const e of entries) {
    const key = String(e.animeId ?? e.animeTitle ?? "unknown");
    if (!groups.has(key)) {
      groups.set(key, { key, animeId: e.animeId, title: e.animeTitle || "Unknown anime", poster: e.poster, items: [] });
    }
    groups.get(key).items.push(e);
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.items.sort((a, b) => (a.epNumber ?? 0) - (b.epNumber ?? 0));
    g.bytes = g.items.reduce((n, e) => n + (e.bytes || 0), 0);
  }
  return out.sort((a, b) => String(b.items[0].downloadedAt).localeCompare(String(a.items[0].downloadedAt)));
}

export async function startDownload(ep, anime, opts = {}) {
  if (!auth.isSignedIn()) {
    openSignIn("Sign in to download episodes for offline watching.");
    return { ok: false };
  }
  const track = opts.track || (ep.has_sub === false && ep.has_dub ? "dub" : "sub");
  const quality = QUALITIES.includes(opts.quality) ? opts.quality : DEFAULTS.quality;
  const subLangs = Array.isArray(opts.subLangs) ? opts.subLangs : DEFAULTS.subLangs;

  const existing = (await window.desktop.downloadList().catch(() => null))?.entries || [];
  if (existing.some((e) => e.epId === ep.id && e.track === track && e.quality === quality && e.ready)) {
    if (!opts.quiet) toast("That episode is already downloaded");
    return { ok: false, already: true };
  }

  let grant;
  try {
    grant = await api.requestDownload(ep.id, track, quality);
  } catch (e) {
    toast(e.message || "Could not start the download");
    return { ok: false };
  }
  const id = String(grant.download_id);
  active.set(id, {
    state: "downloading",
    done: 0,
    total: 0,
    bytes: 0,
    meta: { animeTitle: anime?.title, poster: anime?.poster, epNumber: ep.number, epTitle: ep.title, track, quality },
  });
  repaint?.();
  // `subLangs` rides along with the grant: the grabber downloads only those
  // tracks, in this order, and treats the first as the one to show by default.
  await window.desktop.downloadStart(
    { ...grant, subLangs },
    {
      animeId: anime?.id,
      animeTitle: anime?.title,
      poster: anime?.poster,
      slug: anime?.slug,
      epId: ep.id,
      epNumber: ep.number,
      epTitle: ep.title,
      track,
      quality,
    }
  );
  if (!opts.quiet) toast("Download started");
  return { ok: true };
}

/* --------------------------------- options --------------------------------- */

/** Which subtitle languages the server actually offers for this episode + track. */
async function availableSubLangs(epId, track) {
  const resp = await api.play(epId, track);
  const seen = new Map();
  for (const source of resp?.sources || []) {
    for (const s of source.subtitles || []) {
      const lang = String(s.lang || "").toLowerCase();
      if (!lang || seen.has(lang)) continue;
      seen.set(lang, { lang, label: s.label || lang.toUpperCase() });
    }
  }
  const all = [...seen.values()];
  // English first: it is both the default pick and the one shown during playback.
  all.sort((a, b) => (a.lang === DEFAULT_SUB_LANG ? -1 : b.lang === DEFAULT_SUB_LANG ? 1 : 0));
  return all;
}

/** Asks for audio track, quality and subtitle languages before anything downloads. */
export function openDownloadOptions(ep, anime) {
  openDownloadForm([ep], anime);
}

/** The same form, with a checklist, so a whole season can be queued in one go. */
export function openDownloadPicker(episodes, anime) {
  openDownloadForm(episodes, anime);
}

/** Audio tracks a single episode can be fetched in. */
function tracksFor(ep) {
  return [...(ep.has_sub !== false ? ["sub"] : []), ...(ep.has_dub ? ["dub"] : [])];
}

// Every download goes through the same grabber to the same host; starting a
// whole season at once just splits the bandwidth and slows all of them down.
const MAX_PARALLEL = 3;

function openDownloadForm(episodes, anime) {
  if (!auth.isSignedIn()) {
    openSignIn("Sign in to download episodes for offline watching.");
    return;
  }
  if (!episodes.length) return;

  const many = episodes.length > 1;
  const usable = [...new Set(episodes.flatMap(tracksFor))];
  let track = usable[0] || "sub";
  let quality = DEFAULTS.quality;
  let subsOn = true;
  let langs = null;
  let askedTrack = null;
  const chosen = new Set(DEFAULTS.subLangs);
  const langCache = new Map();

  /** A row of choices where exactly one stays lit. */
  function segmented(items, initial, onPick) {
    const row = el("div", { class: "opt-pills" });
    const btns = new Map();
    for (const it of items) {
      const b = el("button", { class: `opt-pill${it.value === initial ? " on" : ""}`, type: "button" }, it.label);
      b.onclick = () => {
        if (b.classList.contains("on")) return;
        for (const other of btns.values()) other.classList.remove("on");
        b.classList.add("on");
        onPick(it.value);
      };
      btns.set(it.value, b);
      row.append(b);
    }
    return row;
  }

  /* ------------------------- episode checklist (many) ------------------------ */

  /* Nothing starts ticked: which episodes someone wants is theirs to say, and a
     season that arrives fully selected makes it one slip of the wheel to queue
     the lot. "Select all" is one press away for the times that is the answer.
     A single-episode dialog has no checklist to tick, so its one box is on. */
  const boxes = episodes.map(() => el("input", { type: "checkbox", checked: !many }));
  const picks = episodes.map((ep, i) =>
    el(
      "label",
      { class: "pick" },
      boxes[i],
      el("span", { class: "pick-box", html: icon("check", 12) }),
      el("span", { class: "pick-no" }, ep.number ?? "–"),
      el("span", { class: "pick-name" }, ep.title || `Episode ${ep.number}`),
      el(
        "span",
        { class: "pick-tags", "data-ep": String(ep.id) },
        tracksFor(ep).map((t) => el("span", { class: "pick-tag" }, t.toUpperCase()))
      )
    )
  );

  const countEl = el("span", { class: "pick-count" });
  const pickList = el("div", { class: "pick-list" }, many ? picks : []);
  const error = el("div", { class: "form-error", hidden: true });
  const goBtn = el("button", { class: "btn primary", type: "button" }, "Download");
  const summary = el("div", { class: "dlf-sum" });

  /** What the queued job will actually be, so the choice is visible before the press. */
  function paintSummary() {
    const on = boxes.filter((b) => b.checked).length;
    const bits = [];
    if (many) bits.push(`${on} selected`);
    bits.push(`${quality}p`);
    if (usable.length > 1) bits.push(track.toUpperCase());
    // "SUB" above is the audio track, so name the subtitle languages instead.
    if (!subsOn || !chosen.size) bits.push("no subs");
    else {
      const langs = [...chosen].map((l) => l.toUpperCase());
      bits.push(langs.slice(0, 2).join(" ") + (langs.length > 2 ? " +" : ""));
    }
    summary.textContent = bits.join(" · ");
  }

  function paintCount() {
    const on = boxes.filter((b) => b.checked).length;
    countEl.textContent = `${on} of ${episodes.length} selected`;
    goBtn.textContent = on > 1 ? `Download ${on} episodes` : "Download";
    goBtn.disabled = on === 0;
    paintSummary();
  }
  const setAll = (on) => {
    // Episodes already on disk stay unticked: re-fetching them is never what
    // "select all" is meant to do.
    boxes.forEach((b) => {
      if (on && b.dataset.have) return;
      b.checked = on;
    });
    paintCount();
  };
  boxes.forEach((b) => b.addEventListener("change", paintCount));

  const langBox = el("div", { class: "opt-langs" });
  const subsSwitch = el("button", {
    class: "opt-switch",
    type: "button",
    role: "switch",
    "aria-checked": "true",
    "aria-label": "Download subtitles",
  });
  subsSwitch.append(el("i"));
  subsSwitch.onclick = () => {
    subsOn = !subsOn;
    subsSwitch.setAttribute("aria-checked", String(subsOn));
    paintLangs();
    paintSummary();
  };

  function paintLangs() {
    clear(langBox);
    if (!subsOn) return;
    if (langs === null) {
      langBox.append(el("div", { class: "opt-hint" }, "Checking available subtitle languages…"));
      return;
    }
    if (!langs.length) {
      langBox.append(el("div", { class: "opt-hint" }, "This episode has no subtitle files to download."));
      return;
    }
    for (const l of langs) {
      const box = el("input", { type: "checkbox" });
      box.checked = chosen.has(l.lang);
      box.onchange = () => {
        box.checked ? chosen.add(l.lang) : chosen.delete(l.lang);
        paintSummary();
      };
      langBox.append(el("label", { class: "opt-lang" }, box, el("span", {}, l.label)));
    }
  }

  async function loadLangs(t) {
    askedTrack = t;
    if (langCache.has(t)) {
      langs = langCache.get(t);
      paintLangs();
      return;
    }
    langs = null;
    paintLangs();
    // One episode stands in for the rest: a season carries the same subtitle
    // files on every episode.
    const sample = episodes.find((e) => tracksFor(e).includes(t)) || episodes[0];
    let list;
    try {
      list = await availableSubLangs(sample.id, t);
    } catch {
      // Without a language list the English default is still the right guess;
      // the grabber just skips it if this episode has no English track.
      list = [{ lang: DEFAULT_SUB_LANG, label: "English" }];
    }
    langCache.set(t, list);
    if (askedTrack !== t) return;
    langs = list;
    paintLangs();
  }

  goBtn.onclick = async () => {
    const picked = episodes.filter((_, i) => boxes[i].checked);
    if (!picked.length) return;
    error.hidden = true;
    goBtn.disabled = true;
    goBtn.textContent = "Starting...";

    const queue = picked.slice();
    let started = 0;
    let already = 0;
    let failed = 0;
    const run = async () => {
      while (queue.length) {
        const ep = queue.shift();
        const res = await startDownload(ep, anime, {
          // An episode without the chosen audio track falls back to the one it has.
          track: tracksFor(ep).includes(track) ? track : undefined,
          quality,
          subLangs: subsOn ? [...chosen] : [],
          quiet: true,
        });
        if (res.ok) started++;
        else if (res.already) already++;
        else failed++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, queue.length) }, run));

    if (!started) {
      error.textContent = already ? "Everything you picked is already saved." : "Could not start the download.";
      error.hidden = false;
      paintCount();
      return;
    }
    closeModal();
    flashStarted(started, { already, failed });
  };

  const audioRow =
    usable.length > 1
      ? el(
          "div",
          { class: "opt-field" },
          el("div", { class: "opt-label" }, "Audio"),
          segmented(
            usable.map((t) => ({ value: t, label: t.toUpperCase() })),
            track,
            (t) => {
              track = t;
              paintSummary();
              loadLangs(t);
            }
          )
        )
      : null;

  const qualityRow = el(
    "div",
    { class: "opt-field" },
    el("div", { class: "opt-label" }, "Quality"),
    segmented(
      QUALITIES.map((q) => ({ value: q, label: `${q}p` })),
      quality,
      (q) => {
        quality = q;
        paintSummary();
      }
    ),
    el("div", { class: "fhint" }, "Saves the best rendition up to this height.")
  );

  const subsRow = el(
    "div",
    { class: "opt-field" },
    el(
      "div",
      { class: "opt-label" },
      "Subtitles",
      el("span", { class: "opt-note" }, many ? "with every episode" : "with this episode"),
      el("span", { class: "grow" }),
      subsSwitch
    ),
    langBox
  );

  const dlg = el(
    "div",
      { class: `modal dl-options${many ? " wide" : ""}`, role: "dialog", "aria-modal": "true" },
      el(
        "div",
        { class: "dl-opt-head" },
        el("h2", { class: "m-title" }, many ? "Download episodes" : "Download episode"),
        el(
          "p",
          { class: "m-sub" },
          many
            ? `${anime?.title || "This anime"} · ${episodes.length} episodes`
            : `${anime?.title || "This anime"} · ${epLabelFor(episodes[0].number, episodes[0].title)}`
        )
      ),
      el(
        "div",
        { class: "dl-opt-body" },
        many
          ? el(
              "div",
              { class: "opt-field" },
              el(
                "div",
                { class: "opt-label" },
                "Episodes",
                countEl,
                el("span", { class: "grow" }),
                el("button", { class: "link-btn", type: "button", onclick: () => setAll(true) }, "Select all"),
                el("button", { class: "link-btn", type: "button", onclick: () => setAll(false) }, "Clear")
              ),
              pickList
            )
          : null,
        audioRow,
        qualityRow,
        subsRow,
        error
      ),
      el(
        "div",
        { class: "dl-opt-foot" },
        summary,
        el("span", { class: "grow" }),
        el("button", { class: "btn small", type: "button", onclick: () => closeModal() }, "Cancel"),
        goBtn
      )
  );

  openModal(dlg);

  loadLangs(track);
  paintCount();
  if (many) markAlreadySaved().then(paintCount);
}

/**
 * One short beat after the press: the tick draws itself, holds for a moment,
 * and the page comes back. Long enough to register, short enough not to block.
 */
function flashStarted(count, { already = 0, failed = 0 } = {}) {
  const done = count === 1 ? "Download started" : `${count} downloads queued`;
  const extra = [already ? `${already} already saved` : null, failed ? `${failed} failed` : null]
    .filter(Boolean)
    .join(" · ");

  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    toast(done + (extra ? ` · ${extra}` : ""));
    return;
  }

  const tick = el("div", { class: "df-disc" });
  tick.innerHTML =
    '<svg viewBox="0 0 52 52" aria-hidden="true"><circle class="df-ring" cx="26" cy="26" r="23"/><path class="df-tick" d="M15 27.5 22.5 35 37 19.5"/></svg>';

  const node = el(
    "div",
    { class: "dl-flash", role: "status" },
    tick,
    el("div", { class: "df-text" }, done),
    extra ? el("div", { class: "df-sub" }, extra) : null
  );
  document.body.append(node);
  requestAnimationFrame(() => node.classList.add("in"));
  setTimeout(() => {
    node.classList.remove("in");
    setTimeout(() => node.remove(), 240);
  }, 1500);
}

/** Unticks episodes that are already on disk, and says so on the row. */
async function markAlreadySaved() {
  const entries = (await window.desktop.downloadList().catch(() => null))?.entries || [];
  const have = new Set(entries.filter((e) => e.ready !== false).map((e) => String(e.epId)));
  if (!have.size) return;
  for (const tags of document.querySelectorAll(".dl-options .pick-tags[data-ep]")) {
    if (!have.has(tags.dataset.ep)) continue;
    const box = tags.closest(".pick")?.querySelector("input");
    if (box) {
      box.checked = false;
      box.dataset.have = "1";
    }
    clear(tags);
    tags.append(el("span", { class: "pick-tag have" }, "SAVED"));
  }
}

/* ----------------------------------- view ---------------------------------- */

function offlineSource(entry, port) {
  const base = `http://127.0.0.1:${port}/${entry.id}/`;
  return {
    kind: "hls",
    url: base + (entry.playlist || "index.m3u8"),
    server: "Downloaded",
    media_headers: {},
    // The port is picked at launch, so subtitle URLs are built here, not stored.
    subtitles: (entry.subtitles || []).map((s) => ({ ...s, url: base + s.file })),
    skip: entry.skip || null,
    duration: entry.duration || null,
  };
}

/** "Episode 4" is already the label, so only add a title that says something more. */
function epLabelFor(n, title) {
  const base = n ? `Episode ${n}` : "";
  if (!title || title === base) return base;
  return base ? `${base} · ${title}` : title;
}

/** One in-flight download: progress bar, Pause/Resume (round 15, item 7), Cancel. */
function progressCard(id, p, onPause, onResume, onCancel) {
  const meta = p.meta || {};
  const paused = p.state === "paused";
  const epLabel = meta.epNumber ? epLabelFor(meta.epNumber, meta.epTitle) : "Preparing…";
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 2;
  const metaLine = paused
    ? `Paused · ${p.done}/${p.total || "?"} segments · ${fmtBytes(p.bytes)}`
    : `${p.done}/${p.total || "?"} segments · ${fmtBytes(p.bytes)}`;
  return el(
    "div",
    { class: `dl-card busy${paused ? " paused" : ""}` },
    meta.poster
      ? img(api.assetUrl(meta.poster), meta.animeTitle, "dl-thumb")
      : el("div", { class: "dl-thumb placeholder", html: icon("download", 20) }),
    el(
      "div",
      { class: "dl-body" },
      el("div", { class: "dl-title" }, meta.animeTitle || "Downloading"),
      el("div", { class: "dl-sub" }, epLabel),
      el(
        "div",
        { class: "bar" },
        el("i", { style: `width:${pct}%` })
      ),
      el("div", { class: "dl-meta" }, metaLine)
    ),
    el(
      "div",
      { class: "dl-actions" },
      paused
        ? el("button", { class: "btn small", onclick: onResume, html: `${icon("play", 12)} Resume` })
        : el("button", { class: "btn small", onclick: onPause, html: `${icon("pause", 12)} Pause` }),
      el("button", { class: "btn small danger", onclick: onCancel }, "Cancel")
    )
  );
}

function animeTile(group, onOpen) {
  return el(
    "button",
    { class: "dl-anime", onclick: onOpen },
    group.poster
      ? img(api.assetUrl(group.poster), group.title, "dl-thumb")
      : el("div", { class: "dl-thumb placeholder", html: icon("play", 20) }),
    el(
      "div",
      { class: "dl-body" },
      el("div", { class: "dl-title" }, group.title),
      el(
        "div",
        { class: "dl-meta" },
        `${group.items.length} episode${group.items.length === 1 ? "" : "s"} · ${fmtBytes(group.bytes)}`
      )
    ),
    el("span", { class: "mi-arrow" }, "›")
  );
}

function episodeRow(entry, onPlay, onDelete) {
  const meta = [
    entry.quality ? `${entry.quality}p` : null,
    entry.track ? entry.track.toUpperCase() : null,
    fmtBytes(entry.bytes),
  ]
    .filter(Boolean)
    .join(" · ");

  return el(
    "div",
    { class: "dl-ep" },
    el("div", { class: "dl-ep-no" }, entry.epNumber ?? "–"),
    el(
      "div",
      { class: "dl-body" },
      el("div", { class: "dl-ep-title" }, epLabelFor(entry.epNumber, entry.epTitle) || "Episode"),
      el("div", { class: "dl-meta" }, meta),
      entry.keepUntil ? el("div", { class: "dl-meta" }, `Available until ${fmtDay(entry.keepUntil)}`) : null
    ),
    el(
      "div",
      { class: "dl-actions" },
      el("button", { class: "btn small", onclick: onPlay }, "▶  Play"),
      el("button", { class: "btn small danger", onclick: onDelete }, "Delete")
    )
  );
}

export async function downloadsView(target, { play, animeId }) {
  clear(target);

  if (!auth.isSignedIn()) {
    target.append(el("div", { class: "section head-row" }, el("h2", { style: "margin:0" }, "Downloads")));
    target.append(
      el(
        "div",
        { class: "guest-card" },
        el("div", { class: "gc-avatar", html: icon("download", 24) }),
        el("h2", {}, "Downloads need an account"),
        el("p", {}, "Episodes are granted per account and kept for 30 days, so sign in to save them here."),
        el("button", { class: "btn primary wide", onclick: () => openSignIn("Sign in to download episodes.") }, "Sign in")
      )
    );
    return;
  }

  const headWrap = el("div");
  const body = el("div", { class: "dl-list" });
  target.append(headWrap, body);
  subscribe();

  let booted = false;

  async function render() {
    if (!booted) {
      clear(body);
      body.append(skeletonRows(4));
    }

    let port = 0;
    let root = "";
    let entries = [];
    try {
      ({ port, root, entries } = await fetchEntries());
    } catch (e) {
      clear(body);
      body.append(empty("Could not read your downloads: " + (e.message || e)));
      return;
    }
    booted = true;
    clear(body);

    const groups = groupByAnime(entries);
    const totalBytes = entries.reduce((n, e) => n + (e.bytes || 0), 0);

    /* ------------------------- one anime's episodes ------------------------- */
    if (animeId != null && animeId !== "") {
      const group = groups.find((g) => String(g.animeId) === String(animeId));
      const back = el("button", { class: "btn small" }, "‹  All downloads");
      back.onclick = () => (location.hash = "#/downloads");
      const heading = el(
        "div",
        { class: "section head-row" },
        back,
        group?.poster ? img(api.assetUrl(group.poster), group.title, "dl-head-poster") : null,
        el(
          "div",
          {},
          el("h2", { style: "margin:0" }, group?.title || "Downloaded episodes"),
          el("div", { class: "dl-meta" }, `${(group?.items.length || 0)} episode${group?.items.length === 1 ? "" : "s"} · ${fmtBytes(group?.bytes || 0)}`)
        ),
        el("span", { class: "grow" }),
        el("button", { class: "btn small", onclick: () => window.desktop.downloadReveal(String(animeId)) }, "Open folder")
      );
      clear(headWrap);
      headWrap.append(heading);

      if (!group?.items.length) {
        body.append(empty("No downloaded episodes for this anime."));
        return;
      }
      for (const e of group.items) {
        body.append(
          episodeRow(
            e,
            () => play({ ...e, offline: offlineSource(e, port) }),
            async () => {
              await api.releaseDownload(e.id).catch(() => {});
              await window.desktop.downloadRemove(e.id);
              toast("Deleted " + (e.epTitle || `episode ${e.epNumber}`));
              render();
            }
          )
        );
      }
      return;
    }

    /* ----------------------------- all downloads ---------------------------- */
    const head = el(
      "div",
      { class: "section head-row" },
      el("h2", { style: "margin:0" }, "Downloads"),
      entries.length ? el("span", { class: "dl-meta" }, `${entries.length} episode${entries.length === 1 ? "" : "s"} · ${fmtBytes(totalBytes)}`) : null,
      el("span", { class: "grow" }),
      entries.length ? el("button", { class: "btn small", onclick: () => window.desktop.downloadReveal() }, "Open folder") : null
    );
    clear(headWrap);
    headWrap.append(head);

    for (const [id, p] of active) {
      body.append(
        progressCard(
          id,
          p,
          async () => {
            await window.desktop.downloadPause(id).catch(() => {});
            const cur = active.get(id);
            if (cur) active.set(id, { ...cur, state: "paused" });
            render();
          },
          async () => {
            await window.desktop.downloadResume(id).catch(() => {});
            const cur = active.get(id);
            if (cur) active.set(id, { ...cur, state: "downloading" });
            render();
          },
          async () => {
            await window.desktop.downloadRemove(id);
            active.delete(id);
            render();
          }
        )
      );
    }

    if (!groups.length && !active.size) {
      body.append(empty("No downloads yet. Open an anime and press the download button next to an episode."));
    }
    for (const g of groups) body.append(animeTile(g, () => (location.hash = `#/downloads/${g.animeId}`)));

    if (root) body.append(el("p", { class: "muted small-note" }, `Stored in ${root}`));
  }

  repaint = render;
  render();
}

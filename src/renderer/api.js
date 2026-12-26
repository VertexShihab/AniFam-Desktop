const MIRRORS = [
  "https://anifam.net",
  "https://anifam.buzz",
  "https://anifam.top",
  "https://anifam.cfd",
];

const API_PATH = "/api/v1/app";
const UA = "AniFam/0.2.16";
const TOKEN_KEY = "anifam.token";

let base = localStorage.getItem("anifam.base") || null;
let config = null;
let genres = null;
let onUnauthorized = null;

/** Called when the server rejects our stored token. */
export function setUnauthorizedHandler(fn) {
  onUnauthorized = fn;
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

class ApiError extends Error {
  constructor(status, message, body, retryAfterSecs = null) {
    super(message);
    this.status = status;
    this.body = body;
    this.retryAfterSecs = retryAfterSecs;
  }
}

// fetch has no timeout of its own: a mirror that accepts the connection and then
// goes quiet leaves the caller's await pending for as long as TCP feels like it,
// which is how a page ends up on its spinner forever. Uploads get more room.
const TIMEOUT_MS = 15000;
const UPLOAD_TIMEOUT_MS = 90000;

async function rawRequest(baseUrl, path, { method = "GET", body, query, form } = {}) {
  // The Rust backend performs the HTTP request: the User-Agent header the
  // original set from fetch is forbidden from JS in Tauri, which is why this
  // moved to Rust. The renderer only shapes the payload.
  if (!window.__TAURI__?.core?.invoke) throw new Error("Tauri backend unavailable");
  const filteredQuery = query
    ? Object.fromEntries(
        Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== "")
      )
    : null;
  let formPayload = null;
  if (form) {
    // uploadAvatar passes a FormData holding a single "avatar" file; any
    // string fields ride along as fields, the first file as file.
    const fields = {};
    let file = null;
    for (const [key, value] of form.entries()) {
      if (value instanceof File) {
        if (!file) {
          const bytes = new Uint8Array(await value.arrayBuffer());
          let binary = "";
          const CHUNK = 0x8000;
          for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
          }
          file = { name: value.name, mime: value.type || "application/octet-stream", data_base64: btoa(binary) };
        }
      } else {
        fields[key] = value;
      }
    }
    formPayload = { fields, file };
  }
  let result;
  try {
    result = await window.__TAURI__.core.invoke("api_request", {
      method,
      base_url: baseUrl,
      path,
      query: filteredQuery,
      body_json: body === undefined ? null : body,
      form: formPayload,
      token: getToken(),
      timeout_ms: form ? UPLOAD_TIMEOUT_MS : TIMEOUT_MS,
    });
  } catch (e) {
    // invoke rejects only on network failure: a plain Error with no `status`
    // property, so worthRetrying treats it exactly like the original's
    // failed fetch.
    throw new Error(typeof e === "string" ? e : e?.message || String(e));
  }
  const { status, body: payload, retry_after_secs: retryAfterSecs } = result;
  if (status < 200 || status >= 300) {
    const msg =
      payload?.message ||
      payload?.error ||
      (payload?.errors ? Object.values(payload.errors).flat()[0] : null) ||
      `${status}`;
    throw new ApiError(status, msg, payload, retryAfterSecs ?? null);
  }
  return payload;
}

/** Only a dead mirror is worth retrying — a rejected request never is. */
const worthRetrying = (e) =>
  !e.status || e.status === 408 || e.status === 429 || e.status >= 500;

/* ------------------------------ reachability ------------------------------ */

let reachable = true;
const netListeners = new Set();

export const isOffline = () => !reachable;

export function onNetworkChange(fn) {
  netListeners.add(fn);
  return () => netListeners.delete(fn);
}

/** Marks the API as up or down and tells the UI when that changes. */
function noteReachable(ok) {
  if (reachable === ok) return;
  reachable = ok;
  for (const fn of netListeners) fn(ok);
}

window.addEventListener("online", () => noteReachable(true));
window.addEventListener("offline", () => noteReachable(false));

/* --------------------------------- caching -------------------------------- */
/* Speed round (2026-12-26): three layers over the catalogue GETs.
   1. In-memory stale-while-revalidate: a revisit paints from memory at
      once (no skeleton flash, no network wait); past the TTL the stale
      copy still paints and a background revalidate refreshes memory +
      disk for the next visit.
   2. The localStorage disk cache below (40 entries / 400 KB each) now
      also paints first on cold start instead of only serving offline:
      a disk copy younger than a day returns immediately while the
      network refresh runs behind it.
   3. In-flight dedup: identical GETs in flight at once (hover prefetch
      + click, family check + detail open) share one request.
   Only the shared catalogue is cached. Anything under me/ or auth/
   belongs to a signed-in account and must not outlive the session
   that fetched it. */

const CACHE_PREFIX = "anifam.cache.";
const CACHE_INDEX = CACHE_PREFIX + "index";
const CACHE_MAX = 40;
const DISK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const cacheable = (path, opts) =>
  !opts?.body &&
  !/^(me\/|auth\/|community\/|w2g\/)/.test(path) &&
  !/\/comments/.test(path) &&
  /^(home|config|genres|browse|search|schedule|gifs|anime\/|episodes\/)/.test(path);

// How long a memory copy counts as fresh. Catalogue furniture (genres,
// config) barely moves; home/browse/search turn over faster; a title
// page and its episode list sit in between. Stale copies still paint
// instantly — the TTL only decides when a background refresh starts.
const ttlFor = (path) => {
  if (/^(config|genres|gifs)/.test(path)) return 10 * 60 * 1000;
  if (/^(anime|episodes)\//.test(path)) return 2 * 60 * 1000;
  return 45 * 1000;
};

const cacheKeyFor = (path, opts) => {
  const qs = opts?.query
    ? new URLSearchParams(Object.entries(opts.query).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString()
    : "";
  return CACHE_PREFIX + path + (qs ? "?" + qs : "");
};

const memCache = new Map(); // cacheKey -> { at, data }
const inflight = new Map(); // dedupKey -> Promise

function cacheRead(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function cacheWrite(key, data) {
  let payload;
  try {
    payload = JSON.stringify({ at: Date.now(), data });
  } catch {
    return;
  }
  if (payload.length > 400_000) return;
  try {
    const index = JSON.parse(localStorage.getItem(CACHE_INDEX) || "[]").filter((k) => k !== key);
    index.push(key);
    while (index.length > CACHE_MAX) localStorage.removeItem(index.shift());
    localStorage.setItem(CACHE_INDEX, JSON.stringify(index));
    localStorage.setItem(key, payload);
  } catch {
    /* a full quota just means we keep serving from the network */
  }
}

/** Drops everything we cached for the shared catalogue (memory + disk). */
export function clearCache() {
  memCache.clear();
  try {
    for (const key of JSON.parse(localStorage.getItem(CACHE_INDEX) || "[]")) localStorage.removeItem(key);
    localStorage.removeItem(CACHE_INDEX);
  } catch {
    /* nothing worth recovering */
  }
}

/** A mutation that changes what a cached title page shows (rating,
    list status) drops that title's cached copies, so the next open
    re-reads instead of painting the pre-mutation state. */
function invalidateAnime(id) {
  if (!id) return;
  for (const key of [...memCache.keys()]) {
    if (key.startsWith(`${CACHE_PREFIX}anime/${id}`)) memCache.delete(key);
  }
  try {
    const index = JSON.parse(localStorage.getItem(CACHE_INDEX) || "[]");
    const keep = index.filter((k) => !k.startsWith(`${CACHE_PREFIX}anime/${id}`));
    for (const key of index) if (!keep.includes(key)) localStorage.removeItem(key);
    localStorage.setItem(CACHE_INDEX, JSON.stringify(keep));
  } catch {
    /* memory copy is already gone; disk is only a paint shortcut */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Wait before walking to the next mirror: the server's Retry-After
    when it sent one (capped, a page load cannot sit out a long ban —
    the next mirror is a different host anyway), else exponential
    backoff with jitter so four dead mirrors are not hammered in a
    tight loop. */
function retryDelayMs(err, attempt) {
  if (err?.retryAfterSecs) return Math.min(err.retryAfterSecs * 1000, 5000);
  const body = err?.body;
  const hinted = body?.retry_after_secs ?? body?.retry_after;
  if (Number.isFinite(hinted) && hinted > 0) return Math.min(hinted * 1000, 5000);
  return Math.min(300 * 2 ** attempt, 2000) + Math.random() * 200;
}

// Try the remembered mirror first, then walk the rest of the list.
async function fetchFromMirrors(path, opts, cacheKey) {
  const order = base ? [base, ...MIRRORS.filter((m) => m !== base)] : MIRRORS.slice();
  let lastErr;
  for (let i = 0; i < order.length; i++) {
    const m = order[i];
    try {
      const data = await rawRequest(m, path, opts);
      if (base !== m) {
        base = m;
        localStorage.setItem("anifam.base", m);
      }
      noteReachable(true);
      if (cacheKey) {
        memCache.set(cacheKey, { at: Date.now(), data });
        // The disk write stringifies the whole payload (the home
        // response is the big one) — work the page render should not
        // wait behind. Defer it to idle.
        const write = () => cacheWrite(cacheKey, data);
        if (window.requestIdleCallback) requestIdleCallback(write, { timeout: 3000 });
        else setTimeout(write, 0);
      }
      return data;
    } catch (e) {
      lastErr = e;
      if (!worthRetrying(e)) break;
      if (i < order.length - 1) await sleep(retryDelayMs(e, i));
    }
  }
  if (lastErr?.status === 401 && getToken()) {
    setToken(null);
    onUnauthorized?.();
  }
  // A mirror that answered with an HTTP error means we are online, just rejected.
  if (lastErr?.status) {
    noteReachable(true);
  } else {
    noteReachable(false);
    const cached = cacheKey ? cacheRead(cacheKey) : null;
    if (cached) return cached.data;
  }
  throw lastErr || new Error("No mirror reachable");
}

async function request(path, opts) {
  const method = opts?.method || "GET";
  const cacheKey = cacheable(path, opts) ? cacheKeyFor(path, opts) : null;

  if (method !== "GET") {
    const data = await fetchFromMirrors(path, opts, null);
    const rated = path.match(/^anime\/(\d+)\/rating$/);
    const listed = path.match(/^me\/watchlist\/(\d+)$/);
    if (rated) invalidateAnime(rated[1]);
    if (listed) invalidateAnime(listed[1]);
    return data;
  }

  const dedupKey = cacheKey || `${path}?${JSON.stringify(opts?.query || {})}`;

  // Cache first: a caller arriving while a background refresh runs
  // still paints the stale copy instead of queueing on the network.
  if (cacheKey) {
    const mem = memCache.get(cacheKey);
    if (mem) {
      if (Date.now() - mem.at >= ttlFor(path)) {
        // Stale: paint now, refresh behind it for the next visit.
        const refresh = fetchFromMirrors(path, opts, cacheKey).catch(() => null);
        inflight.set(dedupKey, refresh);
        refresh.finally(() => {
          if (inflight.get(dedupKey) === refresh) inflight.delete(dedupKey);
        });
      }
      return mem.data;
    }
    const disk = cacheRead(cacheKey);
    if (disk && Date.now() - disk.at < DISK_MAX_AGE_MS) {
      // Cold start / first visit this session: paint the disk copy
      // now, refresh behind it. Memory is seeded with the disk
      // timestamp so the refresh is not skipped as "fresh".
      memCache.set(cacheKey, { at: disk.at, data: disk.data });
      const refresh = fetchFromMirrors(path, opts, cacheKey).catch(() => null);
      inflight.set(dedupKey, refresh);
      refresh.finally(() => {
        if (inflight.get(dedupKey) === refresh) inflight.delete(dedupKey);
      });
      return disk.data;
    }
  }

  // Dedup: the same GET already in flight is shared, cacheable or not.
  if (inflight.has(dedupKey)) return inflight.get(dedupKey);
  const promise = fetchFromMirrors(path, opts, cacheKey);
  inflight.set(dedupKey, promise);
  try {
    return await promise;
  } finally {
    if (inflight.get(dedupKey) === promise) inflight.delete(dedupKey);
  }
}

/** Turn a relative asset path from the API into a loadable URL. */
export function assetUrl(p) {
  if (!p) return "";
  if (/^https?:\/\//i.test(p)) return p;
  return (base || MIRRORS[0]) + (p.startsWith("/") ? p : "/" + p);
}

export async function getConfig(force = false) {
  if (config && !force) return config;
  config = await request("config");
  return config;
}

/* ------------------------------- catalogue ------------------------------- */

export const getHome = () => request("home");
export const getAnime = (id) => request(`anime/${id}`);
export const getEpisodes = (id) => request(`anime/${id}/episodes`);
// The genre list is catalogue furniture, like config: it does not change
// while the app is open, so repeat visits to the Genres page should not
// pay a network round trip (and a skeleton flash) for the same list.
export async function getGenres() {
  if (genres) return genres;
  genres = await request("genres");
  return genres;
}

export const search = (q, page = 1) => request("search", { query: { q, page } });
export const suggest = (q) => request("search/suggest", { query: { q } });

export const browse = (params) => request("browse", { query: params });

export const play = (episodeId, track) =>
  request(`episodes/${episodeId}/play`, { method: "POST", body: { track } });

export const getSchedule = (date, tz) => request("schedule", { query: { date, tz } });

export const rateAnime = (animeId, score) =>
  request(`anime/${animeId}/rating`, { method: "PATCH", body: { score } });

export const userProfile = (username) => request(`users/${username}`);

/* -------------------------------- comments ------------------------------- */

export const animeComments = (animeId, { episodeId, page = 1, sort = "newest", parentId } = {}) =>
  request(`anime/${animeId}/comments`, {
    query: { episode_id: episodeId, page, sort, parent_id: parentId },
  });

export const postAnimeComment = (animeId, { body, episodeId, parentId, spoiler, gif }) =>
  request(`anime/${animeId}/comments`, {
    method: "POST",
    body: { body, episode_id: episodeId, parent_id: parentId, spoiler: !!spoiler, gif },
  });

export const voteComment = (commentId, vote) =>
  request(`comments/${commentId}/vote`, { method: "POST", body: { vote } });

export const deleteComment = (commentId) => request(`comments/${commentId}`, { method: "DELETE" });

export const commentLikes = (ids) =>
  request("comments/likes", { query: { ids: ids.join(",") } });

export const gifs = (q) => request("gifs", { query: { q } });

/* ------------------------------ watch together --------------------------- */

export const w2gRooms = (tab = "all", page = 1) =>
  request("w2g/rooms", { query: { tab, page } });

export const w2gCreateRoom = (body) => request("w2g/rooms", { method: "POST", body });

export const w2gRoom = (publicId) => request(`w2g/rooms/${publicId}`);

export const w2gMine = () => request("w2g/rooms/mine");

export const w2gJoin = (publicId) => request(`w2g/rooms/${publicId}/join`, { method: "POST", body: {} });

export const w2gLeave = (publicId) => request(`w2g/rooms/${publicId}/leave`, { method: "POST", body: {} });

export const w2gStart = (publicId) => request(`w2g/rooms/${publicId}/start`, { method: "POST", body: {} });

export const w2gEnd = (publicId) => request(`w2g/rooms/${publicId}/end`, { method: "POST", body: {} });

export const w2gSync = (publicId, action, position) =>
  request(`w2g/rooms/${publicId}/sync`, { method: "POST", body: { action, position } });

export const w2gChat = (publicId, body) =>
  request(`w2g/rooms/${publicId}/messages`, { method: "POST", body: { body } });

/* ---------------------------------- auth --------------------------------- */
// The backend is Laravel; every request body it accepts is snake_case.

export const login = (login_, password, deviceName, captchaToken) =>
  request("auth/login", {
    method: "POST",
    body: { login: login_, password, device_name: deviceName, captcha_token: captchaToken },
  });

export const register = ({ name, email, password, passwordConfirmation, deviceName, captchaToken }) =>
  request("auth/register", {
    method: "POST",
    body: {
      name,
      email,
      password,
      password_confirmation: passwordConfirmation,
      device_name: deviceName,
      captcha_token: captchaToken,
    },
  });

export const forgotPassword = (login_, captchaToken) =>
  request("auth/forgot", { method: "POST", body: { login: login_, captcha_token: captchaToken } });

export const socialExchange = (code, codeVerifier, deviceName) =>
  request("auth/social/exchange", {
    method: "POST",
    body: { code, code_verifier: codeVerifier, device_name: deviceName },
  });

export const logout = () => request("auth/logout", { method: "POST", body: {} });

export const me = () => request("me");

/* ------------------------------- my profile ------------------------------ */

export const avatarPacks = () => request("avatars");

export const usernameCheck = (username) => request("me/username/check", { query: { username } });

export const updateProfile = (name) => request("me/profile", { method: "PATCH", body: { name } });

export const updateUsername = (username) =>
  request("me/username", { method: "PATCH", body: { username } });

export const updateSettings = (patch) => request("me/settings", { method: "PATCH", body: patch });

export const chooseAvatar = (avatarId) =>
  request("me/avatar", { method: "PUT", body: { avatar_id: avatarId } });

export function uploadAvatar(file) {
  const form = new FormData();
  form.append("avatar", file);
  return request("me/avatar/upload", { method: "POST", form });
}

/* -------------------------------- my list -------------------------------- */

export const watchlist = (status, page = 1) => request("me/watchlist", { query: { status, page } });
export const watchlistStatus = (animeId) => request(`me/watchlist/status/${animeId}`);

// The route only accepts PUT and DELETE — there is no POST or PATCH.
export const watchlistPut = (animeId, status) =>
  request(`me/watchlist/${animeId}`, { method: "PUT", body: { status } });

export const watchlistRemove = (animeId) =>
  request(`me/watchlist/${animeId}`, { method: "DELETE" });

/* ----------------------------- progress sync ----------------------------- */

export const serverContinueWatching = () => request("me/continue-watching");

// The route is keyed by anime, not episode: one call clears every episode
// watched for that show, which is what the row represents.
export const removeContinueWatching = (animeId) =>
  request(`me/continue-watching/${animeId}`, { method: "DELETE" });

export const pushProgress = (items) =>
  request("me/progress", {
    method: "POST",
    body: {
      items: items.map((i) => ({
        episode_id: i.episodeId,
        position: i.position,
        duration: i.duration,
        track: i.track,
        // The server validates this as a date, so it must not be a unix stamp.
        client_ts: new Date(i.clientTs || Date.now()).toISOString(),
      })),
    },
  });

/* -------------------------------- community ------------------------------ */

export const communityPosts = (page = 1, sort, tag) =>
  request("community/posts", { query: { page, sort, tag } });

export const communityPost = (id) => request(`community/posts/${id}`);

export const createPost = ({ title, body, tag, animeId, payload }) =>
  request("community/posts", {
    method: "POST",
    body: { title, body, tag, anime_id: animeId, payload },
  });

export const votePost = (id, vote) =>
  request(`community/posts/${id}/vote`, { method: "POST", body: { vote } });

export const postComments = (id, page = 1) =>
  request(`community/posts/${id}/comments`, { query: { page } });

export const addPostComment = (id, body, parentId) =>
  request(`community/posts/${id}/comments`, { method: "POST", body: { body, parent_id: parentId } });

export const communityChat = (before) => request("community/chat", { query: { before } });

export const sendChat = (body, replyTo, gif) =>
  request("community/chat", { method: "POST", body: { body, reply_to: replyTo, gif } });

export const superX = () => request("community/super-x");

/* ------------------------------ notifications ---------------------------- */

export const notifications = (page = 1) => request("me/notifications", { query: { page } });
export const unreadCount = () => request("me/notifications/unread");

/* -------------------------------- downloads ------------------------------ */

export const downloadSlots = () => request("me/downloads");

export const requestDownload = (episodeId, track, quality, server) =>
  request(`episodes/${episodeId}/download`, { method: "POST", body: { track, quality, server } });

export const releaseDownload = (downloadId) =>
  request(`downloads/${downloadId}`, { method: "DELETE" });

export function currentBase() {
  return base;
}

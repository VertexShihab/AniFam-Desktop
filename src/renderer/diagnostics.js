// Diagnostics log — the data behind Settings → About → Export logs.
//
// Two bounded in-memory ring buffers, nothing persisted:
//   - app errors (uncaught errors, unhandled rejections, console
//     error/warn, and the failures the player reports itself);
//   - recent playback attempts (episode opened, source picked,
//     manifest, first frame, or the error code/message that stopped
//     it), so a "video does not play" report carries what actually
//     happened instead of a guess.
// Export builds one plain-text file the user can send. Privacy is by
// construction, not by trust in callers: every string that enters a
// buffer is sanitised here — URL query strings and fragments are
// stripped (signed stream URLs live in the query), and token /
// cookie / password / authorization values are redacted wherever
// they appear. Account identity, the stored token and cookies are
// never read by this module at all.

const MAX_ERRORS = 120;
const MAX_ATTEMPTS = 40;
const MAX_ATTEMPT_EVENTS = 24;
const MAX_TEXT = 600;

const errors = [];
const attempts = [];
let attemptSeq = 0;
let installed = false;

const nowIso = () => new Date().toISOString();

/* ------------------------------ sanitising ------------------------------ */

const SENSITIVE_KEY =
  /^(?:.*[_-])?(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|cookie|set-cookie|password|passwd|secret|authorization|auth|api[_-]?key|session|signature|sig|credential|private[_-]?key)$/i;

// One URL -> origin + path only. The query is where signed stream
// URLs keep their signature, and the fragment can carry a token too.
function stripUrl(raw) {
  const trailing = /[.,;:!?]+$/.exec(raw)?.[0] || "";
  const core = trailing ? raw.slice(0, -trailing.length) : raw;
  try {
    const u = new URL(core);
    return u.origin + u.pathname + trailing;
  } catch {
    return core.split(/[?#]/)[0] + trailing;
  }
}

/** Make any value safe to put in an exported log: URLs lose their
 *  query/fragment, credential-looking assignments are redacted, and
 *  the result is length-capped. Exported for the harness. */
export function sanitizeText(value, max = MAX_TEXT) {
  let s;
  if (value instanceof Error) s = value.message || String(value);
  else if (typeof value === "string") s = value;
  else if (value == null) s = "";
  else {
    try {
      s = JSON.stringify(value) ?? String(value);
    } catch {
      s = String(value);
    }
  }
  s = s
    // Whole URLs first, while they are still recognisable.
    .replace(/https?:\/\/[^\s"'<>)}\]]+/gi, (m) => stripUrl(m))
    // Proxy-style parameters whose value is itself an encoded URL.
    .replace(/([?&](?:u|url|src|redirect|next)=)[^\s&"']+/gi, "$1[redacted]")
    // Bearer first: "Authorization: Bearer <token>" would otherwise
    // redact only the word Bearer and leave the token behind.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    // key=value / key: value for anything credential-shaped.
    .replace(
      /\b(access[_-]?token|refresh[_-]?token|id[_-]?token|token|cookie|set-cookie|password|passwd|secret|authorization|api[_-]?key|session|signature|credential)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}&]+)/gi,
      "$1$2[redacted]"
    )
    // JWTs, wherever they were pasted.
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[redacted]")
    // Any query string that survived outside a full URL.
    .replace(/\?[^\s"'<>]*/g, "");
  if (s.length > max) s = s.slice(0, max) + "…";
  return s;
}

/** Deep-sanitise a details object: sensitive keys are dropped
 *  outright, strings go through sanitizeText, depth/size capped. */
export function sanitizeValue(value, depth = 0) {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") return sanitizeText(value);
  if (value instanceof Error) {
    return {
      name: sanitizeText(value.name || "Error", 80),
      message: sanitizeText(value.message || String(value)),
      ...(value.status != null ? { status: value.status } : {}),
      ...(value.code != null ? { code: sanitizeText(String(value.code), 80) } : {}),
    };
  }
  if (depth >= 3) return sanitizeText(String(value), 200);
  if (Array.isArray(value)) return value.slice(0, 24).map((v) => sanitizeValue(v, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 32)) {
      if (SENSITIVE_KEY.test(k)) continue;
      out[sanitizeText(k, 80)] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return sanitizeText(String(value), 200);
}

/* ------------------------------ error buffer ----------------------------- */

/** Record one app error. `details` may carry a code/status and any
 *  small context object; it is sanitised before it is kept. */
export function logError(kind, message, details) {
  const entry = {
    at: nowIso(),
    kind: sanitizeText(kind || "error", 60),
    message: sanitizeText(message),
  };
  if (details != null) {
    const clean = sanitizeValue(details);
    if (clean && typeof clean === "object" && !Array.isArray(clean)) {
      if (clean.code != null) entry.code = clean.code;
      if (clean.status != null) entry.status = clean.status;
      const rest = { ...clean };
      delete rest.code;
      delete rest.status;
      if (Object.keys(rest).length) entry.details = rest;
    } else if (clean !== "" && clean != null) {
      entry.details = clean;
    }
  }
  errors.push(entry);
  if (errors.length > MAX_ERRORS) errors.splice(0, errors.length - MAX_ERRORS);
  return entry;
}

/** Capture uncaught errors, unhandled rejections and console
 *  error/warn into the ring buffer. Idempotent; the original console
 *  behaviour is preserved. Call once at boot (app.js). */
export function installDiagnostics() {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.addEventListener("error", (e) => {
    // Resource failures (script/link/video) arrive with a target and
    // no message. Poster images are skipped: a dead cover CDN would
    // flood the buffer and push out the errors that matter.
    const target = e.target;
    if (target && target !== window && target.tagName) {
      if (!["SCRIPT", "LINK", "VIDEO", "AUDIO"].includes(target.tagName)) return;
      logError("resource", `${target.tagName.toLowerCase()} failed to load`, {
        url: target.src || target.href || "",
      });
      return;
    }
    logError("uncaught", e.message || "Uncaught error", {
      source: e.filename ? `${e.filename}:${e.lineno || 0}` : undefined,
    });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason;
    logError("unhandled-rejection", r?.message || String(r ?? "Unhandled rejection"), {
      status: r?.status,
      code: r?.code,
    });
  });

  for (const level of ["error", "warn"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      try {
        logError(`console-${level}`, args.map((a) => sanitizeText(a, 300)).join(" "));
      } catch { /* logging must never break the caller */ }
      original(...args);
    };
  }
}

/* ---------------------------- playback attempts --------------------------- */

/** Start tracking one playback attempt (an episode open, a server
 *  switch, a track reload). Returns the attempt id the player then
 *  notes events against. Fields are sanitised on entry. */
export function startPlaybackAttempt(fields = {}) {
  const attempt = {
    id: ++attemptSeq,
    at: nowIso(),
    startedMs: Date.now(),
    outcome: "opening",
    ...sanitizeValue(fields),
    events: [],
  };
  attempts.push(attempt);
  if (attempts.length > MAX_ATTEMPTS) attempts.splice(0, attempts.length - MAX_ATTEMPTS);
  return attempt.id;
}

const findAttempt = (id) => attempts.find((a) => a.id === id) || null;

/** Note a step on an attempt: manifest parsed, first frame, a
 *  recoverable HLS error, subtitle counts, … Consecutive repeats of
 *  the same event fold into a count instead of flooding the log. */
export function notePlayback(id, type, fields = {}) {
  const attempt = findAttempt(id);
  if (!attempt) return;
  const clean = sanitizeValue(fields);
  const last = attempt.events[attempt.events.length - 1];
  if (
    last &&
    last.type === type &&
    JSON.stringify({ ...last, at: 0, count: 0 }) ===
      JSON.stringify({ type, ...clean, at: 0, count: 0 })
  ) {
    last.count = (last.count || 1) + 1;
    last.at = nowIso();
    return;
  }
  attempt.events.push({ at: nowIso(), type: sanitizeText(type, 60), ...clean });
  if (attempt.events.length > MAX_ATTEMPT_EVENTS) {
    attempt.events.splice(0, attempt.events.length - MAX_ATTEMPT_EVENTS);
  }
}

/** Merge fields into an attempt (server picked, levels known, …)
 *  and optionally move its outcome. */
export function updatePlaybackAttempt(id, fields = {}) {
  const attempt = findAttempt(id);
  if (!attempt) return;
  Object.assign(attempt, sanitizeValue(fields));
}

/** The attempt reached a frame: outcome "playing" with how long the
 *  open took. Only the first frame counts — later pause/resume
 *  cycles are not new attempts. */
export function markPlaybackPlaying(id) {
  const attempt = findAttempt(id);
  if (!attempt || attempt.playedAt) return;
  attempt.playedAt = nowIso();
  attempt.msToFirstFrame = Date.now() - attempt.startedMs;
  // A first frame after a recorded failure means playback recovered;
  // the error stays on the attempt as history, the outcome is truth.
  attempt.outcome = "playing";
  notePlayback(id, "playing", { msToFirstFrame: attempt.msToFirstFrame });
}

/** The attempt failed (or failed after playing): outcome "error"
 *  with the code/message, mirrored into the app error buffer. */
export function failPlayback(id, code, message, fields = {}) {
  const attempt = findAttempt(id);
  const cleanMessage = sanitizeText(message || "Playback failed");
  if (attempt) {
    attempt.outcome = "error";
    attempt.error = {
      at: nowIso(),
      ...(code != null && code !== "" ? { code: sanitizeText(String(code), 120) } : {}),
      message: cleanMessage,
      ...sanitizeValue(fields),
    };
    notePlayback(id, "error", { code: attempt.error.code, message: cleanMessage });
  }
  logError("playback", cleanMessage, { code, ...fields });
}

/* --------------------------------- export -------------------------------- */

function webViewInfo() {
  const nav = typeof navigator !== "undefined" ? navigator : {};
  const info = {
    userAgent: sanitizeText(nav.userAgent || "", 400),
    platform: sanitizeText(nav.platform || "", 80),
    language: sanitizeText(nav.language || "", 40),
    online: nav.onLine !== false,
    hardwareConcurrency: nav.hardwareConcurrency ?? null,
    maxTouchPoints: nav.maxTouchPoints ?? null,
  };
  // Chromium client hints name the WebView build exactly (WebView2
  // on Windows reports its Edge/Chromium version here).
  const uaData = nav.userAgentData;
  if (uaData) {
    info.uaPlatform = sanitizeText(uaData.platform || "", 80);
    info.uaMobile = !!uaData.mobile;
    if (Array.isArray(uaData.brands)) {
      info.uaBrands = uaData.brands.map((b) => `${sanitizeText(b.brand, 60)} ${sanitizeText(b.version, 30)}`);
    }
  }
  if (typeof window !== "undefined") {
    info.windowSize = `${window.innerWidth}x${window.innerHeight}`;
    info.devicePixelRatio = window.devicePixelRatio || 1;
    info.hlsJsVersion = window.Hls?.version ? sanitizeText(window.Hls.version, 40) : null;
    info.mseSupported = typeof window.MediaSource !== "undefined";
    try {
      info.nativeHls = document.createElement("video").canPlayType("application/vnd.apple.mpegurl") || "";
    } catch { info.nativeHls = ""; }
  }
  try {
    info.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch { info.timezone = ""; }
  return info;
}

const publicAttempt = ({ startedMs, ...rest }) => rest;

/** Build the exportable log text. `settings` is the allowlisted
 *  settings state assembled by Settings (never raw storage), and
 *  `native` the Rust diagnostics info (app version / OS / arch)
 *  when the backend answered. Everything is re-sanitised on the way
 *  out as a second line of defence. */
export function buildLogReport({ settings = {}, native = null, appVersion = null } = {}) {
  const report = {
    generatedAt: nowIso(),
    app: {
      name: "AniFam",
      version: sanitizeText(native?.app_version || appVersion || "unknown", 40),
      os: sanitizeText(native?.os || "", 40) || null,
      arch: sanitizeText(native?.arch || "", 40) || null,
      osFamily: sanitizeText(native?.family || "", 40) || null,
    },
    webView: webViewInfo(),
    settings: sanitizeValue(settings),
    playbackAttempts: attempts.map(publicAttempt),
    appErrors: [...errors],
  };
  return [
    "AniFam diagnostics log",
    `Generated: ${report.generatedAt}`,
    `App version: ${report.app.version}` +
      (report.app.os ? ` · OS: ${report.app.os}${report.app.arch ? ` (${report.app.arch})` : ""}` : ""),
    "Privacy: no account token, cookie or password is included, and URL query strings are stripped.",
    "",
    JSON.stringify(report, null, 2),
    "",
  ].join("\n");
}

/** anifam-log-YYYYMMDD-HHMMSS.log in local time, so several exports
 *  sort in the order they were made. */
export function logFileName(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return (
    `anifam-log-${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.log`
  );
}

// Counts for the Settings row's status line.
export const diagnosticsCounts = () => ({ errors: errors.length, attempts: attempts.length });

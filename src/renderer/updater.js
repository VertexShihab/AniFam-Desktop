// In-app update check + app version (round 10, reworked round 50).
//
// The Settings version row reads the real build version from Rust, never
// a hardcoded string, so the number always matches the build.
//
// Round 50 — the intermittent "Could not check for updates — are you
// online?": the old checker made ONE attempt against the GitHub API
// with a 10 s budget, on every launch, with no cache, no retry and no
// fallback, and this file threw away the real error and blamed the
// connection for every failure (GitHub 5xx, a dropped connection, a
// slow TLS handshake, rate limiting — all the same toast), while the
// next try often worked. Now Rust checks the rate-limit-free
// releases/latest redirect first, retries transient failures, falls
// back to the API, and reports a classified error kind; this file
// shares one in-flight check between the startup and manual paths
// and shows a distinct message per failure kind.
//
// Round 58 — "open time a update thakle pop up ase na": round 50 also
// cached the auto-check for 6 hours and backed failures off 1–12
// hours, so a release published after the morning check stayed
// invisible on every reopen until the cache aged out — only the
// manual check (which always bypassed the cache) ever surfaced it.
// The redirect check is rate-limit-free and cheap, so the startup
// check is fresh on every launch again; the cache now only backs
// the rate-limit wait and a failed-check fallback popup.

import { el, toast } from "./dom.js";
import { closeModal, openModal } from "./modal.js";

let versionPromise = null;

/** The running build's version, fetched once and cached. `null` when the
 *  backend cannot answer (e.g. the page opened outside Tauri). */
export function appVersion() {
  if (!versionPromise) {
    versionPromise = (window.desktop?.appVersion?.() || Promise.reject(new Error("no backend")))
      .catch(() => null);
  }
  return versionPromise;
}

/** Paint the real build version in Settings → About. (Sidefix: the sidebar
 *  version badge is gone with the expanded sidebar — nothing paints it.) */
export async function paintAppVersion() {
  const v = await appVersion();
  document.querySelectorAll(".version-value").forEach((n) => {
    n.textContent = v || "Unknown";
  });
}

/* ------------------------- check cache / backoff ------------------------ */

const CACHE_KEY = "anifam.update-check.v1";

function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeCache(patch) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ ...(readCache() || {}), ...patch }));
  } catch {
    /* storage unavailable: checks simply run uncached */
  }
}

/** Record a check outcome: the last success is cached so a failed
 *  startup check can still surface a known update, and a rate-limit
 *  reset time is remembered so checks wait instead of hammering.
 *  Failures no longer back the startup check off (round 58): one
 *  fresh check per launch is the whole point of the popup. */
function recordOutcome(res) {
  if (res && !res.error) {
    writeCache({ at: Date.now(), rateLimitedUntil: 0, result: res });
  } else if (res?.error_kind === "rate_limited" && res.retry_after_secs) {
    writeCache({ rateLimitedUntil: Date.now() + res.retry_after_secs * 1000 });
  }
}

/* ------------------------------ the check ------------------------------- */

let autoChecked = false;
let inFlight = null;

/** One shared check: the startup auto-check and a manual click during
 *  it await the same request instead of racing two checks (and two
 *  dialogs/toasts). Resolves to the Rust result, or `null` when there
 *  is no backend at all. */
function runCheck() {
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const res = await window.desktop?.checkUpdate?.();
        if (!res) return null;
        recordOutcome(res);
        return res;
      } catch (e) {
        // The invoke itself rejected: no backend (page outside Tauri)
        // or the command died. Not a network verdict either way.
        console.warn("update check unavailable:", e);
        return null;
      } finally {
        inFlight = null;
      }
    })();
  }
  return inFlight;
}

function dismissedThisSession(latest) {
  try {
    return sessionStorage.getItem("anifam.update-dismissed") === latest;
  } catch {
    return false;
  }
}

let pendingDialog = null;
let pendingObserver = null;

/** Show the update popup, or queue it behind whatever modal is open
 *  right now (round 58: the old code dropped the popup for the whole
 *  launch if any modal was up when the check landed). The queued
 *  popup appears as soon as the modal closes, unless the user has
 *  dismissed this version for the session in the meantime. */
function maybeShowDialog(res) {
  if (!res || res.error || !res.update_available) return false;
  if (dismissedThisSession(res.latest)) return false;
  const root = document.getElementById("modal-root");
  if (root && root.hidden === false) {
    pendingDialog = res;
    if (!pendingObserver) {
      pendingObserver = new MutationObserver(() => {
        if (!root.hidden || !pendingDialog) return;
        const queued = pendingDialog;
        pendingDialog = null;
        maybeShowDialog(queued);
      });
      pendingObserver.observe(root, { attributes: true, attributeFilter: ["hidden"] });
    }
    return true;
  }
  showUpdateDialog(res);
  return true;
}

/** One fresh background check per launch, a few seconds in so launch
 *  stays fast (round 58: no cache TTL, no failure backoff — a newer
 *  release must pop up on open, not up to 6 hours later). The cache
 *  only steps in when GitHub is rate-limiting us or the fresh check
 *  fails: a cached "update available" for this same build still
 *  shows. An up-to-date build shows nothing. */
export function autoCheckForUpdates() {
  if (autoChecked) return;
  autoChecked = true;
  setTimeout(async () => {
    const cache = readCache();
    const cachedUpdate = async () => {
      // Trust the cache only for the build it was checked from: after
      // updating, the old "update available" must not reappear.
      const current = await appVersion();
      return current && cache?.result?.current === current ? cache.result : null;
    };
    if (cache?.rateLimitedUntil && Date.now() < cache.rateLimitedUntil) {
      maybeShowDialog(await cachedUpdate());
      return;
    }
    const res = await runCheck();
    if (!res || res.error) {
      maybeShowDialog(await cachedUpdate());
      return;
    }
    maybeShowDialog(res);
  }, 2500);
}

/** The manual check from Settings: always a fresh check (the cache
 *  never answers a manual click), but its outcome is reported
 *  truthfully per failure kind — never a blanket "are you online?".
 *  `btn` is the clicked button, disabled with a Checking state while
 *  the check runs so repeat clicks cannot stack checks/toasts. */
export async function manualCheckForUpdates(btn) {
  const cache = readCache();
  if (cache?.rateLimitedUntil && Date.now() < cache.rateLimitedUntil && !inFlight) {
    const mins = Math.max(1, Math.ceil((cache.rateLimitedUntil - Date.now()) / 60000));
    toast(`GitHub is rate-limiting update checks — please try again in about ${mins} minute${mins === 1 ? "" : "s"}.`);
    return;
  }
  const label = btn?.textContent;
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Checking…";
  } else if (!inFlight) {
    toast("Checking for updates…");
  }
  try {
    const res = await runCheck();
    if (!res) {
      toast("Update check is not available in this build.");
      return;
    }
    if (res.error) {
      console.warn("update check failed:", res.error_kind, res.error);
      toast(updateErrorMessage(res), 5200);
      return;
    }
    if (!res.update_available) {
      toast(`You're up to date — AniFam ${res.current}`);
      return;
    }
    showUpdateDialog(res);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = label || "Check for updates";
    }
  }
}

/** Distinct, truthful message per failure kind (round 50). Only the
 *  offline kind may mention the user's connection. */
export function updateErrorMessage(res) {
  switch (res?.error_kind) {
    case "offline":
      return res.error || "Could not reach GitHub — check your connection and try again.";
    case "rate_limited": {
      const secs = res.retry_after_secs;
      if (secs) {
        const mins = Math.max(1, Math.ceil(secs / 60));
        return `GitHub is rate-limiting update checks — please try again in about ${mins} minute${mins === 1 ? "" : "s"}.`;
      }
      return "GitHub is rate-limiting update checks — please try again later.";
    }
    case "server":
      return res.error || "GitHub is having problems right now — please try again later.";
    case "not_found":
      return "No AniFam release was found on GitHub.";
    default:
      return res?.error || "The update check failed — please try again later.";
  }
}

function dismissForSession(latest) {
  try {
    sessionStorage.setItem("anifam.update-dismissed", latest || "");
  } catch {
    /* ignore */
  }
}

let activeDialogObserver = null;

export function showUpdateDialog(res) {
  const current = res.current || "";
  const latest = res.latest || "";
  const isWindows = res.os === "windows";
  const filename = (res.download_url || "").split("/").pop() || "";

  const status = el("p", { class: "m-sub" }, `AniFam ${latest} is available — you're on ${current}.`);
  // Round 50: What's new from the release notes, when the check could
  // fetch them. Plain text (cleaned in Rust), existing dialog styling.
  const notes = res.notes
    ? el("p", { class: "m-sub", style: "white-space:pre-line;margin-top:-12px" }, res.notes)
    : null;
  const bar = el("div", { class: "upd-bar", hidden: true }, el("div", { class: "upd-fill" }));
  const prog = el("p", { class: "upd-status", hidden: true });
  const err = el("p", { class: "form-error", hidden: true });

  // Round 27: the download runs async in Rust, so this dialog stays
  // alive during it — "Later" becomes "Cancel" while downloading, a
  // failure lands in a clear error state with "Retry", and closing the
  // dialog (Esc / backdrop) cancels the download instead of letting it
  // finish in the background and suddenly launch the installer.
  let downloading = false;

  const laterBtn = el(
    "button",
    {
      class: "btn",
      type: "button",
      onclick: () => {
        if (downloading) {
          window.desktop?.cancelUpdateDownload?.();
          return;
        }
        dismissForSession(latest);
        closeModal();
      },
    },
    "Later"
  );

  // Closing the dialog mid-download (Esc / backdrop click, handled by
  // modal.js) cancels the download: the modal root going hidden while
  // `downloading` is the signal. One observer at a time — a fresh
  // dialog replaces the previous one.
  activeDialogObserver?.disconnect();
  const modalRoot = document.getElementById("modal-root");
  activeDialogObserver = new MutationObserver(() => {
    if (downloading && modalRoot.hidden) {
      window.desktop?.cancelUpdateDownload?.();
    }
  });
  activeDialogObserver.observe(modalRoot, {
    attributes: true,
    attributeFilter: ["hidden"],
  });

  let updateBtn = null;
  if (isWindows && res.download_url) {
    updateBtn = el(
      "button",
      {
        class: "btn primary",
        type: "button",
        onclick: async () => {
          if (downloading) return;
          downloading = true;
          updateBtn.disabled = true;
          updateBtn.textContent = "Update now";
          laterBtn.disabled = false;
          laterBtn.textContent = "Cancel";
          err.hidden = true;
          bar.hidden = false;
          bar.firstChild.style.width = "0%";
          prog.hidden = false;
          prog.textContent = "Downloading installer…";
          const unlisten = window.desktop?.onUpdateProgress?.((p) => {
            const total = p?.total;
            const done = p?.downloaded || 0;
            const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
            bar.firstChild.style.width = `${pct}%`;
            prog.textContent = total
              ? `Downloading installer… ${pct}%`
              : `Downloading installer… ${(done / 1048576).toFixed(1)} MB`;
            if (pct >= 100) prog.textContent = "Launching installer…";
          });
          try {
            await window.desktop?.downloadUpdate?.(res.download_url, filename, res.download_size || null, res.download_digest || null);
            // The app closes itself once the installer launches; reaching
            // here means the launch already happened.
            prog.textContent = "Launching installer…";
          } catch (e) {
            bar.hidden = true;
            // A Rust Err(String) rejects the invoke promise with the
            // string itself, not an Error object.
            const message = typeof e === "string" ? e : e?.message;
            if (message === "cancelled") {
              err.hidden = true;
              prog.hidden = false;
              prog.textContent = "Download cancelled.";
              updateBtn.textContent = "Update now";
            } else {
              prog.hidden = true;
              console.warn("update download failed:", e);
              // Round 50: Rust's message says what actually happened
              // (404 / rate limit / server / dropped connection /
              // integrity); only fall back to generic when absent.
              err.textContent =
                message || "The download failed. Please try again.";
              err.hidden = false;
              updateBtn.textContent = "Retry";
              if (releaseBtn) releaseBtn.hidden = false;
            }
            updateBtn.disabled = false;
            laterBtn.disabled = false;
            laterBtn.textContent = "Later";
          } finally {
            downloading = false;
            unlisten?.();
          }
        },
      },
      "Update now"
    );
  } else if (res.release_url) {
    updateBtn = el(
      "button",
      {
        class: "btn primary",
        type: "button",
        onclick: () => {
          window.desktop?.openExternal?.(res.release_url);
          dismissForSession(latest);
          closeModal();
        },
      },
      "View release"
    );
  }

  // Shown only after a failed download, so a missing/renamed asset
  // still leaves a way to update by hand instead of a Retry loop.
  const releaseBtn =
    isWindows && res.download_url && res.release_url
      ? el(
          "button",
          {
            class: "btn",
            type: "button",
            hidden: true,
            onclick: () => {
              window.desktop?.openExternal?.(res.release_url);
              dismissForSession(latest);
              closeModal();
            },
          },
          "View release"
        )
      : null;

  openModal(
    el(
      "div",
      { class: "modal small", role: "dialog", "aria-modal": "true" },
      el("h2", { class: "m-title" }, "Update available"),
      status,
      notes,
      bar,
      prog,
      err,
      el("div", { class: "m-row" }, updateBtn, releaseBtn, laterBtn)
    )
  );
}

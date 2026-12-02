// In-app update check + app version (round 10).
//
// The sidebar badge and the Settings version row read the real build
// version from Rust, never a hardcoded string, so the number always
// matches the build. The update check asks the public GitHub releases API
// for the latest tag and compares it with semver rules in Rust; a newer
// release is offered once per launch, in the background, and on demand
// from Settings.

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

/** Paint the real build version everywhere it is shown (sidebar badge,
 *  Settings About row). On failure the sidebar badge hides rather than
 *  showing a stale number. */
export async function paintAppVersion() {
  const v = await appVersion();
  document.querySelectorAll(".side-version").forEach((n) => {
    if (v) n.textContent = v;
    else n.remove();
  });
  document.querySelectorAll(".version-value").forEach((n) => {
    n.textContent = v || "Unknown";
  });
}

let autoChecked = false;

/** One background check per launch, a few seconds in so launch stays
 *  fast. A failed check (offline) or an up-to-date build shows nothing;
 *  a newer release opens the update dialog — unless a dialog is already
 *  up, or this release was already dismissed this session. */
export function autoCheckForUpdates() {
  if (autoChecked) return;
  autoChecked = true;
  setTimeout(async () => {
    let res;
    try {
      res = await window.desktop?.checkUpdate?.();
    } catch {
      return; // offline or no backend: fail silently
    }
    if (!res || res.error || !res.update_available) return;
    if (document.getElementById("modal-root")?.hidden === false) return;
    try {
      if (sessionStorage.getItem("anifam.update-dismissed") === res.latest) return;
    } catch {
      /* ignore */
    }
    showUpdateDialog(res);
  }, 4000);
}

/** The manual check from Settings: the same check, but its outcome is
 *  always reported — "You're up to date", the update dialog, or a clear
 *  message when the check could not run. */
export async function manualCheckForUpdates() {
  let res;
  try {
    res = await window.desktop?.checkUpdate?.();
  } catch {
    toast("Could not check for updates — are you online?");
    return;
  }
  if (!res || res.error) {
    toast("Could not check for updates — are you online?");
    return;
  }
  if (!res.update_available) {
    toast(`You're up to date — AniFam ${res.current}`);
    return;
  }
  showUpdateDialog(res);
}

function dismissForSession(latest) {
  try {
    sessionStorage.setItem("anifam.update-dismissed", latest || "");
  } catch {
    /* ignore */
  }
}

export function showUpdateDialog(res) {
  const current = res.current || "";
  const latest = res.latest || "";
  const isWindows = res.os === "windows";
  const filename = (res.download_url || "").split("/").pop() || "";

  const status = el("p", { class: "m-sub" }, `AniFam ${latest} is available — you're on ${current}.`);
  const bar = el("div", { class: "upd-bar", hidden: true }, el("div", { class: "upd-fill" }));
  const prog = el("p", { class: "upd-status", hidden: true });
  const err = el("p", { class: "form-error", hidden: true });

  const laterBtn = el(
    "button",
    {
      class: "btn",
      type: "button",
      onclick: () => {
        dismissForSession(latest);
        closeModal();
      },
    },
    "Later"
  );

  let updateBtn = null;
  if (isWindows && res.download_url) {
    updateBtn = el(
      "button",
      {
        class: "btn primary",
        type: "button",
        onclick: async () => {
          updateBtn.disabled = true;
          laterBtn.disabled = true;
          err.hidden = true;
          bar.hidden = false;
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
            await window.desktop?.downloadUpdate?.(res.download_url, filename);
            // The app closes itself once the installer launches; reaching
            // here means the launch already happened.
            prog.textContent = "Launching installer…";
          } catch (e) {
            unlisten?.();
            bar.hidden = true;
            prog.hidden = true;
            err.textContent = e?.message || "The download failed. Please try again.";
            err.hidden = false;
            updateBtn.disabled = false;
            laterBtn.disabled = false;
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

  openModal(
    el(
      "div",
      { class: "modal small", role: "dialog", "aria-modal": "true" },
      el("h2", { class: "m-title" }, "Update available"),
      status,
      bar,
      prog,
      err,
      el("div", { class: "m-row" }, updateBtn, laterBtn)
    )
  );
}

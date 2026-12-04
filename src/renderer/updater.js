// In-app update check + app version (round 10).
//
// The Settings version row reads the real build version from Rust, never
// a hardcoded string, so the number always matches the build. The update
// check asks the public GitHub releases API for the latest tag and
// compares it with semver rules in Rust; a newer release is offered once
// per launch, in the background, and on demand from Settings.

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

let autoChecked = false;

/** Watches for the update dialog being closed mid-download (round 27);
 *  replaced each time a dialog opens so observers never stack. */
let activeDialogObserver = null;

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
            await window.desktop?.downloadUpdate?.(res.download_url, filename);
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
              err.textContent =
                "The download failed. Check your connection and try again.";
              err.hidden = false;
              updateBtn.textContent = "Retry";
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

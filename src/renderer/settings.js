// Settings — its own page (#/settings), reached from the sidebar gear.
// Profile used to carry these cards (Playback, Appearance) and the sidebar
// popover carried Theme / Collapse sidebar / Reduce motion; everything now
// lives here, in one place, and Profile is just the account again.

import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, toast } from "./dom.js";
import { icon } from "./icons.js";
import { openSignIn } from "./modal.js";
import { card } from "./profile.js";
import * as store from "./store.js";
import * as theme from "./theme.js";
import { paintAppVersion, manualCheckForUpdates } from "./updater.js";

// Set while the settings page is on screen, so a failed save can repaint
// the page behind it without a navigation.
let repaint = null;

function settingsCard(user) {
  const settings = { ...(user.settings || {}) };

  const save = async (patch) => {
    const before = { ...settings };
    Object.assign(settings, patch);
    try {
      const res = await api.updateSettings(patch);
      if (res) {
        Object.assign(settings, res);
        auth.applyUser({ ...(auth.getUser() || {}), settings: res });
      }
    } catch (e) {
      Object.assign(settings, before);
      toast(e?.message || "Could not save that setting");
      repaint?.();
    }
  };

  const toggle = (key, label, hint) => {
    const input = el("input", { type: "checkbox" });
    input.checked = !!settings[key];
    input.onchange = () => save({ [key]: input.checked });
    return el(
      "label",
      { class: "pf-sw" },
      input,
      el("span", { class: "track" }),
      el("span", { class: "pf-sw-text" }, el("b", {}, label), el("em", {}, hint))
    );
  };

  // A native select in this window opens its list and loses it again before the
  // pointer can land on an option, so the choice is drawn here instead: one
  // button, one small menu, and the same toggle-closed behaviour as every other
  // panel in the app.
  const AUDIO = [
    ["sub", "Subtitled"],
    ["dub", "Dubbed"],
  ];

  const label = el("span");
  const chev = el("span", { class: "pf-dd-chev", html: icon("chevronDown", 14) });
  const btn = el(
    "button",
    { class: "pf-dd-btn", type: "button", "aria-haspopup": "listbox", "aria-expanded": "false" },
    label,
    chev
  );
  const menu = el("div", { class: "pf-dd-menu", role: "listbox", hidden: "" });
  const wrap = el("div", { class: "pf-dd" }, btn, menu);

  const items = AUDIO.map(([value, text]) =>
    el(
      "button",
      { class: "pf-dd-item", type: "button", role: "option", "data-value": value },
      el("span", {}, text),
      el("span", { class: "pf-dd-ok", html: icon("check", 14) })
    )
  );
  // The two options were built but never put inside the menu, so the
  // dropdown opened empty: Subtitled / Dubbed never showed.
  menu.append(...items);

  const current = () => (settings.preferred_track === "dub" ? "dub" : "sub");

  function mark() {
    label.textContent = (AUDIO.find(([v]) => v === current()) || AUDIO[0])[1];
    for (const item of items) {
      const on = item.dataset.value === current();
      item.classList.toggle("on", on);
      item.setAttribute("aria-selected", on ? "true" : "false");
    }
    btn.setAttribute("aria-expanded", menu.hidden ? "false" : "true");
    wrap.dataset.open = menu.hidden ? "false" : "true";
  }

  const close = () => { menu.hidden = true; mark(); };

  function open() {
    menu.hidden = false;
    mark();
  }

  btn.onclick = () => (menu.hidden ? open() : close());

  for (const item of items) {
    item.onclick = () => {
      const next = item.dataset.value;
      close();
      if (next !== settings.preferred_track) save({ preferred_track: next });
    };
  }

  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === "Escape" && !menu.hidden) { close(); btn.focus(); } };
  document.addEventListener("pointerdown", outside, true);
  document.addEventListener("keydown", onKey, true);
  // The page is rebuilt on every route change, so a listener that outlived the
  // card would keep calling into detached nodes.
  const observer = new MutationObserver(() => {
    if (!wrap.isConnected) {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", onKey, true);
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  mark();

  return card(
    "Playback",
    null,
    toggle("auto_play", "Auto play", "Start the episode the moment the player opens."),
    toggle("auto_next", "Auto next episode", "Roll straight into the next episode when one ends."),
    toggle("auto_skip", "Auto skip intro and outro", "Jump past the opening and ending when timestamps exist."),
    el(
      "div",
      { class: "pf-selectrow" },
      el("span", { class: "pf-sw-text" }, el("b", {}, "Preferred audio"), el("em", {}, "Which track the player opens with.")),
      wrap
    )
  );
}

/* ------------------------------- appearance ------------------------------- */

const THEME_LABELS = [
  ["auto", "Auto"],
  ["dark", "Dark"],
  ["light", "Light"],
];

function appearanceCard() {
  const seg = el("div", { class: "pf-seg", role: "group", "aria-label": "Theme" });
  const chips = THEME_LABELS.map(([value, label]) =>
    el("button", { class: "pf-seg-btn", type: "button", onclick: () => pick(value) }, label)
  );
  chips.forEach((chip, i) => (chip.dataset.value = THEME_LABELS[i][0]));

  function mark() {
    for (const chip of chips) {
      const on = chip.dataset.value === theme.getTheme();
      chip.classList.toggle("on", on);
      chip.setAttribute("aria-pressed", on ? "true" : "false");
    }
  }
  function pick(value) {
    theme.setTheme(value);
    mark();
  }

  seg.append(...chips);
  mark();

  // Only the chosen option is stored; the page repaints itself from the palette
  // the theme module already put on <html>, so nothing here has to re-render.
  return card(
    "Appearance",
    null,
    el(
      "div",
      { class: "pf-segrow" },
      el("span", { class: "pf-sw-text" }, el("b", {}, "Theme"), el("em", {}, "Auto follows your Windows setting.")),
      seg
    ),
    el("p", { class: "pf-note" }, "Kept on this computer and applied the moment you pick it.")
  );
}

/* ---------------------------------- app ---------------------------------- */

// The motion switch lives here now, not in the old sidebar popover. It
// flips the same body class and localStorage key app.js reads on startup,
// so the change applies at once and survives a restart. (Round 14: the
// "Collapse sidebar" switch is gone with the collapse behaviour itself.)
function appCard() {
  const motionToggle = (checked) => {
    document.body.classList.toggle("reduce-motion", checked);
    try {
      localStorage.setItem("anifam.reduce-motion", checked ? "1" : "0");
    } catch { /* ignore */ }
  };

  const switchRow = (checked, onChange, label, hint) => {
    const input = el("input", { type: "checkbox" });
    input.checked = checked;
    input.onchange = () => onChange(input.checked);
    return el(
      "label",
      { class: "pf-sw" },
      input,
      el("span", { class: "track" }),
      el("span", { class: "pf-sw-text" }, el("b", {}, label), el("em", {}, hint))
    );
  };

  return card(
    "App",
    null,
    switchRow(
      document.body.classList.contains("reduce-motion"),
      motionToggle,
      "Reduce motion",
      "Calmer transitions and no decorative movement."
    )
  );
}

/* --------------------------------- my data --------------------------------- */
/* Round 15 item 8: My List + watch progress live only on this PC, so they
   can be exported to a JSON backup and imported back. Export downloads
   the file; import reads one back through the file picker and merges it —
   existing entries always win, so an import can only add what is missing.
   The server already keeps the signed-in list and progress, so the backup
   is the guest data plus the two device preferences. */
function backupCard() {
  const status = el(
    "p",
    { class: "pf-note bk-status" },
    "Export before reinstalling — your list and progress do not travel with your account."
  );

  const doExport = () => {
    const data = store.exportBackup();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const a = el("a", { href: url, download: `anifam-backup-${stamp}.json` });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    const nProgress = Object.keys(data.progress).length;
    status.textContent =
      `Backup downloaded — ${data.list.length} list item${data.list.length === 1 ? "" : "s"}, ` +
      `${nProgress} progress ${nProgress === 1 ? "entry" : "entries"}.`;
  };

  const fileInput = el("input", { type: "file", accept: ".json,application/json", class: "bk-file", "aria-label": "Choose a backup file" });
  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const r = store.importBackup(data);
      const skipped = r.skippedList + r.skippedProgress;
      status.textContent =
        `Imported ${r.addedList} new list item${r.addedList === 1 ? "" : "s"} and ` +
        `${r.addedProgress} progress ${r.addedProgress === 1 ? "entry" : "entries"}` +
        (skipped ? ` — ${skipped} already here, left untouched.` : ".");
      toast("Backup imported");
    } catch (e) {
      toast(e?.message || "Could not read that backup file");
    }
  };

  return card(
    "My data",
    null,
    el(
      "p",
      { class: "pf-note" },
      "Your list and watch progress live only on this PC. Export a backup file, and import it on this PC or another to get them back."
    ),
    el(
      "div",
      { class: "bk-row" },
      el("button", { class: "btn", type: "button", onclick: doExport }, "Export backup"),
      el("button", { class: "btn", type: "button", onclick: () => fileInput.click() }, "Import backup"),
      fileInput
    ),
    status
  );
}

/* --------------------------------- about --------------------------------- */

function aboutCard() {
  return card(
    "About",
    null,
    el(
      "div",
      { class: "pf-rows" },
      // Round 10: the version is the real build version from Rust, painted
      // on render — never a hardcoded string.
      el("div", { class: "pf-row" }, el("span", {}, "Version"), el("b", { class: "version-value" }, "…")),
      el("div", { class: "pf-row" }, el("span", {}, "Design"), el("b", {}, "Glass redesign")),
      el(
        "div",
        { class: "pf-row" },
        el("span", {}, "Updates"),
        el(
          "button",
          { class: "btn small", type: "button", onclick: () => manualCheckForUpdates() },
          "Check for updates"
        )
      )
    ),
    el("p", { class: "pf-note" }, "Dark theme stays near-black and takes its colour from the cover you're playing.")
  );
}

export async function settingsView(view) {
  clear(view);

  const signedIn = auth.isSignedIn();

  function render(user) {
    clear(view);

    repaint = () => {
      if (location.hash.startsWith("#/settings")) settingsView(view);
    };

    view.append(
      el(
        "div",
        { class: "section pf" },
        el("h2", {}, "Settings"),
        el(
          "div",
          { class: "pf-cols" },
          signedIn
            ? settingsCard(user)
            : card(
                "Playback",
                null,
                el(
                  "p",
                  { class: "pf-note" },
                  "Sign in to change playback settings — your audio and autoplay choices travel with your account."
                ),
                el("button", { class: "btn primary", onclick: () => openSignIn() }, "Sign in")
              ),
          appearanceCard(),
          appCard(),
          backupCard(),
          aboutCard()
        )
      )
    );
    // The About card shows the real build version (round 10).
    paintAppVersion();
  }

  if (!signedIn) return render(null);

  // The account in storage is enough to draw the whole page, so it draws at
  // once. Blocking the first paint on the refresh is what left the profile
  // screen on a spinner for as long as a quiet mirror took to time out.
  const shown = JSON.stringify(auth.getUser() || null);
  render(auth.getUser());

  await auth.refresh();
  // The round trip can outlive the visit; do not paint over whatever the user
  // navigated to in the meantime.
  if (!location.hash.startsWith("#/settings")) return;
  if (JSON.stringify(auth.getUser() || null) !== shown) render(auth.getUser());
}

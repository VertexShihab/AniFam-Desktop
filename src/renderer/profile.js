import * as api from "./api.js";
import * as auth from "./auth.js";
import { clear, el, img, loader, toast } from "./dom.js";
import { icon } from "./icons.js";
import { closeModal, openModal, openSignIn } from "./modal.js";

// Set while the profile page is on screen, so a modal that changes the account
// can repaint the page behind it without a navigation.
let repaint = null;

const initialsOf = (user) =>
  (user?.name || user?.username || "?").trim().charAt(0).toUpperCase() || "?";

function menuItem(iconName, label, hint, onclick, { danger = false } = {}) {
  return el(
    "button",
    { class: "menu-item" + (danger ? " danger" : ""), onclick },
    el("span", { class: "mi-ico", html: icon(iconName, 16) }),
    el("span", { class: "mi-body" }, el("span", { class: "mi-label" }, label), hint ? el("span", { class: "mi-hint" }, hint) : null),
    el("span", { class: "mi-arrow", html: icon("chevronRight", 16) })
  );
}

/* --------------------------------- modal bits -------------------------------- */

function errorBox() {
  return el("div", { class: "form-error", hidden: true });
}

function setError(box, message) {
  box.textContent = message || "";
  box.hidden = !message;
}

function shell(title, subtitle, ...children) {
  return el(
    "div",
    { class: "modal", role: "dialog", "aria-modal": "true" },
    el("h2", { class: "m-title" }, title),
    subtitle ? el("p", { class: "m-sub" }, subtitle) : null,
    ...children
  );
}

function buttonRow(cancelLabel, ...extra) {
  const cancel = el("button", { class: "btn", type: "button", onclick: () => closeModal() }, cancelLabel);
  return el("div", { class: "m-row right" }, cancel, ...extra);
}

/** The server answers with the fresh user object; fall back to a local patch. */
function adoptUser(res, patch) {
  if (res && typeof res === "object" && (res.id || res.username)) return auth.applyUser(res);
  return auth.applyUser({ ...(auth.getUser() || {}), ...patch });
}

/* ------------------------------ picture picker ------------------------------ */

/** The stored picture is square, so centre-crop to one before it is uploaded. */
async function squareBlob(file, size = 512) {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  canvas
    .getContext("2d")
    .drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  bitmap.close?.();
  // Formats that carry transparency stay lossless; photographs go as JPEG.
  const type = /png|webp/.test(file.type) ? "image/png" : "image/jpeg";
  const blob = await new Promise((r) => canvas.toBlob(r, type, 0.9));
  if (!blob) throw new Error("That picture could not be read.");
  return blob;
}

export function openAvatarPicker() {
  const me = auth.getUser() || {};
  if (!auth.isSignedIn()) return openSignIn("Sign in to change your profile picture.");

  const status = el("div", { class: "av-status" });
  const note = (text, bad) => {
    status.textContent = text || "";
    status.classList.toggle("err", !!bad);
  };

  const file = el("input", { type: "file", accept: "image/png,image/jpeg,image/webp", class: "av-file" });
  const upload = el(
    "button",
    { class: "btn av-upload", type: "button", html: icon("addPhoto", 16) + "<span>Upload photo</span>" }
  );
  upload.onclick = () => file.click();

  file.onchange = async () => {
    const picked = file.files?.[0];
    file.value = "";
    if (!picked) return;
    if (!/^image\//.test(picked.type)) return note("Pick an image file.", true);
    if (picked.size > 12 * 1024 * 1024) return note("That picture is over 12 MB — pick a smaller one.", true);
    upload.disabled = true;
    note("Uploading...");
    try {
      const blob = await squareBlob(picked);
      const ext = blob.type === "image/png" ? "png" : "jpg";
      const res = await api.uploadAvatar(new File([blob], `avatar.${ext}`, { type: blob.type }));
      adoptUser(res, {});
      repaint?.();
      closeModal();
      toast("Profile picture updated");
    } catch (e) {
      note(e?.message || "Could not upload that picture.", true);
      upload.disabled = false;
    }
  };

  const grid = el("div", { class: "av-grid" }, loader("Loading pictures..."));
  const tabs = el("div", { class: "av-tabs" });
  const body = el("div", { class: "av-body" }, tabs, grid, status);

  let packs = [];
  let shown = [];

  const paintTab = (tab) => {
    shown = tab;
    for (const chip of tabs.children) chip.classList.toggle("on", chip.dataset.key === tab.key);
    grid.replaceChildren(
      ...tab.avatars.map((a) => {
        const item = el(
          "button",
          { class: "av-item" + (a.id === me.avatar_id ? " on" : ""), type: "button", title: "Use this picture" },
          img(api.assetUrl(a.url), "")
        );
        item.onclick = async () => {
          if (a.id === me.avatar_id) return closeModal();
          item.classList.add("busy");
          note("");
          try {
            const res = await api.chooseAvatar(a.id);
            adoptUser(res, { avatar: a.url, avatar_id: a.id });
            repaint?.();
            closeModal();
            toast("Profile picture updated");
          } catch (e) {
            item.classList.remove("busy");
            note(e?.message || "Could not change your picture.", true);
          }
        };
        return item;
      })
    );
  };

  (async () => {
    try {
      packs = (await api.avatarPacks())?.tabs || [];
    } catch (e) {
      grid.replaceChildren(el("div", { class: "av-status err" }, e?.message || "Could not load the gallery."));
      return;
    }
    if (!packs.length) {
      grid.replaceChildren(el("div", { class: "av-status" }, "No gallery pictures are available — upload your own."));
      return;
    }
    const current = packs.find((t) => t.avatars.some((a) => a.id === me.avatar_id)) || packs[0];
    for (const tab of packs) {
      const chip = el("button", { class: "av-tab", type: "button" }, tab.label);
      chip.dataset.key = tab.key;
      chip.onclick = () => paintTab(tab);
      tabs.append(chip);
    }
    paintTab(current);
  })();

  const modal = shell(
    "Change profile picture",
    "Pick one from the gallery or upload your own.",
    el("div", { class: "av-top" }, upload, file),
    body
  );
  modal.classList.add("wide", "av-picker");
  modal.prepend(
    el("button", {
      class: "m-x",
      type: "button",
      title: "Close",
      html: icon("close", 16),
      onclick: () => closeModal(),
    })
  );
  openModal(modal);
}

/* ------------------------------ name / username ----------------------------- */

function openNameEditor() {
  const me = auth.getUser() || {};
  const input = el("input", {
    type: "text",
    value: me.name || "",
    maxlength: 100,
    placeholder: "Your display name",
  });
  const box = errorBox();
  const save = el("button", { class: "btn primary", type: "button" }, "Save");

  save.onclick = async () => {
    const name = input.value.trim();
    if (name.length < 2 || name.length > 100) return setError(box, "Use between 2 and 100 characters.");
    if (name === me.name) return closeModal();
    setError(box, "");
    save.disabled = true;
    save.textContent = "Saving...";
    try {
      const res = await api.updateProfile(name);
      adoptUser(res, { name });
      repaint?.();
      closeModal();
      toast("Name updated");
    } catch (e) {
      setError(box, e?.message || "Could not save your name.");
      save.disabled = false;
      save.textContent = "Save";
    }
  };

  openModal(
    shell(
      "Display name",
      "This is the name people see on your comments and in the community.",
      el(
        "form",
        { onsubmit: (e) => { e.preventDefault(); save.click(); } },
        el(
          "label",
          { class: "field" },
          el("span", { class: "flabel" }, "Name"),
          input,
          el("span", { class: "fhint" }, "2–100 characters.")
        ),
        box,
        buttonRow("Cancel", save)
      )
    )
  );
  setTimeout(() => {
    input.focus();
    input.select();
  }, 40);
}

function openUsernameEditor() {
  const me = auth.getUser() || {};
  const current = me.username || "";
  const input = el("input", {
    type: "text",
    value: current,
    maxlength: 20,
    spellcheck: "false",
    autocomplete: "off",
    placeholder: "your_handle",
  });
  const note = el("div", { class: "pf-check" });
  const box = errorBox();
  const save = el("button", { class: "btn primary", type: "button" }, "Save");
  save.disabled = true;

  let timer = 0;
  let seq = 0;
  const setNote = (text, kind) => {
    note.textContent = text || "";
    note.className = "pf-check" + (kind ? " " + kind : "");
  };

  input.oninput = () => {
    // The server allows no spaces anywhere in a handle, so don't let one in.
    const cleaned = input.value.replace(/\s+/g, "").toLowerCase();
    if (cleaned !== input.value) input.value = cleaned;
    save.disabled = true;
    clearTimeout(timer);
    const value = cleaned.trim();
    if (!value || value === current) return setNote("");
    setNote("Checking...", "wait");
    const mine = ++seq;
    // Debounced: a check on every keystroke would hammer the endpoint.
    timer = setTimeout(async () => {
      try {
        const res = await api.usernameCheck(value);
        if (mine !== seq) return;
        if (res?.available) {
          setNote(`@${value} is available.`, "ok");
          save.disabled = false;
        } else {
          setNote(res?.message || "That username is taken.", "bad");
        }
      } catch (e) {
        if (mine === seq) setNote(e?.message || "Could not check that username.", "bad");
      }
    }, 400);
  };

  save.onclick = async () => {
    const username = input.value.trim();
    if (!username || username === current) return;
    setError(box, "");
    save.disabled = true;
    save.textContent = "Saving...";
    try {
      const res = await api.updateUsername(username);
      adoptUser(res, { username });
      repaint?.();
      closeModal();
      toast("Username updated");
    } catch (e) {
      setError(box, e?.message || "Could not save that username.");
      save.disabled = false;
      save.textContent = "Save";
    }
  };

  openModal(
    shell(
      "Username",
      "Your handle on anifam.net. People can use it to find you.",
      el(
        "form",
        { onsubmit: (e) => { e.preventDefault(); save.click(); } },
        el(
          "label",
          { class: "field" },
          el("span", { class: "flabel" }, "Your handle"),
          input,
          el(
            "span",
            { class: "fhint" },
            "3–20 letters, numbers or _, starting with a letter. No spaces, no double or trailing _."
          )
        ),
        note,
        box,
        buttonRow("Cancel", save)
      )
    )
  );
  setTimeout(() => {
    input.focus();
    input.select();
    input.dispatchEvent(new Event("input"));
  }, 40);
}

/* ---------------------------------- sign out -------------------------------- */

function confirmSignOut() {
  const confirm = el("button", { class: "btn primary", type: "button" }, "Sign out");
  confirm.onclick = () => {
    closeModal();
    auth.signOut();
    toast("Signed out");
    location.hash = "#/";
  };
  openModal(
    shell(
      "Sign out?",
      "Your list and progress stay on your account — you can sign back in any time.",
      buttonRow("Cancel", confirm)
    )
  );
}

/* ---------------------------------- guest ---------------------------------- */

function guestCard(onSignIn) {
  const perks = [
    "Your anime list, synced with anifam.net",
    "Watch progress that follows you between devices",
    "Episodes downloaded for offline watching",
    "ZRC points and ranks",
  ];
  return el(
    "div",
    { class: "guest-card" },
    el("div", { class: "gc-avatar", html: icon("users", 24) }),
    el("h2", {}, "You're browsing as a guest"),
    el("p", {}, "Sign in to keep your list, earn ZRC points and download episodes."),
    el(
      "ul",
      { class: "gc-perks" },
      perks.map((p) => el("li", { html: icon("check", 14) + `<span>${p}</span>` }))
    ),
    el("button", { class: "btn primary", onclick: onSignIn }, "Sign in")
  );
}

/* ------------------------------- signed in ------------------------------- */

function pen(title, onclick) {
  return el("button", { class: "pf-pen", type: "button", title, html: icon("edit", 16), onclick });
}

function stat(value, label) {
  return el("div", { class: "pf-stat" }, el("b", {}, value), el("span", {}, label));
}

function heroCard(user) {
  const avatar = user.avatar ? api.assetUrl(user.avatar) : null;
  const zrc = user.zrc || {};
  const ent = user.entitlements || {};
  const dl = ent.downloads || {};

  return el(
    "section",
    { class: "pf-hero" },
    el("div", { class: "pf-cover" }),
    el(
      "div",
      { class: "pf-id" },
      el(
        "button",
        {
          class: "pf-face",
          type: "button",
          title: "Change profile picture",
          onclick: () => openAvatarPicker(),
        },
        avatar
          ? img(avatar, user.name || "", "ac-avatar")
          : el("div", { class: "ac-avatar fallback" }, initialsOf(user)),
        el("span", { class: "pf-badge", html: icon("camera", 14) })
      ),
      el(
        "div",
        { class: "pf-name" },
        el(
          "div",
          { class: "pf-field" },
          el("h2", {}, user.name || "Member"),
          pen("Change your display name", () => openNameEditor())
        ),
        el(
          "div",
          { class: "pf-field" },
          el("span", { class: "ac-handle" }, "@" + (user.username || "")),
          pen("Change your username", () => openUsernameEditor())
        )
      ),
      el(
        "div",
        { class: "pf-tags" },
        el("span", { class: "pf-tier" }, ent.tier || "member"),
        user.is_staff ? el("span", { class: "pill" }, "Staff") : null
      )
    ),
    el(
      "div",
      { class: "pf-stats" },
      stat((zrc.points ?? 0).toLocaleString(), "ZRC points"),
      stat(zrc.rank?.name || "—", "Rank"),
      stat(dl.enabled === false ? "Off" : `${dl.max_quality || 1080}p`, "Download quality")
    ),
    rankBlock(user)
  );
}

function rankBlock(user) {
  const zrc = user.zrc || {};
  const points = zrc.points ?? 0;
  const next = zrc.next_rank;
  // `points_needed` is the gap still to close, so the whole rung is worth the
  // points already earned plus the ones still missing.
  const total = next ? points + (next.points_needed || 0) : 0;
  const pct = total > 0 ? Math.max(0, Math.min(100, (points / total) * 100)) : 100;
  return el(
    "div",
    { class: "pf-rank" },
    el(
      "div",
      { class: "rank-top" },
      el("span", {}, next ? `Next rank · ${next.name}` : "Top rank reached"),
      el(
        "b",
        {},
        next ? `${(next.points_needed || 0).toLocaleString()} ZRC to go` : `${points.toLocaleString()} ZRC`
      )
    ),
    el("div", { class: "bar" }, el("i", { style: `width:${pct}%` }))
  );
}

export function card(title, badge, ...body) {
  return el(
    "section",
    { class: "pf-card" },
    el(
      "div",
      { class: "pf-card-head" },
      el("h3", {}, title),
      badge ? el("span", { class: "pill" }, badge) : null
    ),
    el("div", { class: "pf-card-body" }, ...body)
  );
}

function benefitsCard(user) {
  const ent = user.entitlements || {};
  const dl = ent.downloads || {};
  const pm = ent.premium || {};

  const rows = [
    ["Downloads to watch offline", dl.enabled === false ? "Not available" : `Up to ${dl.max_quality || 1080}p`],
    ["Downloads kept for", dl.keep_days ? `${dl.keep_days} days` : "No limit"],
    ["Downloads at once", dl.max_active ? `${dl.max_active} episodes` : "As many as you like"],
  ];
  const perks = [
    ["custom_avatar", "Your own profile picture"],
    ["backup_servers", "Backup servers"],
    ["community", "Community posts"],
    ["watch2gether", "Watch together"],
  ];

  return card(
    "Benefits",
    ent.tier || "member",
    el(
      "div",
      { class: "pf-rows" },
      rows.map(([k, v]) => el("div", { class: "pf-row" }, el("span", {}, k), el("b", {}, v)))
    ),
    el(
      "div",
      { class: "pf-perks" },
      perks.map(([key, label]) =>
        el(
          "div",
          { class: "pf-perk" + (pm[key] ? " on" : "") },
          el("span", { class: "pf-tick", html: icon(pm[key] ? "check" : "lock", 12) }),
          el("span", {}, label)
        )
      )
    ),
    el(
      "p",
      { class: "pf-note" },
      "The more you watch and take part, the higher your rank, and higher ranks unlock perks."
    )
  );
}

/* ------------------------------ creator card ------------------------------ */

const CREATOR = {
  name: "Md Asaduzzaman Shihab",
};

function creatorCard() {
  return el(
    "section",
    { class: "pf-maker" },
    el("div", { class: "mk-cover" }),
    el(
      "div",
      { class: "mk-top" },
      img("creator.jpg", "", "mk-face"),
      el(
        "div",
        { class: "mk-text" },
        el("span", { class: "mk-kicker" }, "Windows app by"),
        el("b", {}, CREATOR.name)
      )
    ),
    el(
      "p",
      { class: "mk-about" },
      "AniFam brings the anifam.net catalogue to your desktop — browsing, playback and offline downloads, without the browser."
    )
  );
}

/* --------------------------------- view ---------------------------------- */

export async function profileView(view) {
  clear(view);

  const signedIn = auth.isSignedIn();

  function render(user) {
    clear(view);

    if (!signedIn) {
      repaint = null;
      view.append(
        el(
          "div",
          { class: "pf pf-guest" },
          guestCard(() => openSignIn()),
          el(
            "div",
            { class: "menu" },
            menuItem("bookmark", "My List", "Saved shows, kept on this computer", () => (location.hash = "#/mylist")),
            menuItem("download", "Downloads", "Episodes saved for offline watching", () => (location.hash = "#/downloads")),
            menuItem("film", "Genres", "Browse the catalogue by genre", () => (location.hash = "#/genres")),
            menuItem("users", "Community", "Posts and live chat", () => (location.hash = "#/community"))
          ),
          creatorCard()
        )
      );
      return;
    }

    repaint = () => {
      if (location.hash.startsWith("#/profile")) profileView(view);
    };

    view.append(
      el(
        "div",
        { class: "section pf" },
        heroCard(user),
        el("div", { class: "pf-cols" }, benefitsCard(user), creatorCard()),
        el(
          "div",
          { class: "menu" },
          menuItem("bookmark", "My List", "Synced with anifam.net", () => (location.hash = "#/mylist")),
          menuItem("download", "Downloads", "Episodes saved for offline watching", () => (location.hash = "#/downloads")),
          menuItem("users", "Community", "Posts and live chat", () => (location.hash = "#/community")),
          menuItem("bolt", "Notifications", "Replies, mentions and new episodes", async () => {
            try {
              const { count } = await api.unreadCount();
              toast(count ? `${count} unread notification${count === 1 ? "" : "s"}` : "No unread notifications");
            } catch {
              toast("Could not load notifications");
            }
          }),
          menuItem("arrowLeft", "Sign out", user?.username ? "@" + user.username : null, () => confirmSignOut(), {
            danger: true,
          })
        ),
        el(
          "p",
          { class: "muted small-note" },
          "Your list and watch progress sync to anifam.net, so any device you sign in on picks up where you left off."
        )
      )
    );
  }

  if (!signedIn) return render(null);

  // The account in storage is enough to draw the whole page, so it draws at
  // once. Blocking the first paint on the refresh is what left this screen on a
  // spinner for as long as a quiet mirror took to time out.
  const shown = JSON.stringify(auth.getUser() || null);
  render(auth.getUser());

  await auth.refresh();
  // The round trip can outlive the visit; do not paint over whatever the user
  // navigated to in the meantime.
  if (!location.hash.startsWith("#/profile")) return;
  if (JSON.stringify(auth.getUser() || null) !== shown) render(auth.getUser());
}

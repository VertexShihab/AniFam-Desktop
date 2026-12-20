// Round 22 item 19 — gamepad support.
//
// Couch control for the whole app with a standard-mapping pad (Xbox /
// DualShock / DualSense layout indices):
//
//   Browsing (player closed)
//     D-pad / left stick   spatial focus navigation (nearest neighbour)
//     A                    activate the focused element (real click)
//     B / Back(8)          goBack()
//     LB / RB              cycle sidebar sections (incl. Settings)
//     Y                    open + focus search
//     Start                Settings
//   Player open
//     A                    play / pause
//     B                    exit fullscreen first, else close player
//     D-pad left / right   seek -10s / +10s (hold repeats)
//     D-pad up / down      volume +5% / -5% (hold repeats)
//     LB / RB              previous / next episode
//     X                    subtitles toggle      Y   settings sheet
//     Start                fullscreen toggle
//   Mini player: A play/pause, B close, everything else ignored.
//   Modal open: D-pad/A are scoped to the modal; B dismisses it
//     (Escape keydown, which modal.js already handles, then goBack()).
//   Right stick, triggers and stick-clicks are intentionally unassigned.
//
// Cost is zero with no pad attached: the rAF poll loop only runs while at
// least one gamepad is connected. Focus is real DOM focus plus a bolder
// .gp-focus ring (styles-r22-shell.css); moving the mouse clears the ring
// so pad and pointer never fight over what looks selected.
//
// The coordinator wires this up in app.js:
//   import { initGamepad } from "./gamepad.js";
//   initGamepad({ isPlayerOpen, isMini, playerToggle, playerSeek,
//     playerVolume, playerNext, playerPrev, playerFullscreen,
//     playerClose, playerSubs, playerSettings, goBack });
// Every api member is optional-chained; missing ones simply no-op (the
// player-open check falls back to #player-root's hidden attribute).

const BTN = {
  a: 0, b: 1, x: 2, y: 3, lb: 4, rb: 5, back: 8, start: 9,
  up: 12, down: 13, left: 14, right: 15,
};
const DIRS = ["up", "down", "left", "right"];
const REPEAT_DELAY = 350; // ms before a held direction starts repeating
const REPEAT_EVERY = 120; // ms between repeats after that
const STICK_ON = 0.35; // deadzone: stick counts as a direction past this
const STICK_OFF = 0.25; // …and releases below this (hysteresis, no flicker)

const FOCUS_SEL =
  'a[href], button, input, select, textarea, [tabindex], .pf-sw, [data-nav]';

let api = {};
let rafId = 0;
let initialised = false;
let gpEl = null; // element currently wearing .gp-focus
const controlState = new Map(); // id -> { down, nextRepeat }
const stickDir = { x: 0, y: 0 }; // -1 / 0 / 1 per axis, hysteresis applied
let lastMouse = null;

/* ------------------------------ focus ring ------------------------------ */

function clearRing() {
  // Sweep rather than trusting gpEl alone: nothing else should ever add
  // the class, but a stale ring with no pad attached is the worst look.
  document.querySelectorAll(".gp-focus").forEach((el) => el.classList.remove("gp-focus"));
  gpEl = null;
}

function focusEl(el) {
  if (!el) return;
  if (gpEl && gpEl !== el) gpEl.classList.remove("gp-focus");
  gpEl = el;
  el.classList.add("gp-focus");
  // preventScroll: scrollIntoView below does the moving, minimally
  // (block/inline "nearest" never yanks an already-visible element).
  el.focus?.({ preventScroll: true });
  el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function isVisible(el) {
  if (el.disabled || el.closest("[hidden]")) return false;
  if (el.getAttribute("tabindex") === "-1") return false;
  if (el.tagName === "INPUT" && ["hidden", "checkbox", "radio", "file"].includes(el.type)) {
    return false; // switches are reached via their .pf-sw label instead
  }
  if (el.closest(".win-controls")) return false; // never pad-focus window chrome
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const cs = getComputedStyle(el);
  return cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0";
}

function focusables(scope) {
  return [...scope.querySelectorAll(FOCUS_SEL)].filter((el) => {
    if (!isVisible(el)) return false;
    // Browsing scope is the whole document: keep the pad out of the
    // (closed) player's internals, any closed modal, and the settings
    // sheet (its own context scopes to the sheet while it is open).
    if (scope === document) {
      if (el.closest("#player-root") || el.closest("#modal-root") || el.closest(".stg-overlay")) return false;
    }
    return true;
  });
}

// Nearest neighbour in `dir` from `from`'s centre. Primary-axis distance
// dominates; perpendicular offset is penalised so "right" from a card
// lands on the next card in the row, not a button two rows down that
// happens to start a few px further right.
function neighbour(from, dir, candidates) {
  const fr = from.getBoundingClientRect();
  const fx = fr.left + fr.width / 2;
  const fy = fr.top + fr.height / 2;
  let best = null;
  let bestScore = Infinity;
  for (const el of candidates) {
    if (el === from) continue;
    const r = el.getBoundingClientRect();
    const dx = r.left + r.width / 2 - fx;
    const dy = r.top + r.height / 2 - fy;
    let primary;
    let perp;
    if (dir === "right") { primary = dx; perp = Math.abs(dy); }
    else if (dir === "left") { primary = -dx; perp = Math.abs(dy); }
    else if (dir === "down") { primary = dy; perp = Math.abs(dx); }
    else { primary = -dy; perp = Math.abs(dx); }
    if (primary < 4) continue; // must actually lie that way
    // Overlapping on the perpendicular axis reads as "same row/column":
    // forgive most of the offset so tall cards don't lose to small chips.
    const overlap =
      dir === "left" || dir === "right"
        ? Math.max(0, Math.min(fr.bottom, r.bottom) - Math.max(fr.top, r.top))
        : Math.max(0, Math.min(fr.right, r.right) - Math.max(fr.left, r.left));
    const score = primary + Math.max(0, perp - overlap / 2) * 2.5;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  return best;
}

function moveFocus(dir, scope) {
  const candidates = focusables(scope);
  if (!candidates.length) return;
  const active = document.activeElement;
  const from =
    (gpEl?.isConnected && candidates.includes(gpEl) && gpEl) ||
    (candidates.includes(active) && active) ||
    null;
  if (!from) {
    // First pad press of a page: land on the first thing in the view
    // (or the modal's first control), not the sidebar logo.
    const inView = candidates.find((el) => el.closest("#view")) || candidates[0];
    focusEl(inView);
    return;
  }
  const next = neighbour(from, dir, candidates);
  if (next) focusEl(next);
}

function activateFocused(scope) {
  const candidates = focusables(scope);
  const el =
    (gpEl?.isConnected && candidates.includes(gpEl) && gpEl) ||
    (candidates.includes(document.activeElement) && document.activeElement) ||
    null;
  if (!el) { moveFocus("down", scope); return; }
  focusEl(el);
  el.click?.();
  // Activating often navigates, which rebuilds #view and drops focus to
  // <body>. If the pad's element vanished, land on the new page's first
  // focusable so the next D-pad press continues from somewhere sensible.
  // (Only when a pad is still driving — checked via rafId.)
  setTimeout(() => {
    if (!rafId || (gpEl?.isConnected && document.contains(gpEl))) return;
    if (context() !== "browse") return;
    const next = focusables(document).find((n) => n.closest("#view"));
    if (next) focusEl(next);
    else clearRing();
  }, 80);
}

/* ------------------------------- contexts ------------------------------- */

function modalRoot() {
  const root = document.getElementById("modal-root");
  return root && !root.hidden && root.childElementCount ? root : null;
}

function playerOpen() {
  if (typeof api.isPlayerOpen === "function") return !!api.isPlayerOpen();
  const root = document.getElementById("player-root");
  return !!root && !root.hidden;
}

function settingsRoot() {
  const root = document.querySelector(".stg-overlay:not(.closing)");
  return root && root.querySelector(".stg-sheet") ? root : null;
}

// "modal" wins over "player": a dialog over the video still owns the
// pad. The settings sheet sits under both (sign-in opens over it).
function context() {
  if (modalRoot()) return "modal";
  if (playerOpen()) return api.isMini?.() ? "mini" : "player";
  if (settingsRoot()) return "settings";
  return "browse";
}

function cycleNav(step) {
  const links = [...document.querySelectorAll("#nav a[data-nav]")];
  const settings = document.getElementById("settings-btn");
  const sections = settings ? [...links, settings] : links;
  if (!sections.length) return;
  const hash = location.hash || "#/";
  let i = sections.findIndex(
    (el) => el.dataset?.nav && (el.dataset.nav === hash || hash.startsWith(el.dataset.nav + "/"))
  );
  if (i < 0 && hash.startsWith("#/settings")) i = sections.length - 1;
  const next = sections[(i + step + sections.length) % sections.length] || sections[0];
  focusEl(next);
  next.click?.();
}

function focusSearch() {
  const form = document.getElementById("searchform");
  const box = document.getElementById("searchbox");
  if (!box) return;
  if (form && !form.classList.contains("open")) {
    // The magnifier toggle opens the bar and focuses the input itself.
    document.getElementById("search-toggle")?.click();
  }
  focusEl(box);
}

function dismissModal() {
  // modal.js closes on Escape; dispatch one so its own teardown runs.
  // goBack() is the fallback for a modal that ignores Escape.
  const before = modalRoot();
  document.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
  );
  if (before && modalRoot() === before) api.goBack?.();
}

function fire(id) {
  const ctx = context();
  if (ctx === "modal") {
    if (DIRS.includes(id)) moveFocus(id, modalRoot());
    else if (id === "a") activateFocused(modalRoot());
    else if (id === "b" || id === "back") dismissModal();
    return;
  }
  if (ctx === "settings") {
    // The pad stays in the sheet; B is Esc, one layer at a time
    // (a dropdown or search text first, then the sheet itself).
    if (DIRS.includes(id)) moveFocus(id, settingsRoot());
    else if (id === "a") activateFocused(settingsRoot());
    else if (id === "b" || id === "back") dismissModal();
    return;
  }
  if (ctx === "mini") {
    if (id === "a") api.playerToggle?.();
    else if (id === "b") api.playerClose?.();
    return;
  }
  if (ctx === "player") {
    switch (id) {
      case "a": api.playerToggle?.(); break;
      case "b":
        // Fullscreen first: B backs out one layer at a time, like Esc.
        if (document.fullscreenElement) document.exitFullscreen?.().catch?.(() => {});
        else api.playerClose?.();
        break;
      case "left": api.playerSeek?.(-10); break;
      case "right": api.playerSeek?.(10); break;
      case "up": api.playerVolume?.(0.05); break;
      case "down": api.playerVolume?.(-0.05); break;
      case "lb": api.playerPrev?.(); break;
      case "rb": api.playerNext?.(); break;
      case "x": api.playerSubs?.(); break;
      case "y": api.playerSettings?.(); break;
      case "start": api.playerFullscreen?.(); break;
      default: break;
    }
    return;
  }
  // Browsing.
  if (DIRS.includes(id)) moveFocus(id, document);
  else if (id === "a") activateFocused(document);
  else if (id === "b" || id === "back") api.goBack?.();
  else if (id === "lb") cycleNav(-1);
  else if (id === "rb") cycleNav(1);
  else if (id === "y") focusSearch();
  else if (id === "start") {
    const btn = document.getElementById("settings-btn");
    if (btn) { focusEl(btn); btn.click(); }
    else location.hash = "#/settings";
  }
  // X is unassigned while browsing.
}

/* ------------------------------ poll loop ------------------------------- */

function axisDir(value, prev) {
  if (value > STICK_ON) return 1;
  if (value < -STICK_ON) return -1;
  if (Math.abs(value) < STICK_OFF) return 0;
  return prev; // between thresholds: keep the previous direction
}

function poll(now) {
  rafId = requestAnimationFrame(poll);
  const pads = navigator.getGamepads?.() || [];
  const pad = [...pads].find((p) => p && p.connected);
  if (!pad) { stopLoop(); return; }

  stickDir.x = axisDir(pad.axes[0] || 0, stickDir.x);
  stickDir.y = axisDir(pad.axes[1] || 0, stickDir.y);

  const down = {
    left: !!pad.buttons[BTN.left]?.pressed || stickDir.x < 0,
    right: !!pad.buttons[BTN.right]?.pressed || stickDir.x > 0,
    up: !!pad.buttons[BTN.up]?.pressed || stickDir.y < 0,
    down: !!pad.buttons[BTN.down]?.pressed || stickDir.y > 0,
  };
  for (const id of ["a", "b", "x", "y", "lb", "rb", "back", "start"]) {
    down[id] = !!pad.buttons[BTN[id]]?.pressed;
  }

  for (const [id, isDown] of Object.entries(down)) {
    const state = controlState.get(id) || { down: false, nextRepeat: 0 };
    if (isDown && !state.down) {
      fire(id);
      state.nextRepeat = now + REPEAT_DELAY;
    } else if (isDown && DIRS.includes(id) && now >= state.nextRepeat) {
      fire(id);
      state.nextRepeat = now + REPEAT_EVERY;
    }
    state.down = isDown;
    controlState.set(id, state);
  }
}

function startLoop() {
  if (rafId) return;
  controlState.clear();
  stickDir.x = 0;
  stickDir.y = 0;
  rafId = requestAnimationFrame(poll);
}

function stopLoop() {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = 0;
  controlState.clear();
  clearRing();
}

function anyPad() {
  return [...(navigator.getGamepads?.() || [])].some((p) => p && p.connected);
}

/**
 * Start listening for a gamepad. Safe to call once at boot; calling again
 * just swaps the api. Returns a dispose function.
 */
function onConnected() {
  startLoop();
  window.dispatchEvent(new CustomEvent("anifam:gamepad", { detail: { connected: true } }));
}

function onDisconnected() {
  if (!anyPad()) stopLoop();
  window.dispatchEvent(
    new CustomEvent("anifam:gamepad", { detail: { connected: anyPad() } })
  );
}

// Focus arriving from outside the pad (Tab, a click, app code focusing
// the search box) becomes the pad's starting point, so the next D-pad/A
// acts on what the user is actually looking at — without painting the
// ring until the pad itself moves. focusEl() sets gpEl before calling
// focus(), so pad-driven focusin is recognised and left alone.
function onFocusIn(e) {
  if (e.target instanceof Element && e.target !== gpEl) {
    gpEl?.classList.remove("gp-focus");
    gpEl = e.target;
  }
}

// The pointer taking over clears the pad ring. Small movements are
// ignored: page scroll under a stationary mouse also fires mousemove,
// and that must not steal the ring mid-navigation.
function onMouseMove(e) {
  if (lastMouse && Math.hypot(e.clientX - lastMouse.x, e.clientY - lastMouse.y) > 4) {
    clearRing();
  }
  lastMouse = { x: e.clientX, y: e.clientY };
}

export function initGamepad(nextApi = {}) {
  api = nextApi || {};
  if (initialised) return disposeGamepad;
  initialised = true;

  window.addEventListener("gamepadconnected", onConnected);
  window.addEventListener("gamepaddisconnected", onDisconnected);
  window.addEventListener("mousemove", onMouseMove, { passive: true });
  window.addEventListener("focusin", onFocusIn);

  if (anyPad()) startLoop(); // pad was already attached before boot
  return disposeGamepad;
}

export function disposeGamepad() {
  stopLoop();
  window.removeEventListener("gamepadconnected", onConnected);
  window.removeEventListener("gamepaddisconnected", onDisconnected);
  window.removeEventListener("mousemove", onMouseMove);
  window.removeEventListener("focusin", onFocusIn);
  initialised = false;
}

/** True while the poll loop is running (a pad is attached). */
export function gamepadActive() {
  return !!rafId;
}

import * as auth from "./auth.js";
import { clear, el, providerBadge, toast } from "./dom.js";

const root = document.getElementById("modal-root");
const PROVIDERS = ["google", "discord", "mal", "anilist"];

let afterAuth = null;

export function closeModal() {
  root.hidden = true;
  clear(root);
  document.removeEventListener("keydown", onKey);
  const done = afterAuth;
  afterAuth = null;
  done?.(auth.isSignedIn());
}

function onKey(e) {
  if (e.key === "Escape") closeModal();
}

export function openModal(node, { onDone = null } = {}) {
  afterAuth = onDone;
  clear(root);
  root.append(
    el(
      "div",
      {
        class: "modal-backdrop",
        onclick: (e) => {
          if (e.target.classList.contains("modal-backdrop")) closeModal();
        },
      },
      node
    )
  );
  root.hidden = false;
  document.addEventListener("keydown", onKey);
}

/* ------------------------------- form bits ------------------------------- */

function field(label, input, hint) {
  return el(
    "label",
    { class: "field" },
    el("span", { class: "flabel" }, label),
    input,
    hint ? el("span", { class: "fhint" }, hint) : null
  );
}

function passwordInput(props = {}) {
  const input = el("input", { type: "password", autocomplete: "current-password", ...props });
  const toggle = el(
    "button",
    {
      type: "button",
      class: "reveal",
      title: "Show password",
      onclick: () => {
        const hidden = input.type === "password";
        input.type = hidden ? "text" : "password";
        toggle.textContent = hidden ? "Hide" : "Show";
        input.focus();
      },
    },
    "Show"
  );
  return { wrap: el("div", { class: "input-row" }, input, toggle), input };
}

function errorBox() {
  return el("div", { class: "form-error", hidden: true });
}

function setError(box, message) {
  box.textContent = message || "";
  box.hidden = !message;
}

function submitButton(label) {
  return el("button", { class: "btn primary wide", type: "submit" }, label);
}

async function run(btn, label, box, fn) {
  setError(box, "");
  btn.disabled = true;
  btn.textContent = "Please wait…";
  try {
    await fn();
  } catch (e) {
    setError(box, e?.message || "That didn't work. Please try again.");
    return false;
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
  return true;
}

/* --------------------------------- shell --------------------------------- */

function shell(title, subtitle, ...children) {
  return el(
    "div",
    { class: "modal", role: "dialog", "aria-modal": "true" },
    el("h2", { class: "m-title" }, title),
    subtitle ? el("p", { class: "m-sub" }, subtitle) : null,
    ...children
  );
}

/* ------------------------------- social row ------------------------------ */

function socialRow(box) {
  const text = el("span", { class: "sw-text" });
  const stop = el("button", { class: "btn small", type: "button" }, "Cancel");
  stop.onclick = () => window.desktop?.socialCancel?.();
  // `hidden` on a flex container loses to `display: flex`, hence the CSS rule.
  const waiting = el("div", { class: "social-wait", hidden: true }, el("i", { class: "spinner" }), text, stop);

  const buttons = PROVIDERS.map((id) => {
    const label = auth.providerLabel(id);
    const b = el(
      "button",
      { class: "social", type: "button" },
      providerBadge(id),
      el("span", {}, `Continue with ${label}`)
    );
    b.onclick = async () => {
      setError(box, "");
      for (const other of buttons) other.disabled = true;
      b.classList.add("busy");
      text.textContent = `Waiting for ${label} — finish signing in in your browser.`;
      waiting.hidden = false;
      try {
        await auth.signInWith(id);
        closeModal();
        toast(`Signed in as ${auth.getUser()?.name || auth.getUser()?.username}`);
      } catch (e) {
        // A cancel is something the user just asked for; saying so again is noise.
        if (e?.code !== "cancelled") setError(box, e?.message || "Sign-in didn't complete. Please try again.");
      } finally {
        for (const other of buttons) other.disabled = false;
        b.classList.remove("busy");
        waiting.hidden = true;
      }
    };
    return b;
  });

  return el("div", {}, el("div", { class: "socials" }, buttons), waiting);
}

function divider(text) {
  return el("div", { class: "divider" }, el("span", {}, text));
}

/* -------------------------------- sign in -------------------------------- */

export function openSignIn(message) {
  const login = el("input", { type: "text", autocomplete: "username", placeholder: "you@example.com" });
  const pass = passwordInput({ placeholder: "Your password" });
  const box = errorBox();
  const btn = submitButton("Sign in");

  const form = el(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        if (!login.value.trim() || !pass.input.value) {
          setError(box, "Enter your email or username and your password.");
          return;
        }
        const ok = await run(btn, "Sign in", box, () => auth.signIn(login.value.trim(), pass.input.value));
        if (ok) {
          closeModal();
          toast(`Signed in as ${auth.getUser()?.name || login.value.trim()}`);
        }
      },
    },
    box,
    field("Email or username", login),
    field("Password", pass.wrap),
    el(
      "div",
      { class: "m-row right" },
      el("a", { class: "link", href: "#", onclick: (e) => { e.preventDefault(); openForgot(); } }, "Forgot password?")
    ),
    btn
  );

  openModal(
    shell(
      "Sign in",
      message || "Use your anifam.net account",
      form,
      divider("or continue with"),
      socialRow(box),
      el(
        "p",
        { class: "m-foot" },
        el("a", { class: "link", href: "#", onclick: (e) => { e.preventDefault(); openRegister(); } }, "Create an account")
      )
    )
  );
  setTimeout(() => login.focus(), 40);
}

/* -------------------------------- register ------------------------------- */

export function openRegister() {
  const name = el("input", { type: "text", autocomplete: "nickname", placeholder: "How you appear to others" });
  const email = el("input", { type: "email", autocomplete: "email", placeholder: "you@example.com" });
  const pass = passwordInput({ autocomplete: "new-password", placeholder: "At least 8 characters" });
  const confirm = passwordInput({ autocomplete: "new-password", placeholder: "Repeat your password" });
  const box = errorBox();
  const btn = submitButton("Create account");

  const form = el(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        const name_ = name.value.trim();
        if (name_.length < 2 || name_.length > 100) return setError(box, "Your name must be 2–100 characters.");
        if (!/^\S+@\S+\.\S+$/.test(email.value.trim())) return setError(box, "Enter a valid email address.");
        if (pass.input.value.length < 8) return setError(box, "Use at least 8 characters for your password.");
        if (pass.input.value !== confirm.input.value) return setError(box, "Passwords don't match.");

        const ok = await run(btn, "Create account", box, () =>
          auth.signUp({
            name: name_,
            email: email.value.trim(),
            password: pass.input.value,
            passwordConfirmation: confirm.input.value,
          })
        );
        if (ok) {
          closeModal();
          toast(`Welcome, ${auth.getUser()?.name || name_}`);
        }
      },
    },
    box,
    field("Display name", name, "2–100 characters. Shown on your comments and in the community."),
    field("Email", email),
    field("Password", pass.wrap),
    field("Confirm password", confirm.wrap),
    btn
  );

  openModal(
    shell(
      "Create account",
      "Join anifam.net to sync your list and progress",
      form,
      divider("or continue with"),
      socialRow(box),
      el(
        "p",
        { class: "m-foot" },
        el("a", { class: "link", href: "#", onclick: (e) => { e.preventDefault(); openSignIn(); } }, "Already have an account? Sign in")
      )
    )
  );
  setTimeout(() => name.focus(), 40);
}

/* --------------------------------- forgot -------------------------------- */

export function openForgot() {
  const login = el("input", { type: "text", autocomplete: "username", placeholder: "you@example.com" });
  const box = errorBox();
  const btn = submitButton("Send reset link");

  const form = el(
    "form",
    {
      onsubmit: async (e) => {
        e.preventDefault();
        if (!login.value.trim()) return setError(box, "Enter your email or username.");
        await run(btn, "Send reset link", box, () => auth.sendReset(login.value.trim()));
        // The server never reveals whether the account exists, so neither do we.
        openModal(
          shell(
            "Check your inbox",
            "If an account exists, a reset link is on its way.",
            el(
              "p",
              { class: "m-foot" },
              el("a", { class: "link", href: "#", onclick: (e) => { e.preventDefault(); openSignIn(); } }, "Back to sign in")
            )
          )
        );
      },
    },
    box,
    field("Email or username", login),
    btn
  );

  openModal(
    shell("Reset password", "Enter your email or username and we'll send you a reset link.", form)
  );
  setTimeout(() => login.focus(), 40);
}

/* ------------------------- sign-in-required prompt ------------------------ */

export function requireSignIn(message) {
  openSignIn(message || "Sign in to save anime to your list, sync progress and get new-episode alerts.");
}

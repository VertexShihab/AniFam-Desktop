import * as api from "./api.js";

const UKEY = "anifam.user";
const DKEY = "anifam.device";

let user = readUser();
const listeners = new Set();

function readUser() {
  try {
    return JSON.parse(localStorage.getItem(UKEY)) || null;
  } catch {
    return null;
  }
}

function emit() {
  for (const fn of listeners) {
    try {
      fn();
    } catch {
      /* a broken listener must not break the session */
    }
  }
}

export function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const isSignedIn = () => !!api.getToken();
export const getUser = () => user;

/** Stable per-install name the server records against the session. */
export function deviceName() {
  let name = localStorage.getItem(DKEY);
  if (!name) {
    const id = Array.from(crypto.getRandomValues(new Uint8Array(4)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    name = `AniFam Desktop ${id}`;
    localStorage.setItem(DKEY, name);
  }
  return name;
}

function adopt(auth) {
  if (!auth?.token) throw new Error("The server did not return a session token.");
  api.setToken(auth.token);
  user = auth.user || null;
  if (user) localStorage.setItem(UKEY, JSON.stringify(user));
  emit();
  return user;
}

export function signOut({ notifyServer = true } = {}) {
  if (notifyServer && isSignedIn()) api.logout().catch(() => {});
  api.setToken(null);
  user = null;
  localStorage.removeItem(UKEY);
  emit();
}

export async function signIn(login, password) {
  return adopt(await api.login(login, password, deviceName(), null));
}

export async function signUp({ name, email, password, passwordConfirmation }) {
  return adopt(
    await api.register({ name, email, password, passwordConfirmation, deviceName: deviceName(), captchaToken: null })
  );
}

export async function sendReset(login) {
  return api.forgotPassword(login, null);
}

/** Store the user object the server just handed back from a profile edit. */
export function applyUser(next) {
  if (!next) return user;
  user = next;
  localStorage.setItem(UKEY, JSON.stringify(user));
  emit();
  return user;
}

/** Pull fresh profile data (ZRC balance, avatar, role) after a session starts.
 *  Only emits when the user object actually changed: the old code emitted on
 *  every refresh, and app.js re-routed on every emit, so opening the profile
 *  rebuilt the whole page (with its fade-in animation) a second time — the
 *  flicker in the user's video of 2026-11-28. */
export async function refresh() {
  if (!isSignedIn()) return null;
  try {
    const before = JSON.stringify(user);
    user = await api.me();
    localStorage.setItem(UKEY, JSON.stringify(user));
    if (JSON.stringify(user) !== before) emit();
    return user;
  } catch {
    return user;
  }
}

/* ------------------------------ social login ----------------------------- */

const PROVIDERS = {
  google: "Google",
  discord: "Discord",
  mal: "MyAnimeList",
  anilist: "AniList",
};

export const providerLabel = (id) => PROVIDERS[id] || id;

const SOCIAL_ERRORS = {
  blocked: "This account can't sign in.",
  cancelled: "Sign-in was cancelled.",
  disabled: "This sign-in method is turned off.",
  email_taken: "An account with this email already exists. Sign in with your password instead.",
  expired: "That sign-in expired. Please try again.",
  registration_disabled: "New accounts can't be created right now.",
  no_browser: "Could not open a browser window for sign-in.",
};

export class SocialError extends Error {
  constructor(code) {
    super(SOCIAL_ERRORS[code] || SOCIAL_ERRORS.generic || "Sign-in didn't complete. Please try again.");
    this.code = code;
  }
}

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function signInWith(provider) {
  if (!PROVIDERS[provider]) throw new SocialError("disabled");
  if (!window.desktop?.socialLogin) throw new SocialError("no_browser");

  // PKCE: the server hands back a code bound to this challenge, and only the
  // matching verifier — which never leaves this renderer — can redeem it.
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = b64url(digest);

  const origin = api.currentBase() || "https://anifam.net";
  const url =
    `${origin}/auth/social/${provider}/app` +
    `?challenge=${encodeURIComponent(challenge)}` +
    `&device_name=${encodeURIComponent(deviceName())}`;

  const result = await window.desktop.socialLogin(url);
  if (result?.error) throw new SocialError(result.error);
  if (!result?.code) throw new SocialError("expired");

  return adopt(await api.socialExchange(result.code, verifier, deviceName()));
}

/* ------------------------------- bootstrap ------------------------------- */

api.setUnauthorizedHandler(() => {
  user = null;
  localStorage.removeItem(UKEY);
  emit();
});

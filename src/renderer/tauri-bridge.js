// Tauri bridge for the AniFam renderer — replaces Electron's preload.js.
//
// Defines the exact same `window.desktop` surface the unchanged renderer
// uses, backed by Tauri v2's injected global (`window.__TAURI__.core.invoke`
// / `window.__TAURI__.event.listen`, enabled by `app.withGlobalTauri: true`)
// instead of Electron IPC. Load this BEFORE app.js (see index.html).
// Classic script, NOT a module.
//
// Also defines `window.__anifamProxy` (proxy base + URL helper, used by
// player.js) and the external-link interception that Electron's
// `setWindowOpenHandler` used to provide (see the bottom of this file).
(function () {
  'use strict';

  var tauriCore = window.__TAURI__ && window.__TAURI__.core;
  var tauriEvent = window.__TAURI__ && window.__TAURI__.event;
  var hasTauri = !!(tauriCore && typeof tauriCore.invoke === 'function' &&
    tauriEvent && typeof tauriEvent.listen === 'function');

  var UNAVAILABLE = 'Tauri backend unavailable';

  if (!hasTauri) {
    // Not running inside Tauri (e.g. the page opened directly in a browser):
    // keep the same surface so the app shows its error states instead of
    // crashing on `window.desktop` being undefined.
    var fail = function () { return Promise.reject(new Error(UNAVAILABLE)); };
    window.desktop = {
      setMediaHeaders: fail,
      clearMediaHeaders: fail,
      setTheme: fail,
      windowMinimize: fail,
      windowMaximize: fail,
      windowClose: fail,
      setAutostart: fail,
      setCloseToTray: fail,
      windowIsMaximized: fail,
      windowToggleFullscreen: fail,
      socialLogin: fail,
      socialCancel: fail,
      // Round 10: no Rust backend outside Tauri — the version badge hides
      // and the update check reports itself unavailable.
      appVersion: fail,
      // Export logs falls back to a browser download without Rust.
      diagnosticsInfo: fail,
      saveLogFile: fail,
      checkUpdate: fail,
      downloadUpdate: fail,
      // Round 27: cancelling outside Tauri is a harmless no-op.
      cancelUpdateDownload: function () { return Promise.resolve(); },
      onUpdateProgress: function () { return function () {}; },
      downloadList: fail,
      downloadStart: fail,
      downloadPause: fail,
      downloadResume: fail,
      downloadRemove: fail,
      downloadReveal: fail,
      onDownloadProgress: function () { return function () {}; },
      onDownloadDone: function () { return function () {}; },
      onDownloadError: function () { return function () {}; },
      // No-op outside Tauri: there is no system browser hand-off to perform.
      openExternal: function () { return Promise.resolve(); },
      // No Rust backend outside Tauri: palette sampling falls back to canvas.
      posterPalette: function () { return Promise.reject(new Error(UNAVAILABLE)); },
      // No Rust backend outside Tauri: casting needs the backend's mDNS
      // scan and CASTV2 session, so discovery finds nothing and the rest
      // reject instead of pretending a TV is there.
      castDiscover: function () { return Promise.resolve([]); },
      castPlay: function () { return Promise.reject(new Error(UNAVAILABLE)); },
      castPause: function () { return Promise.reject(new Error(UNAVAILABLE)); },
      castResume: function () { return Promise.reject(new Error(UNAVAILABLE)); },
      castStop: function () { return Promise.resolve(); },
      castStatus: function () { return Promise.resolve({ active: false, device: null }); },
      // Feature 8: no second window outside Tauri — pipOpen rejects so
      // the player falls back to native video PiP, and the rest are
      // harmless no-ops (nothing is listening on the other side).
      pipOpen: fail,
      pipPrewarm: fail,
      pipGetHandoff: function () { return Promise.resolve(null); },
      pipReport: function () { return Promise.resolve(); },
      pipReturn: function () { return Promise.resolve(); },
      pipRequestReturn: function () { return Promise.resolve(); },
      pipClose: function () { return Promise.resolve(); },
      pipPanel: function () { return Promise.resolve(); },
      onPipState: function () { return function () {}; },
      onPipReturn: function () { return function () {}; },
      onPipClosed: function () { return function () {}; },
      onPipReturnRequest: function () { return function () {}; },
      onPipHandoff: function () { return function () {}; }
    };
    window.__anifamProxy = {
      base: function () { return Promise.resolve(''); },
      urlFor: function (url) { return Promise.resolve(url); }
    };
    return;
  }

  var invoke = tauriCore.invoke.bind(tauriCore);
  var listen = tauriEvent.listen.bind(tauriEvent);

  // Tauri's `listen` resolves to the unlisten function asynchronously, but
  // the Electron contract returns an unsubscribe function synchronously (the
  // renderer stores it and calls it in teardown). Bridge the two: return a
  // sync function that unlistens once the promise settles.
  function onEvent(eventName, fn) {
    var unlisten = null;
    var tornDown = false;
    listen(eventName, function (e) { fn(e.payload); })
      .then(function (u) {
        unlisten = u;
        if (tornDown && unlisten) unlisten();
      })
      .catch(function () { /* a failed subscribe just never fires */ });
    return function () {
      tornDown = true;
      if (unlisten) unlisten();
    };
  }

  window.desktop = {
    // Register extra HTTP headers (e.g. Referer) that the Rust proxy will
    // attach to every media request heading for `host`.
    setMediaHeaders: function (host, headers) {
      return invoke('set_media_headers', { host: host, headers: headers || {} });
    },
    clearMediaHeaders: function () {
      return invoke('clear_media_headers', {});
    },
    // Keeps the window frame the same shade as the page it is holding.
    setTheme: function (theme) {
      return invoke('set_theme', { theme: theme });
    },
    // Custom frameless title-bar controls.
    windowMinimize: function () {
      return invoke('window_minimize', {});
    },
    windowMaximize: function () {
      return invoke('window_maximize', {});
    },
    windowClose: function () {
      return invoke('window_close', {});
    },
    setAutostart: function (on) {
      return invoke('set_autostart', { on: !!on });
    },
    setCloseToTray: function (on) {
      return invoke('set_close_to_tray', { on: !!on });
    },
    windowIsMaximized: function () {
      return invoke('window_is_maximized', {});
    },
    // Round 40: F11 whole-window fullscreen toggle; resolves with the new
    // state. The Rust side owns the exact size/position/maximised restore.
    windowToggleFullscreen: function () {
      return invoke('window_toggle_fullscreen', {});
    },
    // Hands the provider's authorize URL to the default browser and resolves
    // with the code from the redirect back to the app, or { error }.
    socialLogin: function (url) {
      return invoke('social_login', { url: url });
    },
    socialCancel: function () {
      return invoke('social_cancel', {});
    },
    // Round 10: the app's own build version (Settings → About).
    appVersion: function () {
      return invoke('app_version', {});
    },
    // Export logs: native version/OS/arch for the report header, and
    // saving the finished log into the user's Downloads folder.
    diagnosticsInfo: function () {
      return invoke('diagnostics_info', {});
    },
    saveLogFile: function (filename, content) {
      return invoke('save_log_file', { filename: filename, content: content });
    },
    // Round 10/50: in-app update check (redirect-first, API fallback;
    // classified error kinds — see updater.js).
    checkUpdate: function () {
      return invoke('check_update', {});
    },
    // Round 10: download the Windows installer into Downloads, launch it,
    // and close the app. Progress arrives as `update:progress` events.
    // Round 27: async in Rust — the window stays responsive, and
    // cancelUpdateDownload stops an in-flight download.
    downloadUpdate: function (url, filename, expectedSize, expectedDigest) {
      return invoke('download_update', {
        url: url,
        filename: filename,
        expectedSize: expectedSize || null,
        expectedDigest: expectedDigest || null,
      });
    },
    cancelUpdateDownload: function () {
      return invoke('cancel_update_download', {});
    },
    onUpdateProgress: function (fn) { return onEvent('update:progress', fn); },
    // Offline downloads live in the Rust backend; the renderer only sees
    // progress and the finished files, served back over a loopback server.
    downloadList: function () {
      return invoke('dl_list', {});
    },
    // Round 30: resumeId resumes an existing incomplete download with
    // a fresh grant — same folder, saved segments skipped.
    downloadStart: function (grant, meta, resumeId) {
      return invoke('dl_start', { grant: grant, meta: meta, resumeId: resumeId || null });
    },
    // Round 15, item 7: hold / continue an in-flight download. The grab
    // keeps its cursor, so resume continues the same download.
    downloadPause: function (id) {
      return invoke('dl_pause', { id: id });
    },
    downloadResume: function (id) {
      return invoke('dl_resume', { id: id });
    },
    downloadRemove: function (id) {
      return invoke('dl_remove', { id: id });
    },
    downloadReveal: function (id) {
      return id === undefined ? invoke('dl_reveal', {}) : invoke('dl_reveal', { id: id });
    },
    onDownloadProgress: function (fn) { return onEvent('dl:progress', fn); },
    onDownloadDone: function (fn) { return onEvent('dl:done', fn); },
    onDownloadError: function (fn) { return onEvent('dl:error', fn); },
    // New: not in the Electron contract. Opens a URL in the system browser.
    openExternal: function (url) {
      return invoke('open_external', { url: url });
    },
    // Round 15: Chromecast sender. Discovery returns the devices on the
    // local network; play casts the upstream stream URL — since round 22
    // the backend hands the TV a token-gated LAN relay URL for it, so
    // header-gated streams fetch with the stored headers (see relay.rs;
    // bare URL fallback if the relay cannot start). Rejects when no
    // device answers or the TV refuses.
    castDiscover: function (timeoutSecs) {
      return invoke('cast_discover', { timeoutSecs: timeoutSecs || 5 });
    },
    castPlay: function (device, url, title, subtitle, position) {
      return invoke('cast_play', { device: device, url: url, title: title, subtitle: subtitle || '', position: position || 0 });
    },
    castPause: function () {
      return invoke('cast_pause', {});
    },
    castResume: function () {
      return invoke('cast_resume', {});
    },
    castStop: function () {
      return invoke('cast_stop', {});
    },
    castStatus: function () {
      return invoke('cast_status', {});
    },
    // Round 6: dominant colours of a poster image, computed in Rust (the
    // renderer cannot sample a poster itself — the cover CDN sends no CORS
    // headers, so a canvas readback is tainted). Rejects when the fetch,
    // decode or quantize fails; the caller falls back to canvas sampling.
    posterPalette: function (url) {
      return invoke('poster_palette', { url: url });
    },
    // Feature 8: always-on-top PiP window (pip.html). The window is
    // created by Rust (pip_open) — the renderer never creates windows
    // itself. Playback state (episode/time/track/quality/subtitle)
    // travels as one JSON payload both ways: pipOpen hands it to PiP,
    // pipReport is PiP's heartbeat back, pipReturn closes PiP and
    // returns the live state for the main player to resume from.
    pipPrewarm: function () { return invoke('pip_prewarm', {}); },
    pipOpen: function (payload) {
      return invoke('pip_open', { payload: payload });
    },
    pipGetHandoff: function () {
      return invoke('pip_get_handoff', {});
    },
    pipReport: function (payload) {
      return invoke('pip_report', { payload: payload });
    },
    pipReturn: function (payload, focus) {
      return invoke('pip_return', { payload: payload, focus: !!focus });
    },
    pipRequestReturn: function () {
      return invoke('pip_request_return', {});
    },
    pipClose: function () {
      return invoke('pip_close', {});
    },
    // Grow/shrink the PiP window for the panel under the video.
    pipPanel: function (open) {
      return invoke('pip_panel', { open: !!open });
    },
    onPipState: function (fn) { return onEvent('pip:state', fn); },
    onPipReturn: function (fn) { return onEvent('pip:return', fn); },
    onPipClosed: function (fn) { return onEvent('pip:closed', fn); },
    onPipReturnRequest: function (fn) { return onEvent('pip:return-request', fn); },
    onPipHandoff: function (fn) { return onEvent('pip:handoff', fn); }
  };

  // Proxy helper used by player.js. The Rust proxy forwards media requests
  // with the stored per-host headers and rewrites playlist URIs, so segments
  // and keys flow through it automatically once the playlist URL is proxied.
  // The base is fetched once (eagerly, so it is usually cached by the time
  // the user presses play) and reused for the life of the page.
  var basePromise = invoke('proxy_base', {}).catch(function () { return ''; });
  window.__anifamProxy = {
    base: function () { return basePromise; },
    urlFor: function (url) {
      return basePromise.then(function (base) {
        if (!base || typeof url !== 'string') return url;
        // Loopback URLs (downloaded episodes served by the Rust download
        // server) are fetched directly — they need no headers or rewriting.
        var isHttp = /^https?:\/\//i.test(url);
        if (!isHttp) return url;
        try {
          var host = new URL(url).hostname;
          if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return url;
        } catch (e) { return url; }
        return base + '/media?u=' + encodeURIComponent(url);
      });
    }
  };

  /* ------------------------- external-link handling -------------------------
     Electron caught these in main.js via setWindowOpenHandler (open in the
     system browser, deny the webview navigation). Tauri has no equivalent
     hook on the webview, so the bridge does it in-page instead:
     - a click on any anchor pointing at an http(s) URL is intercepted and
       sent to window.desktop.openExternal;
     - window.open is wrapped the same way for http(s) URLs.
     Internal navigation (hash routes like #/anime/…, "#" links with their
     own handlers) is untouched. No external anchor exists in the renderer
     today — this is the safety net for any the API or future UI adds. */
  function isExternalHttp(href) {
    return typeof href === 'string' && /^https?:\/\//i.test(href);
  }

  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var href = a.getAttribute('href');
    if (!isExternalHttp(href)) return;
    e.preventDefault();
    e.stopPropagation();
    window.desktop.openExternal(href).catch(function () {});
  }, true);

  var nativeOpen = window.open.bind(window);
  window.open = function (url, target, features) {
    if (isExternalHttp(url)) {
      window.desktop.openExternal(url).catch(function () {});
      return null;
    }
    return nativeOpen(url, target, features);
  };
})();

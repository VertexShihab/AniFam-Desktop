// AniFam icon system — one set, one grid, one stroke.
//
// Rules (apple-design › icons.md, unslop › Icons, ui-ux-pro-max › pro-rules):
// - Every icon is a vector on a 24px grid, drawn with the same stroke
//   (1.75) and round caps/joins, in currentColor — so an icon always
//   matches the weight of the text next to it and takes its colour from
//   its role (secondary/muted), never its own.
// - Sizes are tokens, not one-offs: 12 window chrome, 14 inline checks,
//   16 meta/inline, 18 nav + controls, 20 player + CTAs, 22 skip buttons,
//   24 empty states, 28 large empty states, 34 the big play button.
// - Filled glyphs are reserved for the transport pair (play/pause/prev/
//   next), where a solid shape is the only way to match the play
//   triangle's weight. Everything else is outline.
// - No <text> inside an icon: the "10" in the skip buttons is drawn as
//   paths, so it renders the same on every font.
// - No emoji anywhere in the app (standing user rule). If a symbol is
//   needed, it is drawn here.

const STROKE = 1.75;

const wrap = (body, size) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" ` +
  `stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

const solid = (d) => `<path d="${d}" fill="currentColor" stroke="none" />`;

export function icon(name, size = 16) {
  return wrap(BODIES[name] || "", size);
}

/* Round 18: the main top bar's notch window glyphs, at ytm-rs's exact
   geometry (titlebar.rs paint_button): 1px stroke, ten points across,
   centred. They cannot ride the 24px / 1.75-stroke set above — at the
   size they render, that stroke and grid would not land on 1px/10px —
   so they are drawn on a 12-unit grid (the glyph occupies the middle
   10, leaving room for the stroke's outer half) and rendered at 12px.
   Minimize is a 10px dash; maximize a 10x10 square, radius 2; restore
   an 8x8 front square offset (-1,+1), radius 1.5, with the rear
   window's top and right edges offset (+1,-1); close an X of two
   10x10 diagonals. The player's slim title bar keeps winMin / winMax /
   close from the set below — these are the main notch's alone. */
const WIN_GLYPHS = {
  minimize: `<path d="M1 6h10" />`,
  maximize: `<rect x="1" y="1" width="10" height="10" rx="2" />`,
  restore:
    `<rect x="1" y="3" width="8" height="8" rx="1.5" />` +
    `<path d="M5 1h6M11 1v6" />`,
  close: `<path d="M1 1l10 10M11 1L1 11" />`,
};

export function winGlyph(kind) {
  return (
    `<svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" ` +
    `stroke-width="1" aria-hidden="true">${WIN_GLYPHS[kind] || ""}</svg>`
  );
}

const BODIES = {
  home: `<path d="M4 11.5 12 4l8 7.5" /><path d="M6 10.5V20h12v-9.5" /><path d="M10 20v-5.5h4V20" />`,
  compass: `<circle cx="12" cy="12" r="8.4" />` + solid("m15.5 8.5-2 5-5 2 2-5z"),
  user: `<circle cx="12" cy="8" r="3.4" /><path d="M5 20a7 7 0 0 1 14 0" />`,
  users:
    `<circle cx="9" cy="8" r="3.2" /><path d="M3 20a6 6 0 0 1 12 0" />` +
    `<path d="M16 5.2a3.2 3.2 0 0 1 0 5.6M17.6 14.4A5.6 5.6 0 0 1 21 19.6" />`,
  sun: `<circle cx="12" cy="12" r="4" /><path d="M12 2.5v2.4M12 19.1v2.4M2.5 12h2.4M19.1 12h2.4M5 5l1.7 1.7M17.3 17.3 19 19M19 5l-1.7 1.7M6.7 17.3 5 19" />`,
  moon: `<path d="M20 13.5A8 8 0 1 1 10.5 4 6.5 6.5 0 0 0 20 13.5z" />`,
  menu: `<path d="M4 6.5h16M4 12h16M4 17.5h16" />`,
  refresh: `<path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 3.5V8h-4.5" />`,
  play: solid("M7 4.6v14.8L19.5 12z"),
  // Settings-category variant: a plain outline triangle on the same
  // grid/stroke/currentColor as the other category icons (shield,
  // droplet, gear…), so Playback reads as one of the set — not a
  // colourful/filled mark of its own. Transport play above stays solid.
  playOutline: `<path d="M7.8 5.2v13.6L18.2 12z" />`,
  // Solid, like play: two stroked bars at any weight read thinner than the
  // filled triangle next to them.
  pause: solid("M8 5h2.8v14H8zM13.2 5H16v14h-2.8z"),
  prev: solid("M18.5 5.4v13.2L9.2 12z") + solid("M5 5.4h2.4v13.2H5z"),
  next: solid("M5.5 5.4v13.2L14.8 12z") + solid("M16.6 5.4H19v13.2h-2.4z"),
  volume:
    solid("M11 5 6.5 8.8H3v6.4h3.5L11 19z") +
    `<path d="M15 9.2a4.2 4.2 0 0 1 0 5.6M18 6.2a8.4 8.4 0 0 1 0 11.6" />`,
  volumeOff:
    solid("M11 5 6.5 8.8H3v6.4h3.5L11 19z") + `<path d="m16 9.5 5 5M21 9.5l-5 5" />`,
  fullscreen: `<path d="M8.5 3.5H3.5v5M15.5 3.5h5v5M15.5 20.5h5v-5M8.5 20.5h-5v-5" />`,
  exitFullscreen: `<path d="M3.5 8.5h5v-5M20.5 8.5h-5v-5M20.5 15.5h-5v5M3.5 15.5h5v5" />`,
  // Cast to TV (Feather's cast glyph, redrawn on this set's grid): a screen
  // with the signal arcs radiating from the bottom-left dot.
  cast: `<path d="M2 16.1A5 5 0 0 1 5.9 20M2 12.05A9 9 0 0 1 9.95 20M2 8V6a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-6" /><path d="M2 20h.01" />`,
  close: `<path d="m6 6 12 12M18 6 6 18" />`,
  // Window controls: hairline glyphs like the Music reference — a minus, a
  // square, and the close cross. They share the set's stroke; at 12px it
  // renders thin, which is the point. Drawn, not typed, so they render the
  // same on every Windows font.
  winMin: `<path d="M5 12h14" />`,
  winMax: `<rect x="6.5" y="6.5" width="11" height="11" rx="1" />`,
  check: `<path d="m5 12.5 4.6 4.6L19 6.5" />`,
  download: `<path d="M12 3.5v11.5M7.2 10.6 12 15.4l4.8-4.8M4 20h16" />`,
  subtitles: `<rect x="2.5" y="5" width="19" height="14" rx="2.5" /><path d="M6.5 14.5h4M13 14.5h4" />`,
  edit: `<path d="M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17z" /><path d="m14.4 6.6 3 3" />`,
  camera: `<path d="M4 8.5h3L8.5 6h7L17 8.5h3v10.5H4z" /><circle cx="12" cy="13.6" r="3.4" />`,
  lock: `<rect x="4.5" y="10.5" width="15" height="9.5" rx="2" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" />`,
  addPhoto: `<rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="M12 9.6v4.8M9.6 12h4.8" />`,
  bolt: `<path d="M13 3 5.5 13.5H11l-.5 7.5L18.5 10H13z" />`,
  bookmark: `<path d="M6.2 3.8h11.6v17l-5.8-3.9-5.8 3.9z" />`,
  bookmarkFill: `<path d="M6.2 3.8h11.6v17l-5.8-3.9-5.8 3.9z" fill="currentColor" />`,
  search: `<circle cx="11" cy="11" r="6.2" /><path d="m16 16 4.5 4.5" />`,
  filter: `<path d="M4 7.2h9.6M18 7.2H20M4 16.8h2.4M10.8 16.8H20" /><circle cx="15.8" cy="7.2" r="2.2" /><circle cx="8.6" cy="16.8" r="2.2" />`,
  // A list, not a second hamburger: dots + lines, so the grid/list toggle
  // reads as a different control from the sidebar's menu button.
  listView:
    `<circle cx="5" cy="6.5" r="1.2" fill="currentColor" stroke="none" /><circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none" /><circle cx="5" cy="17.5" r="1.2" fill="currentColor" stroke="none" />` +
    `<path d="M10 6.5h10M10 12h10M10 17.5h10" />`,
  gridView:
    `<rect x="3.6" y="3.6" width="6.8" height="6.8" rx="1.6" /><rect x="13.6" y="3.6" width="6.8" height="6.8" rx="1.6" />` +
    `<rect x="3.6" y="13.6" width="6.8" height="6.8" rx="1.6" /><rect x="13.6" y="13.6" width="6.8" height="6.8" rx="1.6" />`,
  thumbUp:
    `<path d="M7 10v12" /><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z" />`,
  thumbDown:
    `<path d="M17 14V2" /><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z" />`,
  reply: `<path d="M10 5.5 4 12l6 6.5" /><path d="M4 12h9.5a6 6 0 0 1 6 6v.8" />`,
  more: `<circle cx="12" cy="5.4" r="1.5" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" /><circle cx="12" cy="18.6" r="1.5" fill="currentColor" stroke="none" />`,
  send: `<path d="M21 3 10.4 13.6" /><path d="M21 3 14.4 21l-4-7.4L3 9.6z" />`,
  comment: `<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />`,
  star: `<path d="m12 3.6 2.6 5.3 5.9.9-4.3 4.1 1 5.9L12 17l-5.2 2.8 1-5.9-4.3-4.1 5.9-.9z" />`,
  starSolid: `<path d="m12 3.6 2.6 5.3 5.9.9-4.3 4.1 1 5.9L12 17l-5.2 2.8 1-5.9-4.3-4.1 5.9-.9z" fill="currentColor" />`,
  chevronUp: `<path d="m6 14.5 6-6 6 6" />`,
  chevronDown: `<path d="m6 9.5 6 6 6-6" />`,
  chevronLeft: `<path d="m14.5 5.5-7 6.5 7 6.5" />`,
  chevronRight: `<path d="m9.5 5.5 7 6.5-7 6.5" />`,
  arrowLeft: `<path d="M20 12H4.5" /><path d="m10 5.5-6.5 6.5 6.5 6.5" />`,
  // The "10" is drawn, not typed: a <text> element renders in whatever
  // font the webview picks, so the skip buttons used to change weight
  // between machines. Digits sit just below the circle's centre, clear
  // of the arrow at the top.
  rewind10:
    `<path d="M12 4.6a7.5 7.5 0 1 1-7.4 8.9" />` + solid("M12 1.9v4.5l-3.3-2.2z") +
    `<path d="M8.6 11.4l1.2 1v3.6" stroke-width="1.3" /><path d="M11.8 11.4h1.8a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1.8a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z" stroke-width="1.3" />`,
  forward10:
    `<path d="M12 4.6a7.5 7.5 0 1 0 7.4 8.9" />` + solid("M12 1.9v4.5l3.3-2.2z") +
    `<path d="M8.6 11.4l1.2 1v3.6" stroke-width="1.3" /><path d="M11.8 11.4h1.8a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-1.8a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z" stroke-width="1.3" />`,
  trash: `<path d="M4 6.8h16M9.4 6.8V4.6h5.2v2.2" /><path d="M6.4 6.8l.9 12.3a1.8 1.8 0 0 0 1.8 1.7h5.8a1.8 1.8 0 0 0 1.8-1.7l.9-12.3" />`,
  clock: `<circle cx="12" cy="12" r="8.2" /><path d="M12 7.4V12l3.1 1.9" />`,
  gear:
    `<circle cx="12" cy="12" r="3" />` +
    `<path d="M19.5 14.6a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.55v.17a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.64 9.4a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.08a1.7 1.7 0 0 0 1.03-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.08a1.7 1.7 0 0 0 1.55 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1.03z" />`,
  film: `<rect x="2.8" y="4.4" width="18.4" height="15.2" rx="2.4" /><path d="M7.4 4.4v15.2M16.6 4.4v15.2M2.8 9.4h4.6M16.6 9.4h4.6M2.8 14.6h4.6M16.6 14.6h4.6" />`,
  // Round 22 additions, same grid/stroke as the rest of the set.
  sort: `<path d="M7 4.4v13.2" /><path d="m3.6 14.2 3.4 3.4 3.4-3.4" /><path d="M17 19.6V6.4" /><path d="m13.6 9.8 3.4-3.4 3.4 3.4" />`,
  chart:
    `<rect x="4" y="12.4" width="4" height="7.6" rx="1.1" />` +
    `<rect x="10" y="6" width="4" height="14" rx="1.1" />` +
    `<rect x="16" y="9.2" width="4" height="10.8" rx="1.1" />`,
  droplet: `<path d="M12 3.6c2.7 3.5 5.8 7 5.8 10.2a5.8 5.8 0 1 1-11.6 0C6.2 10.6 9.3 7.1 12 3.6Z" />`,
  gamepad:
    `<path d="M7.2 8h9.6a5 5 0 0 1 5 5v.9a3.4 3.4 0 0 1-6 2.2L14.4 15H9.6l-1.4 1.1a3.4 3.4 0 0 1-6-2.2V13a5 5 0 0 1 5-5Z" />` +
    `<path d="M7.6 10.9v3.2M6 12.5h3.2" />` +
    `<circle cx="15.8" cy="11.2" r="0.7" fill="currentColor" stroke="none" />` +
    `<circle cx="18.2" cy="13.6" r="0.7" fill="currentColor" stroke="none" />`,
  // Settings category icons, Lucide outlines as ytm-rs's settings nav
  // draws them (ui/pages.rs tab_icons), on this set's grid/stroke.
  shield:
    `<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />`,
  keyboard:
    `<rect x="2" y="6" width="20" height="12" rx="2" />` +
    `<path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h.01M18 14h.01M9 14h6" />`,
  info: `<circle cx="12" cy="12" r="9" /><path d="M12 16v-4M12 8h.01" />`,
};

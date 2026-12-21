/* Round 80 (feature 10): windowed rendering for the two lists that can
   grow without bound — History (every episode ever watched) and
   Downloads (tiles, progress cards, one anime's episodes). Inspired by
   ytm-rs v0.5's "big library smooth" work.

   The rows already carried `content-visibility: auto`, so offscreen
   rows skipped layout/paint — but every row was still built: at 1000
   history entries that is 13,000 DOM nodes, 1000 <img> elements and
   1000 click/key handlers created on every visit, and Downloads
   rebuilt the whole list on every structural change. Measured in
   .verify-r80d (headless Chromium, VM software rendering — noisy):
   route switch to a 1000-row list took a ~2-3 s median before this.

   How it works: below `threshold` items nothing changes at all — every
   row is rendered exactly as before (find-in-page, tab order, screen
   readers all see the full list). Above it, only the rows near the
   viewport exist in the DOM; two aria-hidden spacers stand in for the
   rows above/below so the scrollbar, total height and scroll position
   are identical to the full list. Rows are keyed and reused: scrolling
   adds/removes rows at the edges only, it never rebuilds the window.
   Row heights come from the caller's estimate and are corrected from
   the measured height once a row renders (the episode row with an
   "Available until" line is taller than the plain one — the old
   contain-intrinsic-size estimate got that wrong and the scrollbar
   grew while scrolling; per-item heights fix that too).

   The container keeps its own layout (flex column, same gap); the
   module only manages its children. Optional prefix/suffix elements
   (Downloads' bulk-actions row, the "Stored in" note) stay put above
   and below the windowed rows.

   Keyboard: tabbing to a row near the window's edge extends the window
   that way so the next rows exist to tab into, and the row holding
   focus is never removed from under it. Rows outside the window are
   not in the DOM, so find-in-page and screen-reader browsing only see
   the rendered window on very large lists — the threshold keeps that
   trade-off to lists where the full DOM was the bigger problem. */

let stylesInjected = false;
function injectStyles() {
  if (stylesInjected) return;
  stylesInjected = true;
  const style = document.createElement("style");
  style.textContent = `
    /* Windowed rows are few (~a screenful plus overscan) and are about
       to be seen: render them fully instead of letting
       content-visibility relevance checks blank them mid-scroll, and
       so their measured height is the real one. The doubled class
       outranks the single-class row rules in the stylesheets. */
    .vl-on.vl-on > * { content-visibility: visible; }
    .vl-spacer { flex: none; width: 100%; pointer-events: none; }
  `;
  document.head.append(style);
}

const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

export function createVirtualList({
  container,
  gap = 10,
  threshold = 80,
  overscan = 700,
  estimateHeight,
  renderItem,
  keyOf = (item, i) => i,
  onWindow = null,
}) {
  injectStyles();

  let items = [];
  let prefix = [];
  let suffix = [];
  let heights = []; // per item, px (no gap)
  let tops = []; // per item, offset within the items block (pitch sums)
  let total = 0; // items block height
  const measured = new Map(); // key -> real height, once rendered
  const rendered = new Map(); // key -> { el, index }
  let start = 0;
  let end = 0; // rendered window [start, end)
  let windowed = false;
  let scroller = null;
  let rafQueued = false;
  let destroyed = false;
  let lastWidth = 0;
  let anchorDelta = 0; // scroll adjustment owed by height corrections

  const topSpacer = document.createElement("div");
  topSpacer.className = "vl-spacer";
  topSpacer.setAttribute("aria-hidden", "true");
  const bottomSpacer = document.createElement("div");
  bottomSpacer.className = "vl-spacer";
  bottomSpacer.setAttribute("aria-hidden", "true");

  function findScroller() {
    let node = container.parentElement;
    while (node && node !== document.body) {
      const oy = getComputedStyle(node).overflowY;
      if (oy === "auto" || oy === "scroll") return node;
      node = node.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function recomputeTops() {
    tops = new Array(items.length);
    let y = 0;
    for (let i = 0; i < items.length; i++) {
      tops[i] = y;
      y += heights[i] + gap;
    }
    total = items.length ? y - gap : 0;
  }

  /* Offset of the items block from the top of the scroller's content:
     container position plus whatever prefix furniture sits above the
     rows. Read fresh each window calculation — headers above the list
     (History stats, Downloads heading) change height between visits,
     and the arrive animation transforms ancestors, but only by a few
     px for a few hundred ms, which the overscan absorbs. */
  function itemsTop() {
    const cRect = container.getBoundingClientRect();
    const sRect = scroller.getBoundingClientRect();
    let top = cRect.top - sRect.top + scroller.scrollTop;
    if (prefix.length) {
      let h = 0;
      for (const el of prefix) h += el.offsetHeight + gap;
      top += h;
    }
    return top;
  }

  function windowRange() {
    if (!windowed) return [0, items.length];
    const top = itemsTop();
    const viewTop = scroller.scrollTop - overscan - top;
    const viewBottom = scroller.scrollTop + scroller.clientHeight + overscan - top;
    // First row whose bottom is below viewTop.
    let lo = 0, hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] + heights[mid] <= viewTop) lo = mid + 1;
      else hi = mid;
    }
    const s = lo;
    // First row whose top is at or below viewBottom.
    lo = s; hi = items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tops[mid] < viewBottom) lo = mid + 1;
      else hi = mid;
    }
    let e = Math.max(lo, s);
    // Never pull the row holding keyboard focus out of the DOM.
    const active = document.activeElement;
    if (active && container.contains(active)) {
      for (const { el, index } of rendered.values()) {
        if (el === active || el.contains(active)) {
          return [Math.min(s, index), Math.max(e, index + 1)];
        }
      }
    }
    return [s, e];
  }

  function paintSpacers() {
    if (!windowed) {
      topSpacer.remove();
      bottomSpacer.remove();
      return;
    }
    // Spacer height plus the flex gap (cancelled by the negative
    // margin) must land the first rendered row exactly where the full
    // list would put it, and the block's total height must not change.
    if (start > 0) {
      topSpacer.style.height = `${tops[start]}px`;
      topSpacer.style.marginBottom = `-${gap}px`;
      if (!topSpacer.isConnected) container.insertBefore(topSpacer, firstRowEl() || bottomSpacer);
    } else topSpacer.remove();
    if (end < items.length) {
      const lastBottom = tops[end - 1] + heights[end - 1];
      bottomSpacer.style.height = `${total - lastBottom}px`;
      bottomSpacer.style.marginTop = `-${gap}px`;
      if (!bottomSpacer.isConnected) {
        container.insertBefore(bottomSpacer, suffix[0] || null);
      }
    } else bottomSpacer.remove();
  }

  function firstRowEl() {
    let best = null, bestIndex = Infinity;
    for (const { el, index } of rendered.values()) {
      if (index < bestIndex) { bestIndex = index; best = el; }
    }
    return best;
  }

  /* Bring the DOM window to [s, e): drop rows outside it, build the
     missing ones, keep the rest untouched (focus, hover, a progress
     bar mid-transition all survive a scroll). */
  function applyWindow(s, e) {
    const keep = new Set();
    for (let i = s; i < e; i++) keep.add(keyOf(items[i], i));
    for (const [key, rec] of [...rendered]) {
      if (!keep.has(key)) {
        rec.el.remove();
        rendered.delete(key);
      }
    }
    start = s;
    end = e;
    // Insert missing rows in order, each before the next existing row
    // (or the bottom spacer / suffix when it is the last of the window).
    let anchor = bottomSpacer.isConnected ? bottomSpacer : suffix[0] || null;
    const fresh = [];
    for (let i = e - 1; i >= s; i--) {
      const key = keyOf(items[i], i);
      const rec = rendered.get(key);
      if (rec) {
        rec.index = i;
        anchor = rec.el;
      } else {
        const el = renderItem(items[i], i);
        el.dataset.vlI = String(i);
        rendered.set(key, { el, index: i });
        container.insertBefore(el, anchor);
        anchor = el;
        fresh.push(i);
      }
    }
    for (const rec of rendered.values()) rec.el.dataset.vlI = String(rec.index);
    paintSpacers();
    if (fresh.length) correctHeights(fresh);
    onWindow?.(rendered);
  }

  /* Estimates are exact for the current row designs, but a wrapped
     meta line or a future row variant must not drift the scrollbar:
     once a row has rendered, its real height replaces the estimate.
     Corrections above the viewport shift everything below them, so
     the scroll position is anchored by the same delta. */
  function correctHeights(indices) {
    let deltaAbove = 0;
    let changed = false;
    const viewTop = scroller ? scroller.scrollTop - itemsTop() : 0;
    for (const i of indices) {
      const key = keyOf(items[i], i);
      const rec = rendered.get(key);
      if (!rec) continue;
      const h = rec.el.offsetHeight;
      if (!h || Math.abs(h - heights[i]) < 0.5) {
        if (h) measured.set(key, h);
        continue;
      }
      if (tops[i] + heights[i] <= viewTop) deltaAbove += h - heights[i];
      heights[i] = h;
      measured.set(key, h);
      changed = true;
    }
    if (!changed) return;
    recomputeTops();
    paintSpacers();
    if (deltaAbove && scroller) {
      scroller.scrollTop += deltaAbove;
      anchorDelta += deltaAbove;
    }
  }

  function refresh() {
    if (destroyed || !container.isConnected) return;
    const [s, e] = windowRange();
    if (s !== start || e !== end) applyWindow(s, e);
    else paintSpacers();
  }

  function queueRefresh() {
    if (rafQueued || destroyed) return;
    rafQueued = true;
    requestAnimationFrame(() => {
      rafQueued = false;
      if (!container.isConnected) return destroy();
      refresh();
    });
  }

  function onScroll() {
    if (!container.isConnected) return destroy();
    queueRefresh();
  }

  /* Tabbing toward the edge: grow the window that way before focus
     runs out of rows. Existing rows are reused, so focus itself is
     never disturbed. */
  function onFocusIn(ev) {
    if (!windowed) return;
    const row = ev.target.closest?.("[data-vl-i]");
    if (!row || !container.contains(row)) return;
    const i = Number(row.dataset.vlI);
    const grow = 16;
    if (i >= end - 3 && end < items.length) applyWindow(start, Math.min(items.length, end + grow));
    else if (i <= start + 2 && start > 0) applyWindow(Math.max(0, start - grow), end);
  }

  const resizeObs = typeof ResizeObserver !== "undefined"
    ? new ResizeObserver(() => {
        if (!container.isConnected) return destroy();
        // A width change can re-wrap row text and change heights;
        // forget measured heights and re-derive the window.
        const w = container.clientWidth;
        if (Math.abs(w - lastWidth) > 1) {
          lastWidth = w;
          measured.clear();
          heights = items.map((item, i) => estimateHeight(item, i));
          recomputeTops();
          // Re-measure what is on screen right away.
          correctHeights([...rendered.values()].map((r) => r.index));
        }
        queueRefresh();
      })
    : null;

  function attach() {
    if (scroller) return;
    scroller = findScroller();
    (scroller === document.scrollingElement ? window : scroller)
      .addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", queueRefresh);
    container.addEventListener("focusin", onFocusIn);
    resizeObs?.observe(container);
    lastWidth = container.clientWidth;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (scroller) {
      (scroller === document.scrollingElement ? window : scroller)
        .removeEventListener("scroll", onScroll);
    }
    window.removeEventListener("resize", queueRefresh);
    container.removeEventListener("focusin", onFocusIn);
    resizeObs?.disconnect();
  }

  /* Replace the item list (and prefix/suffix furniture). The scroll
     position is left alone — total height only changes when the item
     count does, exactly as removing/adding real rows behaved.
     `forceRerender` rebuilds the visible rows too, for when the same
     key now means a different state (a download pausing); focus
     inside the list is restored to the same key's row. */
  function setItems(nextItems, { prefix: nextPrefix = [], suffix: nextSuffix = [], forceRerender = false } = {}) {
    if (destroyed) return;
    attach();
    // Swapping rows/furniture momentarily changes the container height
    // and the browser's scroll anchoring "helpfully" moves scrollTop
    // by a few rows. The list's total height only really changes when
    // the item count does, so put scrollTop back where it was (plus
    // any genuine height-correction delta from above the viewport).
    const keepScroll = scroller.scrollTop;
    anchorDelta = 0;
    // The window for the current scroll position, read while the old
    // rows are still in place. Computing it after clearing them would
    // measure against a momentarily shrunken container whose scroll
    // position the browser has clamped for layout, landing the new
    // window rows away from the viewport.
    const prevRange = windowed ? windowRange() : null;
    const nextRange = () => {
      if (!windowed) return [0, items.length];
      if (!prevRange) return windowRange();
      const size = prevRange[1] - prevRange[0];
      const e = Math.min(prevRange[1], items.length);
      const s = Math.max(0, Math.min(prevRange[0], e - size));
      return [s, Math.max(e, s)];
    };
    const restoreScroll = () => {
      const want = Math.min(
        keepScroll + anchorDelta,
        Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      );
      if (Math.abs(scroller.scrollTop - want) > 0.5) scroller.scrollTop = want;
    };
    const active = document.activeElement;
    const focusKey = forceRerender && active && container.contains(active)
      ? [...rendered].find(([, rec]) => rec.el === active || rec.el.contains(active))?.[0]
      : null;

    // Furniture: swap only when the caller handed new elements.
    for (const el of prefix) if (!nextPrefix.includes(el)) el.remove();
    for (const el of suffix) if (!nextSuffix.includes(el)) el.remove();
    prefix = nextPrefix;
    suffix = nextSuffix;
    let anchor = container.firstChild;
    for (const el of prefix) {
      if (el !== anchor) container.insertBefore(el, anchor);
      anchor = el.nextSibling;
    }
    for (const el of suffix) container.append(el);

    // Anything else in the container (skeleton rows, a previous empty
    // state) is not ours to keep: the list owns its children now.
    const managed = new Set([
      ...prefix, ...suffix, topSpacer, bottomSpacer,
      ...[...rendered.values()].map((rec) => rec.el),
    ]);
    for (const child of [...container.children]) {
      if (!managed.has(child)) child.remove();
    }
    // A caller that cleared the container behind our back (a repaint)
    // leaves rendered records pointing at detached rows; forget those
    // so they are rebuilt instead of assumed present.
    if (container.isConnected) {
      for (const [key, rec] of [...rendered]) {
        if (!rec.el.isConnected) rendered.delete(key);
      }
    }

    items = nextItems;
    windowed = items.length > threshold;
    container.classList.toggle("vl-on", windowed);
    heights = items.map((item, i) => measured.get(keyOf(item, i)) ?? estimateHeight(item, i));
    recomputeTops();

    if (forceRerender) {
      for (const rec of rendered.values()) rec.el.remove();
      rendered.clear();
      start = end = 0;
    } else {
      // Drop rows whose key left the list; re-index the survivors.
      const indexByKey = new Map(items.map((item, i) => [keyOf(item, i), i]));
      for (const [key, rec] of [...rendered]) {
        if (!indexByKey.has(key)) {
          rec.el.remove();
          rendered.delete(key);
        } else rec.index = indexByKey.get(key);
      }
      start = end = 0;
      // Force applyWindow to run even if the range numbers coincide.
      const [s, e] = nextRange();
      applyWindow(s, e);
      restoreScroll();
      queueRefresh(); // settle the window against the final layout
      return;
    }
    const [s, e] = nextRange();
    applyWindow(s, e);
    restoreScroll();
    queueRefresh();
    if (focusKey != null) {
      const rec = rendered.get(focusKey);
      const target = rec && (rec.el.matches(FOCUSABLE) ? rec.el : rec.el.querySelector(FOCUSABLE));
      target?.focus({ preventScroll: true });
    }
  }

  return {
    setItems,
    refresh,
    destroy,
    elFor: (key) => rendered.get(key)?.el || null,
    get windowed() { return windowed; },
    get range() { return [start, end]; },
    get size() { return items.length; },
  };
}

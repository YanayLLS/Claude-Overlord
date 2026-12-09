// Zoom and pan for a full-size picture overlay (the chat lightbox, the quest picture view).
// Wheel / pinch zooms at the cursor, drag moves, click toggles zoom, + - 0 on the keyboard.
(() => {
  // v = { s: scale, x, y: shift }; (px, py) = a point measured from the picture's unshifted center.
  const zoomAt = (v, s, px, py) => ({ s, x: px - (px - v.x) * s / v.s, y: py - (py - v.y) * s / v.s });
  // A picture (w × h at scale 1) in a view (W × H): it moves only as far as its own edges.
  const clampPan = (v, { w, h, W, H }) => {
    const lim = (t, size, view) => { const m = Math.max(0, (size * v.s - view) / 2); return Math.max(-m, Math.min(m, t)) || 0; };
    return { s: v.s, x: lim(v.x, w, W), y: lim(v.y, h, H) };
  };

  function imageZoom(overlay) {
    let img = null, src = '', v = { s: 1, x: 0, y: 0 }, drag = null, dragged = false;
    const paint = () => {
      img.style.transform = v.s === 1 ? '' : `translate(${v.x}px, ${v.y}px) scale(${v.s})`;
      img.classList.toggle('zoomed', v.s > 1);
    };
    // The picture on show; another one (a step to the next) starts fitted again.
    const current = () => {
      const el = overlay.querySelector('img');
      if (el && (el !== img || el.src !== src)) { img = el; src = el.src; v = { s: 1, x: 0, y: 0 }; el.classList.add('zoomable'); paint(); }
      return el;
    };
    const to = (s, cx, cy) => {
      // at least 8×, and a huge screenshot up to 4× its real pixels
      const max = Math.max(8, 4 * img.naturalWidth / (img.offsetWidth || 1));
      s = Math.max(1, Math.min(max, s));
      const r = img.getBoundingClientRect(), mx = r.left + r.width / 2 - v.x, my = r.top + r.height / 2 - v.y;
      v = clampPan(zoomAt(v, s, cx == null ? 0 : cx - mx, cy == null ? 0 : cy - my),
        { w: img.offsetWidth, h: img.offsetHeight, W: overlay.clientWidth, H: overlay.clientHeight });
      paint();
    };

    overlay.addEventListener('wheel', (e) => {
      e.preventDefault(); e.stopPropagation(); // not the app's Ctrl+wheel size, not the chat under it
      if (!current()) return;
      const dy = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
      to(v.s * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX, e.clientY); // a pinch arrives as small Ctrl+wheel steps
    }, { passive: false });
    overlay.addEventListener('pointerdown', (e) => {
      dragged = false;
      if (e.button !== 0 || e.target !== current()) return;
      e.preventDefault(); // no native image drag
      drag = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y };
      img.setPointerCapture(e.pointerId);
    });
    overlay.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.hypot(dx, dy) > 4) dragged = true;
      if (!dragged || v.s === 1) return;
      img.classList.add('panning');
      v = clampPan({ s: v.s, x: drag.vx + dx, y: drag.vy + dy }, { w: img.offsetWidth, h: img.offsetHeight, W: overlay.clientWidth, H: overlay.clientHeight });
      paint();
    });
    const drop = () => { drag = null; if (img) img.classList.remove('panning'); };
    overlay.addEventListener('pointerup', drop);
    overlay.addEventListener('pointercancel', drop);
    // A click on the picture zooms in / back to fit and never reaches the overlay's "click to close".
    overlay.addEventListener('click', (e) => {
      if (e.target !== current()) return;
      e.stopPropagation();
      if (!dragged) to(v.s > 1 ? 1 : 2.5, e.clientX, e.clientY);
    }, true);

    return {
      key(e) {
        const f = e.key === '+' || e.key === '=' ? 1.4 : e.key === '-' ? 1 / 1.4 : e.key === '0' ? 0 : null;
        if (f === null || !current()) return false;
        e.preventDefault(); e.stopImmediatePropagation();
        to(v.s * f);
        return true;
      },
    };
  }

  if (typeof module !== 'undefined') module.exports = { zoomAt, clampPan };
  else window.imageZoom = imageZoom;
})();

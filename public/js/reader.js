// Reader PDF layar penuh, dua mode:
// - "page" (default): satu halaman pas layar, ketuk kiri/kanan atau geser untuk pindah halaman
// - "scroll": semua halaman bersambung ke bawah
// Mencatat halaman terakhir dan lama membaca (hanya saat app terlihat).

import { pdfjs, docOptions } from './pdf.js';
import { icons } from './icons.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SCROLL_ZOOMS = [0.5, 0.7, 1, 1.35, 1.75, 2.25];
const PAGE_ZOOMS = [1, 1.5, 2, 3]; // 1 = pas layar
const MAX_PIXELS = 10e6; // batas piksel per canvas (aman untuk memori iPad)
const MODE_KEY = 'shiori.readerMode';

const loadMode = () => { try { return localStorage.getItem(MODE_KEY) === 'scroll' ? 'scroll' : 'page'; } catch { return 'page'; } };
const saveMode = (m) => { try { localStorage.setItem(MODE_KEY, m); } catch { /* abaikan */ } };

export function openReader({ title, startPage = 1, source, zIndex, layers, onExit, onError }) {
  let mode = loadMode();
  const el = document.createElement('div');
  el.className = 'reader';
  el.style.zIndex = zIndex;
  el.innerHTML = `
    <div class="reader-bar">
      <button class="text-btn strong" data-r="close">Selesai</button>
      <div class="reader-title">${esc(title)}</div>
      <div class="reader-tools">
        <button class="icon-btn js-mode" data-r="mode"></button>
        <button class="icon-btn" data-r="out" aria-label="Perkecil">${icons.minus}</button>
        <button class="icon-btn" data-r="in" aria-label="Perbesar">${icons.plus}</button>
      </div>
    </div>
    <div class="reader-scroll"><div class="reader-pages"></div><div class="spinner reader-spin"></div></div>
    <button class="reader-pill" data-r="jump">– / –</button>`;
  layers.appendChild(el);
  requestAnimationFrame(() => el.classList.add('in'));

  const scroller = el.querySelector('.reader-scroll');
  const pagesEl = el.querySelector('.reader-pages');
  const pill = el.querySelector('.reader-pill');

  let doc = null;
  let task = null;
  let n = 0;
  let cur = startPage;
  let ratios = [];
  let closed = false;
  let scrollZoom = 2;
  let pageZoom = 0;

  // ---------- waktu baca ----------
  let activeMs = 0;
  let activeSince = document.visibilityState === 'visible' ? Date.now() : null;
  const onVis = () => {
    if (document.visibilityState === 'visible') activeSince = activeSince ?? Date.now();
    else if (activeSince) { activeMs += Date.now() - activeSince; activeSince = null; }
  };
  document.addEventListener('visibilitychange', onVis);

  const updatePill = () => { pill.textContent = n ? `${cur} / ${n}` : '– / –'; };
  const drawModeBtn = () => {
    const b = el.querySelector('.js-mode');
    b.innerHTML = mode === 'page' ? icons.scrollMode : icons.pageMode;
    b.setAttribute('aria-label', mode === 'page' ? 'Mode gulir' : 'Mode per halaman');
    b.title = b.getAttribute('aria-label');
    el.classList.toggle('paged', mode === 'page');
  };

  // ---------- gambar satu halaman ke canvas ----------
  async function drawPage(p, cssW, onJob) {
    const page = await doc.getPage(p);
    const v1 = page.getViewport({ scale: 1 });
    ratios[p - 1] = v1.height / v1.width;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const scale = Math.min((cssW * dpr) / v1.width, Math.sqrt(MAX_PIXELS / (v1.width * v1.height)));
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const job = page.render({ canvasContext: ctx, viewport: vp });
    onJob?.(job);
    await job.promise;
    page.cleanup();
    return canvas;
  }
  const freeCanvas = (c) => { if (c) { c.width = 0; c.height = 0; c.remove(); } };

  // =========================================================
  // MODE PER HALAMAN
  // =========================================================
  const cache = new Map(); // p -> { w, canvas }
  let showSeq = 0;

  function fitWidth(p) {
    const cs = getComputedStyle(scroller);
    const availW = scroller.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const availH = scroller.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    const r = ratios[p - 1] || ratios[0] || 1.414;
    return Math.floor(Math.min(availW, availH / r) * PAGE_ZOOMS[pageZoom]);
  }

  async function getCanvas(p, w) {
    const c = cache.get(p);
    if (c && c.w === w) return c.canvas;
    const canvas = await drawPage(p, w);
    if (closed) { freeCanvas(canvas); return null; }
    const old = cache.get(p);
    if (old && old.canvas !== canvas && !old.canvas.isConnected) freeCanvas(old.canvas);
    cache.set(p, { w, canvas });
    return canvas;
  }

  function prune(center) {
    for (const [p, c] of cache) {
      if (Math.abs(p - center) > 2 && !c.canvas.isConnected) { freeCanvas(c.canvas); cache.delete(p); }
    }
  }

  async function showPage(p) {
    if (!doc) return;
    p = Math.min(Math.max(1, p), n);
    const seq = ++showSeq;
    cur = p;
    updatePill();
    // ukuran halaman ini perlu diketahui dulu supaya pas layar
    if (!ratios[p - 1] || ratios[p - 1] === ratios[0]) {
      const v = (await doc.getPage(p)).getViewport({ scale: 1 });
      ratios[p - 1] = v.height / v.width;
      if (seq !== showSeq || closed) return;
    }
    const w = fitWidth(p);
    const h = Math.round(w * ratios[p - 1]);
    let div = pagesEl.firstElementChild;
    if (!div) { div = document.createElement('div'); div.className = 'reader-page'; pagesEl.appendChild(div); }
    div.style.width = `${w}px`;
    div.style.height = `${h}px`;
    const cached = cache.get(p);
    if (cached?.w === w) div.replaceChildren(cached.canvas);
    else if (!div.firstChild || div.dataset.p !== String(p)) div.replaceChildren();
    div.dataset.p = p;
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;
    try {
      const canvas = await getCanvas(p, w);
      if (seq !== showSeq || closed || !canvas) return;
      div.replaceChildren(canvas);
      // siapkan halaman tetangga supaya pindah halaman terasa instan
      for (const q of [p + 1, p - 1, p + 2]) {
        if (q >= 1 && q <= n && seq === showSeq) await getCanvas(q, fitWidth(q)).catch(() => {});
      }
      prune(p);
    } catch (e) {
      if (e?.name !== 'RenderingCancelledException') console.warn('render gagal', p, e);
    }
  }

  const next = () => { if (cur < n) showPage(cur + 1); };
  const prev = () => { if (cur > 1) showPage(cur - 1); };

  // =========================================================
  // MODE GULIR
  // =========================================================
  let divs = [];
  const rendered = new Map(); // p -> { width }
  const jobs = new Map();
  let observer = null;

  const scrollWidth = () => Math.floor(Math.min(scroller.clientWidth - 24, 920) * SCROLL_ZOOMS[scrollZoom]);

  function layoutScroll() {
    const w = scrollWidth();
    divs.forEach((d, i) => { d.style.width = `${w}px`; d.style.height = `${Math.round(w * (ratios[i] || ratios[0]))}px`; });
  }
  function scrollToPage(p, frac = 0) {
    const d = divs[p - 1];
    if (d) scroller.scrollTop = d.offsetTop - 8 + frac * d.offsetHeight;
  }
  function currentFromScroll() {
    const y = scroller.scrollTop + scroller.clientHeight * 0.35;
    let lo = 0;
    let hi = divs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (divs[mid].offsetTop <= y) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  }
  async function renderScroll(p) {
    if (closed || jobs.has(p)) return;
    const w = scrollWidth();
    if (rendered.get(p)?.width === w) return;
    const div = divs[p - 1];
    try {
      const before = div.offsetHeight;
      jobs.set(p, null);
      const canvas = await drawPage(p, w, (job) => jobs.set(p, job));
      jobs.delete(p);
      if (closed || mode !== 'scroll' || !div.isConnected) { freeCanvas(canvas); return; }
      const h = Math.round(w * ratios[p - 1]);
      if (Math.abs(h - before) > 2) {
        div.style.height = `${h}px`;
        if (div.offsetTop < scroller.scrollTop) scroller.scrollTop += h - before;
      }
      freeCanvas(div.querySelector('canvas'));
      div.appendChild(canvas);
      rendered.set(p, { width: w });
    } catch (e) {
      jobs.delete(p);
      if (e?.name !== 'RenderingCancelledException') console.warn('render gagal', p, e);
    }
  }
  function unrenderScroll(p) {
    jobs.get(p)?.cancel();
    jobs.delete(p);
    if (rendered.has(p)) { freeCanvas(divs[p - 1]?.querySelector('canvas')); rendered.delete(p); }
  }
  function observeScroll() {
    observer?.disconnect();
    observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const p = Number(e.target.dataset.p);
        if (e.isIntersecting) renderScroll(p); else unrenderScroll(p);
      }
    }, { root: scroller, rootMargin: '120% 0px' });
    divs.forEach((d) => observer.observe(d));
  }
  let raf = 0;
  scroller.addEventListener('scroll', () => {
    if (mode !== 'scroll' || raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const c = currentFromScroll();
      if (c !== cur) { cur = c; updatePill(); }
    });
  }, { passive: true });

  // =========================================================
  // ganti mode / zoom / ukuran layar
  // =========================================================
  function teardown() {
    observer?.disconnect();
    observer = null;
    jobs.forEach((j) => j?.cancel());
    jobs.clear();
    rendered.clear();
    cache.forEach((c) => freeCanvas(c.canvas));
    cache.clear();
    showSeq += 1;
    pagesEl.replaceChildren();
    divs = [];
  }

  function enterMode() {
    if (!doc) return;
    teardown();
    drawModeBtn();
    if (mode === 'page') {
      showPage(cur);
    } else {
      const frag = document.createDocumentFragment();
      divs = Array.from({ length: n }, (_, i) => {
        const d = document.createElement('div');
        d.className = 'reader-page';
        d.dataset.p = i + 1;
        frag.appendChild(d);
        return d;
      });
      pagesEl.appendChild(frag);
      layoutScroll();
      scrollToPage(cur);
      observeScroll();
    }
  }

  function zoomBy(d) {
    if (!doc) return;
    if (mode === 'page') {
      const z = Math.max(0, Math.min(PAGE_ZOOMS.length - 1, pageZoom + d));
      if (z === pageZoom) return;
      pageZoom = z;
      el.classList.toggle('zoomed', pageZoom > 0);
      showPage(cur);
    } else {
      const z = Math.max(0, Math.min(SCROLL_ZOOMS.length - 1, scrollZoom + d));
      if (z === scrollZoom) return;
      const div = divs[cur - 1];
      const frac = div ? Math.max(0, (scroller.scrollTop - div.offsetTop) / div.offsetHeight) : 0;
      const p = cur;
      scrollZoom = z;
      layoutScroll();
      scrollToPage(p, frac);
      [...rendered.keys()].forEach((k) => rendered.set(k, { width: -1 }));
      observeScroll();
    }
  }

  let resizeT;
  const onResize = () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (doc && !closed) enterMode(); }, 200);
  };
  window.addEventListener('resize', onResize);

  // ---------- input: ketuk, geser, keyboard ----------
  let touch = null;
  let swiped = false;
  scroller.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { touch = null; return; }
    touch = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
  }, { passive: true });
  scroller.addEventListener('touchend', (e) => {
    if (!touch || mode !== 'page' || pageZoom !== 0) { touch = null; return; }
    const t = e.changedTouches[0];
    const dx = t.clientX - touch.x;
    const dy = t.clientY - touch.y;
    touch = null;
    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      swiped = true;
      setTimeout(() => { swiped = false; }, 350);
      if (dx < 0) next(); else prev();
    }
  }, { passive: true });

  scroller.addEventListener('click', (e) => {
    if (swiped) return;
    if (mode === 'page') {
      const r = scroller.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width;
      if (x < 0.3) { prev(); return; }
      if (x > 0.7) { next(); return; }
    }
    el.classList.toggle('bare');
  });

  function onKey(e) {
    if (e.target.closest?.('input, textarea')) return;
    const fwd = ['ArrowRight', 'PageDown', ' '].includes(e.key) || (mode === 'page' && e.key === 'ArrowDown');
    const back = ['ArrowLeft', 'PageUp'].includes(e.key) || (mode === 'page' && e.key === 'ArrowUp');
    if (e.key === 'Escape') close();
    else if (fwd) { e.preventDefault(); if (mode === 'page') next(); else scrollToPage(Math.min(n, cur + 1)); }
    else if (back) { e.preventDefault(); if (mode === 'page') prev(); else scrollToPage(Math.max(1, cur - 1)); }
    else if (e.key === '+' || e.key === '=') zoomBy(1);
    else if (e.key === '-') zoomBy(-1);
  }
  document.addEventListener('keydown', onKey);

  el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-r]')?.dataset.r;
    if (!a) return;
    e.stopPropagation();
    if (a === 'close') close();
    if (a === 'in') zoomBy(1);
    if (a === 'out') zoomBy(-1);
    if (a === 'mode') { mode = mode === 'page' ? 'scroll' : 'page'; saveMode(mode); enterMode(); }
    if (a === 'jump' && n) {
      const v = parseInt(prompt(`Ke halaman (1–${n})`, cur), 10);
      if (v >= 1 && v <= n) { if (mode === 'page') showPage(v); else scrollToPage(v); }
    }
  });

  // ---------- tutup ----------
  function cleanupListeners() {
    document.removeEventListener('visibilitychange', onVis);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('resize', onResize);
  }
  function close() {
    if (closed) return;
    closed = true;
    if (activeSince) { activeMs += Date.now() - activeSince; activeSince = null; }
    cleanupListeners();
    teardown();
    el.classList.remove('in');
    setTimeout(() => { el.remove(); doc?.destroy(); task?.destroy(); }, 300);
    onExit?.({ page: cur, total: n, activeMs });
  }

  // ---------- buka dokumen ----------
  drawModeBtn();
  (async () => {
    try {
      const L = await pdfjs();
      task = L.getDocument({ ...source, ...docOptions(), disableAutoFetch: true, rangeChunkSize: 1 << 20 });
      doc = await task.promise;
      if (closed) { doc.destroy(); return; }
      n = doc.numPages;
      const first = (await doc.getPage(1)).getViewport({ scale: 1 });
      ratios = Array(n).fill(first.height / first.width);
      el.querySelector('.reader-spin')?.remove();
      cur = Math.min(Math.max(1, startPage), n);
      updatePill();
      enterMode();
    } catch (e) {
      el.querySelector('.reader-spin')?.remove();
      closed = true;
      cleanupListeners();
      el.remove();
      onError?.(e);
    }
  })();

  return { close };
}

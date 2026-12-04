import * as db from './db.js';
import { sync, api, config } from './sync.js';
import { inspectPdf, titleFromFileName } from './pdf.js';
import { openReader } from './reader.js';
import { startScan } from './scanner.js';
import { icons } from './icons.js';

// ---------- state ----------
const STATUS = { reading: 'Sedang Dibaca', want: 'Ingin Dibaca', finished: 'Selesai', dropped: 'Berhenti' };
const FILTERS = [['all', 'Semua'], ['want', 'Ingin Dibaca'], ['finished', 'Selesai'], ['dropped', 'Berhenti']];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const PALETTE = ['#8a5a44', '#3d5a80', '#6b705c', '#9c6644', '#5e548e', '#2a6f6f', '#a4508b', '#7f5539', '#495867', '#b5651d'];

const S = {
  books: [], sessions: [], notes: [], collections: [], prefs: { id: 'main', yearlyGoal: 12 }, groupId: null,
  coverUrls: new Map(), localFiles: new Map(),
  view: 'home', filter: 'all', query: '', searching: false, year: new Date().getFullYear(),
  timer: null, timerOpen: false, syncing: false, syncError: '',
};
const STORE_OF = { books: 'books', sessions: 'sessions', notes: 'notes', collections: 'collections' };

const app = document.getElementById('app');
const layers = document.getElementById('layers');
const toastEl = document.getElementById('toast');
let zTop = 50;
const sheets = [];

// ---------- util ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const byId = (id) => S.books.find((b) => b.id === id);
const num = (n) => Number(n || 0).toLocaleString('id-ID');
const pad = (n) => String(n).padStart(2, '0');
const pct = (b) => (b.totalPages ? Math.min(100, Math.round(((b.currentPage || 0) / b.totalPages) * 100)) : 0);
const hash = (s) => { let h = 7; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) | 0; return Math.abs(h); };
const fmtDate = (t, time = false) => new Date(t).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', ...(time ? { hour: '2-digit', minute: '2-digit' } : {}) });
const fmtSize = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(b >= 10485760 ? 0 : 1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

function fmtDur(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (h) return m ? `${h} j ${m} m` : `${h} jam`;
  if (m) return `${m} menit`;
  return `${sec} detik`;
}
function fmtClock(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

function cover(b) {
  const url = b.coverId && S.coverUrls.get(b.coverId);
  if (url) return `<div class="cover-wrap"><img src="${url}" alt=""></div>`;
  const c = PALETTE[hash(b.title || '?') % PALETTE.length];
  return `<div class="cover-wrap"><div class="ph" style="background:linear-gradient(160deg, ${c}, color-mix(in srgb, ${c} 65%, #000))"><div class="t">${esc(b.title)}</div><div class="a">${esc(b.author || '')}</div></div></div>`;
}
function coverBg(b) {
  const url = b.coverId && S.coverUrls.get(b.coverId);
  if (url) return `background-image:url(${url})`;
  const c = PALETTE[hash(b.title || '?') % PALETTE.length];
  return `background:${c}`;
}

// ---------- data ----------
async function load() {
  const [books, sessions, notes, prefs, covers, collections] = await Promise.all(['books', 'sessions', 'notes', 'prefs', 'covers', 'collections'].map((s) => db.getAll(s)));
  S.books = books.filter((r) => !r.deleted);
  S.collections = collections.filter((r) => !r.deleted).sort((a, b) => a.name.localeCompare(b.name, 'id'));
  S.sessions = sessions.filter((r) => !r.deleted);
  S.notes = notes.filter((r) => !r.deleted);
  S.prefs = prefs.find((p) => p.id === 'main' && !p.deleted) || { id: 'main', yearlyGoal: 12 };
  const ids = new Set(covers.map((c) => c.id));
  for (const [id, url] of S.coverUrls) if (!ids.has(id)) { URL.revokeObjectURL(url); S.coverUrls.delete(id); }
  for (const c of covers) if (c.blob && !S.coverUrls.has(c.id)) S.coverUrls.set(c.id, URL.createObjectURL(c.blob));
  S.timer = await db.getMeta('timer', null);
  await loadFiles();
}

async function loadFiles() {
  S.localFiles = new Map((await db.getAll('files')).filter((f) => f.blob).map((f) => [f.id, f.uploaded]));
}

async function persist(store, rec) {
  const saved = await db.save(store, rec);
  if (store === 'prefs') S.prefs = saved;
  else {
    const arr = S[STORE_OF[store]];
    const i = arr.findIndex((r) => r.id === saved.id);
    if (i >= 0) arr[i] = saved; else arr.push(saved);
    if (store === 'collections') arr.sort((a, b) => a.name.localeCompare(b.name, 'id'));
  }
  refreshAll();
  scheduleSync();
  return saved;
}

async function remove(store, rec) {
  await db.softDelete(store, rec);
  const arr = S[STORE_OF[store]];
  const i = arr.findIndex((r) => r.id === rec.id);
  if (i >= 0) arr.splice(i, 1);
}

async function storeCover(blob) {
  const id = db.uid();
  await db.put('covers', { id, blob, uploaded: 0 });
  S.coverUrls.set(id, URL.createObjectURL(blob));
  return id;
}

async function resizeImage(blob, maxW = 600, maxH = 900) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Gambar tidak bisa dibuka')); i.src = url; });
    const scale = Math.min(1, maxW / img.naturalWidth, maxH / img.naturalHeight);
    const w = Math.round(img.naturalWidth * scale);
    const h = Math.round(img.naturalHeight * scale);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    return await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.86));
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------- sync ----------
let syncTimer;
function scheduleSync(delay = 1500) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync(false), delay);
}
async function runSync(manual) {
  S.syncing = true;
  updateSyncBadge();
  try {
    const r = await sync(async () => { await load(); refreshAll(); }, {
      onUpload: async (state, count, err) => {
        if (state === 'start') toast(count > 1 ? `Mengunggah ${count} PDF ke server…` : 'Mengunggah PDF ke server…');
        if (state === 'done') { toast('PDF tersimpan di server'); await loadFiles(); refreshAll(); }
        if (state === 'error') { toast(err?.message || 'Upload PDF gagal'); await loadFiles(); refreshAll(); }
      },
      onDownload: async (state, count) => {
        if (state === 'start') toast(count > 1 ? `Mengunduh ${count} PDF untuk dibaca offline…` : 'Mengunduh PDF untuk dibaca offline…');
        if (state === 'done') {
          await loadFiles();
          refreshAll();
          if (count) toast(count > 1 ? `${count} PDF siap dibaca offline` : 'PDF siap dibaca offline');
        }
      },
    });
    S.syncError = '';
    if (manual) toast(r.skipped ? 'Token server belum diatur' : r.offline ? 'Sedang offline' : 'Sync selesai');
  } catch (e) {
    S.syncError = e.message || 'Sync gagal';
    if (manual) toast(S.syncError);
  } finally {
    S.syncing = false;
    updateSyncBadge();
  }
}
function updateSyncBadge() {
  const g = document.querySelector('.js-gear');
  if (!g) return;
  g.querySelector('.dot')?.remove();
  if (S.syncError) g.insertAdjacentHTML('beforeend', '<span class="dot"></span>');
  g.classList.toggle('spin', S.syncing);
}

// ---------- render utama ----------
function refreshAll() {
  render();
  sheets.forEach((s) => s.refresh?.());
}

function render() {
  if (S.view === 'group' && !S.collections.some((c) => c.id === S.groupId)) S.view = 'home';
  app.innerHTML = S.view === 'stats' ? renderStats() : S.view === 'all' ? renderAll() : S.view === 'group' ? renderGroup() : renderHome();
  app.insertAdjacentHTML('beforeend', renderMini());
  updateSyncBadge();
  tickClocks();
}

function lastActivity() {
  const m = new Map();
  for (const s of S.sessions) m.set(s.bookId, Math.max(m.get(s.bookId) || 0, s.end || 0));
  return m;
}

function renderHome() {
  const toolbar = `
    <div class="toolbar">
      <button class="icon-btn ${S.searching ? 'filled' : ''}" data-act="search" aria-label="Cari">${icons.search}</button>
      <button class="icon-btn" data-act="stats" aria-label="Statistik">${icons.chart}</button>
      <button class="icon-btn js-gear" data-act="settings" aria-label="Pengaturan">${icons.gear}</button>
      <button class="icon-btn filled" data-act="add" aria-label="Tambah buku">${icons.plus}</button>
    </div>
    <h1 class="large-title">Bacaan</h1>`;

  if (!S.books.length) {
    return `${toolbar}
      <div class="empty">
        <div class="glyph">${icons.book}</div>
        <h3>Rak masih kosong</h3>
        <p>Tambahkan buku yang sedang atau ingin kamu baca.</p>
        <button class="pill-btn" data-act="add">${icons.plus} Tambah Buku</button>
      </div>`;
  }

  const act = lastActivity();
  const reading = S.books.filter((b) => b.status === 'reading')
    .sort((a, b) => Math.max(act.get(b.id) || 0, b.updatedAt) - Math.max(act.get(a.id) || 0, a.updatedAt));

  return `${toolbar}
    ${S.searching ? `<label class="searchbar">${icons.search}<input type="search" class="js-q" placeholder="Cari judul atau penulis" value="${esc(S.query)}" autocomplete="off" enterkeyhint="search"></label>` : ''}
    <div class="js-reading" ${S.searching && S.query ? 'hidden' : ''}>
      ${reading.length ? `
      <section class="section">
        <div class="section-head"><h2>Sedang Dibaca</h2></div>
        <div class="reading-row">${reading.map(readingCard).join('')}</div>
      </section>` : ''}
    </div>
    <section class="section">
      <div class="section-head">
        <h2>Perpustakaan</h2>
        <div class="head-links">
          <button class="text-btn" data-act="new-group">${icons.plus} Grup</button>
          <button class="text-btn" data-act="all">Semua Buku ${icons.chevR}</button>
        </div>
      </div>
      <div class="js-lib">${libraryHTML()}</div>
    </section>`;
}

function readingCard(b) {
  const p = pct(b);
  const active = S.timer?.bookId === b.id;
  return `
    <div class="reading-card" data-act="open" data-id="${b.id}" role="button" tabindex="0">
      ${cover(b)}
      <div class="info">
        <div class="title">${esc(b.title)}</div>
        <div class="author">${esc(b.author || '')}</div>
        <div class="bottom">
          <div class="progress"><i style="width:${p}%"></i></div>
          <div class="progress-label">${b.totalPages ? `${p}% · hal. ${num(b.currentPage)} dari ${num(b.totalPages)}` : `hal. ${num(b.currentPage)}`}</div>
          <button class="pill-btn ${active ? 'ghost' : ''}" data-act="read" data-id="${b.id}">${active ? `${icons.pause}<span class="js-clock">00:00</span>` : `${icons.play} Baca`}</button>
        </div>
      </div>
    </div>`;
}

const byNewest = (a, b) => (b.createdAt || 0) - (a.createdAt || 0);
const groupOf = (b) => (b.collectionId && S.collections.some((c) => c.id === b.collectionId) ? b.collectionId : null);
const groupName = (id) => S.collections.find((c) => c.id === id)?.name || '';

const bookTile = (b) => `
    <button class="tile" data-act="open" data-id="${b.id}" aria-label="${esc(b.title)}">
      ${cover(b)}
      <div class="tile-meta">${tileMeta(b)}</div>
    </button>`;

function miniCover(b) {
  const url = b.coverId && S.coverUrls.get(b.coverId);
  if (url) return `<img class="mini" src="${url}" alt="">`;
  return `<span class="mini" style="background:${PALETTE[hash(b.title || '?') % PALETTE.length]}"></span>`;
}

function groupTile(c) {
  const books = S.books.filter((b) => groupOf(b) === c.id).sort(byNewest);
  return `
    <button class="tile group-tile" data-act="group" data-id="${c.id}" aria-label="${esc(c.name)}">
      <div class="group-cover"><div class="group-grid">${[0, 1, 2, 3].map((i) => (books[i] ? miniCover(books[i]) : '<span class="mini blank"></span>')).join('')}</div></div>
      <div class="group-name">${esc(c.name)}</div>
      <div class="tile-meta">${books.length} buku</div>
    </button>`;
}

// beranda: grup dulu, lalu buku yang tidak punya grup. Saat mencari: semua buku yang cocok.
function libraryHTML() {
  const q = S.query.trim().toLowerCase();
  if (S.searching && q) {
    const list = S.books.filter((b) => `${b.title} ${b.author || ''} ${b.isbn || ''}`.toLowerCase().includes(q)).sort(byNewest);
    return list.length ? `<div class="grid">${list.map(bookTile).join('')}</div>` : '<div class="muted">Tidak ada yang cocok.</div>';
  }
  const loose = S.books.filter((b) => !groupOf(b)).sort(byNewest);
  if (!S.collections.length && !loose.length) return '<div class="muted">Belum ada buku di sini.</div>';
  return `<div class="grid">${S.collections.map(groupTile).join('')}${loose.map(bookTile).join('')}</div>`;
}

function renderAll() {
  let list = S.books.slice().sort(byNewest);
  if (S.filter !== 'all') list = list.filter((b) => b.status === S.filter);
  return `
    <div class="toolbar">
      <button class="text-btn" data-act="home">${icons.back} Bacaan</button>
      <span class="spacer"></span>
      <button class="icon-btn filled" data-act="add" aria-label="Tambah buku">${icons.plus}</button>
    </div>
    <h1 class="large-title">Semua Buku</h1>
    <nav class="filters" style="margin:-8px 0 22px">${FILTERS.map(([k, v]) => `<button class="${S.filter === k ? 'on' : ''}" data-act="filter" data-v="${k}">${v}</button>`).join('')}</nav>
    ${list.length ? `<div class="grid">${list.map((b) => bookTile(b)).join('')}</div>` : '<div class="muted">Belum ada buku di sini.</div>'}`;
}

function renderGroup() {
  const c = S.collections.find((x) => x.id === S.groupId);
  const list = S.books.filter((b) => groupOf(b) === c.id).sort(byNewest);
  return `
    <div class="toolbar">
      <button class="text-btn" data-act="home">${icons.back} Bacaan</button>
      <span class="spacer"></span>
      <button class="icon-btn" data-act="group-add" aria-label="Atur buku di grup">${icons.plus}</button>
      <button class="icon-btn" data-act="group-menu" aria-label="Opsi grup">${icons.more}</button>
    </div>
    <h1 class="large-title" style="margin-bottom:4px">${esc(c.name)}</h1>
    <div class="view-sub">${list.length} buku</div>
    ${list.length ? `<div class="grid">${list.map(bookTile).join('')}</div>`
      : `<div class="empty" style="padding-top:8vh"><h3>Grup ini masih kosong</h3><p>Pilih buku yang mau dimasukkan ke grup ini.</p>
          <button class="pill-btn" data-act="group-add">${icons.plus} Tambah Buku</button></div>`}`;
}

function tileMeta(b) {
  if (b.status === 'finished') return `${icons.check} Selesai`;
  if (b.status === 'reading') return b.totalPages ? `${pct(b)}%` : 'Dibaca';
  if (b.status === 'dropped') return 'Berhenti';
  return '';
}

function renderMini() {
  if (!S.timer || S.timerOpen) return '';
  const b = byId(S.timer.bookId);
  if (!b) return '';
  return `
    <div class="mini-player" data-act="open-timer" role="button" tabindex="0">
      ${cover(b)}
      <div class="t">${esc(b.title)}<small><span class="js-clock">00:00</span>${S.timer.runningSince ? '' : ' · dijeda'}</small></div>
      <button class="icon-btn" data-act="timer-toggle" aria-label="Jeda/lanjut">${S.timer.runningSince ? icons.pause : icons.play}</button>
    </div>`;
}

// ---------- statistik ----------
function yearStats(y) {
  const inY = (t) => t && new Date(t).getFullYear() === y;
  const finished = S.books.filter((b) => b.status === 'finished' && inY(b.finishedAt)).sort((a, b) => b.finishedAt - a.finishedAt);
  const sess = S.sessions.filter((s) => inY(s.end));
  const months = Array(12).fill(0);
  let seconds = 0;
  let pages = 0;
  for (const s of sess) {
    seconds += s.duration || 0;
    pages += Math.max(0, s.pages || 0);
    months[new Date(s.end).getMonth()] += (s.duration || 0) / 60;
  }
  return { finished, seconds, pages, months, count: sess.filter((s) => s.duration > 0).length };
}

function streak() {
  const days = new Set(S.sessions.filter((s) => s.duration > 0 || s.pages > 0).map((s) => dayKey(s.end)));
  const d = new Date();
  if (!days.has(dayKey(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (days.has(dayKey(d))) { n += 1; d.setDate(d.getDate() - 1); }
  return n;
}

function renderStats() {
  const y = S.year;
  const st = yearStats(y);
  const goal = Math.max(1, S.prefs.yearlyGoal || 12);
  const done = st.finished.length;
  const C = 2 * Math.PI * 40;
  const dash = Math.min(1, done / goal) * C;
  const maxM = Math.max(...st.months, 1);
  const hours = Math.floor(st.seconds / 3600);
  const mins = Math.round((st.seconds % 3600) / 60);
  return `
    <div class="toolbar">
      <button class="text-btn" data-act="home">${icons.back} Bacaan</button>
      <span class="spacer"></span>
      <button class="icon-btn js-gear" data-act="settings" aria-label="Pengaturan">${icons.gear}</button>
    </div>
    <h1 class="large-title">Statistik</h1>
    <div class="year-switch">
      <button class="icon-btn" data-act="year" data-d="-1" aria-label="Tahun sebelumnya">${icons.chevL}</button>
      <b>${y}</b>
      <button class="icon-btn" data-act="year" data-d="1" aria-label="Tahun berikutnya" ${y >= new Date().getFullYear() ? 'disabled style="opacity:.25"' : ''}>${icons.chevR}</button>
    </div>

    <button class="card goal" data-act="goal" style="margin-bottom:12px">
      <svg width="96" height="96" viewBox="0 0 96 96">
        <circle cx="48" cy="48" r="40" fill="none" stroke="var(--fill)" stroke-width="9"/>
        <circle cx="48" cy="48" r="40" fill="none" stroke="var(--accent)" stroke-width="9" stroke-linecap="round"
          stroke-dasharray="${dash} ${C}" transform="rotate(-90 48 48)"/>
      </svg>
      <div>
        <div class="big">${done}<small> / ${goal} buku</small></div>
        <div class="sub">${done >= goal ? 'Target tahun ini tercapai' : `Target ${y} · ketuk untuk ubah`}</div>
      </div>
    </button>

    <div class="stats-grid">
      <div class="card"><div class="k">Waktu baca</div><div class="v">${hours ? `${hours}<small>jam</small> ${mins}<small>mnt</small>` : `${mins}<small>menit</small>`}</div></div>
      <div class="card"><div class="k">Halaman</div><div class="v">${num(st.pages)}</div></div>
      <div class="card"><div class="k">Hari beruntun</div><div class="v">${streak()}<small>hari</small></div></div>
      <div class="card"><div class="k">Sesi baca</div><div class="v">${num(st.count)}</div></div>
    </div>

    <div class="card" style="margin-bottom:34px">
      <div class="k">Waktu baca per bulan</div>
      <div class="bars">${st.months.map((m, i) => `
        <div class="bar" title="${Math.round(m)} menit"><i class="${m ? '' : 'zero'}" style="height:${m ? Math.max(4, (m / maxM) * 100) : 2}%"></i><span>${MONTHS[i]}</span></div>`).join('')}
      </div>
    </div>

    <section class="section">
      <div class="section-head"><h2>Selesai di ${y}</h2></div>
      ${st.finished.length ? `<div class="mini-grid">${st.finished.map((b) => `<button class="tile" data-act="open" data-id="${b.id}">${cover(b)}</button>`).join('')}</div>`
        : '<div class="muted" style="text-align:left;padding:0">Belum ada buku yang selesai tahun ini.</div>'}
    </section>`;
}

// ---------- aksi halaman utama ----------
const actions = {
  search() {
    S.searching = !S.searching;
    if (!S.searching) S.query = '';
    render();
    if (S.searching) document.querySelector('.js-q')?.focus();
  },
  stats() { S.view = 'stats'; S.year = new Date().getFullYear(); render(); window.scrollTo(0, 0); },
  all() { S.view = 'all'; render(); window.scrollTo(0, 0); },
  group(el) { S.view = 'group'; S.groupId = el.dataset.id; render(); window.scrollTo(0, 0); },
  'new-group': () => openNameSheet({
    title: 'Grup Baru', placeholder: 'Nama grup, mis. Majalah', save: async (name) => {
      const c = await persist('collections', { id: db.uid(), name });
      S.view = 'group'; S.groupId = c.id; render(); window.scrollTo(0, 0);
      openGroupPicker(c.id);
    },
  }),
  'group-add': () => openGroupPicker(S.groupId),
  'group-menu': () => openGroupMenu(S.groupId),
  home() { S.view = 'home'; render(); window.scrollTo(0, 0); },
  settings: () => openSettings(),
  add: () => openAdd(),
  open: (el) => openBook(el.dataset.id),
  read: (el) => readBook(el.dataset.id),
  filter(el) { S.filter = el.dataset.v; render(); },
  year(el) { S.year += Number(el.dataset.d); render(); },
  goal: () => openGoal(),
  'open-timer': () => openTimer(),
  'timer-toggle': () => toggleTimer(),
};

app.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]');
  if (!t || t.disabled) return;
  e.stopPropagation();
  actions[t.dataset.act]?.(t, e);
});
app.addEventListener('input', (e) => {
  if (!e.target.matches('.js-q')) return;
  S.query = e.target.value;
  app.querySelector('.js-lib').innerHTML = libraryHTML();
  app.querySelector('.js-reading').hidden = !!S.query.trim();
});

// ---------- sheet ----------
function openSheet({ title = '', left = '', right = '', body = '', wide = false, onClose } = {}) {
  const bd = document.createElement('div');
  bd.className = 'backdrop';
  bd.style.zIndex = ++zTop;
  bd.innerHTML = `
    <div class="sheet ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <div class="sheet-bar"><div>${left}</div><h3>${esc(title)}</h3><div>${right}</div></div>
      <div class="sheet-body">${body}</div>
    </div>`;
  layers.appendChild(bd);
  requestAnimationFrame(() => requestAnimationFrame(() => bd.classList.add('in')));
  const el = bd.firstElementChild;
  const ctl = {
    el, body: el.querySelector('.sheet-body'), closed: false,
    setTitle(t) { el.querySelector('.sheet-bar h3').textContent = t; },
    close() {
      if (ctl.closed) return;
      ctl.closed = true;
      sheets.splice(sheets.indexOf(ctl), 1);
      onClose?.();
      bd.classList.remove('in');
      setTimeout(() => bd.remove(), 320);
    },
  };
  bd.addEventListener('click', (e) => { if (e.target === bd) ctl.close(); });
  sheets.push(ctl);
  return ctl;
}

function on(ctl, handlers) {
  ctl.el.addEventListener('click', (e) => {
    const t = e.target.closest('[data-a]');
    if (!t || !ctl.el.contains(t) || t.disabled) return;
    const fn = handlers[t.dataset.a];
    if (fn) { e.preventDefault(); fn(t, e); }
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sheets.length) sheets[sheets.length - 1].close();
});

// ---------- grup ----------
function openNameSheet({ title, value = '', placeholder = '', save }) {
  const ctl = openSheet({
    title,
    left: '<button class="text-btn" data-a="cancel">Batal</button>',
    right: '<button class="text-btn strong" data-a="save">Simpan</button>',
  });
  ctl.body.innerHTML = `<div class="group"><div class="row"><input name="name" value="${esc(value)}" placeholder="${esc(placeholder)}" style="text-align:left" autocapitalize="words" autocomplete="off" enterkeyhint="done"></div></div>`;
  const input = ctl.body.querySelector('input');
  const doSave = async () => {
    const name = input.value.trim();
    if (!name) { toast('Nama grup belum diisi'); input.focus(); return; }
    ctl.close();
    await save(name);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
  on(ctl, { cancel: () => ctl.close(), save: doSave });
  setTimeout(() => input.focus(), 350);
}

function openGroupMenu(gid) {
  const c = S.collections.find((x) => x.id === gid);
  if (!c) return;
  const ctl = openSheet({ title: c.name, right: '<button class="text-btn" data-a="close">Tutup</button>', left: '<span></span>' });
  ctl.body.innerHTML = `
    <div class="group">
      <button class="row" data-a="books">Atur buku di grup ini</button>
      <button class="row" data-a="rename">Ganti nama</button>
    </div>
    <div class="group"><button class="row danger" data-a="delete">Hapus grup</button></div>
    <div class="group-foot" style="margin-top:-14px">Menghapus grup tidak menghapus bukunya. Bukunya kembali tampil di beranda.</div>`;
  on(ctl, {
    close: () => ctl.close(),
    books() { ctl.close(); openGroupPicker(gid); },
    rename() {
      ctl.close();
      openNameSheet({ title: 'Ganti Nama Grup', value: c.name, save: (name) => persist('collections', { ...c, name }) });
    },
    async delete() {
      if (!confirm(`Hapus grup "${c.name}"? Bukunya tidak ikut terhapus.`)) return;
      for (const b of S.books.filter((x) => groupOf(x) === gid)) await persist('books', { ...b, collectionId: null });
      await remove('collections', c);
      ctl.close();
      S.view = 'home';
      refreshAll();
      scheduleSync();
      toast('Grup dihapus');
    },
  });
}

function openGroupPicker(gid) {
  const c = S.collections.find((x) => x.id === gid);
  if (!c) return;
  const sel = new Set(S.books.filter((b) => groupOf(b) === gid).map((b) => b.id));
  const rank = (b) => (sel.has(b.id) ? 0 : groupOf(b) ? 2 : 1);
  const list = S.books.slice().sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, 'id'));
  const ctl = openSheet({
    title: c.name,
    left: '<button class="text-btn" data-a="cancel">Batal</button>',
    right: '<button class="text-btn strong" data-a="save">Simpan</button>',
  });
  ctl.body.innerHTML = list.length ? `
    <div class="group-foot" style="margin:0 16px 10px">Pilih buku untuk grup ini. Buku yang sudah ada di grup lain akan dipindahkan.</div>
    <div class="group">${list.map((b) => `
      <button class="pick-row" data-a="toggle" data-id="${b.id}">
        <span class="pick-thumb">${miniCover(b)}</span>
        <span class="pick-txt"><span class="t">${esc(b.title)}</span><span class="s">${groupOf(b) && groupOf(b) !== gid ? `di grup ${esc(groupName(groupOf(b)))}` : esc(b.author || '')}</span></span>
        <span class="check ${sel.has(b.id) ? 'on' : ''}">${icons.check}</span>
      </button>`).join('')}</div>` : '<div class="muted">Belum ada buku.</div>';
  on(ctl, {
    cancel: () => ctl.close(),
    toggle(el) {
      const id = el.dataset.id;
      if (sel.has(id)) sel.delete(id); else sel.add(id);
      el.querySelector('.check').classList.toggle('on', sel.has(id));
    },
    async save() {
      ctl.close();
      for (const b of S.books.slice()) {
        const inG = groupOf(b) === gid;
        if (sel.has(b.id) && !inG) await persist('books', { ...b, collectionId: gid });
        else if (!sel.has(b.id) && inG) await persist('books', { ...b, collectionId: null });
      }
    },
  });
}

function groupOptions(current, withNew) {
  return `<option value="" ${!current ? 'selected' : ''}>Tanpa grup</option>
    ${S.collections.map((c) => `<option value="${c.id}" ${current === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
    ${withNew ? '<option value="__new">+ Grup baru…</option>' : ''}`;
}

// ---------- detail buku ----------
function openBook(id) {
  let tab = 'notes';
  const ctl = openSheet({
    left: '<button class="text-btn" data-a="close">Tutup</button>',
    right: '<button class="text-btn" data-a="edit">Edit</button>',
  });
  const draw = () => {
    const b = byId(id);
    if (!b) { ctl.close(); return; }
    const y = ctl.body.scrollTop;
    ctl.body.innerHTML = detailHTML(b, tab);
    ctl.body.scrollTop = y;
  };
  ctl.refresh = draw;
  ctl.bookId = id;
  draw();
  on(ctl, {
    close: () => ctl.close(),
    edit: () => openEditor(byId(id)),
    tab(el) { tab = el.dataset.tab; draw(); },
    read() { if (!byId(id).fileId) ctl.close(); readBook(id); },
    'pdf-attach': () => pickPdf((files) => addPdfFiles(files, id), false),
    'pdf-offline': () => downloadPdf(id),
    async 'pdf-upload'(el) {
      const { token } = await config();
      if (!token) { toast('Isi token server di Pengaturan dulu'); openSettings(); return; }
      el.disabled = true;
      await runSync(true);
      el.disabled = false;
    },
    async 'pdf-local-remove'() {
      const b = byId(id);
      if (!confirm('Hapus salinan PDF di perangkat ini? File tetap ada di server, dan tidak akan diunduh otomatis lagi kecuali kamu tekan "Simpan offline".')) return;
      await db.del('files', b.fileId);
      const skip = new Set(await db.getMeta('noAutoDownload', []));
      skip.add(b.fileId);
      await db.setMeta('noAutoDownload', [...skip]);
      await loadFiles();
      refreshAll();
    },
    async 'pdf-detach'() {
      const b = byId(id);
      if (!confirm('Lepas PDF dari buku ini? Catatan dan progres tetap ada.')) return;
      await removePdfFile(b.fileId);
      const { fileId, fileName, fileSize, ...rest } = b;
      await persist('books', rest);
    },
    progress: () => openPageSheet(id),
    addnote: () => openNoteEditor(id),
    note: (el) => openNoteEditor(id, el.dataset.id),
    async sess(el) {
      const s = S.sessions.find((x) => x.id === el.dataset.id);
      if (s && confirm('Hapus sesi ini dari riwayat?')) { await remove('sessions', s); refreshAll(); scheduleSync(); }
    },
  });
  ctl.el.addEventListener('change', (e) => {
    if (e.target.matches('.group-select')) {
      const v = e.target.value;
      if (v === '__new') {
        e.target.value = groupOf(byId(id)) || '';
        openNameSheet({
          title: 'Grup Baru', placeholder: 'Nama grup', save: async (name) => {
            const c = await persist('collections', { id: db.uid(), name });
            await persist('books', { ...byId(id), collectionId: c.id });
            toast(`Dimasukkan ke grup "${name}"`);
          },
        });
      } else {
        persist('books', { ...byId(id), collectionId: v || null });
      }
    } else if (e.target.matches('.status-select')) setStatus(id, e.target.value);
  });
}

function detailHTML(b, tab) {
  const p = pct(b);
  const active = S.timer?.bookId === b.id;
  const tabs = [['notes', 'Catatan'], ['history', 'Riwayat'], ['info', 'Info']];
  return `
    <div class="detail-head">
      ${cover(b)}
      <div class="detail-info">
        <h2>${esc(b.title)}</h2>
        ${b.author ? `<div class="author">${esc(b.author)}</div>` : ''}
        <div class="pill-row">
          <select class="status-select" aria-label="Status">
            ${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${b.status === k ? 'selected' : ''}>${v}</option>`).join('')}
          </select>
          <select class="status-select group-select" aria-label="Grup">${groupOptions(groupOf(b), true)}</select>
        </div>
        <button class="progress-tap" data-a="progress">
          <div class="progress"><i style="width:${p}%"></i></div>
          <div class="progress-label">${b.totalPages ? `<b>Hal. ${num(b.currentPage)}</b> dari ${num(b.totalPages)} · ${p}%` : `<b>Hal. ${num(b.currentPage)}</b>`}</div>
        </button>
        <div><button class="pill-btn" data-a="read">${b.fileId ? `${icons.book} Baca PDF` : `${icons.play} ${active ? 'Lihat Sesi' : b.status === 'finished' ? 'Baca Lagi' : 'Mulai Baca'}`}</button></div>
      </div>
    </div>
    <div class="seg">${tabs.map(([k, v]) => `<button class="${tab === k ? 'on' : ''}" data-a="tab" data-tab="${k}">${v}</button>`).join('')}</div>
    ${tab === 'notes' ? notesHTML(b) : tab === 'history' ? historyHTML(b) : infoHTML(b)}`;
}

function notesHTML(b) {
  const list = S.notes.filter((n) => n.bookId === b.id).sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
  return `
    <div class="group"><button class="row" data-a="addnote">${icons.plus} Tambah catatan</button></div>
    ${list.length ? `<div class="group">${list.map((n) => `
      <button class="note ${n.kind === 'quote' ? 'quote' : ''}" data-a="note" data-id="${n.id}">
        <div class="txt">${esc(n.text)}</div>
        <div class="meta">${n.page ? `Hal. ${num(n.page)} · ` : ''}${fmtDate(n.createdAt)}</div>
      </button>`).join('')}</div>` : '<div class="muted">Belum ada catatan atau kutipan.</div>'}`;
}

function historyHTML(b) {
  const list = S.sessions.filter((s) => s.bookId === b.id).sort((x, y) => y.end - x.end);
  if (!list.length) return '<div class="muted">Belum ada sesi baca.</div>';
  const total = list.reduce((a, s) => a + (s.duration || 0), 0);
  return `
    <div class="group">${list.map((s) => `
      <button class="hist" data-a="sess" data-id="${s.id}">
        <div><div class="d">${fmtDate(s.end, true)}</div><div class="s">Hal. ${num(s.fromPage)} → ${num(s.toPage)}</div></div>
        <div class="r">${s.duration ? fmtDur(s.duration) : 'Update manual'}<br>${num(s.pages)} hal.</div>
      </button>`).join('')}</div>
    <div class="group-foot">Total ${fmtDur(total)} · ${list.filter((s) => s.duration).length} sesi. Ketuk sesi untuk menghapus.</div>`;
}

function infoHTML(b) {
  const rows = [
    ['Halaman', b.totalPages ? num(b.totalPages) : ''], ['Penerbit', b.publisher], ['Tahun', b.year], ['ISBN', b.isbn],
    ['Ditambahkan', b.createdAt && fmtDate(b.createdAt)], ['Mulai baca', b.startedAt && fmtDate(b.startedAt)], ['Selesai', b.finishedAt && fmtDate(b.finishedAt)],
  ].filter(([, v]) => v);
  return `
    ${fileHTML(b)}
    ${rows.length ? `<div class="group">${rows.map(([k, v]) => `<div class="row"><span>${k}</span><span class="value selectable">${esc(v)}</span></div>`).join('')}</div>` : ''}
    ${b.description ? `<div class="group"><div class="desc">${esc(b.description)}</div></div>` : ''}`;
}

function fileHTML(b) {
  if (!b.fileId) {
    return `<div class="group"><button class="row" data-a="pdf-attach">${icons.file} Lampirkan PDF</button></div>
      <div class="group-foot">Atau seret file PDF ke jendela ini.</div>`;
  }
  const local = S.localFiles.get(b.fileId);
  const where = local === undefined ? 'Hanya di server'
    : local === -1 ? 'Hanya di perangkat ini (terlalu besar untuk diunggah)'
      : local ? 'Di perangkat ini & server' : 'Di perangkat ini · menunggu diunggah';
  return `
    <div class="group-label">File</div>
    <div class="group">
      <div class="row"><span style="display:flex;gap:10px;align-items:center;min-width:0">${icons.file}<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(b.fileName || 'PDF')}</span></span><span class="value" style="flex:none">${b.fileSize ? fmtSize(b.fileSize) : ''}</span></div>
      <div class="row"><span>Lokasi</span><span class="value">${where}</span></div>
      ${local === 0 ? '<button class="row" data-a="pdf-upload">Unggah ke server sekarang</button>' : ''}
      ${local === undefined ? '<button class="row" data-a="pdf-offline">Simpan offline di perangkat ini</button>' : ''}
      ${local === 1 ? '<button class="row" data-a="pdf-local-remove">Hapus dari perangkat ini</button>' : ''}
      <button class="row" data-a="pdf-attach">Ganti PDF</button>
      <button class="row" data-a="pdf-detach" style="color:var(--danger)">Lepas PDF</button>
    </div>`;
}

async function setStatus(id, status) {
  const b = { ...byId(id), status };
  if (status === 'reading' && !b.startedAt) b.startedAt = Date.now();
  if (status === 'finished') {
    b.finishedAt = b.finishedAt || Date.now();
    if (b.totalPages) b.currentPage = b.totalPages;
  } else {
    b.finishedAt = null;
  }
  await persist('books', b);
}

// ---------- editor buku (baru / edit) ----------
function openEditor(book, { prefill = {}, coverCandidates = [], onSaved } = {}) {
  const isNew = !book;
  const f = { status: 'want', currentPage: 0, ...(book || {}), ...prefill };
  let pendingCover = null;
  let pendingUrl = null;
  let busy = false;

  const ctl = openSheet({
    title: isNew ? 'Buku Baru' : 'Edit Buku',
    left: '<button class="text-btn" data-a="cancel">Batal</button>',
    right: '<button class="text-btn strong" data-a="save">Simpan</button>',
    onClose() { if (pendingUrl) URL.revokeObjectURL(pendingUrl); },
  });

  const field = (name, label, value, attrs = '') => `<div class="row"><label>${label}</label><input name="${name}" value="${esc(value ?? '')}" ${attrs}></div>`;
  const coverArea = () => {
    if (busy) return '<div class="busy">Memuat cover…</div>';
    const fake = { ...f, title: valueOf('title') ?? f.title, author: valueOf('author') ?? f.author };
    if (pendingUrl) return `<div class="cover-wrap"><img src="${pendingUrl}" alt=""></div>`;
    return cover(fake);
  };
  const valueOf = (n) => ctl.body.querySelector(`[name="${n}"]`)?.value;

  ctl.body.innerHTML = `
    <div class="cover-edit">
      <div class="js-cover">${coverArea()}</div>
      <button class="text-btn" data-a="pick">${icons.camera} ${f.coverId || coverCandidates.length ? 'Ganti Cover' : 'Tambah Cover'}</button>
      <input type="file" accept="image/*" hidden class="js-file">
    </div>
    <div class="group">
      ${field('title', 'Judul', f.title, 'placeholder="Wajib" autocapitalize="words"')}
      ${field('author', 'Penulis', f.author, 'autocapitalize="words"')}
      ${field('totalPages', 'Halaman', f.totalPages || '', 'type="number" inputmode="numeric" min="0" placeholder="0"')}
      <div class="row"><label>Status</label>
        <select name="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${f.status === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      </div>
      ${S.collections.length ? `<div class="row"><label>Grup</label><select name="collectionId">${groupOptions(f.collectionId && S.collections.some((c) => c.id === f.collectionId) ? f.collectionId : (isNew && S.view === 'group' ? S.groupId : ''), false)}</select></div>` : ''}
    </div>
    <div class="group">
      ${field('publisher', 'Penerbit', f.publisher)}
      ${field('year', 'Tahun', f.year, 'inputmode="numeric" maxlength="4"')}
      ${field('isbn', 'ISBN', f.isbn, 'inputmode="numeric" autocapitalize="off"')}
      <div class="row col"><label>Sinopsis</label><textarea name="description" rows="5">${esc(f.description || '')}</textarea></div>
    </div>
    ${isNew ? '' : '<div class="group"><button class="row danger" data-a="delete">Hapus Buku</button></div>'}`;

  const redrawCover = () => { ctl.body.querySelector('.js-cover').innerHTML = coverArea(); };
  const setPending = (blob) => {
    if (pendingUrl) URL.revokeObjectURL(pendingUrl);
    pendingCover = blob;
    pendingUrl = blob ? URL.createObjectURL(blob) : null;
    redrawCover();
  };

  ctl.body.addEventListener('input', (e) => { if (!pendingUrl && !f.coverId && /title|author/.test(e.target.name)) redrawCover(); });

  // cover dari hasil pencarian: ambil lewat server (proxy) supaya bisa disimpan lokal
  if (coverCandidates.length) {
    busy = true;
    redrawCover();
    const qs = coverCandidates.map((u) => `url=${encodeURIComponent(u)}`).join('&');
    api(`/api/cover-proxy?${qs}`)
      .then((r) => r.blob())
      .then((blob) => resizeImage(blob))
      .then((blob) => { busy = false; setPending(blob); })
      .catch(() => { busy = false; redrawCover(); });
  }

  const fileInput = ctl.body.querySelector('.js-file');
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    if (!file) return;
    try { setPending(await resizeImage(file)); } catch (e) { toast(e.message); }
    fileInput.value = '';
  });

  on(ctl, {
    cancel: () => ctl.close(),
    pick: () => fileInput.click(),
    async save() {
      const v = (n) => (valueOf(n) || '').trim();
      const title = v('title');
      if (!title) { toast('Judul belum diisi'); ctl.body.querySelector('[name=title]').focus(); return; }
      const status = v('status');
      const rec = {
        ...(book || { id: db.uid(), currentPage: 0 }),
        title, author: v('author'), totalPages: Math.max(0, parseInt(v('totalPages'), 10) || 0), status,
        publisher: v('publisher'), year: v('year'), isbn: v('isbn').replace(/[^0-9Xx]/g, ''), description: v('description'),
      };
      if (ctl.body.querySelector('[name=collectionId]')) rec.collectionId = v('collectionId') || null;
      if (status === 'reading' && !rec.startedAt) rec.startedAt = Date.now();
      if (status === 'finished') { rec.finishedAt = rec.finishedAt || Date.now(); if (rec.totalPages) rec.currentPage = rec.totalPages; }
      else rec.finishedAt = null;
      if (rec.totalPages && rec.currentPage > rec.totalPages) rec.currentPage = rec.totalPages;
      if (pendingCover) rec.coverId = await storeCover(pendingCover);
      await persist('books', rec);
      ctl.close();
      if (isNew) toast('Buku ditambahkan');
      onSaved?.(rec);
    },
    async delete() {
      if (!confirm(`Hapus "${book.title}" beserta catatan dan riwayatnya?`)) return;
      for (const s of S.sessions.filter((x) => x.bookId === book.id)) await remove('sessions', s);
      for (const n of S.notes.filter((x) => x.bookId === book.id)) await remove('notes', n);
      await remove('books', book);
      if (book.fileId) await removePdfFile(book.fileId);
      if (S.timer?.bookId === book.id) await setTimer(null);
      ctl.close();
      refreshAll();
      scheduleSync();
      toast('Buku dihapus');
    },
  });
}

// ---------- tambah buku: cari / scan ----------
function openAdd() {
  let stopScan = null;
  let searchSeq = 0;
  const ctl = openSheet({
    title: 'Tambah Buku',
    left: '<button class="text-btn" data-a="close">Batal</button>',
    right: '<button class="text-btn" data-a="manual">Isi Manual</button>',
    onClose() { stopScan?.(); },
  });
  ctl.isAdd = true;
  ctl.body.innerHTML = `
    <div class="add-search">
      <label class="searchbar">${icons.search}<input type="search" class="js-q" placeholder="Judul, penulis, atau ISBN" enterkeyhint="search" autocomplete="off"></label>
      <button class="icon-btn" data-a="scan" aria-label="Scan barcode">${icons.scan}</button>
      <button class="icon-btn" data-a="pdf" aria-label="Upload PDF">${icons.upload}</button>
    </div>
    <div class="js-out"><div class="muted">Cari berdasarkan judul atau ISBN, scan barcode di belakang buku, atau upload PDF (bisa juga diseret ke sini).</div></div>`;
  const input = ctl.body.querySelector('.js-q');
  const out = ctl.body.querySelector('.js-out');
  let results = [];

  const thumbOf = (r) => {
    const g = r.covers.find((u) => u.includes('books.google'));
    const o = r.covers.find((u) => u.includes('openlibrary'));
    return g || (o ? o.replace('-L.jpg', '-M.jpg') : '');
  };

  async function search(q, { fromScan = false } = {}) {
    q = q.trim();
    if (!q) return;
    const my = ++searchSeq;
    out.innerHTML = '<div class="spinner"></div>';
    try {
      const res = await (await api(`/api/lookup?q=${encodeURIComponent(q)}`)).json();
      if (my !== searchSeq) return;
      results = res.results || [];
      if (fromScan && results.length === 1) { pick(0); return; }
      if (!results.length) {
        if (fromScan) {
          toast('Data buku tidak ditemukan, isi manual ya');
          openEditor(null, { prefill: { isbn: q }, onSaved: () => ctl.close() });
        }
        out.innerHTML = '<div class="muted">Tidak ditemukan. Coba kata kunci lain atau isi manual.</div>';
        return;
      }
      out.innerHTML = `<div class="group">${results.map((r, i) => `
        <button class="result" data-a="pick" data-i="${i}">
          <div class="thumb">${thumbOf(r) ? `<img src="${esc(thumbOf(r))}" alt="" style="width:100%;height:100%;object-fit:cover" onerror="this.remove()">` : ''}${icons.book}</div>
          <div style="min-width:0">
            <div class="t">${esc(r.title)}${r.subtitle ? `: ${esc(r.subtitle)}` : ''}</div>
            <div class="s">${esc([r.authors.join(', '), r.year, r.pages ? `${r.pages} hal.` : ''].filter(Boolean).join(' · '))}</div>
          </div>
        </button>`).join('')}</div>`;
    } catch (e) {
      if (my !== searchSeq) return;
      if (e.code === 'NO_TOKEN') {
        out.innerHTML = `<div class="muted">Pencarian butuh server. Atur alamat & token di Pengaturan, atau isi manual.</div>
          <div class="group"><button class="row" data-a="settings">Buka Pengaturan</button></div>`;
      } else {
        out.innerHTML = `<div class="muted">Gagal mencari: ${esc(e.message)}${navigator.onLine ? '' : ' (offline)'}.</div>`;
      }
    }
  }

  function pick(i) {
    const r = results[i];
    openEditor(null, {
      prefill: {
        title: r.title + (r.subtitle && r.title.length < 40 ? `: ${r.subtitle}` : ''),
        author: r.authors.join(', '), totalPages: r.pages || '', publisher: r.publisher, year: r.year, isbn: r.isbn, description: r.description,
      },
      coverCandidates: r.covers,
      onSaved: () => ctl.close(),
    });
  }

  let deb;
  input.addEventListener('input', () => {
    clearTimeout(deb);
    if (input.value.trim().length >= 3) deb = setTimeout(() => search(input.value), 600);
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(deb); input.blur(); search(input.value); } });

  on(ctl, {
    close: () => ctl.close(),
    manual: () => openEditor(null, { prefill: { title: /^\d/.test(input.value) ? '' : input.value.trim() }, onSaved: () => ctl.close() }),
    settings: () => openSettings(),
    pdf: () => pickPdf((files) => { ctl.close(); addPdfFiles(files); }, true),
    pick: (el) => pick(Number(el.dataset.i)),
    async scan() {
      if (stopScan) { stopScan(); stopScan = null; out.innerHTML = ''; return; }
      if (!navigator.mediaDevices?.getUserMedia) { toast('Kamera tidak tersedia'); return; }
      out.innerHTML = `
        <div class="scanner"><video playsinline muted autoplay></video><div class="frame"></div><div class="hint">Arahkan ke barcode ISBN</div></div>
        <div class="group"><button class="row" data-a="scan">Batal scan</button></div>`;
      stopScan = await startScan(out.querySelector('video'), (code) => {
        stopScan = null;
        navigator.vibrate?.(30);
        input.value = code;
        search(code, { fromScan: true });
      }, (err) => {
        stopScan = null;
        out.innerHTML = `<div class="muted">Kamera tidak bisa dibuka: ${esc(err.message || err.name)}</div>`;
      });
    },
  });
  setTimeout(() => input.focus(), 350);
}

// ---------- catatan ----------
function openNoteEditor(bookId, noteId) {
  const n = noteId ? S.notes.find((x) => x.id === noteId) : null;
  const ctl = openSheet({
    title: n ? 'Catatan' : 'Catatan Baru',
    left: '<button class="text-btn" data-a="cancel">Batal</button>',
    right: '<button class="text-btn strong" data-a="save">Simpan</button>',
  });
  const b = byId(bookId);
  ctl.body.innerHTML = `
    <div class="group"><div class="row col"><textarea name="text" rows="7" placeholder="Tulis catatan atau kutipan…">${esc(n?.text || '')}</textarea></div></div>
    <div class="group">
      <div class="row"><label>Halaman</label><input name="page" type="number" inputmode="numeric" min="0" value="${esc(n?.page || (n ? '' : b?.currentPage || ''))}" placeholder="—"></div>
      <label class="row toggle-row"><span style="flex:1">Kutipan</span><input type="checkbox" name="quote" ${n?.kind === 'quote' ? 'checked' : ''}></label>
    </div>
    ${n ? '<div class="group"><button class="row danger" data-a="delete">Hapus Catatan</button></div>' : ''}`;
  const q = (s) => ctl.body.querySelector(s);
  on(ctl, {
    cancel: () => ctl.close(),
    async save() {
      const text = q('[name=text]').value.trim();
      if (!text) { toast('Catatan masih kosong'); return; }
      await persist('notes', {
        ...(n || { id: db.uid(), bookId }), text,
        page: parseInt(q('[name=page]').value, 10) || 0,
        kind: q('[name=quote]').checked ? 'quote' : 'note',
      });
      ctl.close();
    },
    async delete() {
      if (!confirm('Hapus catatan ini?')) return;
      await remove('notes', n);
      ctl.close();
      refreshAll();
      scheduleSync();
    },
  });
  setTimeout(() => { if (!n) q('[name=text]').focus(); }, 350);
}

// ---------- progres halaman (manual / akhir sesi) ----------
function openPageSheet(bookId, { session } = {}) {
  const b = byId(bookId);
  if (!b) return;
  const total = b.totalPages || 0;
  const ctl = openSheet({
    title: session ? 'Sesi Selesai' : 'Progres',
    left: '<button class="text-btn" data-a="cancel">Batal</button>',
  });
  ctl.body.innerHTML = `
    ${session ? `<div class="page-sub" style="margin:6px 0 18px;font-size:17px;color:var(--label)">Kamu membaca <b>${fmtDur(session.durationSec)}</b></div>` : ''}
    <div class="page-sub" style="margin:0">Sampai halaman</div>
    <div class="page-input">
      <button class="icon-btn" data-a="dec" aria-label="Kurangi">−</button>
      <input type="number" inputmode="numeric" min="0" ${total ? `max="${total}"` : ''} value="${b.currentPage || 0}">
      <button class="icon-btn" data-a="inc" aria-label="Tambah">+</button>
    </div>
    <div class="page-sub js-of"></div>
    <div class="group"><label class="row toggle-row"><span style="flex:1">Tandai buku selesai</span><input type="checkbox" class="js-fin" ${b.status === 'finished' ? 'checked' : ''}></label></div>
    <button class="block-btn" data-a="save">Simpan</button>
    ${session ? '<button class="link-btn" data-a="discard">Buang sesi ini</button>' : ''}`;
  const input = ctl.body.querySelector('input[type=number]');
  const fin = ctl.body.querySelector('.js-fin');
  const of = ctl.body.querySelector('.js-of');
  const from = session ? session.startPage : (b.currentPage || 0);
  const upd = (auto = true) => {
    const v = Math.max(0, parseInt(input.value, 10) || 0);
    const diff = v - from;
    of.textContent = [total ? `dari ${num(total)} · ${Math.min(100, Math.round((v / total) * 100))}%` : 'jumlah halaman belum diisi',
      diff > 0 ? `+${num(diff)} halaman` : ''].filter(Boolean).join(' · ');
    if (auto && total) fin.checked = v >= total;
  };
  upd(false);
  input.addEventListener('input', () => upd());
  input.addEventListener('change', () => { if (total && parseInt(input.value, 10) > total) { input.value = total; upd(); } });
  input.addEventListener('focus', () => input.select());
  on(ctl, {
    cancel: () => ctl.close(),
    dec() { input.value = Math.max(0, (parseInt(input.value, 10) || 0) - 1); upd(); },
    inc() { const v = (parseInt(input.value, 10) || 0) + 1; input.value = total ? Math.min(total, v) : v; upd(); },
    async save() {
      let to = Math.max(0, parseInt(input.value, 10) || 0);
      if (total) to = Math.min(total, to);
      const now = Date.now();
      const pages = Math.max(0, to - from);
      if (session || pages) {
        await persist('sessions', {
          id: db.uid(), bookId, start: session ? session.startedAt : now, end: now,
          duration: session ? session.durationSec : 0, fromPage: from, toPage: to, pages, manual: session ? 0 : 1,
        });
      }
      const cur = byId(bookId);
      const rec = { ...cur, currentPage: to };
      if (fin.checked) { rec.status = 'finished'; rec.finishedAt = cur.finishedAt || now; if (total) rec.currentPage = total; }
      else {
        if (cur.status !== 'reading') rec.status = 'reading';
        rec.finishedAt = null;
        rec.startedAt = cur.startedAt || now;
      }
      await persist('books', rec);
      if (session) { await setTimer(null); closeTimer(); }
      ctl.close();
      toast(session ? `Tersimpan · ${fmtDur(session.durationSec)}${pages ? `, ${num(pages)} halaman` : ''}` : 'Progres disimpan');
      if (fin.checked && cur.status !== 'finished') setTimeout(() => toast(`Selesai membaca "${cur.title}"`), 2700);
    },
    async discard() {
      if (!confirm('Buang sesi ini? Waktunya tidak akan dicatat.')) return;
      await setTimer(null);
      closeTimer();
      ctl.close();
      render();
    },
  });
}

function openGoal() {
  const ctl = openSheet({ title: 'Target Tahunan', left: '<button class="text-btn" data-a="cancel">Batal</button>' });
  ctl.body.innerHTML = `
    <div class="page-sub" style="margin:0">Buku per tahun</div>
    <div class="page-input">
      <button class="icon-btn" data-a="dec">−</button>
      <input type="number" inputmode="numeric" min="1" value="${S.prefs.yearlyGoal || 12}">
      <button class="icon-btn" data-a="inc">+</button>
    </div>
    <div style="height:18px"></div>
    <button class="block-btn" data-a="save">Simpan</button>`;
  const input = ctl.body.querySelector('input');
  on(ctl, {
    cancel: () => ctl.close(),
    dec() { input.value = Math.max(1, (parseInt(input.value, 10) || 1) - 1); },
    inc() { input.value = (parseInt(input.value, 10) || 0) + 1; },
    async save() { await persist('prefs', { ...S.prefs, yearlyGoal: Math.max(1, parseInt(input.value, 10) || 1) }); ctl.close(); },
  });
}

// ---------- PDF ----------
function readBook(id) {
  const b = byId(id);
  if (b?.fileId) readPdf(id);
  else startReading(id);
}

function pickPdf(cb, multiple) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/pdf,.pdf';
  input.multiple = !!multiple;
  input.addEventListener('change', () => { if (input.files.length) cb([...input.files]); });
  input.click();
}

const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

async function storeFile(file) {
  const id = db.uid();
  await db.put('files', { id, blob: file, name: file.name, uploaded: 0 });
  S.localFiles.set(id, 0);
  return id;
}

async function removePdfFile(fileId) {
  if (!fileId) return;
  await db.del('files', fileId);
  S.localFiles.delete(fileId);
  api(`/api/files/${fileId}`, { method: 'DELETE' }).catch(() => {}); // kalau gagal, cukup jadi file yatim di server
}

async function addPdfFiles(files, targetId) {
  const pdfs = [...files].filter(isPdf);
  if (!pdfs.length) { toast('Hanya file PDF yang bisa ditambahkan'); return; }
  if (targetId && byId(targetId)) {
    await attachPdf(targetId, pdfs[0]);
    return;
  }
  toast(pdfs.length > 1 ? `Memproses ${pdfs.length} PDF…` : 'Memproses PDF…');
  let ok = 0;
  for (const f of pdfs) {
    try {
      const info = await inspectPdf(f);
      const fileId = await storeFile(f);
      const coverId = info.cover ? await storeCover(info.cover) : undefined;
      await persist('books', {
        id: db.uid(), title: info.title || titleFromFileName(f.name), author: info.author, totalPages: info.pages,
        currentPage: 0, status: 'want', fileId, fileName: f.name, fileSize: f.size, coverId,
        collectionId: S.view === 'group' ? S.groupId : null,
      });
      ok += 1;
    } catch (e) {
      console.warn(e);
      toast(`Gagal membaca ${f.name}`);
    }
  }
  if (ok) toast(ok > 1 ? `${ok} buku ditambahkan dari PDF` : 'Buku ditambahkan dari PDF');
}

async function attachPdf(id, file) {
  toast('Memproses PDF…');
  try {
    const info = await inspectPdf(file);
    const b = byId(id);
    const old = b.fileId;
    const fileId = await storeFile(file);
    const rec = { ...b, fileId, fileName: file.name, fileSize: file.size };
    if (!b.totalPages) rec.totalPages = info.pages;
    if (!b.coverId && info.cover) rec.coverId = await storeCover(info.cover);
    await persist('books', rec);
    if (old) await removePdfFile(old);
    toast(`PDF dilampirkan ke "${b.title}"`);
  } catch (e) {
    console.warn(e);
    toast(`Gagal membaca ${file.name}`);
  }
}

async function downloadPdf(id) {
  const b = byId(id);
  toast('Mengunduh PDF…');
  try {
    const blob = await (await api(`/api/files/${b.fileId}`)).blob();
    await db.put('files', { id: b.fileId, blob, name: b.fileName, uploaded: 1 });
    await db.setMeta('noAutoDownload', (await db.getMeta('noAutoDownload', [])).filter((x) => x !== b.fileId));
    await loadFiles();
    refreshAll();
    toast('PDF tersimpan offline');
  } catch (e) {
    toast(e.status === 404 ? 'PDF belum terunggah dari perangkat asalnya' : `Gagal mengunduh: ${e.message}`);
  }
}

async function readPdf(id) {
  const b = byId(id);
  const local = await db.get('files', b.fileId);
  let source;
  if (local?.blob) {
    source = { data: new Uint8Array(await local.blob.arrayBuffer()) };
  } else {
    const { url, token } = await config();
    if (!token) { toast('PDF ada di server. Atur token di Pengaturan dulu.'); return; }
    if (!navigator.onLine) { toast('Offline, dan PDF ini belum disimpan di perangkat'); return; }
    source = { url: `${url.replace(/\/$/, '')}/api/files/${b.fileId}`, httpHeaders: { Authorization: `Bearer ${token}` } };
  }
  if (b.status === 'want' || b.status === 'dropped') await persist('books', { ...b, status: 'reading', startedAt: b.startedAt || Date.now() });
  const timerRunning = S.timer?.bookId === id; // timer manual sudah mencatat waktunya sendiri
  openReader({
    title: b.title,
    startPage: Math.max(1, b.currentPage || 1),
    source,
    zIndex: ++zTop,
    layers,
    onError(e) {
      toast(e?.status === 404 || /404|Missing/i.test(e?.message || '') ? 'PDF belum terunggah dari perangkat asalnya' : `PDF tidak bisa dibuka: ${e?.message || e}`);
    },
    async onExit({ page, total, activeMs }) {
      const cur = byId(id);
      if (!cur) return;
      const now = Date.now();
      const from = cur.currentPage || 0;
      const pages = Math.max(0, page - from);
      const sec = timerRunning ? 0 : Math.round(activeMs / 1000);
      const counted = sec >= 30 ? sec : 0;
      if (counted || pages) {
        await persist('sessions', {
          id: db.uid(), bookId: id, start: now - counted * 1000, end: now, duration: counted,
          fromPage: from, toPage: page, pages, manual: 0, via: 'pdf',
        });
      }
      const rec = { ...cur, currentPage: page };
      if (!cur.totalPages && total) rec.totalPages = total;
      await persist('books', rec);
      if (counted || pages) toast(`Tersimpan · ${[counted && fmtDur(counted), pages && `${num(pages)} halaman`].filter(Boolean).join(', ')}`);
      const tp = rec.totalPages;
      if (tp && page >= tp && cur.status !== 'finished') {
        setTimeout(() => { if (confirm(`Sudah sampai halaman terakhir. Tandai "${cur.title}" selesai?`)) setStatus(id, 'finished'); }, 350);
      }
    },
  });
}

// seret & lepas PDF ke jendela app
let dragDepth = 0;
const dropEl = document.createElement('div');
dropEl.className = 'drop-overlay';
document.body.appendChild(dropEl);
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const dropTarget = () => [...sheets].reverse().find((x) => x.bookId)?.bookId;
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth += 1;
  const t = dropTarget() && byId(dropTarget());
  dropEl.innerHTML = `<div>${icons.file}<span>${t ? `Lepas untuk melampirkan ke "${esc(t.title)}"` : 'Lepas PDF untuk menambah buku'}</span></div>`;
  dropEl.classList.add('show');
});
window.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
window.addEventListener('dragleave', (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) dropEl.classList.remove('show');
});
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  dropEl.classList.remove('show');
  const target = dropTarget();
  const addSheet = sheets.find((x) => x.isAdd);
  if (addSheet && !target) addSheet.close();
  addPdfFiles(e.dataTransfer.files, target);
});

// ---------- timer baca ----------
const elapsed = (t) => (t ? t.accumulated + (t.runningSince ? Date.now() - t.runningSince : 0) : 0);
async function setTimer(t) { S.timer = t; await db.setMeta('timer', t); }

async function startReading(bookId) {
  if (S.timer && S.timer.bookId !== bookId) {
    const other = byId(S.timer.bookId);
    if (other) { toast(`Selesaikan dulu sesi "${other.title}"`); openTimer(); return; }
    await setTimer(null);
  }
  if (!S.timer) {
    const b = byId(bookId);
    if (b.status === 'want' || b.status === 'dropped') await persist('books', { ...b, status: 'reading', startedAt: b.startedAt || Date.now() });
    const now = Date.now();
    await setTimer({ bookId, startedAt: now, accumulated: 0, runningSince: now, startPage: b.currentPage || 0 });
  }
  openTimer();
}

async function toggleTimer() {
  const t = S.timer;
  if (!t) return;
  if (t.runningSince) await setTimer({ ...t, accumulated: t.accumulated + (Date.now() - t.runningSince), runningSince: null });
  else await setTimer({ ...t, runningSince: Date.now() });
  drawTimerControls();
  render();
}

let timerEl = null;
let wakeLock = null;
async function lockScreen() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* tidak didukung */ }
}

function openTimer() {
  const b = S.timer && byId(S.timer.bookId);
  if (!b) return;
  if (timerEl) timerEl.remove();
  S.timerOpen = true;
  timerEl = document.createElement('div');
  timerEl.className = 'timer-view';
  timerEl.style.zIndex = ++zTop;
  timerEl.innerHTML = `
    <div class="bg" style="${coverBg(b)}"></div>
    <button class="icon-btn close" data-a="min" aria-label="Kecilkan">${icons.chevL}</button>
    ${cover(b)}
    <div class="tt">${esc(b.title)}</div>
    <div class="ta">${esc(b.author || '')}</div>
    <div class="clock js-clock">00:00</div>
    <div class="state js-state"></div>
    <div class="controls">
      <div><button class="round main js-toggle" data-a="toggle"></button><div class="round-label js-toggle-l"></div></div>
      <div><button class="round" data-a="finish" aria-label="Selesai">${icons.stop}</button><div class="round-label">Selesai</div></div>
    </div>`;
  layers.appendChild(timerEl);
  requestAnimationFrame(() => requestAnimationFrame(() => timerEl?.classList.add('in')));
  timerEl.addEventListener('click', (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'min') closeTimer();
    if (a === 'toggle') toggleTimer();
    if (a === 'finish') finishTimer();
  });
  drawTimerControls();
  tickClocks();
  lockScreen();
  render();
}

function drawTimerControls() {
  if (!timerEl || !S.timer) return;
  const running = !!S.timer.runningSince;
  timerEl.querySelector('.js-toggle').innerHTML = running ? icons.pause : icons.play;
  timerEl.querySelector('.js-toggle-l').textContent = running ? 'Jeda' : 'Lanjut';
  timerEl.querySelector('.js-state').textContent = running ? '' : 'Dijeda';
}

function closeTimer() {
  S.timerOpen = false;
  if (timerEl) {
    const el = timerEl;
    timerEl = null;
    el.classList.remove('in');
    setTimeout(() => el.remove(), 400);
  }
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  render();
}

async function finishTimer() {
  const t = S.timer;
  if (!t) return;
  if (t.runningSince) await setTimer({ ...t, accumulated: t.accumulated + (Date.now() - t.runningSince), runningSince: null });
  drawTimerControls();
  openPageSheet(t.bookId, { session: { durationSec: Math.round(S.timer.accumulated / 1000), startedAt: t.startedAt, startPage: t.startPage } });
}

function tickClocks() {
  if (!S.timer) return;
  const txt = fmtClock(elapsed(S.timer));
  document.querySelectorAll('.js-clock').forEach((el) => { if (el.textContent !== txt) el.textContent = txt; });
}
setInterval(tickClocks, 1000);

// ---------- pengaturan ----------
async function openSettings() {
  const url = await db.getMeta('serverUrl', '');
  const token = await db.getMeta('token', '');
  const autoDl = await db.getMeta('autoDownload', 'all');
  const ctl = openSheet({
    title: 'Pengaturan',
    left: '<span></span>',
    right: '<button class="text-btn strong" data-a="done">Selesai</button>',
  });
  const statusLine = async () => {
    const last = await db.getMeta('lastSyncAt', 0);
    if (S.syncError) return `Sync terakhir gagal: ${esc(S.syncError)}`;
    if (!token && !ctl.body.querySelector('[name=token]')?.value) return 'Tanpa server, data hanya tersimpan di perangkat ini dan pencarian buku tidak tersedia.';
    return last ? `Sync terakhir ${fmtDate(last, true)}` : 'Belum pernah sync';
  };
  ctl.body.innerHTML = `
    <div class="group-label">Server</div>
    <div class="group">
      <div class="row"><label>Alamat</label><input name="url" value="${esc(url)}" placeholder="${esc(location.origin)}" inputmode="url" autocapitalize="off" autocorrect="off" spellcheck="false"></div>
      <div class="row"><label>Token</label><input name="token" type="password" value="${esc(token)}" placeholder="RAK_TOKEN" autocomplete="off" autocapitalize="off"></div>
    </div>
    <div class="group-foot js-status"></div>
    <div class="group"><button class="row" data-a="sync">${icons.sync} Sync Sekarang</button></div>
    <div class="group-label">PDF di perangkat ini</div>
    <div class="group">
      <div class="row"><label>Unduh otomatis</label>
        <select name="autoDl">
          <option value="all" ${autoDl === 'all' ? 'selected' : ''}>Semua PDF</option>
          <option value="reading" ${autoDl === 'reading' ? 'selected' : ''}>Yang sedang dibaca</option>
          <option value="off" ${autoDl === 'off' ? 'selected' : ''}>Mati</option>
        </select>
      </div>
    </div>
    <div class="group-foot js-storage">PDF dari perangkat lain otomatis diunduh saat sync, supaya bisa dibaca offline.</div>
    <div class="group-label">Data</div>
    <div class="group">
      <button class="row" data-a="export">Ekspor cadangan (JSON)</button>
      <button class="row" data-a="import">Impor cadangan</button>
    </div>
    <input type="file" accept="application/json,.json" hidden class="js-import">
    <div class="muted" style="font-size:13px">Shiori menyimpan data di perangkat ini dan menyalinnya ke server kamu. File PDF tidak ikut dalam cadangan JSON.</div>`;
  const showStatus = async () => { ctl.body.querySelector('.js-status').innerHTML = await statusLine(); };
  showStatus();
  navigator.storage?.estimate?.().then(({ usage }) => {
    if (usage) ctl.body.querySelector('.js-storage').textContent += ` Penyimpanan terpakai: ${fmtSize(usage)}.`;
  }).catch(() => {});
  const saveFields = async () => {
    const u = ctl.body.querySelector('[name=url]').value.trim().replace(/\/$/, '');
    const tk = ctl.body.querySelector('[name=token]').value.trim();
    const changedServer = u !== url;
    await db.setMeta('serverUrl', u === location.origin ? '' : u);
    await db.setMeta('token', tk);
    await db.setMeta('autoDownload', ctl.body.querySelector('[name=autoDl]').value);
    if (changedServer) await db.setMeta('lastSeq', 0); // server lain: tarik ulang semuanya
    return tk;
  };
  const fileInput = ctl.body.querySelector('.js-import');
  fileInput.addEventListener('change', async () => {
    const f = fileInput.files[0];
    fileInput.value = '';
    if (f) await importData(f);
  });
  on(ctl, {
    async done() { const tk = await saveFields(); ctl.close(); if (tk) runSync(false); },
    async sync(el) {
      el.disabled = true;
      await saveFields();
      await runSync(true);
      el.disabled = false;
      showStatus();
    },
    export: () => exportData(),
    import: () => fileInput.click(),
  });
}

const blobToDataURL = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });

async function exportData() {
  const out = { app: 'shiori', version: 1, exportedAt: new Date().toISOString(), data: {}, covers: {} };
  for (const t of db.SYNCED) out.data[t] = (await db.getAll(t)).filter((r) => !r.deleted).map(({ _dirty, ...r }) => r);
  for (const c of await db.getAll('covers')) if (c.blob) out.covers[c.id] = await blobToDataURL(c.blob);
  const file = new File([JSON.stringify(out)], `shiori-cadangan-${dayKey(Date.now())}.json`, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch { /* dibatalkan */ }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function importData(file) {
  try {
    const j = JSON.parse(await file.text());
    if (!['rak', 'shiori'].includes(j.app) || !j.data) throw new Error('Bukan file cadangan Shiori');
    let n = 0;
    for (const t of db.SYNCED) {
      for (const r of j.data[t] || []) {
        if (!r.id) continue;
        const local = await db.get(t, r.id);
        if (local && local.updatedAt >= r.updatedAt) continue;
        await db.put(t, { ...r, _dirty: 1 });
        n += 1;
      }
    }
    for (const [id, dataUrl] of Object.entries(j.covers || {})) {
      if (await db.get('covers', id)) continue;
      const blob = await (await fetch(dataUrl)).blob();
      await db.put('covers', { id, blob, uploaded: 0 });
    }
    await load();
    refreshAll();
    scheduleSync(300);
    toast(`${n} data diimpor`);
  } catch (e) {
    toast(`Impor gagal: ${e.message}`);
  }
}

// ---------- tarik ke bawah untuk refresh (layar sentuh) ----------
// Sync data + cek versi app baru. Hanya aktif di halaman utama saat posisi paling atas.
const PTR_TRIGGER = 70;
const PTR_MAX = 120;
const ptrEl = document.createElement('div');
ptrEl.className = 'ptr';
ptrEl.innerHTML = icons.sync;
document.body.appendChild(ptrEl);
let ptrStart = null;
let ptrDist = 0;
let ptrBusy = false;

const ptrBlocked = () => ptrBusy || sheets.length || S.timerOpen || document.querySelector('.reader, .timer-view') || window.scrollY > 0;
function ptrSet(d, animate) {
  ptrDist = d;
  const t = animate ? 'transform .25s ease, opacity .25s ease' : 'none';
  ptrEl.style.transition = t;
  app.style.transition = animate ? 'transform .25s ease' : 'none';
  ptrEl.style.transform = `translate(-50%, ${d - 44}px) rotate(${d * 3}deg)`;
  ptrEl.style.opacity = Math.min(1, d / PTR_TRIGGER);
  ptrEl.classList.toggle('ready', d >= PTR_TRIGGER);
  app.style.transform = d ? `translateY(${d * 0.55}px)` : '';
}

window.addEventListener('touchstart', (e) => {
  ptrStart = !ptrBlocked() && e.touches.length === 1 ? e.touches[0].clientY : null;
}, { passive: true });
window.addEventListener('touchmove', (e) => {
  if (ptrStart == null) return;
  const dy = e.touches[0].clientY - ptrStart;
  if (window.scrollY > 0) { ptrStart = null; ptrSet(0, true); return; }
  ptrSet(dy > 0 ? Math.min(PTR_MAX, dy * 0.5) : 0, false);
}, { passive: true });
window.addEventListener('touchend', async () => {
  if (ptrStart == null) return;
  ptrStart = null;
  if (ptrDist < PTR_TRIGGER) { ptrSet(0, true); return; }
  ptrBusy = true;
  ptrSet(60, true);
  ptrEl.classList.add('spinning');
  try { await pullRefresh(); } finally {
    ptrEl.classList.remove('spinning');
    ptrBusy = false;
    ptrSet(0, true);
  }
});

async function pullRefresh() {
  const reg = await navigator.serviceWorker?.getRegistration?.().catch(() => null);
  const before = reg?.active?.scriptURL && (await caches.keys().catch(() => [])).join();
  await Promise.all([runSync(true), reg?.update().catch(() => {})]);
  // ada versi app baru? tunggu sebentar sampai terpasang lalu muat ulang
  if (reg && (reg.installing || reg.waiting)) {
    toast('Memperbarui Shiori…');
    await new Promise((r) => setTimeout(r, 1500));
    location.reload();
    return;
  }
  const after = (await caches.keys().catch(() => [])).join();
  if (before && after && before !== after) location.reload();
}

// ---------- mulai ----------
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  tickClocks();
  scheduleSync(200);
  if (S.timerOpen) lockScreen();
});
window.addEventListener('online', () => scheduleSync(200));
setInterval(() => { if (document.visibilityState === 'visible') runSync(false); }, 60000);

(async function init() {
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  await load();
  render();
  if (S.timer && !byId(S.timer.bookId)) await setTimer(null);
  scheduleSync(300);
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();

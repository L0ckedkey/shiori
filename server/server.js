// Rak — server kecil untuk sync, cover, dan pencarian data buku.
// Tanpa dependency: pakai node:http + node:sqlite (Node >= 22.13).

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Baca .env di folder project kalau ada (jalan langsung pakai `node server/server.js`).
// Variabel yang sudah di-set dari luar (mis. Docker) tidak ditimpa.
const ENV_FILE = path.join(__dirname, '..', '.env');
if (fs.existsSync(ENV_FILE)) {
  try { process.loadEnvFile(ENV_FILE); } catch (e) { console.warn('[rak] gagal membaca .env:', e.message); }
}

const PORT = Number(process.env.PORT || process.env.RAK_PORT || 8080);
const TOKEN = process.env.RAK_TOKEN || '';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(__dirname, '..', 'public'));
const GOOGLE_KEY = process.env.GOOGLE_BOOKS_KEY || '';
const COVER_DIR = path.join(DATA_DIR, 'covers');
const FILE_DIR = path.join(DATA_DIR, 'files');
const MAX_PDF = Number(process.env.MAX_PDF_MB || 500) * 1024 * 1024;
const TABLES = new Set(['books', 'sessions', 'notes', 'prefs', 'collections']);
const COVER_HOSTS = [
  'books.google.com', 'books.googleusercontent.com', 'covers.openlibrary.org',
];

if (!TOKEN) console.warn('[rak] RAK_TOKEN belum di-set: semua endpoint /api akan ditolak.');
fs.mkdirSync(COVER_DIR, { recursive: true });
fs.mkdirSync(FILE_DIR, { recursive: true });

// ---------- database ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'rak.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS records (
    tbl TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL,
    PRIMARY KEY (tbl, id)
  );
  CREATE INDEX IF NOT EXISTS records_seq ON records(seq);
`);
const qGet = db.prepare('SELECT updated_at FROM records WHERE tbl = ? AND id = ?');
const qMaxSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM records');
const qUpsert = db.prepare(`
  INSERT INTO records (tbl, id, data, updated_at, deleted, seq) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT (tbl, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at,
    deleted = excluded.deleted, seq = excluded.seq`);
const qSince = db.prepare('SELECT tbl, id, data, updated_at, deleted, seq FROM records WHERE seq > ? ORDER BY seq LIMIT 5000');

function applyChanges(changes) {
  let seq = qMaxSeq.get().s;
  let accepted = 0;
  db.exec('BEGIN');
  try {
    for (const c of changes) {
      if (!c || !TABLES.has(c.tbl) || !validId(c.id) || !Number.isFinite(c.updatedAt)) continue;
      const cur = qGet.get(c.tbl, c.id);
      if (cur && cur.updated_at >= c.updatedAt) continue; // last-write-wins
      seq += 1;
      qUpsert.run(c.tbl, c.id, JSON.stringify(c.data ?? {}), Math.trunc(c.updatedAt), c.deleted ? 1 : 0, seq);
      accepted += 1;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return accepted;
}

// ---------- helpers ----------
const validId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(id);

function authed(req) {
  if (!TOKEN) return false;
  const h = req.headers.authorization || '';
  const got = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const want = Buffer.from(TOKEN);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf ? 'application/octet-stream' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.slice(0, 3).toString() === 'GIF') return 'image/gif';
  return null;
}

async function fetchJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Rak/1.0 (self-hosted reading tracker)' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

// ---------- file PDF ----------
function receivePdf(req, dest) {
  return new Promise((resolve, reject) => {
    const tmp = `${dest}.part`;
    const out = fs.createWriteStream(tmp);
    let size = 0;
    let checked = false;
    let failed = false;
    const fail = (status, message) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      out.destroy();
      fs.rm(tmp, { force: true }, () => {});
      reject(Object.assign(new Error(message), { status }));
    };
    req.on('data', (c) => {
      if (failed) return;
      if (!checked) {
        checked = true;
        if (c.subarray(0, 5).toString('latin1') !== '%PDF-') return fail(415, 'bukan file PDF');
      }
      size += c.length;
      if (size > MAX_PDF) fail(413, 'file terlalu besar');
    });
    req.on('error', (e) => fail(400, e.message));
    out.on('finish', () => {
      if (failed) return;
      if (!checked) return fail(400, 'file kosong');
      fs.rename(tmp, dest, (e) => (e ? reject(e) : resolve(size)));
    });
    req.pipe(out);
  });
}

function servePdf(req, res, file) {
  const size = fs.statSync(file).size;
  const base = { 'Content-Type': 'application/pdf', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (!m || (!m[1] && !m[2])) {
    res.writeHead(200, { ...base, 'Content-Length': size });
    return fs.createReadStream(file).pipe(res);
  }
  let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  let end = m[1] && m[2] ? Number(m[2]) : size - 1;
  end = Math.min(end, size - 1);
  if (start > end || start >= size) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
  return fs.createReadStream(file, { start, end }).pipe(res);
}

// ---------- pencarian data buku ----------
const cleanIsbn = (s) => String(s || '').replace(/[^0-9Xx]/g, '').toUpperCase();
const isIsbn = (s) => { const c = cleanIsbn(s); return (c.length === 10 || c.length === 13) && /^\d{9,12}[\dX]$/.test(c) && c.replace(/\D/g, '').length >= 9; };

function fromGoogle(item) {
  const v = item.volumeInfo || {};
  const ids = v.industryIdentifiers || [];
  const isbn = (ids.find((i) => i.type === 'ISBN_13') || ids.find((i) => i.type === 'ISBN_10') || {}).identifier || '';
  const covers = [];
  if (isbn) covers.push(`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`);
  const thumb = v.imageLinks?.thumbnail || v.imageLinks?.smallThumbnail;
  if (thumb) covers.push(thumb.replace(/^http:/, 'https:').replace('&edge=curl', ''));
  return {
    source: 'google',
    title: v.title || '',
    subtitle: v.subtitle || '',
    authors: v.authors || [],
    pages: v.pageCount || 0,
    publisher: v.publisher || '',
    year: (v.publishedDate || '').slice(0, 4),
    isbn,
    description: v.description || '',
    language: v.language || '',
    covers,
  };
}

function fromOpenLibrarySearch(d) {
  const isbn = (d.isbn || []).find((i) => i.length === 13) || (d.isbn || [])[0] || '';
  const covers = [];
  if (d.cover_i) covers.push(`https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg?default=false`);
  return {
    source: 'openlibrary',
    title: d.title || '',
    subtitle: d.subtitle || '',
    authors: d.author_name || [],
    pages: d.number_of_pages_median || 0,
    publisher: (d.publisher || [])[0] || '',
    year: d.first_publish_year ? String(d.first_publish_year) : '',
    isbn,
    description: '',
    language: (d.language || [])[0] || '',
    covers,
  };
}

function fromOpenLibraryBook(isbn, b) {
  const covers = [];
  if (b.cover?.large) covers.push(b.cover.large);
  else if (b.cover?.medium) covers.push(b.cover.medium);
  return {
    source: 'openlibrary',
    title: b.title || '',
    subtitle: b.subtitle || '',
    authors: (b.authors || []).map((a) => a.name),
    pages: b.number_of_pages || 0,
    publisher: (b.publishers || [])[0]?.name || '',
    year: ((b.publish_date || '').match(/\d{4}/) || [''])[0],
    isbn,
    description: typeof b.notes === 'string' ? b.notes : '',
    language: '',
    covers,
  };
}

function merge(a, b) {
  // isi field kosong di a dengan isi b
  const out = { ...a };
  for (const k of ['title', 'subtitle', 'publisher', 'year', 'description', 'language', 'isbn']) if (!out[k] && b[k]) out[k] = b[k];
  if (!out.authors?.length && b.authors?.length) out.authors = b.authors;
  if (!out.pages && b.pages) out.pages = b.pages;
  out.covers = [...new Set([...(b.covers || []), ...(a.covers || [])])]; // OL biasanya lebih besar
  return out;
}

async function lookup(q) {
  const key = GOOGLE_KEY ? `&key=${encodeURIComponent(GOOGLE_KEY)}` : '';
  if (isIsbn(q)) {
    const isbn = cleanIsbn(q);
    const [g, o] = await Promise.allSettled([
      fetchJSON(`https://www.googleapis.com/books/v1/volumes?q=isbn:${isbn}${key}`),
      fetchJSON(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`),
    ]);
    const gItem = g.status === 'fulfilled' && g.value.items?.[0] ? fromGoogle(g.value.items[0]) : null;
    const oBook = o.status === 'fulfilled' && o.value[`ISBN:${isbn}`] ? fromOpenLibraryBook(isbn, o.value[`ISBN:${isbn}`]) : null;
    let r = gItem && oBook ? merge(gItem, oBook) : gItem || oBook;
    if (!r) return [];
    r.isbn = r.isbn || isbn;
    if (!r.covers.length) r.covers.push(`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`);
    return [r];
  }
  const enc = encodeURIComponent(q);
  const [g, o] = await Promise.allSettled([
    fetchJSON(`https://www.googleapis.com/books/v1/volumes?q=${enc}&maxResults=20&printType=all${key}`),
    fetchJSON(`https://openlibrary.org/search.json?q=${enc}&limit=10&fields=title,subtitle,author_name,first_publish_year,number_of_pages_median,isbn,cover_i,publisher,language`),
  ]);
  const out = [];
  const seen = new Set();
  const push = (r) => {
    const k = r.isbn || `${r.title}|${r.authors[0] || ''}`.toLowerCase();
    if (!r.title || seen.has(k)) return;
    seen.add(k);
    out.push(r);
  };
  if (g.status === 'fulfilled') (g.value.items || []).map(fromGoogle).forEach(push);
  if (o.status === 'fulfilled') (o.value.docs || []).map(fromOpenLibrarySearch).forEach(push);
  return out.slice(0, 25);
}

async function proxyCover(urls) {
  for (const u of urls) {
    let url;
    try { url = new URL(u); } catch { continue; }
    if (url.protocol !== 'https:' || !COVER_HOSTS.includes(url.hostname)) continue;
    try {
      const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      const type = sniffImage(buf);
      // Google mengirim gambar "image not available" yang kecil sekali; abaikan
      if (!type || buf.length < 2500) continue;
      return { buf, type };
    } catch { /* coba url berikutnya */ }
  }
  return null;
}

// ---------- static ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let p = decodeURIComponent(pathname);
  if (p === '/') p = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, { error: 'forbidden' });
  fs.stat(file, (err, st) => {
    const isFile = !err && st.isFile();
    const target = isFile ? file : path.join(PUBLIC_DIR, 'index.html');
    fs.stat(target, (err2, tst) => {
      if (err2) return send(res, 404, { error: 'not found' });
      const ext = path.extname(target);
      // vendor & ikon jarang berubah: boleh di-cache. Kode app selalu dicek ulang (murah karena ada 304).
      const longCache = /^\/(vendor|icons)\//.test(p);
      const lastMod = new Date(Math.floor(tst.mtimeMs / 1000) * 1000).toUTCString();
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': longCache ? 'public, max-age=86400' : 'no-cache',
        'Last-Modified': lastMod,
        'X-Content-Type-Options': 'nosniff',
      };
      const since = Date.parse(req.headers['if-modified-since'] || '');
      if (since && since >= Date.parse(lastMod)) { res.writeHead(304, headers); return res.end(); }
      res.writeHead(200, headers);
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(target).pipe(res);
    });
  });
}

// ---------- routes ----------
async function handleApi(req, res, url) {
  if (!authed(req)) return send(res, 401, { error: 'unauthorized' });
  const p = url.pathname;

  if (p === '/api/ping' && req.method === 'GET') return send(res, 200, { ok: true, time: Date.now() });

  if (p === '/api/sync' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req, 20 * 1024 * 1024)).toString() || '{}');
    const since = Number(body.since) || 0;
    const accepted = applyChanges(Array.isArray(body.changes) ? body.changes : []);
    const rows = qSince.all(since);
    const changes = rows.map((r) => ({ tbl: r.tbl, id: r.id, updatedAt: r.updated_at, deleted: !!r.deleted, data: JSON.parse(r.data) }));
    const seq = rows.length ? rows[rows.length - 1].seq : Math.max(since, qMaxSeq.get().s);
    return send(res, 200, { accepted, seq, changes, more: rows.length === 5000 });
  }

  const cm = p.match(/^\/api\/covers\/([A-Za-z0-9_-]{6,64})$/);
  if (cm) {
    const file = path.join(COVER_DIR, cm[1]);
    if (req.method === 'PUT') {
      const buf = await readBody(req, 6 * 1024 * 1024);
      if (!sniffImage(buf)) return send(res, 415, { error: 'not an image' });
      fs.writeFileSync(file, buf);
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET') {
      if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
      const buf = fs.readFileSync(file);
      return send(res, 200, buf, { 'Content-Type': sniffImage(buf) || 'application/octet-stream', 'Cache-Control': 'private, max-age=31536000, immutable' });
    }
  }

  const fm = p.match(/^\/api\/files\/([A-Za-z0-9_-]{6,64})$/);
  if (fm) {
    const file = path.join(FILE_DIR, `${fm[1]}.pdf`);
    if (req.method === 'PUT') {
      const size = await receivePdf(req, file);
      return send(res, 200, { ok: true, size });
    }
    if (req.method === 'GET') {
      if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
      return servePdf(req, res, file);
    }
    if (req.method === 'DELETE') {
      fs.rmSync(file, { force: true });
      return send(res, 200, { ok: true });
    }
  }

  if (p === '/api/lookup' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 200);
    if (!q) return send(res, 400, { error: 'q kosong' });
    return send(res, 200, { results: await lookup(q) });
  }

  if (p === '/api/cover-proxy' && req.method === 'GET') {
    const got = await proxyCover(url.searchParams.getAll('url').slice(0, 4));
    if (!got) return send(res, 404, { error: 'cover tidak ditemukan' });
    return send(res, 200, got.buf, { 'Content-Type': got.type });
  }

  return send(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method not allowed' });
    return serveStatic(req, res, url.pathname);
  } catch (e) {
    console.error('[rak]', e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'server error' });
  }
});

server.listen(PORT, () => console.log(`[rak] jalan di :${PORT}, data di ${DATA_DIR}`));

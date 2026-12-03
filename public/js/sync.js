// Sync ke server sendiri. Prinsip: last-write-wins per record (updatedAt),
// hapus = soft delete, cover = blob immutable per id.

import * as db from './db.js';

export async function config() {
  return {
    url: (await db.getMeta('serverUrl', '')) || location.origin,
    token: await db.getMeta('token', ''),
  };
}

export async function api(path, opts = {}) {
  const { url, token } = await config();
  if (!token) throw Object.assign(new Error('Token server belum diatur'), { code: 'NO_TOKEN' });
  const r = await fetch(url.replace(/\/$/, '') + path, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) },
  });
  if (r.status === 401) throw Object.assign(new Error('Token ditolak server'), { code: 'AUTH' });
  if (!r.ok) throw Object.assign(new Error(`Server error ${r.status}`), { status: r.status });
  return r;
}

const strip = ({ _dirty, ...rest }) => rest;

let running = null;
export function sync(onApplied, hooks = {}) {
  if (!running) running = doSync(onApplied, hooks).finally(() => { running = null; });
  return running;
}

async function doSync(onApplied, hooks) {
  const { token } = await config();
  if (!token) return { skipped: true };
  if (!navigator.onLine) return { offline: true };

  // 1. upload cover yang belum ada di server
  const covers = await db.getAll('covers');
  for (const c of covers.filter((c) => !c.uploaded && c.blob)) {
    await api(`/api/covers/${c.id}`, { method: 'PUT', body: c.blob, headers: { 'Content-Type': c.blob.type || 'image/jpeg' } });
    await db.put('covers', { ...c, uploaded: 1 });
  }

  // 2. kirim perubahan lokal, terima perubahan server
  let since = await db.getMeta('lastSeq', 0);
  const pushed = [];
  for (const tbl of db.SYNCED) {
    for (const r of await db.getAll(tbl)) {
      if (r._dirty) pushed.push({ tbl, rec: r });
    }
  }
  let changed = 0;
  let first = true;
  let more = true;
  while (more) {
    const body = {
      since,
      changes: first ? pushed.map(({ tbl, rec }) => {
        const { id, updatedAt, deleted, ...data } = strip(rec);
        return { tbl, id, updatedAt, deleted: !!deleted, data };
      }) : [],
    };
    const res = await (await api('/api/sync', {
      method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
    })).json();

    if (first) {
      // tandai bersih, kecuali record berubah lagi selama request berjalan
      for (const { tbl, rec } of pushed) {
        const now = await db.get(tbl, rec.id);
        if (now && now.updatedAt === rec.updatedAt) await db.put(tbl, { ...now, _dirty: 0 });
      }
    }

    for (const c of res.changes) {
      const local = await db.get(c.tbl, c.id);
      if (local && local.updatedAt >= c.updatedAt) continue;
      const rec = c.deleted
        ? { id: c.id, deleted: 1, updatedAt: c.updatedAt, _dirty: 0 }
        : { ...c.data, id: c.id, updatedAt: c.updatedAt, _dirty: 0 };
      await db.put(c.tbl, rec);
      changed += 1;
    }
    since = res.seq;
    await db.setMeta('lastSeq', since);
    more = res.more;
    first = false;
  }

  // 3. unduh cover yang belum ada di perangkat ini
  const have = new Set((await db.getAll('covers')).map((c) => c.id));
  for (const b of await db.getAll('books')) {
    if (b.deleted || !b.coverId || have.has(b.coverId)) continue;
    try {
      const blob = await (await api(`/api/covers/${b.coverId}`)).blob();
      await db.put('covers', { id: b.coverId, blob, uploaded: 1 });
      changed += 1;
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }

  if (changed && onApplied) await onApplied();

  // 4. unggah PDF yang belum ada di server (paling akhir, karena ukurannya besar)
  const pending = (await db.getAll('files')).filter((f) => !f.uploaded && f.blob);
  let fileError = null;
  if (pending.length) hooks.onUpload?.('start', pending.length);
  for (const f of pending) {
    try {
      await api(`/api/files/${f.id}`, { method: 'PUT', body: f.blob, headers: { 'Content-Type': 'application/pdf' } });
      const now = await db.get('files', f.id);
      if (now) await db.put('files', { ...now, uploaded: 1 });
    } catch (e) {
      if (e.status === 413) { // jangan dicoba terus tiap sync; tetap tersimpan di perangkat ini
        const now = await db.get('files', f.id);
        if (now) await db.put('files', { ...now, uploaded: -1 });
      }
      fileError = e.status === 413
        ? new Error(`${f.name || 'PDF'} terlalu besar untuk diunggah (Cloudflare membatasi 100 MB per upload)`)
        : e;
    }
  }
  if (pending.length) hooks.onUpload?.(fileError ? 'error' : 'done', pending.length, fileError);

  // 5. unduh PDF otomatis supaya bisa dibaca offline (pengaturan per perangkat)
  const auto = await db.getMeta('autoDownload', 'all');
  if (auto !== 'off') {
    const skip = new Set(await db.getMeta('noAutoDownload', []));
    const have = new Set((await db.getAll('files')).filter((f) => f.blob).map((f) => f.id));
    const want = (await db.getAll('books')).filter((b) => !b.deleted && b.fileId && !have.has(b.fileId)
      && !skip.has(b.fileId) && (auto === 'all' || b.status === 'reading'));
    let got = 0;
    if (want.length) hooks.onDownload?.('start', want.length);
    for (const b of want) {
      try {
        const blob = await (await api(`/api/files/${b.fileId}`)).blob();
        await db.put('files', { id: b.fileId, blob, name: b.fileName, uploaded: 1 });
        got += 1;
      } catch (e) {
        if (e.status === 404) continue; // belum diunggah dari perangkat asalnya
        fileError = fileError || e;
        break;
      }
    }
    if (want.length) hooks.onDownload?.('done', got);
  }

  // 6. buang salinan PDF yang bukunya sudah dihapus (hanya yang memang sudah ada di server)
  const live = new Set((await db.getAll('books')).filter((b) => !b.deleted && b.fileId).map((b) => b.fileId));
  for (const f of await db.getAll('files')) {
    if (f.uploaded === 1 && !live.has(f.id)) await db.del('files', f.id);
  }

  if (fileError) throw fileError;

  await db.setMeta('lastSyncAt', Date.now());
  return { changed, pushed: pushed.length, uploaded: pending.length };
}

// Penyimpanan lokal (IndexedDB). Semua data hidup di sini dulu; server hanya salinan sync.

const DB_NAME = 'rak';
const STORES = ['books', 'sessions', 'notes', 'prefs', 'collections', 'covers', 'files', 'meta'];
export const SYNCED = ['books', 'sessions', 'notes', 'prefs', 'collections'];

let dbp;
function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 3);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) {
        if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: s === 'meta' ? 'key' : 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(store, mode, fn) {
  return open().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let result;
    Promise.resolve(fn(s)).then((r) => { result = r; });
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const getAll = (store) => tx(store, 'readonly', (s) => reqP(s.getAll()));
export const get = (store, id) => tx(store, 'readonly', (s) => reqP(s.get(id)));
export const put = (store, obj) => tx(store, 'readwrite', (s) => { s.put(obj); });
export const putMany = (store, list) => tx(store, 'readwrite', (s) => { list.forEach((o) => s.put(o)); });
export const del = (store, id) => tx(store, 'readwrite', (s) => { s.delete(id); });

export async function getMeta(key, fallback = null) {
  const r = await get('meta', key);
  return r ? r.value : fallback;
}
export const setMeta = (key, value) => put('meta', { key, value });

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

// Simpan record yang ikut sync: tandai dirty + perbarui updatedAt.
export async function save(store, obj) {
  const rec = { ...obj, updatedAt: Date.now(), _dirty: 1 };
  if (!rec.createdAt) rec.createdAt = rec.updatedAt;
  await put(store, rec);
  return rec;
}

export async function softDelete(store, rec) {
  const r = { id: rec.id, deleted: 1, updatedAt: Date.now(), _dirty: 1 };
  await put(store, r);
  return r;
}

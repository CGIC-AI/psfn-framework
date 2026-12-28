import type { AvatarManifest } from './avatar-source.js';

// Store ArrayBuffers directly. The app shell and private conversations never share this database.
const DB = 'companion-avatar';
const FILES = 'files';
let connection: Promise<IDBDatabase> | undefined;

function database(): Promise<IDBDatabase> {
  return connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => { open.result.createObjectStore(FILES); };
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error('The avatar store is busy.'));
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = db.onclose = () => { connection = undefined; db.close(); };
      resolve(db);
    };
  }).catch(error => { connection = undefined; throw error; });
}

async function access<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(FILES, mode);
    transaction.onabort = () => reject(transaction.error);
    const request = run(transaction.objectStore(FILES));
    transaction.oncomplete = () => resolve(request.result);
  });
}

/** Drop other accounts on switch, and everything on explicit sign-out. Never read the files to prune them. */
export async function retainAvatarOwner(owner: string | null, companion?: string, manifest?: AvatarManifest): Promise<void> {
  const keep = manifest && new Set([...manifest.models, ...manifest.motions].map(file => file.sha256));
  await access('readwrite', store => {
    if (!owner) store.clear();
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      for (const key of keys.result) {
        if (!Array.isArray(key) || key[0] !== owner || (key[1] === companion && keep && !keep.has(String(key[2])))) {
          store.delete(key);
        }
      }
    };
    return keys;
  });
}

/** Only a fresh authorized manifest can supply keys for a model or its motions. */
export class AvatarCache {
  constructor(private readonly owner: string, private readonly companion: string) {}
  async read(hash: string): Promise<ArrayBuffer | undefined> {
    const data: unknown = await access('readonly', store => store.get([this.owner, this.companion, hash]));
    return data instanceof ArrayBuffer ? data : undefined;
  }
  async write(hash: string, bytes: ArrayBuffer, signal: AbortSignal): Promise<void> {
    await access('readwrite', store => {
      signal.throwIfAborted();
      return store.put(bytes, [this.owner, this.companion, hash]);
    });
  }
}

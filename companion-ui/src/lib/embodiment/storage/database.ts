/**
 * `blobs` and `documents` hold ArrayBuffers by their digest. `revisions` and `heads` say which of them make up a world,
 * and `imports` what has arrived and is not in use yet.
 */
export type StoreName = 'blobs' | 'documents' | 'revisions' | 'heads' | 'imports';
const VERSION = 1;

/** The result of a request. Inside a transaction nothing else may be waited for. */
export const ask = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** Rejects with a `VersionError` when a later version of this program has been here. */
export function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore('blobs');
      db.createObjectStore('documents');
      db.createObjectStore('revisions', { keyPath: ['world', 'revision'] });
      db.createObjectStore('heads', { keyPath: 'world' });
      db.createObjectStore('imports', { keyPath: 'world' });
    };
    open.onerror = () => reject(open.error);
    open.onblocked = () => reject(new Error('The saved worlds are in use by another page.'));
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => { db.close(); };
      resolve(db);
    };
  });
}

/** All of it happens, or nothing. Resolves once it is on the disk. */
export async function transact<T>(db: IDBDatabase, stores: readonly StoreName[], mode: IDBTransactionMode, run: (store: (name: StoreName) => IDBObjectStore) => Promise<T>): Promise<T> {
  const transaction = db.transaction(stores, mode, { durability: 'strict' });
  const done = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new DOMException('The transaction was aborted.', 'AbortError'));
  });
  done.catch(() => undefined);
  try {
    const value = await run(name => transaction.objectStore(name));
    await done;
    return value;
  } catch (error) {
    try { transaction.abort(); } catch { /* It is over already. */ }
    // A disk that is full shows only here, and not in the request that it has stopped.
    throw transaction.error ?? error;
  }
}

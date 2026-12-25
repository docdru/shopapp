// What the app keeps on the phone for use without a connection: one small
// key-value store in IndexedDB. Everything is best effort: if the browser
// refuses (private mode, no space), the app works as if it were always online.

const DB = 'shopapp';
const STORE = 'kv';

let opening: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((err) => {
    opening = undefined; // try again next time
    throw err;
  });
  return opening;
}

async function run<T>(mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  try {
    const tx = (await open()).transaction(STORE, mode);
    const req = work(tx.objectStore(STORE));
    return await new Promise<T>((resolve, reject) => {
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } catch {
    return undefined;
  }
}

/** All keys starting with `prefix`. */
const range = (prefix: string) => IDBKeyRange.bound(prefix, `${prefix}\uffff`);

export const storage = {
  get: <T>(key: string) => run<T>('readonly', (s) => s.get(key)),
  put: (key: string, value: unknown) => run('readwrite', (s) => s.put(value, key)),
  delete: (key: string) => run('readwrite', (s) => s.delete(key)),
  deleteAll: (prefix: string) => run('readwrite', (s) => s.delete(range(prefix)))
};

const SNAPSHOT = 'snapshot:';
/** Raise when the shape of a stored copy changes; older copies are ignored. */
const FORMAT = 1;

/** The stored copy of the household's data, one per signed-in person. */
export const snapshots = {
  async load<T>(user: string): Promise<{ at: number; data: T } | undefined> {
    const s = await storage.get<{ format: number; at: number; data: T }>(SNAPSHOT + user);
    return s?.format === FORMAT ? s : undefined;
  },
  save: (user: string, at: number, data: unknown) => storage.put(SNAPSHOT + user, { format: FORMAT, at, data }),
  /** Remove every stored copy (log out, session revoked, someone else signs in). */
  clear: () => storage.deleteAll(SNAPSHOT)
};

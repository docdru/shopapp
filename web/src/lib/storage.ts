// What the app keeps on the phone for use without a connection: one small
// key-value store in IndexedDB. Everything is best effort: if the browser
// refuses (private mode, no space), the app works as if it were always online.

import type { Op } from './queue';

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
  /** All values whose key starts with `prefix`. */
  all: <T>(prefix: string) => run<T[]>('readonly', (s) => s.getAll(range(prefix))),
  /** 0 or 1; undefined when the storage didn't answer. */
  count: (key: string) => run('readonly', (s) => s.count(key)),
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

const OP = 'op:';
const opKey = (user: string, op: Op) => `${OP}${user}:${op.id}`;

/**
 * Changes waiting to be sent, one key each (two open tabs then can't
 * overwrite each other's). They stay when the session ends and are only ever
 * sent for the person who made them.
 */
export const waiting = {
  load: async (user: string) => ((await storage.all<Op>(`${OP}${user}:`)) ?? []).sort((a, b) => a.n - b.n),
  save: (user: string, op: Op) => storage.put(opKey(user, op), op),
  remove: (user: string, op: Op) => storage.delete(opKey(user, op)),
  /** Another tab sent it already. */
  gone: async (user: string, op: Op) => (await storage.count(opKey(user, op))) === 0,
  clear: (user: string) => storage.deleteAll(`${OP}${user}:`)
};

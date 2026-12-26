// Changes made on this phone that the server hasn't confirmed yet (spec
// "Offline"). Every change to the list or the stock goes through this queue,
// also with a connection: it shows at once and is sent in the background.
//
// This file is the part without a browser or a server: what a waiting change
// is, and how it looks on top of the server's records. `data.svelte.ts` stores
// and sends the changes, with the same rules for conflicts.

import type { Purchase } from './rhythm';
import type { EventType, ItemType, ListEntry, StockState } from './types';

/** The log record that goes with a change. */
export interface LogBody {
  type: EventType;
  item: string;
  product: string;
  label: string;
  qty: number;
  unit: string;
  store: string;
  detail: string;
}

export type Change =
  | { kind: 'add'; entry: string; item: string; product: string; label: string; qty: number; unit: string; from_stock: boolean }
  /** Bought: into the cart, and tracked stock back to OK. */
  | { kind: 'cart'; entry: string; item: string }
  | { kind: 'uncart'; entry: string }
  /** Not needed. */
  | { kind: 'remove'; entry: string }
  | { kind: 'update'; entry: string; fields: Partial<Pick<ListEntry, 'qty' | 'unit' | 'note' | 'store'>> }
  /** Switch between "any" ('') and a specific product. */
  | { kind: 'product'; entry: string; product: string }
  | { kind: 'clear'; entries: string[] }
  | { kind: 'stock'; item: string; state: StockState };

export type Op = Change & {
  /** Also the id of the log record, so sending twice can't log twice. */
  id: string;
  /** Order in the queue. */
  n: number;
  /** When it was tapped (ISO). */
  at: string;
  log?: LogBody;
};

export interface View {
  entries: ListEntry[];
  items: ItemType[];
  purchases: (Purchase & { id: string })[];
}

/** A PocketBase record id made on the phone. */
export function newId(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(15)), (b) => chars[b % chars.length]).join('');
}

/** How many changes an entry remembers. */
const KEEP = 20;

/** Has this change already reached the entry? Adding up twice would be wrong. */
export const has = (e: ListEntry, op: Op) => !!e.ops?.includes(op.id);
export const mark = (e: ListEntry, op: Op): string[] => [...(e.ops ?? []), op.id].slice(-KEEP);

/** The open entry a change would collide with: one per item and product. */
export function openTwin(entries: ListEntry[], item: string, product: string, not = ''): ListEntry | undefined {
  if (!item) return undefined;
  return entries.find((e) => !e.in_cart && e.id !== not && e.item === item && (e.product || '') === product);
}

/** The entry an `add` ended up in, if it was already applied. */
export function addedTo(entries: ListEntry[], op: Op & { kind: 'add' }): ListEntry | undefined {
  return entries.find((e) => e.id === op.entry || has(e, op));
}

/** Point a change at another entry, after two were merged. */
export function redirect(op: Op, from: string, to: string): Op {
  if ('entry' in op) return op.entry === from ? { ...op, entry: to } : op;
  if (op.kind === 'clear' && op.entries.includes(from))
    return { ...op, entries: op.entries.map((id) => (id === from ? to : id)) };
  return op;
}

/** The server's records with the waiting changes on top. */
export function project(base: View, ops: Op[], who: { household: string; user: string }): View {
  let { entries, items, purchases } = base;
  const moved = new Map<string, string>();
  const at = (id: string): string => (moved.has(id) ? at(moved.get(id)!) : id);
  const set = (id: string, fields: Partial<ListEntry>) =>
    (entries = entries.map((e) => (e.id === id ? ({ ...e, ...fields } as ListEntry) : e)));
  const drop = (id: string) => (entries = entries.filter((e) => e.id !== id));
  const stock = (id: string, stock_state: StockState) =>
    (items = items.map((i) => (i.id === id && i.stock_state !== stock_state ? ({ ...i, stock_state } as ItemType) : i)));
  /** Add `e` to its twin instead of having the same thing on the list twice. */
  const merge = (e: ListEntry, twin: ListEntry, op: Op) => {
    if (!has(twin, op)) set(twin.id, { qty: twin.qty + e.qty, ops: mark(twin, op) });
    drop(e.id);
    moved.set(e.id, twin.id);
  };

  for (const op of ops) {
    const cur = 'entry' in op ? entries.find((e) => e.id === at(op.entry)) : undefined;
    switch (op.kind) {
      case 'add': {
        const done = addedTo(entries, op);
        const twin = done ?? openTwin(entries, op.item, op.product);
        if (twin) {
          if (!done) set(twin.id, { qty: twin.qty + op.qty, ops: mark(twin, op) });
          if (twin.id !== op.entry) moved.set(op.entry, twin.id);
        } else {
          const { entry: id, item, product, label, qty, unit, from_stock } = op;
          const fields = { id, item, product, label, qty, unit, from_stock, note: '', store: '', in_cart: false };
          entries = [
            ...entries,
            { ...fields, household: who.household, added_by: who.user, ops: [op.id], collectionId: '', collectionName: 'list_entries' }
          ];
        }
        break;
      }
      case 'cart':
        if (cur) set(cur.id, { in_cart: true });
        if (items.find((i) => i.id === op.item)?.track_stock) stock(op.item, 'ok');
        break;
      case 'uncart':
        if (cur?.in_cart) {
          const twin = openTwin(entries, cur.item, cur.product || '', cur.id);
          if (twin) merge(cur, twin, op);
          else set(cur.id, { in_cart: false });
        }
        break;
      case 'remove':
        // Bought by someone meanwhile: Bought wins.
        if (cur && !cur.in_cart) drop(cur.id);
        break;
      case 'update':
        if (cur) set(cur.id, op.fields);
        break;
      case 'product':
        if (cur && (cur.product || '') !== op.product) {
          const twin = cur.in_cart ? undefined : openTwin(entries, cur.item, op.product, cur.id);
          if (twin) merge(cur, twin, op);
          else set(cur.id, { product: op.product });
        }
        break;
      case 'clear': {
        const ids = new Set(op.entries.map(at));
        entries = entries.filter((e) => !(e.in_cart && ids.has(e.id)));
        break;
      }
      case 'stock':
        stock(op.item, op.state);
        break;
    }
    if (op.log?.item && (op.kind === 'cart' || op.kind === 'uncart') && !purchases.some((p) => p.id === op.id))
      purchases = [
        ...purchases,
        { id: op.id, item: op.log.item, at: Date.parse(op.at), ...(op.kind === 'uncart' ? { undo: true } : {}) }
      ];
  }
  return { entries, items, purchases };
}

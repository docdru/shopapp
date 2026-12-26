import { expect, test } from '@playwright/test';
import { project, redirect, type Change, type Op, type View } from '../src/lib/queue';
import type { ItemType, ListEntry } from '../src/lib/types';

// How waiting changes look on top of the server's records (spec "Offline"),
// without a browser.

const who = { household: 'h', user: 'anna' };
const entry = (id: string, fields: Partial<ListEntry> = {}) =>
  ({ id, item: 'milk', product: '', label: '', qty: 1, unit: '', note: '', store: '', in_cart: false, ...fields }) as ListEntry;
const base = (...entries: ListEntry[]): View => ({
  entries,
  items: [{ id: 'milk', name: 'Milk', track_stock: true, stock_state: 'out' } as ItemType],
  purchases: []
});
let n = 0;
const op = (change: Change, item = 'milk'): Op => ({
  ...change,
  id: `op${++n}`,
  n,
  at: '2026-12-25T10:00:00.000Z',
  log: { type: 'edited', item, product: '', label: '', qty: 1, unit: '', store: '', detail: '' }
});
const add = (id: string, qty = 1) =>
  op({ kind: 'add', entry: id, item: 'milk', product: '', label: '', qty, unit: '', from_stock: false });

test('adding what someone else added meanwhile adds up, and later changes follow', () => {
  const ops = [add('mine', 2), op({ kind: 'update', entry: 'mine', fields: { note: 'fresh' } })];
  const v = project(base(entry('theirs', { qty: 3 })), ops, who);
  expect(v.entries).toMatchObject([{ id: 'theirs', qty: 5, note: 'fresh' }]);
});

test('a change that already arrived does not count twice', () => {
  const a = add('mine');
  expect(project(base(entry('theirs', { qty: 2, ops: [a.id] })), [a], who).entries).toMatchObject([{ qty: 2 }]);
  expect(project(base(entry('mine')), [a], who).entries).toMatchObject([{ id: 'mine', qty: 1 }]);
});

test('Bought: into the cart, stock OK, a purchase; also when the entry is gone', () => {
  const cart = op({ kind: 'cart', entry: 'e', item: 'milk' });
  const v = project(base(entry('e')), [cart], who);
  expect(v.entries[0].in_cart).toBe(true);
  expect(v.items[0].stock_state).toBe('ok');
  expect(v.purchases).toHaveLength(1);
  expect(project(base(), [cart], who).purchases).toHaveLength(1);
});

test('Bought wins over Not needed', () => {
  const v = project(base(entry('e', { in_cart: true })), [op({ kind: 'remove', entry: 'e' })], who);
  expect(v.entries).toHaveLength(1);
});

test('undo merges with an entry added again meanwhile', () => {
  const v = project(
    base(entry('old', { in_cart: true, qty: 2 }), entry('new')),
    [op({ kind: 'uncart', entry: 'old' })],
    who
  );
  expect(v.entries).toMatchObject([{ id: 'new', qty: 3, in_cart: false }]);
});

test('clearing the cart leaves what was put back on the list', () => {
  const v = project(
    base(entry('a', { in_cart: true }), entry('b', { item: '' })),
    [op({ kind: 'clear', entries: ['a', 'b'] })],
    who
  );
  expect(v.entries.map((e) => e.id)).toEqual(['b']);
});

test('redirect points waiting changes at the merged entry', () => {
  expect(redirect(op({ kind: 'cart', entry: 'a', item: 'milk' }), 'a', 'b')).toMatchObject({ entry: 'b' });
  expect(redirect(op({ kind: 'clear', entries: ['x', 'a'] }), 'a', 'b')).toMatchObject({ entries: ['x', 'b'] });
});

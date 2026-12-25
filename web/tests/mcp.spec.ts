import { expect, test, type APIRequestContext } from '@playwright/test';
import { ANNA, addViaEnter, entry, login, notNeeded } from './helpers';

// The home AI's way in (spec "Home AI"): the MCP server at /api/mcp, in
// pb/pb_hooks. scripts/e2e-setup.sh switches it on with this token, for the
// account "Home AI".
const TOKEN = 'mcp-test-mcp-test-mcp-test-mcp-test';
const URL = '/api/mcp';
const ADMIN = { identity: 'admin@example.com', password: 'admin-password-123' };

type Json = Record<string, any>;
const bearer = { Authorization: `Bearer ${TOKEN}` };
let nextId = 1;
const rpc = (method: string, params?: Json) => ({ jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) });

/** Call a tool; the answer is its data, or the error text the AI is told. */
async function call(request: APIRequestContext, name: string, args: Json = {}): Promise<Json> {
  const res = await request.post(URL, { headers: bearer, data: rpc('tools/call', { name, arguments: args }) });
  expect(res.status()).toBe(200);
  const { result } = await res.json();
  return result.isError ? { error: result.content[0].text } : result.structuredContent;
}

/** A PocketBase client as a signed-in person or the admin. */
async function api(request: APIRequestContext, collection: string, who: { identity: string; password: string }) {
  const auth = await (await request.post(`/api/collections/${collection}/auth-with-password`, { data: who })).json();
  const headers = { Authorization: auth.token };
  const records = (c: string) => `/api/collections/${c}/records`;
  return {
    household: auth.record.household as string,
    create: async (c: string, data: Json): Promise<Json> => {
      const res = await request.post(records(c), { headers, data });
      expect(res.ok(), await res.text()).toBe(true);
      return res.json();
    },
    list: async (c: string, filter = ''): Promise<Json[]> =>
      (await (await request.get(records(c), { headers, params: { filter, sort: c === 'events' ? 'created' : 'id', perPage: 200 } })).json()).items,
    remove: (c: string, id: string) => request.delete(`${records(c)}/${id}`, { headers })
  };
}
const anna = (request: APIRequestContext) => api(request, 'users', { identity: ANNA.email, password: ANNA.password });

test.describe('home AI access is not set up', () => {
  test.skip(process.env.E2E_AUTH !== 'guard', 'scripts/e2e-oidc.sh starts this run with a token that is too short');

  test('a token that is too short leaves it off', async ({ request }) => {
    expect((await request.post(URL, { headers: { Authorization: 'Bearer short' }, data: rpc('ping') })).status()).toBe(404);
    expect((await request.post(URL, { headers: { Authorization: 'Bearer ' }, data: rpc('ping') })).status()).toBe(404);
  });
});

test.describe('home AI', () => {
  test.skip(!!process.env.E2E_AUTH, 'part of the normal run');

  test('only with the token, and the token opens nothing else', async ({ request }) => {
    const post = (headers: Record<string, string>) => request.post(URL, { headers, data: rpc('tools/list') });
    const none = await post({});
    expect(none.status()).toBe(401);
    expect(none.headers()['www-authenticate']).toContain('Bearer');
    expect((await post({ Authorization: `Bearer ${TOKEN}x` })).status()).toBe(401);
    expect((await post({ Authorization: TOKEN })).status()).toBe(401);
    expect((await post(bearer)).status()).toBe(200);
    // Not from a web page.
    expect((await post({ ...bearer, Origin: 'https://evil.example.net' })).status()).toBe(403);

    // A family member's session is not the token, and the other way round.
    const session = await (
      await request.post('/api/collections/users/auth-with-password', { data: { identity: ANNA.email, password: ANNA.password } })
    ).json();
    expect((await post({ Authorization: `Bearer ${session.token}` })).status()).toBe(401);
    const stores = await (await request.get('/api/collections/stores/records', { headers: bearer })).json();
    expect(stores.items).toEqual([]);
  });

  test('protocol up to 2025-11-25: handshake, no session', async ({ request }) => {
    const post = (data: unknown) => request.post(URL, { headers: bearer, data: data as Json });
    const init = await post(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }));
    expect(init.headers()['mcp-session-id']).toBeUndefined();
    const { result } = await init.json();
    expect(result.protocolVersion).toBe('2025-06-18');
    expect(result.capabilities).toEqual({ tools: {} });
    // A version we don't know: offer the newest one with a handshake.
    expect((await (await post(rpc('initialize', { protocolVersion: '1999-01-01' }))).json()).result.protocolVersion).toBe('2025-11-25');

    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status()).toBe(202);
    expect(await note.text()).toBe('');
    // A tool call without an id isn't carried out, and says so.
    const noId = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'add_to_list', arguments: { items: [{ name: 'AI no id' }] } } };
    expect((await post(noId)).status()).toBe(400);
    expect(JSON.stringify(await call(request, 'get_shopping_list'))).not.toContain('AI no id');
    expect((await (await post(rpc('ping'))).json()).result).toEqual({});
    const { tools } = (await (await post(rpc('tools/list'))).json()).result;
    expect(tools.map((t: Json) => t.name)).toEqual([
      'get_shopping_list',
      'search_items',
      'add_to_list',
      'update_entry',
      'mark_bought',
      'undo_bought',
      'remove_from_list',
      'set_stock'
    ]);
    expect((await (await post([rpc('ping'), rpc('ping')])).json()).length).toBe(2);
    expect((await (await post(rpc('resources/list'))).json()).error.code).toBe(-32601);
    expect((await (await post(rpc('tools/call', { name: 'toString' }))).json()).error.code).toBe(-32602);
    expect((await post({ hello: 1 })).status()).toBe(400);
    const broken = await request.post(URL, { headers: { ...bearer, 'Content-Type': 'application/json' }, data: Buffer.from('{nope') });
    expect(broken.status()).toBe(400);
    expect((await broken.json()).error.code).toBe(-32700);
    expect((await request.get(URL, { headers: bearer })).status()).toBe(405);
    expect((await request.delete(URL, { headers: bearer })).status()).toBe(405);
  });

  test('protocol 2026-07-28: every request stands alone', async ({ request }) => {
    const post = async (method: string, params: Json = {}, over: { headers?: Record<string, string>; meta?: Json } = {}) => {
      const meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
        ...over.meta
      };
      const headers = {
        ...bearer,
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': method,
        ...(params.name ? { 'Mcp-Name': params.name } : {}),
        ...over.headers
      };
      const res = await request.post(URL, { headers, data: rpc(method, { ...params, _meta: meta }) });
      return { status: res.status(), body: await res.json() };
    };

    const discover = await post('server/discover');
    expect(discover.status).toBe(200);
    expect(discover.body.result.resultType).toBe('complete');
    expect(discover.body.result.supportedVersions).toContain('2026-07-28');
    expect(discover.body.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('shopapp');
    const list = await post('tools/list');
    expect(list.body.result.tools.length).toBe(8);
    expect(list.body.result).toMatchObject({ cacheScope: 'private', resultType: 'complete' });
    const read = await post('tools/call', { name: 'get_shopping_list', arguments: {} });
    expect(read.body.result.structuredContent.stores).toContain('Edeka');
    // The name may be wrapped in Base64.
    const wrapped = `=?base64?${Buffer.from('get_shopping_list').toString('base64')}?=`;
    expect((await post('tools/call', { name: 'get_shopping_list' }, { headers: { 'Mcp-Name': wrapped } })).status).toBe(200);

    const code = (r: { status: number; body: Json }) => [r.status, r.body.error?.code];
    expect(code(await post('tools/list', {}, { headers: { 'Mcp-Method': 'tools/call' } }))).toEqual([400, -32020]);
    expect(code(await post('tools/call', { name: 'set_stock' }, { headers: { 'Mcp-Name': 'get_shopping_list' } }))).toEqual([400, -32020]);
    expect(code(await post('tools/list', {}, { headers: { 'MCP-Protocol-Version': '2025-11-25' } }))).toEqual([400, -32020]);
    expect(code(await post('tools/list', {}, { meta: { 'io.modelcontextprotocol/clientCapabilities': undefined } }))).toEqual([400, -32602]);
    expect(code(await post('ping'))).toEqual([404, -32601]);
    const future = '2099-01-01';
    const unknown = await post('tools/list', {}, { headers: { 'MCP-Protocol-Version': future }, meta: { 'io.modelcontextprotocol/protocolVersion': future } });
    expect(code(unknown)).toEqual([400, -32022]);
    expect(unknown.body.error.data.supported).toContain('2026-07-28');
  });

  test('adds, changes and buys, live on the phone and logged as Home AI', async ({ browser, request }) => {
    const db = await anna(request);
    const { household } = db;
    const unit = Object.fromEntries((await db.list('units')).map((u) => [u.name, u.id]));
    const store = Object.fromEntries((await db.list('stores')).map((s) => [s.name, s.id]));
    const oats = await db.create('item_types', {
      household, name: 'AI Oats', aliases: 'Haferflocken', default_qty: 2, default_unit: unit.pack,
      track_stock: true, stock_state: 'low', restock_at: 'out'
    });
    await db.create('item_stores', { household, item: oats.id, store: store.dm, verdict: 'preferred' });
    await db.create('item_stores', { household, item: oats.id, store: store.Aldi, verdict: 'avoid', reason: 'too dusty' });
    const fine = await db.create('products', { household, item: oats.id, name: 'Fine Oats 500', verdict: 'ok', pack_qty: 500, pack_unit: unit.g });
    await db.create('product_stores', { household, product: fine.id, store: store.Edeka, price: 1.29 });
    const page = await login(browser, ANNA);
    const events = async () => (await db.list('events', `item = "${oats.id}"`)).map((e) => [e.type, e.detail, e.qty].join('|'));

    // By alias, in the usual quantity; a one-off next to it.
    const { added } = await call(request, 'add_to_list', {
      items: [{ name: ' haferflocken ' }, { name: 'AI candles', quantity: 12, store: 'DM', note: 'for the cake' }]
    });
    expect(added[0]).toMatchObject({
      name: 'AI Oats', one_off: false, quantity: 2, unit: 'pack', buy_at: ['dm', 'Edeka'], not_at: [{ store: 'Aldi', reason: 'too dusty' }]
    });
    expect(added[1]).toMatchObject({ name: 'AI candles', one_off: true, quantity: 12, buy_at: ['dm'], note: 'for the cake' });
    await expect(entry(page, 'AI Oats')).toContainText('2 pk');
    await expect(entry(page, 'AI candles')).toContainText('for the cake');

    // Again: added up. Another unit can't be; then nothing of that call happens.
    expect((await call(request, 'add_to_list', { items: [{ name: 'AI Oats', quantity: 1.5 }] })).added[0].quantity).toBe(3.5);
    const clash = await call(request, 'add_to_list', { items: [{ name: 'AI flowers' }, { name: 'AI Oats', quantity: 500, unit: 'g' }] });
    expect(clash.error).toContain('already on the list as 3.5 pack');
    // A product by its name is an entry of its own.
    expect((await call(request, 'add_to_list', { items: [{ name: 'fine oats 500' }] })).added[0]).toMatchObject({ item: 'AI Oats', quantity: 1, buy_at: ['Edeka'] });

    const list = await call(request, 'get_shopping_list');
    const names = list.open.map((e: Json) => e.name);
    expect(names).toContain('Fine Oats 500');
    expect(names).not.toContain('AI flowers');

    // Change: only what is given.
    const changed = await call(request, 'update_entry', { entry: added[0].id, quantity: 4, note: 'the big ones' });
    expect(changed.entry).toMatchObject({ quantity: 4, unit: 'pack', note: 'the big ones' });
    await expect(entry(page, 'AI Oats').filter({ hasText: 'the big ones' })).toContainText('4 pk');
    expect((await call(request, 'update_entry', { entry: added[0].id, store: 'dm' })).error).toContain('Only one-off');
    expect((await call(request, 'update_entry', { entry: added[0].id, unit: 'barrel' })).error).toContain('Known units: piece, pack');

    // Bought: into the cart, stock back to ok, with the store in the log.
    await call(request, 'mark_bought', { entries: ['AI Oats'], store: 'dm' });
    expect((await call(request, 'search_items', { query: 'hafer' })).items[0]).toMatchObject({
      name: 'AI Oats', stock: 'ok', on_list: true, products: [{ name: 'Fine Oats 500', pack: '500 g', prices: [{ store: 'Edeka', price: 1.29 }] }]
    });
    // Undo joins an entry that was added again meanwhile.
    await call(request, 'add_to_list', { items: [{ name: 'AI Oats' }] });
    expect((await call(request, 'undo_bought', { entries: ['AI Oats'] })).back_on_list[0].quantity).toBe(6);

    // Not needed; one wrong name and nothing happens.
    expect((await call(request, 'remove_from_list', { entries: ['AI candles', 'AI nothing'] })).error).toContain('AI nothing');
    await expect(entry(page, 'AI candles')).toHaveCount(1);
    const both = [added[0].id, 'AI candles', 'Fine Oats 500'];
    // The undone entry was merged into the newer one, so its id is gone.
    expect((await call(request, 'remove_from_list', { entries: both })).error).toContain(added[0].id);
    await call(request, 'remove_from_list', { entries: ['AI Oats', ...both.slice(1)] });
    await expect(entry(page, 'AI Oats')).toHaveCount(0);

    // Used up: on the list again, from stock.
    expect(await call(request, 'set_stock', { item: 'haferflocken', state: 'low' })).toMatchObject({ added_to_list: false });
    expect(await call(request, 'set_stock', { item: 'haferflocken', state: 'out' })).toMatchObject({ added_to_list: true });
    await expect(entry(page, 'AI Oats')).toContainText('from stock');
    expect((await call(request, 'search_items', { stock: 'out' })).items.map((i: Json) => i.name)).toContain('AI Oats');

    expect(await events()).toEqual([
      'added||2', 'added||1.5', 'added||1', 'edited||4', 'bought||4', 'added||2', 'edited|undo bought|0',
      'not_needed||6', 'not_needed||1', 'stock_changed|low|0', 'used_up|out|0', 'added|from stock|2'
    ]);
    const [bought] = await db.list('events', `item = "${oats.id}" && type = "bought"`);
    expect(bought.store).toBe(store.dm);
    await page.getByRole('link', { name: 'Log' }).click();
    await expect(page.getByText('Home AI').first()).toBeVisible();

    await db.remove('item_types', oats.id);
    await page.context().close();
  });

  // The list and stock rules exist twice: in the app (data.svelte.ts, queue.ts)
  // and in mcp-tools.js. The same steps, tapped by Anna and done by the AI on a
  // twin item, must leave the same records and the same log after every step.
  test('the AI follows the same rules as the app', async ({ browser, request }) => {
    const db = await anna(request);
    const pack = (await db.list('units', 'name = "pack"'))[0].id;
    const twin = (name: string) =>
      db.create('item_types', {
        household: db.household, name, default_qty: 2, default_unit: pack, track_stock: true, stock_state: 'ok', restock_at: 'low'
      });
    const tapped = await twin('Twin tapped');
    const asked = await twin('Twin asked');
    const once = { tapped: 'Once tapped', asked: 'Once asked' };

    const pick = (r: Json, fields: string[]) => Object.fromEntries(fields.map((f) => [f, r[f]]));
    const inOrder = (rows: Json[]) => rows.map((r) => JSON.stringify(r)).sort();
    const state = async (item: Json, label: string) => {
      const mine = `item = "${item.id}" || label = "${label}"`;
      return {
        stock: (await db.list('item_types', `id = "${item.id}"`))[0].stock_state,
        entries: inOrder(
          (await db.list('list_entries', mine)).map((e) => ({
            ...pick(e, ['qty', 'unit', 'note', 'store', 'product', 'in_cart', 'from_stock']),
            one_off: !e.item
          }))
        ),
        log: inOrder(
          (await db.list('events', mine)).map((e) => ({
            ...pick(e, ['type', 'qty', 'unit', 'store', 'product', 'price', 'detail']),
            named: e.label === (e.item ? item.name : label)
          }))
        )
      };
    };

    const page = await login(browser, ANNA);
    const tab = (name: string) => page.getByRole('link', { name, exact: true }).click();
    const stock = async (to: string) => {
      await tab('Stock');
      await page.getByTestId(`stock-${tapped.name}`).getByRole('button', { name: to, exact: true }).click();
      await tab('List');
    };
    const row = (name: string) => entry(page, name);
    const cart = page.getByTestId('cart-entry').filter({ hasText: tapped.name });
    const steps: [string, () => Promise<unknown>, string, Json][] = [
      ['low adds it, from stock', () => stock('Low'), 'set_stock', { item: asked.name, state: 'low' }],
      ['adding again adds up', () => addViaEnter(page, tapped.name), 'add_to_list', { items: [{ name: asked.name }] }],
      ['bought: cart, stock ok', () => row(tapped.name).getByRole('button', { name: 'Bought' }).click(), 'mark_bought', { entries: [asked.name] }],
      ['added after buying', () => addViaEnter(page, tapped.name), 'add_to_list', { items: [{ name: asked.name }] }],
      ['undo joins the new entry', () => cart.getByRole('button', { name: 'Undo' }).click(), 'undo_bought', { entries: [asked.name] }],
      ['out, already on the list', () => stock('Out'), 'set_stock', { item: asked.name, state: 'out' }],
      ['not needed', () => notNeeded(page, tapped.name), 'remove_from_list', { entries: [asked.name] }],
      ['stock ok again', () => stock('OK'), 'set_stock', { item: asked.name, state: 'ok' }],
      ['a one-off', () => addViaEnter(page, once.tapped), 'add_to_list', { items: [{ name: once.asked }] }],
      ['one-off bought', () => row(once.tapped).getByRole('button', { name: 'Bought' }).click(), 'mark_bought', { entries: [once.asked] }]
    ];
    for (const [what, tap, tool, args] of steps) {
      await tap();
      expect((await call(request, tool, args)).error, what).toBeUndefined();
      const expected = await state(asked, once.asked);
      await expect.poll(() => state(tapped, once.tapped), what).toEqual(expected);
    }

    await page.getByRole('button', { name: 'Clear cart' }).click();
    await expect.poll(async () => (await db.list('list_entries', 'in_cart = true')).length).toBe(0);
    await db.remove('item_types', tapped.id);
    await db.remove('item_types', asked.id);
    await page.context().close();
  });

  test('wrong input is explained, not stored', async ({ request }) => {
    const error = async (name: string, args: Json) => (await call(request, name, args)).error;
    expect(await error('add_to_list', {})).toBe('items is missing');
    expect(await error('add_to_list', { items: [{ name: '  ' }] })).toContain('empty');
    expect(await error('add_to_list', { items: [{ name: 'x', quantity: -1 }] })).toContain('above 0');
    expect(await error('add_to_list', { items: [{ name: 'x', household: 'y' }] })).toContain('no field "household"');
    expect(await error('add_to_list', { items: [{ name: 'x'.repeat(101) }] })).toContain('longer than 100');
    expect(await error('add_to_list', { items: [{ name: 'x', store: 'Nowhere' }] })).toContain('Known stores: ');
    expect(await error('set_stock', { item: 'x', state: 'empty' })).toContain('ok, low, out');
    // Two one-offs with one name: the AI has to say which.
    await call(request, 'add_to_list', { items: [{ name: 'AI twin' }, { name: 'AI twin', quantity: 2 }] });
    expect(await error('mark_bought', { entries: ['AI twin'] })).toContain('more than once');
    const ids = (await call(request, 'get_shopping_list')).open.filter((e: Json) => e.name === 'AI twin').map((e: Json) => e.id);
    expect((await call(request, 'remove_from_list', { entries: ids })).removed.length).toBe(2);
  });

  test("another household's data stays out of reach", async ({ request }) => {
    const admin = await api(request, '_superusers', ADMIN);
    const other = await admin.create('households', { name: 'Neighbours' });
    const item = await admin.create('item_types', { household: other.id, name: 'AI Secret', track_stock: true, stock_state: 'ok' });
    const theirs = await admin.create('list_entries', { household: other.id, label: 'AI Hidden', qty: 1 });
    await admin.create('stores', { household: other.id, name: 'AI Shop' });

    expect(JSON.stringify(await call(request, 'get_shopping_list'))).not.toContain('AI ');
    expect((await call(request, 'search_items', { query: 'AI Secret' })).total).toBe(0);
    expect((await call(request, 'remove_from_list', { entries: [theirs.id] })).error).toBeTruthy();
    expect((await call(request, 'mark_bought', { entries: ['AI Hidden'] })).error).toBeTruthy();
    expect((await call(request, 'set_stock', { item: 'AI Secret', state: 'out' })).error).toBeTruthy();
    expect((await call(request, 'add_to_list', { items: [{ name: 'x', store: 'AI Shop' }] })).error).toBeTruthy();
    expect((await admin.list('list_entries', `id = "${theirs.id}"`)).length).toBe(1);
    expect((await admin.list('item_types', `id = "${item.id}"`))[0].stock_state).toBe('ok');
    await admin.remove('households', other.id);
  });
});

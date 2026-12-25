/// <reference path="../../pb_data/types.d.ts" />

// What a home AI can do through MCP (see mcp.js). The rules are those of the
// app (web/src/lib/data.svelte.ts and queue.ts; docs/spec.md → "Data model"
// and "Home AI"): change them together. API rules don't apply in here, so
// every record is loaded by household, and only what was loaded is changed.
//
// A call runs in one transaction: it works completely or changes nothing.

// ---- what the AI sees ----------------------------------------------------------

const text = (description, maxLength) => ({ type: "string", description, maxLength });
const quantity = (description) => ({ type: "number", description, exclusiveMinimum: 0, maximum: 99999 });
const entryRef = "Entry id, or its name if that is on the list only once";
const entryRefs = { type: "array", items: text(entryRef, 120), minItems: 1, maxItems: 50, description: "The entries" };
const input = (properties, required) => ({ type: "object", properties, required: required || [], additionalProperties: false });

const TOOLS = [
  {
    name: "get_shopping_list",
    title: "Read the shopping list",
    description:
      "Everything on the list: `open` is still to buy, `in_cart` was bought but not cleared yet. " +
      "Each entry says where the family buys it (`buy_at`) and where not (`not_at`, with the reason). Also lists the known stores and units.",
    inputSchema: input({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "search_items",
    title: "Search known items and stock",
    description:
      "The items this household knows, with stock at home (ok, low, out; empty = not tracked), usual quantity, stores, products and last seen prices. " +
      "Search by name, alias or product, by stock state, or both. Without arguments: all items.",
    inputSchema: input({
      query: text("Part of a name, alias or product name", 100),
      stock: { type: "string", enum: ["ok", "low", "out"], description: "Only tracked items in this state" },
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "add_to_list",
    title: "Add to the shopping list",
    description:
      "Put one or more things on the list. A name that matches a known item, alias or product is added as that; anything else becomes a one-off entry. " +
      "If an item is already on the list, the quantity is added to it. Not safe to repeat: every call adds again.",
    inputSchema: input(
      {
        items: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          description: "What to add",
          items: input(
            {
              name: text("Plain name, without quantity (\"Milk\")", 100),
              quantity: quantity("How much; leave out for the usual quantity"),
              unit: text("One of the known units, e.g. pack, g, l; leave out for the usual unit", 30),
              note: text("Short note for whoever is shopping", 200),
              store: text("Only for one-offs: the store to buy it at", 60),
            },
            ["name"],
          ),
        },
      },
      ["items"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "update_entry",
    title: "Change an entry",
    description: "Change quantity, unit, note or (one-offs only) store of an open entry. Only what is given is changed; an empty note or store clears it.",
    inputSchema: input(
      {
        entry: text(entryRef, 120),
        quantity: quantity("New total quantity"),
        unit: text("One of the known units", 30),
        note: text("New note", 200),
        store: text("Only for one-offs: the store to buy it at", 60),
      },
      ["entry"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "mark_bought",
    title: "Mark as bought",
    description:
      "Someone bought these: they move to the cart, tracked stock is back to ok, and it counts as a purchase. " +
      "For things that aren't needed any more use remove_from_list.",
    inputSchema: input({ entries: entryRefs, store: text("Where it was bought, if known", 60) }, ["entries"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "undo_bought",
    title: "Undo bought",
    description: "Put entries from the cart back on the list. The purchase no longer counts.",
    inputSchema: input({ entries: entryRefs }, ["entries"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "remove_from_list",
    title: "Remove (not needed)",
    description: "Take open entries off the list because they aren't needed. Doesn't count as a purchase.",
    inputSchema: input({ entries: entryRefs }, ["entries"]),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "set_stock",
    title: "Set the stock at home",
    description:
      "Set how much of a tracked item is left at home: ok, low or out. " +
      "Out (or low, if the family chose that for the item) also puts it on the shopping list if it isn't there.",
    inputSchema: input(
      {
        item: text("Name or alias of a tracked item", 100),
        state: { type: "string", enum: ["ok", "low", "out"], description: "What is left" },
      },
      ["item", "state"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const MAX_FOUND = 100;

// ---- checking the input ----------------------------------------------------------

/** An error the AI is told, so it can try again differently. */
function tell(message) {
  const err = new Error(message);
  err.forAI = message;
  return err;
}

/** Check a value against the (small) part of JSON Schema used above. null = not given. */
function check(schema, value, name) {
  if (schema.type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw tell(`${name} must be an object`);
    const out = {};
    for (const key of Object.keys(value)) {
      if (!Object.keys(schema.properties).includes(key)) throw tell(`${name} has no field "${key}"`);
      if (value[key] !== null) out[key] = check(schema.properties[key], value[key], key);
    }
    for (const key of schema.required) if (out[key] === undefined) throw tell(`${key} is missing`);
    return out;
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) throw tell(`${name} must be a list`);
    if (value.length < schema.minItems || value.length > schema.maxItems) {
      throw tell(`${name} must have ${schema.minItems} to ${schema.maxItems} elements`);
    }
    return value.map((v, i) => check(schema.items, v, `${name}[${i}]`));
  }
  if (schema.type === "number") {
    if (typeof value !== "number" || !(value > schema.exclusiveMinimum) || value > schema.maximum) {
      throw tell(`${name} must be a number above ${schema.exclusiveMinimum} and up to ${schema.maximum}`);
    }
    return value;
  }
  if (typeof value !== "string") throw tell(`${name} must be text`);
  if (schema.enum && !schema.enum.includes(value)) throw tell(`${name} must be one of: ${schema.enum.join(", ")}`);
  if (schema.maxLength && value.trim().length > schema.maxLength) throw tell(`${name} is longer than ${schema.maxLength} characters`);
  return value.trim();
}

// ---- the household -----------------------------------------------------------------

const norm = (s) => String(s).trim().toLowerCase();
const names = (item) => [item.getString("name")].concat(item.getString("aliases").split(",")).map(norm).filter(Boolean);
const byName = (a, b) => a.getString("name").localeCompare(b.getString("name"));
/** 0.1 + 0.2 stays 0.3 */
const sum = (a, b) => Math.round((a + b) * 1000) / 1000;

function household(app, user) {
  const id = user.getString("household");
  if (!id) throw tell("This account belongs to no household. The admin has to set one.");
  const cache = {};
  /** All of the household's records of a collection. */
  const all = (collection) => (cache[collection] = cache[collection] || app.findAllRecords(collection, $dbx.hashExp({ household: id })).filter((r) => !!r));
  const find = (collection, rid) => (rid ? all(collection).find((r) => r.id === rid) : undefined);
  const nameOf = (collection, rid) => {
    const r = find(collection, rid);
    return r ? r.getString("name") : "";
  };
  const units = app.findAllRecords("units").filter((r) => !!r).sort((a, b) => a.getInt("sort") - b.getInt("sort"));
  const unitName = (rid) => {
    const u = units.find((x) => x.id === rid);
    return u ? u.getString("name") : "";
  };
  const stores = () => all("stores").slice().sort((a, b) => a.getInt("sort") - b.getInt("sort"));

  const h = { id, app, all, find, nameOf, units, unitName, stores };

  /** The id of a unit given by name; '' for none. */
  h.unitId = (name) => {
    if (!name) return "";
    const n = norm(name);
    const u = units.find((x) => norm(x.getString("name")) === n || norm(x.getString("short")) === n);
    if (!u) throw tell(`Unknown unit "${name}". Known units: ${units.map((x) => x.getString("name")).join(", ")}`);
    return u.id;
  };
  h.storeId = (name) => {
    if (!name) return "";
    const s = all("stores").find((x) => norm(x.getString("name")) === norm(name));
    if (!s) throw tell(`Unknown store "${name}". Known stores: ${stores().map((x) => x.getString("name")).join(", ")}`);
    return s.id;
  };
  /** Exact match on the name first, then on the aliases. */
  h.itemByName = (name) =>
    all("item_types").find((i) => norm(i.getString("name")) === norm(name)) ||
    all("item_types").find((i) => names(i).includes(norm(name)));

  h.entries = (inCart) => all("list_entries").filter((e) => e.getBool("in_cart") === inCart);
  h.openEntry = (item, product, not) =>
    h.entries(false).find((e) => e.id !== not && e.getString("item") === item && e.getString("product") === product);
  h.entryName = (e) => nameOf("products", e.getString("product")) || nameOf("item_types", e.getString("item")) || e.getString("label");

  /** Find entries by id or name, among those still to buy or those in the cart. */
  h.entryFor = (ref, inCart) => {
    const list = h.entries(inCart);
    const byId = list.find((e) => e.id === ref);
    if (byId) return byId;
    let found = list.filter((e) => norm(h.entryName(e)) === norm(ref));
    if (!found.length) {
      found = list.filter((e) => {
        const item = find("item_types", e.getString("item"));
        return item && names(item).includes(norm(ref));
      });
    }
    if (found.length === 1) return found[0];
    if (found.length) {
      const which = found.map((e) => `${e.id} (${h.entryName(e)}, ${h.amount(e)})`).join("; ");
      throw tell(`"${ref}" is there more than once. Use one of these ids: ${which}. Nothing was changed.`);
    }
    throw tell(`"${ref}" is not ${inCart ? "in the cart" : "open on the list"}. Read the list again. Nothing was changed.`);
  };
  h.entriesFor = (refs, inCart) => {
    const out = [];
    for (const ref of refs) {
      const e = h.entryFor(ref, inCart);
      if (!out.includes(e)) out.push(e);
    }
    return out;
  };
  h.amount = (e) => [e.getFloat("qty"), unitName(e.getString("unit"))].filter(Boolean).join(" ");

  // ---- writing ----

  h.save = (record) => {
    app.save(record);
    const list = cache[record.collection().name];
    if (list && !list.includes(record)) list.push(record);
    return record;
  };
  h.create = (collection, fields) => {
    const r = new Record(app.findCollectionByNameOrId(collection));
    r.set("household", id);
    for (const key of Object.keys(fields)) r.set(key, fields[key]);
    return h.save(r);
  };
  h.remove = (e) => {
    app.delete(e);
    cache.list_entries = all("list_entries").filter((x) => x.id !== e.id);
  };
  /** Every change is logged, under the AI's own account. */
  h.log = (type, fields) => h.create("events", Object.assign({ type, user: user.id, at: new Date().toISOString() }, fields));
  /** The log fields that say which entry it was. */
  h.about = (e) => ({
    item: e.getString("item"),
    product: e.getString("product"),
    label: nameOf("item_types", e.getString("item")) || e.getString("label"),
    qty: e.getFloat("qty"),
    unit: e.getString("unit"),
  });
  return h;
}

/** Where to buy an item or product, and where not. */
function whereToBuy(h, itemId, productId) {
  const buy = {};
  const not = {};
  if (!productId) {
    for (const r of h.all("item_stores")) {
      if (r.getString("item") !== itemId) continue;
      if (r.getString("verdict") === "avoid") not[r.getString("store")] = r.getString("reason");
      else buy[r.getString("store")] = true;
    }
  }
  for (const p of h.all("products")) {
    if (productId ? p.id !== productId : p.getString("item") !== itemId) continue;
    for (const o of h.all("product_stores")) {
      if (o.getString("product") !== p.id) continue;
      const store = o.getString("store");
      if (o.getBool("dont_buy_here")) {
        if (productId) not[store] = o.getString("reason");
      } else if (p.getString("verdict") !== "dont_buy" && not[store] === undefined) buy[store] = true;
    }
  }
  return {
    buy_at: h.stores().filter((s) => buy[s.id]).map((s) => s.getString("name")),
    not_at: h.stores().filter((s) => not[s.id] !== undefined).map((s) => ({ store: s.getString("name"), reason: not[s.id] })),
  };
}

function showEntry(h, e) {
  const itemId = e.getString("item");
  const item = h.find("item_types", itemId);
  const own = h.nameOf("stores", e.getString("store"));
  return {
    id: e.id,
    name: h.entryName(e),
    // Set for a specific product: the item it is one of.
    item: item && e.getString("product") ? item.getString("name") : undefined,
    one_off: !itemId,
    quantity: e.getFloat("qty"),
    unit: h.unitName(e.getString("unit")),
    note: e.getString("note"),
    category: item ? h.nameOf("categories", item.getString("category")) : "",
    ...(itemId ? whereToBuy(h, itemId, e.getString("product")) : { buy_at: own ? [own] : [], not_at: [] }),
  };
}

// ---- changes ---------------------------------------------------------------------

/** Add an item, one of its products or a one-off. Returns the entry it ended up in. */
function add(h, user, what) {
  const { item, product, label, note, store, fromStock } = what;
  const itemId = item ? item.id : "";
  const productId = product ? product.id : "";
  const usual = item && !product ? { qty: item.getFloat("default_qty") || 1, unit: item.getString("default_unit") } : { qty: 1, unit: "" };
  const existing = itemId ? h.openEntry(itemId, productId) : undefined;

  if (existing) {
    const has = existing.getString("unit");
    // "piece" and no unit are the same thing.
    const plain = (id) => (h.unitName(id) === "piece" ? "" : id);
    if (what.unit !== undefined && plain(what.unit) !== plain(has)) {
      throw tell(
        `${h.entryName(existing)} is already on the list as ${h.amount(existing)} (id ${existing.id}), which can't be added up with ${h.unitName(what.unit) || "pieces"}. ` +
          "Use update_entry to set the new total. Nothing was added.",
      );
    }
    const qty = what.qty || usual.qty;
    existing.set("qty", sum(existing.getFloat("qty"), qty));
    if (note) {
      const old = existing.getString("note");
      const both = !old || norm(old) === norm(note) ? note : `${old}; ${note}`;
      if (both.length > 200) throw tell(`The note of ${h.entryName(existing)} gets too long. Nothing was added.`);
      existing.set("note", both);
    }
    h.save(existing);
    h.log("added", Object.assign(h.about(existing), { qty }));
    return existing;
  }

  const e = h.create("list_entries", {
    item: itemId,
    product: productId,
    label: item ? "" : label,
    qty: what.qty || (what.unit !== undefined && what.unit !== usual.unit ? 1 : usual.qty),
    unit: what.unit !== undefined ? what.unit : usual.unit,
    note: note || "",
    store: store || "",
    added_by: user.id,
    in_cart: false,
    from_stock: !!fromStock,
  });
  h.log("added", Object.assign(h.about(e), { detail: fromStock ? "from stock" : "" }));
  return e;
}

const RUN = {
  get_shopping_list(h) {
    const order = (a, b) => a.name.localeCompare(b.name);
    return {
      open: h.entries(false).map((e) => showEntry(h, e)).sort(order),
      in_cart: h.entries(true).map((e) => showEntry(h, e)).sort(order),
      stores: h.stores().map((s) => s.getString("name")),
      units: h.units.map((u) => u.getString("name")),
    };
  },

  search_items(h, user, { query, stock }) {
    const n = norm(query || "");
    const productsOf = (item) => h.all("products").filter((p) => p.getString("item") === item.id).sort(byName);
    const found = h
      .all("item_types")
      .filter((i) => !stock || (i.getBool("track_stock") && (i.getString("stock_state") || "ok") === stock))
      .filter((i) => !n || names(i).concat(productsOf(i).map((p) => norm(p.getString("name")))).some((x) => x.includes(n)))
      .sort(byName);
    const priceList = (p) =>
      h
        .all("product_stores")
        .filter((o) => o.getString("product") === p.id && !o.getBool("dont_buy_here") && o.getFloat("price") > 0)
        .map((o) => ({ store: h.nameOf("stores", o.getString("store")), price: o.getFloat("price"), seen: o.getString("price_seen_at").slice(0, 10) }));
    return {
      total: found.length,
      items: found.slice(0, MAX_FOUND).map((i) => ({
        name: i.getString("name"),
        aliases: i.getString("aliases"),
        category: h.nameOf("categories", i.getString("category")),
        stock: i.getBool("track_stock") ? i.getString("stock_state") || "ok" : "",
        on_list: h.entries(false).some((e) => e.getString("item") === i.id),
        usual_quantity: i.getFloat("default_qty") || 1,
        usual_unit: h.unitName(i.getString("default_unit")),
        ...whereToBuy(h, i.id, ""),
        products: productsOf(i).map((p) => ({
          name: p.getString("name"),
          pack: p.getFloat("pack_qty") ? [p.getFloat("pack_qty"), h.unitName(p.getString("pack_unit"))].filter(Boolean).join(" ") : "",
          verdict: p.getString("verdict") || "ok",
          reason: p.getString("reason"),
          prices: priceList(p),
        })),
      })),
    };
  },

  add_to_list(h, user, { items }) {
    return {
      added: items.map((x) => {
        if (!x.name) throw tell("name is empty. Nothing was added.");
        let item = h.itemByName(x.name);
        let product;
        if (!item) {
          product = h.all("products").find((p) => norm(p.getString("name")) === norm(x.name) && p.getString("verdict") !== "dont_buy");
          if (product) item = h.find("item_types", product.getString("item"));
        }
        if (item && x.store) {
          throw tell(`${item.getString("name")} is a known item, so its own stores apply. Leave out store. Nothing was added.`);
        }
        const e = add(h, user, {
          item,
          product,
          label: x.name,
          qty: x.quantity,
          unit: x.unit ? h.unitId(x.unit) : undefined,
          note: x.note,
          store: h.storeId(x.store),
        });
        const shown = showEntry(h, e);
        // For a one-off: maybe a known item was meant.
        if (!item) {
          const n = norm(x.name);
          const similar = h.all("item_types").filter((i) => names(i).some((a) => a.includes(n) || n.includes(a)));
          if (similar.length) shown.similar_known_items = similar.slice(0, 5).map((i) => i.getString("name"));
        }
        return shown;
      }),
    };
  },

  update_entry(h, user, args) {
    const e = h.entryFor(args.entry, false);
    if (args.store && e.getString("item")) throw tell("Only one-off entries have a store of their own. Nothing was changed.");
    const change = {};
    if (args.quantity !== undefined) change.qty = args.quantity;
    if (args.unit !== undefined) change.unit = h.unitId(args.unit);
    if (args.note !== undefined) change.note = args.note;
    if (args.store !== undefined && !e.getString("item")) change.store = h.storeId(args.store);
    const now = { qty: e.getFloat("qty"), unit: e.getString("unit"), note: e.getString("note"), store: e.getString("store") };
    const changed = Object.keys(change).filter((k) => change[k] !== now[k]);
    if (changed.length) {
      for (const k of changed) e.set(k, change[k]);
      h.save(e);
      // The store is logged on its own, like in the app.
      if (changed.some((k) => k !== "store")) h.log("edited", h.about(e));
      if (changed.includes("store")) {
        h.log("edited", { label: e.getString("label"), detail: change.store ? `buy at ${h.nameOf("stores", change.store)}` : "any store" });
      }
    }
    return { changed: changed.length > 0, entry: showEntry(h, e) };
  },

  mark_bought(h, user, { entries, store }) {
    const storeId = h.storeId(store);
    const list = h.entriesFor(entries, false);
    for (const e of list) {
      e.set("in_cart", true);
      h.save(e);
      const item = h.find("item_types", e.getString("item"));
      if (item && item.getBool("track_stock") && item.getString("stock_state") !== "ok") {
        item.set("stock_state", "ok");
        h.save(item);
      }
      h.log("bought", Object.assign(h.about(e), { store: storeId }));
    }
    return { bought: list.map((e) => showEntry(h, e)) };
  },

  undo_bought(h, user, { entries }) {
    const back = h.entriesFor(entries, true).map((e) => {
      const about = h.about(e);
      // Added again meanwhile: one entry, quantities added up.
      const twin = e.getString("item") ? h.openEntry(e.getString("item"), e.getString("product"), e.id) : undefined;
      if (twin) {
        twin.set("qty", sum(twin.getFloat("qty"), e.getFloat("qty")));
        h.remove(e);
        h.save(twin);
      } else {
        e.set("in_cart", false);
        h.save(e);
      }
      h.log("edited", { item: about.item, label: about.label, detail: "undo bought" });
      return twin || e;
    });
    return { back_on_list: back.map((e) => showEntry(h, e)) };
  },

  remove_from_list(h, user, { entries }) {
    const list = h.entriesFor(entries, false);
    const shown = list.map((e) => showEntry(h, e));
    for (const e of list) {
      h.log("not_needed", h.about(e));
      h.remove(e);
    }
    return { removed: shown };
  },

  set_stock(h, user, { item: name, state }) {
    const item = h.itemByName(name);
    if (!item) throw tell(`There is no item "${name}". Use search_items to find it.`);
    if (!item.getBool("track_stock")) throw tell(`The stock of ${item.getString("name")} isn't tracked. The family can switch that on in the app.`);
    const result = { item: item.getString("name"), state, added_to_list: false };
    if (item.getString("stock_state") === state) return result;
    item.set("stock_state", state);
    h.save(item);
    h.log(state === "out" ? "used_up" : "stock_changed", { item: item.id, label: item.getString("name"), detail: state });
    const restock = state === "out" || (state === "low" && item.getString("restock_at") === "low");
    if (restock && !h.entries(false).some((e) => e.getString("item") === item.id)) {
      add(h, user, { item, fromStock: true });
      result.added_to_list = true;
    }
    return result;
  },
};

// ---- used by mcp.js ----------------------------------------------------------------

const has = (name) => TOOLS.some((t) => t.name === name);
const list = () => TOOLS;

function call(app, user, name, args) {
  const checked = check(TOOLS.find((t) => t.name === name).inputSchema, args, "arguments");
  let result;
  let told;
  try {
    app.runInTransaction((tx) => {
      try {
        result = RUN[name](household(tx, user), user, checked);
      } catch (err) {
        told = err; // crossing the transaction, an error loses its fields
        throw err;
      }
    });
  } catch (err) {
    throw told || err;
  }
  return result;
}

module.exports = { list, has, call };

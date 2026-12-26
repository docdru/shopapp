/// <reference path="../../pb_data/types.d.ts" />

// MCP (Model Context Protocol) over Streamable HTTP, for a home AI.
//
//   MCP_TOKEN   secret the AI sends as "Authorization: Bearer <token>"
//   MCP_USER    email of the ShopApp account the AI acts as
//
// Both set = on. The token opens this address only, not the rest of the API.
// Every request stands alone (no sessions, no streams) and gets one JSON
// answer. Two generations of the protocol are served side by side:
//   2026-07-28        version and capabilities come with every request
//   up to 2025-11-25  the client starts with an "initialize" handshake
// https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning

const TAG = "[mcp]";
const MODERN = "2026-07-28";
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const SERVER = { name: "shopapp", title: "ShopApp", version: "1.0.0" };
const META = "io.modelcontextprotocol/";
/** A shorter token could be guessed; `openssl rand -hex 32` gives 64. */
const MIN_TOKEN = 32;
const MAX_BATCH = 20;

const INSTRUCTIONS =
  "The family's shopping list and what is in stock at home. " +
  "Read the list before changing entries. Add things under their plain name (\"Milk\"): known items are matched by name or alias, anything else becomes a one-off entry. " +
  "Bought and not needed are different: only use mark_bought when something was really bought. " +
  "Changes show up at once on the family's phones and are logged under your name.";

function env(name) {
  return String($os.getenv(name) || "").trim();
}

/** The token and the account to act as, or why the server is off. */
function config(app) {
  const token = env("MCP_TOKEN");
  const email = env("MCP_USER");
  if (!token && !email) return { off: "" };
  if (!token || !email) return { off: `${token ? "MCP_USER" : "MCP_TOKEN"} is not set` };
  if (token.length < MIN_TOKEN) return { off: `MCP_TOKEN is shorter than ${MIN_TOKEN} characters` };
  let user = null;
  try {
    user = app.findAuthRecordByEmail("users", email);
  } catch (_) {
    return { off: "there is no account with the MCP_USER email" };
  }
  return { token, user };
}

/** Say at start whether it is on (without the token or the email). */
function announce(app) {
  const c = config(app);
  if (c.user) console.log(`${TAG} home AI access on`);
  else if (c.off) {
    console.log(`${TAG} WARNING: home AI access stays off: ${c.off}`);
    app.logger().warn(`${TAG} home AI access stays off: ${c.off}`);
  }
}

// ---- answers ---------------------------------------------------------------

const ok = (id, result) => ({ status: 200, body: { jsonrpc: "2.0", id, result } });

function fail(status, id, code, message, data) {
  const body = { jsonrpc: "2.0", error: { code, message } };
  if (id !== undefined) body.id = id;
  if (data) body.error.data = data;
  return { status, body };
}

const unsupported = (id, requested) =>
  fail(400, id, -32022, "Unsupported protocol version", { supported: [MODERN].concat(LEGACY), requested });

function send(e, answer) {
  e.response.header().set("Cache-Control", "no-store");
  if (!answer.body) return e.noContent(answer.status);
  // Through JSON once, so that undefined fields are left out.
  return e.json(answer.status, JSON.parse(JSON.stringify(answer.body)));
}

// ---- one message -------------------------------------------------------------

const isObject = (x) => !!x && typeof x === "object" && !Array.isArray(x);

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Header values may arrive as =?base64?...?=. Tool names are ASCII, so bytes are characters. */
function headerValue(raw) {
  const m = /^=\?base64\?([A-Za-z0-9+/]*)=*\?=$/.exec(raw);
  if (!m) return raw;
  let out = "";
  let bits = 0;
  let n = 0;
  for (const c of m[1]) {
    bits = ((bits << 6) | BASE64.indexOf(c)) & 0xffff;
    n += 6;
    if (n >= 8) out += String.fromCharCode((bits >> (n -= 8)) & 0xff);
  }
  return out;
}

function callTool(app, user, id, params) {
  const tools = require(`${__hooks}/lib/mcp-tools.js`);
  if (typeof params.name !== "string" || !tools.has(params.name)) {
    return fail(200, id, -32602, `Unknown tool: ${params.name}`);
  }
  const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
  let result;
  try {
    const data = tools.call(app, user, params.name, args);
    result = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data, isError: false };
  } catch (err) {
    // Something the AI can put right (a wrong name, a missing value) is told
    // to it. Anything else goes to the server's log only.
    let text = err && err.forAI;
    if (!text) {
      app.logger().error(`${TAG} ${params.name} failed`, "error", String(err));
      text = "That didn't work because of a problem on the server. Nothing was changed.";
    }
    result = { content: [{ type: "text", text }], isError: true };
  }
  return ok(id, result);
}

/** Protocol 2026-07-28: check that the headers and the body say the same. */
function modern(e, app, user, msg) {
  const { id, method } = msg;
  const params = msg.params || {};
  const meta = isObject(params._meta) ? params._meta : {};
  const header = (name) => e.request.header.get(name);

  const version = meta[META + "protocolVersion"];
  const sent = header("Mcp-Protocol-Version");
  if (typeof version !== "string") return fail(400, id, -32602, `_meta["${META}protocolVersion"] is missing`);
  if (sent !== version) return fail(400, id, -32020, "Header mismatch: MCP-Protocol-Version does not match the body");
  if (version !== MODERN) return unsupported(id, version);
  if (header("Mcp-Method") !== method) return fail(400, id, -32020, "Header mismatch: Mcp-Method does not match the body");
  if (!isObject(meta[META + "clientCapabilities"])) return fail(400, id, -32602, `_meta["${META}clientCapabilities"] is missing`);

  let answer;
  if (method === "server/discover") {
    answer = ok(id, {
      supportedVersions: [MODERN].concat(LEGACY),
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      ttlMs: 3600000,
      cacheScope: "private",
    });
  } else if (method === "tools/list") {
    answer = ok(id, { tools: require(`${__hooks}/lib/mcp-tools.js`).list(), ttlMs: 3600000, cacheScope: "private" });
  } else if (method === "tools/call") {
    if (headerValue(header("Mcp-Name")) !== params.name) {
      return fail(400, id, -32020, "Header mismatch: Mcp-Name does not match the body");
    }
    answer = callTool(app, user, id, params);
  } else {
    return fail(404, id, -32601, `Method not found: ${method}`);
  }
  if (answer.body.result) {
    answer.body.result.resultType = "complete";
    answer.body.result._meta = { [META + "serverInfo"]: SERVER };
  }
  return answer;
}

/** Protocol versions up to 2025-11-25, without a session. */
function legacy(app, user, msg) {
  const { id, method } = msg;
  const params = msg.params || {};
  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: LEGACY.includes(params.protocolVersion) ? params.protocolVersion : LEGACY[0],
        capabilities: { tools: {} },
        serverInfo: SERVER,
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return ok(id, {});
    case "tools/list":
      return ok(id, { tools: require(`${__hooks}/lib/mcp-tools.js`).list() });
    case "tools/call":
      return callTool(app, user, id, params);
    default:
      return fail(200, id, -32601, `Method not found: ${method}`);
  }
}

function message(e, app, user, msg, inBatch) {
  if (!isObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return fail(400, undefined, -32600, "Not a JSON-RPC request");
  }
  if (msg.id === undefined) {
    // A notification: accepted, nothing to do. But a request without an id
    // (tools/call) gets no answer, so say that it wasn't carried out.
    if (msg.method.startsWith("notifications/")) return { status: 202 };
    return fail(400, undefined, -32600, `${msg.method} needs an id`);
  }
  if (typeof msg.id !== "string" && typeof msg.id !== "number") return fail(400, undefined, -32600, "Invalid id");
  if (msg.params !== undefined && !isObject(msg.params)) return fail(400, msg.id, -32602, "params must be an object");

  const version = e.request.header.get("Mcp-Protocol-Version");
  const meta = isObject((msg.params || {})._meta) ? msg.params._meta : {};
  const isModern = meta[META + "protocolVersion"] !== undefined || (version && !LEGACY.includes(version));
  if (msg.method === "initialize" || !isModern) return legacy(app, user, msg);
  if (inBatch) return fail(400, msg.id, -32600, "Batches are not part of this protocol version");
  return modern(e, app, user, msg);
}

// ---- HTTP --------------------------------------------------------------------

/** Answer for a request that may not go on, or null. */
function refuse(e, c) {
  if (!c.user) return fail(404, undefined, -32600, "Not found");
  // Web pages have no business here (DNS rebinding): an AI sends no Origin.
  const origin = e.request.header.get("Origin");
  if (origin && origin.replace(/^https?:\/\//, "") !== e.request.host) {
    return fail(403, undefined, -32600, "Requests from web pages are not allowed");
  }
  const m = /^Bearer +(\S+)$/i.exec(e.request.header.get("Authorization"));
  // Compare hashes: equal length, so timing tells nothing about the token.
  if (!m || !$security.equal($security.sha256(m[1]), $security.sha256(c.token))) {
    e.response.header().set("WWW-Authenticate", 'Bearer realm="ShopApp"');
    return fail(401, undefined, -32600, "Missing or wrong token");
  }
  return null;
}

function handle(e) {
  const app = e.app;
  const c = config(app);
  const refused = refuse(e, c);
  if (refused) return send(e, refused);

  let body;
  try {
    body = JSON.parse(toString(e.request.body));
  } catch (_) {
    return send(e, fail(400, undefined, -32700, "Not valid JSON"));
  }
  if (!Array.isArray(body)) return send(e, message(e, app, c.user, body, false));

  // Protocol 2025-03-26 allowed several messages in one request.
  if (!body.length || body.length > MAX_BATCH) return send(e, fail(400, undefined, -32600, `Send 1 to ${MAX_BATCH} messages`));
  const answers = body.map((msg) => message(e, app, c.user, msg, true).body).filter((x) => !!x);
  return send(e, answers.length ? { status: 200, body: answers } : { status: 202 });
}

function onlyPost(e) {
  const refused = refuse(e, config(e.app));
  if (refused) return send(e, refused);
  e.response.header().set("Allow", "POST");
  return send(e, fail(405, undefined, -32600, "Only POST"));
}

module.exports = { announce, handle, onlyPost };

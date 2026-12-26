/// <reference path="../pb_data/types.d.ts" />

// The address a home AI connects to (spec "Home AI"): an MCP server at
// /api/mcp, off unless MCP_TOKEN and MCP_USER are set. The logic lives in
// lib/mcp.js (protocol, token) and lib/mcp-tools.js (what the AI can do);
// handlers can't share top-level code.
// nginx lets only this exact path through, next to the app's own API paths.

routerAdd("POST", "/api/mcp", (e) => {
  return require(`${__hooks}/lib/mcp.js`).handle(e);
}, $apis.bodyLimit(256 * 1024));

// No event stream and no sessions: only POST. (Older clients ask with GET.)
routerAdd("GET", "/api/mcp", (e) => {
  return require(`${__hooks}/lib/mcp.js`).onlyPost(e);
});
routerAdd("DELETE", "/api/mcp", (e) => {
  return require(`${__hooks}/lib/mcp.js`).onlyPost(e);
});

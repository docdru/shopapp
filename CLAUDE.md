# CLAUDE.md

ShopApp: family shopping list + household inventory PWA, self-hosted. Read README.md for
setup. The product spec is the source of truth for behaviour. Read
**`docs/spec.md`** before feature work; `docs/prototype/index.html` shows the
intended UI and flows. Both are snapshots of the living
[spec](https://claude.ai/artifact/DPjmRyRE4V32geGviEx4hQ) and
[prototype](https://claude.ai/artifact/9QkWqMkrRvH2H3bqnyfAUK); see `docs/README.md`.

## Stack

- **Backend:** PocketBase 0.40.x (version pinned in `Dockerfile` and `.github/workflows/ci.yml`; bump both together).
- **Frontend:** SvelteKit 3, Svelte 5 runes, TypeScript 6, `adapter-static` SPA (`ssr = false`), served by PocketBase from `pb_public`. Kit config lives in `web/vite.config.ts` (`sveltekit({...})`; there is no `svelte.config.js`). Import from `src/lib` as `#lib/...` with the file extension (`#lib/data.svelte.js`, `#lib/types.js`, `#lib/components/Sheet.svelte`).
- **Realtime:** PocketBase subscriptions (SSE). The service worker (`web/src/service-worker/`, its own tsconfig) caches only the app shell, never `/api`; the household's data is stored in IndexedDB (see "Offline" below).
- **Deploy:** one Docker image (`Dockerfile`, target `app`) behind the host's nginx. CI publishes to `ghcr.io/docdru/shopapp`.

## Commands

```sh
docker compose -f compose.dev.yml up -d   # PocketBase on :8090 (dashboard /_/)
cd web && pnpm install && pnpm dev        # app on :5173, proxies /api and /_ to :8090
cd web && pnpm check && pnpm build        # must pass before a PR
./pocketbase migrate up --dir /tmp/pb --migrationsDir pb/pb_migrations   # quick migration test
```

## Data model (pb/pb_migrations)

All collections except `units` carry `household` and use the rules
`household = @request.auth.household` (create: body household must equal the user's).

- `households`, `users` (+ `household`, `color`; no public sign-up, admin creates accounts)
- `units` (global: piece, pack, bottle, can, jar, g, kg, ml, l), `categories`, `stores`
- `item_types` (name, aliases, category, default qty/unit, track_stock, stock_state ok/low/out, restock_at)
- `item_stores` (preferred/avoid + reason), `products` (verdict, pack size, barcode, `photo`: protected file, thumbs 96x96 / 480x0), `product_stores` (price, price_seen_at, dont_buy_here)
- `list_entries`: item **or** one-off `label`; optional specific `product`; qty + unit + note; `in_cart` after Bought (Undo until Clear cart); `from_stock` when the stock screen added it.
  Unique open entry per (item, product) → adding again bumps `qty`; generic and specific entries of one item can coexist.
- `list_entries.ops`: ids of the last changes that added to `qty`, so resending one doesn't count twice.
- `events`: append-only log (added, bought, not_needed, used_up, stock_changed, created, edited); `label` = item name at the time, `detail` = extra info (e.g. stock state); `user` must be the caller.

## Frontend structure

- `web/src/lib/data.svelte.ts`: the household store. It shows the copy stored on the phone, loads everything, stays live via realtime, and holds all write operations; each one also writes its `events` record. Pages read from `data` and call its methods. List and stock changes go through a queue (see "Waiting changes"). Don't write to PocketBase from components.
- Routes: `/` list, `/stock`, `/items`, `/log` (tab bar), `/settings` (stores & categories, via the Account sheet), `/login` (+ `/login/callback` for single sign-on). Sheets live in `web/src/lib/components/` (`Sheet`, `ItemSheet`, `EntrySheet`, `ProductSheet`, `AccountSheet`, `PlaceSheet`). A sheet opened from a sheet replaces it (`{#if}` in the parent) instead of stacking.
- Products: `products` + `product_stores` (one record per product × store: sold here with optional price, or `dont_buy_here`). `ProductSheet` edits one; `ProductList` shows them in the item and entry sheets. `data.recommend(item, store?)` picks what to buy (never don't-buy / not-here; preferred first, then lowest price per kg / l / pack); `data.hint()` is the one-line text for the entry sheet.
- List rows (spec "List"): no "added by", no tab counter. All → `data.storesFor(entry)` (stores, `.pref` = sells a preferred product / cheapest for a specific product). Store selected → `data.linesAt(entry, store)` (preferred products with prices). Specific-product entries (`entry.product`) render inverted (`.pinned`: product title, item tag); `data.setEntryProduct()` switches/merges; `data.searchProducts()` feeds product suggestions.
- Store filter on the list: `data.verdictAt(entry, store)` → here / avoid ("Better elsewhere") / elsewhere (hidden, "N more"), from item rules and product offers. `data.clearStores(entry)` = the stores an entry clearly belongs to (Buy here, preferred product, specific product, one-off's `store` via `data.entryStore()`); none → the "Other" chip, and at a store the "Other · no clear store" group. Store chips only for `data.storesWithEntries()` (plus the selected one). Only one-offs carry `list_entries.store` (`data.setEntryStore()`, Buy at chips in `EntrySheet`). "+ New store" there and under `ItemSheet`'s store rules opens `PlaceSheet` in place of the sheet (`oncreated` picks the new store; Buy here for items). Store pickers (item rules, product stores, Buy at chips) use `data.topStores(keep, expanded, first?)`: `data.storesByUse` order (items bought there), top five + stores set/touched in the sheet, rest behind "Show N more". The selected store lives in `localStorage` (per device) and is passed to `data.bought()` so purchases log their store.
- Product photos: `data.photoUrl(product, size)` builds the URL with `data.fileToken` (protected files). Tokens expire after a few minutes, so every `<img>` of a photo has `onerror={() => data.refreshFileToken()}`. `lib/photo.ts` shrinks a picked photo to 1024 px JPEG before `saveProduct` uploads it (`draft.photo`: File = upload, null = remove).
- Suggestion strip (spec "Recommendations"): `data.purchases` holds the bought / undo-bought events of the last 400 days (loaded at start, live via the `events` subscription and `#log`). `data.suggestions(store)` returns "usually bought now" (rules in `lib/rhythm.ts`, pure and tested without a browser in `tests/rhythm.spec.ts`) and "low at home"; `data.fitsStore()` limits both to the selected store. "×" hides a suggestion per device until tomorrow (`localStorage`).
- Items without an existing category belong to "Other" (`data.groupByCategory`); deleting a category clears it on its items.
- Auth (`web/src/lib/auth.svelte.ts`): login, logout, password change, single sign-on (spec "Sign-in"). A revoked session isn't a 401 in PocketBase (requests just run as a guest), so the app re-checks the session (`auth.refresh()`) after a failed action and when it comes back to the foreground.
- Sign-in modes come from the server, never from the frontend build: `pb/pb_hooks/auth.pb.js` + `lib/auth-config.js` apply `OIDC_*` and `PASSWORD_LOGIN` from the environment to the `users` collection at every `serve` (generic `oidc` provider with PKCE; nothing set = password only; `PASSWORD_LOGIN=off` ignored with a warning unless the provider is fully configured). The hook runs the migrations itself first, because `serve` applies them only after bootstrap. Settings from env belong there, not in a migration. `auth.loadMethods()` reads the users auth-methods endpoint; the login page and `AccountSheet` ("Change password" only while password sign-in is on) render from `auth.methods`.
- Single sign-on is a full-page redirect (no popup / realtime flow, so no `/api/oauth2-redirect`): `auth.startSignOn()` stores state + PKCE verifier in `localStorage` (single use, 10 min; survives Android killing the installed app) and leaves for the provider; `/login/callback` calls `auth.finishSignOn()` (checks state, `authWithOAuth2Code`) and goes back to `/login?signon=<reason>` on failure (`cancelled`, `no-account` = 403, `provider`, `state`, `offline`). The layout treats `/login/callback` like `/login`.
- The OIDC hook also marks a matched, unverified account verified before linking: PocketBase would otherwise reset its password (anti pre-hijacking, irrelevant without sign-up). `web/tests/oidc.spec.ts` covers this. Tests for the modes run via `scripts/e2e-oidc.sh` (mock provider `scripts/mock-oidc.mjs`, `E2E_AUTH=both|off|guard`); the normal run is the password-only default.
- Offline (spec "Offline"): `lib/storage.ts` = IndexedDB (best effort, one snapshot per user); `data.start()` shows the snapshot, `data.sync()` loads everything and subscribes. `sync()` is safe to call any time and also runs on every realtime (re)connect (`PB_CONNECT`), because realtime doesn't replay missed events. Change the lists only through `#set` / `#put`: they replay changes that arrive during a load and store the snapshot, and `#put` ignores a record older (`updated`) than the one it has. Raise `FORMAT` in `storage.ts` when the stored shape changes.
- `lib/connection.svelte.ts`: every request goes through `timedFetch` (time limits; sets `connection.up`). Use `isOffline(err)`, not `status === 0`. PocketBase answers an expired or revoked session like a guest, with empty lists: `#load` refuses a result without the user's own record, so an empty answer never overwrites the stored copy.
- Waiting changes: every list and stock change is an `Op` (`lib/queue.ts`), shown by `project()` on top of `#server` (what the server confirmed) and sent by `#send()` in order. The two follow the same conflict rules: change them together. Each step in `#send()` must be safe to repeat (the answer may have got lost): records get their id on the phone, the op id is also the `events` id, and `qty+` always comes with `ops: mark(...)`. Everything else (items, products, stores, categories) writes directly and calls `#settle()` first.
- `events.at` = when it happened on the phone (`created` = when it arrived); read it with `eventTime()`.
- `auth.expired` (session ran out by time) keeps `auth.user` and the stored list; a session the server rejects clears both.
- Home AI (spec "Home AI"): an MCP server inside PocketBase, `pb/pb_hooks/mcp.pb.js` (route `/api/mcp`) + `lib/mcp.js` (token, both protocol generations) + `lib/mcp-tools.js` (the tools). It runs on the server without API rules, so everything there is loaded by household. Its list and stock rules repeat those of `data.svelte.ts` / `queue.ts`: change them together. Every call is one transaction. Errors meant for the AI go through `tell()`; anything else is only logged. Tests: `web/tests/mcp.spec.ts`; "the AI follows the same rules as the app" compares both step by step, so add a step there for a new rule.
- Shared styles (tokens, `.group`/`.row`, `.seg`, `.sheet`, …) are in `web/src/app.css`, taken from the prototype. Errors go through `attempt()` and show as a toast.

## Security (see deploy/README.md → "Security model")

- **Auth token:** PocketBase SDK default, `localStorage` + `Authorization` header (`web/src/lib/pb.ts`). No auth cookies, so no CSRF surface. Don't switch to cookie auth without adding CSRF protection.
- **XSS is the main browser risk** (it could read the token): never render user data with `{@html}`, and keep the CSP in `web/vite.config.ts` strict (no new script origins, no `unsafe-eval`). The e2e suite fails on CSP violations.
- **Every new collection** gets the household rules (see Data model). Admin-only features don't go in the app; the admin uses the PocketBase dashboard via SSH tunnel.
- **Trusted proxy:** PocketBase trusts `X-Real-IP` (seed migration). Only safe while nginx is the single way in and the container binds to 127.0.0.1.
- **Bumping PocketBase:** update `PB_VERSION` and both `PB_SHA256_*` in `Dockerfile` (from the release's `checksums.txt`) and `PB_VERSION` in CI. Dependabot doesn't track it.
- **Pinned build inputs:** actions by commit SHA and base images by digest (Dependabot updates both), pnpm by `packageManager` in `web/package.json` with its `+sha512.<hex>` (not tracked: change version and hash together; the Docker build checks it). CI jobs get `contents: read` and `persist-credentials: false`; keep write permissions away from jobs that run dependencies.
- **nginx template** (`deploy/nginx/`) is an allow-list: only `/api/collections/<the app's collections>/records`, the four `users` sign-in endpoints the app calls (`auth-methods`, `auth-with-password`, `auth-with-oauth2`, `auth-refresh`), `/api/files/`, `/api/realtime`, `/api/health` and `/api/mcp` reach PocketBase, every other `/api/` path is a 404. Never go back to blocking admin paths by name: PocketBase also accepts a collection's id and any letter case. **A new collection must be added to the list** in the template; `scripts/nginx-test.sh` (CI) fails if one is missing. Keep that test in step with the template.
- **Home AI:** off unless `MCP_TOKEN` (32+ characters) and `MCP_USER` are set. The token must never open anything but `/api/mcp`, and never goes into a URL or a log. New tools: no admin features, nothing that deletes items, stores or history.
- **Passwords:** the server enforces the minimum length (`users` 10, `_superusers` 12; migration `1794640000`). Keep `MIN` in `AccountSheet.svelte` equal to the `users` value.
- **Single sign-on:** never open sign-up (`users.createRule` stays null); OIDC only links to existing accounts, by an email the provider marks verified (`email_verified`), so the operator must trust the provider's emails. Never let the hook touch `_superusers`. Keep `PASSWORD_LOGIN=off` enforced by the server (`passwordAuth.enabled`), not only hidden in the UI, and keep the lock-out guard. The login uses only `/api/collections/users/auth-methods` and `/auth-with-oauth2` (already on the nginx allow-list); `/api/oauth2-redirect` stays a 404, and the CSP needs nothing new (the provider is a navigation, the code exchange happens on the server). Don't render the provider `logo` from auth-methods (raw SVG).

## Conventions

- **Schema changes = new migration files.** Never edit a migration that has been merged; add a new one. Keep `web/src/lib/types.ts` in sync. Settings that come from the environment (sign-in) are applied by `pb/pb_hooks/auth.pb.js` at start, not by a migration. That hook calls `runAllMigrations()` before applying them; it runs the same migration files `serve` would run a moment later, it doesn't change the schema itself.
- **Bought ≠ Not needed:** only Bought counts as a purchase. Every user action writes an `events` record.
- Keep UI phone-first, one-handed, and big tap targets. Colors and tokens are in `web/src/app.css`, matching the prototype.
- English UI strings for now. Plain CSS in components, no UI framework.
- Work on branches, open PRs against `main`. CI must be green.
- **Releases:** the version is the spec's (sync log), with a patch number: spec v0.16 → `v0.16.0`; a release without a new spec version raises the patch number. Set it in `web/package.json` in a PR. After the merge the owner publishes a GitHub release `vX.Y.Z` on `main`, which creates the tag (a tag made by a workflow's `GITHUB_TOKEN` starts nothing). Only tagged versions reach the server, so every change to install needs one. A release that needs a new `compose.yml`, `.env` value or nginx line says so **at the top** of its notes: the server's updater (tap-deploy) replaces only the image.
- **`release.yml`** is the only workflow that publishes versions; `ci.yml` publishes `latest` and `sha-…` from `main`. tap-deploy accepts a version only if this file, at that tag, signed it: keep the file name, the tag-only trigger (no `workflow_dispatch` / `workflow_call`) and the signing job in this file; sign by digest, set the tag last; actions pinned by SHA; no shared build cache (the setup actions' own caches stay off too); `id-token: write` only where it signs, `contents: write` only in the notes job.
- **Spec sync:** the spec, the prototype and the code stay in sync. A PR that changes behaviour or the data model also updates the spec, and the prototype if it's affected. Log every change in the spec's "Prototype sync log", and refresh the snapshots in `docs/` in the same PR.

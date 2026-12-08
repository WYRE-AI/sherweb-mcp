# 1.0.0 (2026-04-07)


### Bug Fixes

* align package name to sherweb-mcp convention ([7efe4c5](https://github.com/WYRE-AI/sherweb-mcp/commit/7efe4c56cbd09c9e0bb4142f5a71a9d5eb4be676))


### Features

* initial scaffold with lazy loading support ([aa375d0](https://github.com/WYRE-AI/sherweb-mcp/commit/aa375d00e2d9d961a601578ee2437a5567e9e755))

# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Two-step subscription quantity confirmation for clients without MCP elicitation, off by default.** Set `SHERWEB_QUANTITY_CONFIRM_TOKEN=enabled` (exact value) to turn it on. The first call returns a read-only preview and a `confirm_token`; a second call with the same inputs and credentials can submit the amendment using the single-use token within 5 minutes. The token is bound to the customer, subscription, quantity and the calling client ID, subscription key and client secret. The preview carries informational `warnings` for a new quantity of 0, more than double, more than 50 seats added, or less than half the current quantity. With the flag unset or any other value, clients without elicitation get `{ cancelled: true }` exactly as before. The token does not prove a human approved the change, so enable it only where a human gate exists, such as Conduit's write-tier grant.

### Security
- **`sherweb_subscriptions_change_quantity` now fails closed on confirmation.** The handler only aborted on an explicit `false` from `elicitConfirmation`, which returns `null` when the user declines or dismisses the prompt, when the client cannot show it, and on any error. In each of those cases the amendment was still POSTed and billing changed. With elicitation available, the amendment is submitted only on an explicit `true`. Every other prompt outcome returns `{ cancelled: true, reason }` without calling the API. Clients that cannot show confirmation prompts, including stateless HTTP/gateway mode, get `{ cancelled: true }` unless the operator enables the two-step `confirm_token` flow with `SHERWEB_QUANTITY_CONFIRM_TOKEN=enabled`.
- **`sherweb_subscriptions_amendment_status` rejects malformed `trackingId` values.** The ID was interpolated into `/tracking/{trackingId}` unencoded. It must now match `[A-Za-z0-9-]+` (Sherweb tracking IDs are GUIDs) and is URL-encoded; anything else, including `.` and `..`, returns an error before any request is made.
- **`sherweb_catalog_list_products` rejects path-like `customerId` values.** The ID was interpolated into `/customer-catalogs/{customerId}` unencoded, so `../customers?x=1` resolved to `/service-provider/v1/customers?x=1` and `../../distributor/...` reached the Distributor API, all on `api.sherweb.com` with the caller's token. `customerId` must now match `[A-Za-z0-9-]+` (Sherweb customer IDs are GUIDs) and is URL-encoded; anything else returns an error before any request is made.
- **HTTP transport fails closed without a real `CONDUIT_S2S_SECRET` (CWE-306).** An empty or known placeholder secret no longer disables `X-Gateway-S2S`. `MCP_ALLOW_INSECURE_DEV=1` is the only local bypass: it skips S2S, logs a warning, and binds `127.0.0.1` only. `AUTH_MODE=gateway` returns 401 when per-request Sherweb credential headers are missing and does not fall back to `SHERWEB_*`. `/health` and `/healthz` stay unauthenticated.

### Fixed
- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- **HTTP shutdown no longer hangs on idle keep-alive connections.** `server.close()` waited for every socket, so a keep-alive MCP client could block SIGTERM until the orchestrator sent SIGKILL, and a close error became an unhandled rejection. Shutdown now closes idle sockets immediately, destroys any sockets still open after 10 seconds, and exits with a logged error if `close` fails.

### Fixed
- **API error messages now name the request that failed.** Investigating a 2026-09-08 report from Epion (`sherweb_customers_list` → `Sherweb API error (500): HTTP 500`, `sherweb_catalog_list_products` → `Not found: HTTP 404`, `sherweb_billing_payable_charges` → `Not found: HTTP 404`) required re-deriving, from git history, that all three symptoms are byte-for-byte what the *pre-#67* code produced: `/customers` with unsupported `page`/`pageSize`/`search` query params Sherweb's `GetCustomers` does not document (500, most likely from those params reaching an endpoint that doesn't expect them), `/catalog/products` (404, endpoint never existed), and `/payable-charges` instead of `/billing/payable-charges` (404). Current `main` already contains the fix (#67, released 2026-08-27 as v2.0.0) — independently re-verified here against `developers.sherweb.com/reference` for `GetCustomers`, `GetCustomerCatalog` and `GetPayableCharges` — so there was no remaining code defect to fix for any of the three tools. What made root-causing this slow was that `handleApiError` (`src/utils/client.ts`) only logged the failing method + URL to stderr; the *thrown* message a caller sees carried just the bare status (`HTTP 404`, `HTTP 500`), indistinguishable from a live upstream issue. Every thrown error now appends the request line, e.g. `Not found: HTTP 404 (GET https://api.sherweb.com/service-provider/v1/customer-catalogs/bad-id)` — so a stale deployment still hitting a dead pre-#67 path is now identifiable from the error text alone, no log access or git archaeology required. Covered by new tests in `src/utils/client.test.ts` pinning the message shape for 401/403/404/429 and the generic status branch, including the pre-#67 unsupported-query-params shape.
  - **Correction: the "deployment lag" hypothesis below was wrong.** A direct query against `conduit-prod`'s live Log Analytics workspace confirmed the deployed Container App (`sherweb-mcp` in `rg-conduit-prod`, revision `sherweb-mcp--0000006`, image digest `sha256:a09b5a3581f6ea37092751fbbc056f585a9034482cbeec303f15aa202d97ab70`, the correct v2.0.0 pin) **is** running the fixed endpoint paths. The 2026-09-08 recurrence was two different, still-live bugs, not stale endpoints — see the two entries below.
  - ~~**This incident's actual cause was deployment lag, not a code bug — flagging for the conduit side.**~~ `sherweb-mcp`'s `main` has had the correct endpoints since 2026-08-27, and `conduit`'s vendor-fleet pin for `sherweb` was bumped to that build's v2.0.0 image on 2026-09-04 (`vendor-fleet.conduit-prod.bicepparam`, PR conduit#1609). Despite both, the 2026-09-08 report reproduced exactly the pre-fix symptoms, which at the time looked like the running Container App revision hadn't actually rolled out that pin — but live evidence (above) ruled that out.
- **`sherweb_catalog_list_products` could send the literal string `"undefined"` as a URL path segment.** `handleCall` destructured `customerId` from `args` with a bare `as` type assertion and no runtime check, so a caller that omitted the (declared-`required`) `customerId` argument got a real JS `undefined`, which `` `/customer-catalogs/${customerId}` `` string-interpolated into the literal request `/customer-catalogs/undefined` — reproduced verbatim in a 2026-09-08 production log from Epion, which got back an opaque `500` instead of a validation error. Per Sherweb's own `GetCustomerCatalog` reference (`developers.sherweb.com/reference/getcustomercatalog`), `customerId` "represents a specific customer under your account" — i.e. one of the caller's own end-customers (plural, discoverable via `sherweb_customers_list`), not a single self-lookup ID the server could resolve on the caller's behalf. So the fix is client-side validation, not auto-resolution: a new `requireString()` helper (`src/utils/types.ts`) now rejects a missing/empty/non-string required argument with a clear error *before* any request is built, e.g. `sherweb_catalog_list_products: missing required argument 'customerId'. Provide a non-empty string.` The same defect class (a required argument interpolated directly into a URL path with no validation) also existed in `sherweb_subscriptions_amendment_status`'s `` `/tracking/${trackingId}` `` and is fixed the same way. New tests in `src/domains/endpoints.test.ts` assert both tools reject a missing/wrong-typed required argument without making any upstream request.
- **`sherweb_customers_list` (and every other Service Provider/Distributor call) requested an OAuth scope Sherweb's own tooling never uses.** `authenticate()` asked for the combined scope `"distributor service-provider"` on every token exchange, regardless of which API the token was actually for. Sherweb's Authorization API OpenAPI spec says plainly: "you need to pass a scope depending of which API you are gonna call afterwards" — and its official sample code plus Postman collection (`github.com/sherweb/Public-Apis`) both request one bare scope value matching the destination API (e.g. `"distributor"` for the Distributor API), never a combined string. `authenticate()` now takes an explicit `scope` argument, and `distributorRequest`/`serviceProviderRequest` each request only their own API's scope (`"distributor"` / `"service-provider"`); the token cache key now includes scope so a tenant calling both APIs gets two independently-cached tokens instead of one shared (and potentially wrongly-scoped) token. New tests in `src/utils/client.test.ts` pin the per-API scope value sent to the token endpoint and confirm calling both APIs for one tenant authenticates twice. **This is the most likely code-side explanation for `sherweb_customers_list`'s 500** — Sherweb's `GetCustomers` reference documents no query parameters, no required scope beyond a valid bearer token, and no 500 conditions at all, and the request itself already matches the documented contract exactly, so a scope value with no precedent in any Sherweb sample or spec is the strongest lead found. **Not smoke-tested against a live 200** — no Sherweb credentials are available in the secret store (`cortex-secret list` confirms) — so if this does not resolve the 500 in production, the next step is confirming directly with Sherweb support whether `"distributor service-provider"` is rejected, silently narrowed, or otherwise mishandled server-side.

### Security
- **Fixed a deterministic cross-tenant OAuth token cache leak in gateway mode.** `authenticate()` in `src/utils/client.ts` cached the Sherweb `accessToken`/`tokenExpiry` in module-level `let` variables shared by every request. Because Sherweb tokens are valid for ~59 minutes, this was not a rare race — it was a guaranteed cross-tenant credential reuse under normal multi-tenant traffic: any tenant whose request landed within another tenant's still-valid token window would deterministically receive that prior tenant's bearer token, regardless of which tenant's credentials it presented. Confirmed as a live exposure in the `conduit-prod` deployment. Fixed by replacing the module-level cache with a `Map` keyed by tenant identity (`clientId` + `subscriptionKey`, the same fields that already distinguish tenants when resolving raw credentials via the existing per-request `AsyncLocalStorage` credential store), so each tenant only ever reads back its own token while still allowing legitimate token reuse across concurrent requests for the *same* tenant. A 401 response now evicts only the failing tenant's cache entry, never another tenant's. The previously-dead, never-called `resetClient()` export (a half-built, non-tenant-aware reset mechanism) was removed rather than wired in — a global reset doesn't fit a tenant-keyed cache and would itself have been a footgun (wiping every tenant's valid token on any one tenant's auth failure). Added regression tests in `src/utils/client.test.ts`: a sequential test reproducing the bug's real-world trigger (tenant B authenticates within tenant A's still-valid window, tenant A's next call must still use its own token) and a forced-interleave test using manually-resolved deferred promises to overlap two tenants' OAuth flows and assert on actual token values, not object identity.

### Added
- `sherweb_subscriptions_amendment_status`: polls `GET /tracking/{trackingId}` for the outcome of a submitted quantity amendment (`Unknown`, `Queued`, `Processing`, `Success`, `Failure`). Sherweb's `amendments/{id}/status` endpoint is deprecated in favour of `TrackRequest`, so this uses the latter.
- **Interactive subscription card via MCP Apps (SEP-1865).** `sherweb_subscriptions_get` results now render as an interactive card in MCP Apps hosts (Claude Desktop/web, and other hosts advertising the `io.modelcontextprotocol/ui` extension) instead of a wall of JSON. The card shows the product, customer, status, quantity, billing cycle, commitment/renewal dates, and fees as human-readable labels. The card is read-only — subscription changes affect billing, so no write action is exposed from the card. Non-App hosts are unaffected: the tool's JSON payload is unchanged apart from a new `_card` field.
  - The renderable tool advertises the UI via `_meta` (`ui/resourceUri`, plus the nested `ui.resourceUri` form) pointing at a new `ui://sherweb/subscription-card.html` resource served as `text/html;profile=mcp-app`. The card HTML is a self-contained vite single-file bundle embedded at build time (`src/generated/subscription-card-html.ts`, committed), so plain `npm run build` and CI never need vite. The server now declares the `resources` capability and answers `resources/list` / `resources/read` (`src/resources.ts`).
  - The card is neutral by default (system fonts, no vendor identity, no external fetches) and brandable via `window.__BRAND__` injection or `MCP_BRAND_*` env vars (`MCP_BRAND_NAME`, `MCP_BRAND_LOGO_URL`, `MCP_BRAND_PRIMARY_COLOR`, `MCP_BRAND_ACCENT_COLOR`, `MCP_BRAND_BG`, `MCP_BRAND_TEXT`): at serve time the server replaces the card's BRAND_INJECT marker with an inline, `<`-escaped `window.__BRAND__` script, so self-hosters can theme the card without rebuilding. No brand configured = HTML served byte-identical.
  - The card payload builder is best-effort: the customer-name lookup (via the existing `/customers/{id}` endpoint) degrades gracefully and any card failure drops the card without affecting the tool result. New contract tests in `src/mcp-apps.test.ts` pin the `_meta` advertisement, the `ui://` resource wire shape, the neutral-default/brand-injection behavior, and the card normalization.

### Fixed
- **Every tool but one called a Sherweb endpoint that does not exist.** Eight of the nine API-backed tools used REST-shaped paths that were never in Sherweb's API (`/customers/{id}/subscriptions/{subId}`, `/payable-charges/{chargeId}`, `/catalog/products`), so every call returned 404 while `tools/list` looked perfectly healthy — the server advertised a full toolset and then failed on use. Sherweb's API is operation-shaped, not resource-nested: subscriptions and receivable charges live under `/billing/` with the customer passed as a `customerId` *query* parameter. All paths are now transcribed from the vendor's published definitions (`Sherweb.Apis.Distributor.OpenAPI.json` and the Distributor Postman collection in [sherweb/Public-Apis](https://github.com/sherweb/Public-Apis), plus the OpenAPI definitions behind each operation on [developers.sherweb.com/reference](https://developers.sherweb.com/reference/)), and pinned by URL-asserting contract tests in `src/domains/endpoints.test.ts`:
  - `sherweb_billing_payable_charges`: `/payable-charges` → `/billing/payable-charges`. Its `billingCycleType`, `periodFrom` and `periodTo` parameters were removed — those are fields on the *response* `Charge` schema, not query inputs. `page`/`pageSize` were removed too; no Sherweb endpoint paginates. The one documented parameter, `date` (any day inside the desired billing period), is now supported.
  - `sherweb_billing_charge_details`: the Distributor API publishes exactly one operation and has no per-charge endpoint, so this now reads the billing period and selects the matching `chargeId`, reporting a clear error (with the period searched) when it is not in that period.
  - `sherweb_customers_list`: path was already correct, but `search`/`page`/`pageSize` were silently ignored by the API — `GetCustomers` documents no query parameters. `search` is now applied client-side over `displayName`; the pagination parameters are gone.
  - `sherweb_customers_get`: there is no `GET /customers/{id}`; it now selects from the customers collection.
  - `sherweb_customers_accounts_receivable`: `/customers/{id}/accounts-receivable` → `/billing/receivable-charges?customerId=`, with the documented optional `date`.
  - `sherweb_subscriptions_list`: `/customers/{id}/subscriptions` → `/billing/subscriptions?customerId=`.
  - `sherweb_subscriptions_get`: Sherweb exposes no single-subscription endpoint, so this now reads `/billing/subscriptions/details?customerId=` and filters by `subscriptionId`.
  - `sherweb_subscriptions_change_quantity`: `POST /customers/{id}/subscriptions/{subId}/change-quantity` with a `{quantity}` body → `POST /billing/subscriptions/amendments?customerId=` with the documented `{subscriptionAmendmentParameters:[{subscriptionId,newQuantity}]}` batch body. Amendments are **asynchronous**: the tool previously presented the response as a completed change, and now returns the `subscriptionsAmendmentId` and `trackingId` with an explicit note that the change is not yet applied.
  - `sherweb_catalog_list_products`: `/catalog/products` → `/customer-catalogs/{customerId}`. Sherweb has no global catalog — offers and terms differ per customer — so `customerId` is now required, and `search` filters SKU and localized names client-side.
  - The MCP Apps subscription card's customer-name lookup used the same nonexistent `/customers/{id}` endpoint and now resolves from the customers collection. The subscription-details payload carries no customer name, so that lookup is genuinely a second request; it now runs concurrently with the details fetch rather than after it.
- The lazy-loading category registry (`src/utils/categories.ts`) hand-listed every tool name and duplicated the domain descriptions that `src/index.ts` also owned — and had already drifted out of sync. Tool membership and counts are now derived from `handler.getTools()`, and descriptions are single-sourced as `DOMAIN_DESCRIPTIONS`. A tool missing from the old hand-written list failed in one direction only: `sherweb_list_category_tools` advertised it while `sherweb_execute_tool` rejected it as unknown. `src/domains/endpoints.test.ts` now pins that every exposed tool resolves to a domain.

- Multi-client Streamable HTTP: build a fresh `Server` + fresh
  `StreamableHTTPServerTransport` per `/mcp` request (stateless —
  `sessionIdGenerator: undefined`) instead of sharing one stateful transport
  for the process lifetime. The shared, stateful transport
  (`sessionIdGenerator: () => randomUUID()`) rejected every client after the
  first with `-32600 "Invalid Request: Server already initialized"`, so behind
  the multi-user gateway only the first user since container start received
  tools — everyone else silently got zero tools until a restart. Request
  handlers were extracted into a `setupHandlers(server)` / `createFreshServer()`
  factory so both stdio and per-request HTTP servers share one definition. Each
  per-request server + transport is disposed on `res` close. stdio mode keeps a
  single long-lived server (it is inherently single-client). The gateway
  credential-header check and per-request `runWithCredentials`
  (AsyncLocalStorage) isolation are preserved. The per-request handler is fully
  guarded: on error it responds
  `500 {"jsonrpc":"2.0","error":{"code":-32603,...},"id":null}` when the
  response has not started and never rethrows, so one bad request cannot crash
  the container via a global `unhandledRejection` handler.
- `GET /health` (and new `GET /healthz`) are now shallow, unauthenticated
  liveness probes that always return `200 {"status":"ok"}`. Previously
  `/health` called `getCredentials()` and returned `503` when no
  process-wide credentials were set, which is always the case in gateway
  mode (`AUTH_MODE=gateway`) where credentials arrive per-request via
  headers. This caused the Azure Container Apps liveness probe to fail and
  SIGTERM-kill the container in a crash loop.
- CI `Test` job: added the missing `.eslintrc.json` so `npm run lint` can
  resolve a config (the reusable `mcp-server-ci.yml` workflow runs lint), and
  resolved the pre-existing `prefer-const` violations it surfaced.

### Added
- `src/health.ts` liveness-probe helpers (`isHealthPath`, `HEALTH_RESPONSE`)
  with unit tests in `src/health.test.ts`, giving the `Test` job a passing
  `vitest run` and covering the new `/health` / `/healthz` behavior.

## [0.1.0] - 2026-03-10

### Added
- Initial scaffold of Sherweb Partner API MCP server
- OAuth 2.0 Client Credentials authentication with token caching and auto-refresh
- Decision-tree navigation architecture with navigate/back flow
- Lazy loading mode (LAZY_LOADING=true) with meta-tools:
  - `sherweb_list_categories` - discover available tool categories
  - `sherweb_list_category_tools` - load tool schemas on demand
  - `sherweb_execute_tool` - execute any tool by name
  - `sherweb_router` - intent-based tool suggestion
- Billing domain: payable charges and charge details (Distributor API v1)
- Customers domain: list, get, and accounts receivable (Service Provider API v1 Beta)
- Subscriptions domain: list, get, and change quantity (Service Provider API v1 Beta)
- Catalog domain: product catalog browsing (Service Provider API v1 Beta)
- Elicitation support for interactive user input during tool calls
- Dual transport support: stdio (default) and HTTP streaming
- Gateway auth mode for hosted deployment with credential injection via headers
- Structured stderr-only logging with configurable LOG_LEVEL
- Health check endpoint for HTTP transport
- Graceful shutdown handling

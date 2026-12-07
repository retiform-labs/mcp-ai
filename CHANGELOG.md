# Changelog

## [1.10.0] - 2026-12-06

### Fixed: the stateful HTTP session map was unbounded, and `stop()` leaked the socket

Two defects in the same seam, both measured rather than inferred.

**1. Sessions were never evicted unless the client closed them.**

Both HTTP entries kept transports in a plain object whose only removal path was
`transport.onclose`. That fires from `close()`, which is reached by exactly two
routes: a client sending `DELETE`, or `stop()`. A client that sends `initialize`
and then simply goes away — a crashed process, a killed CLI, a container that
exits, an agent that never implements DELETE — sends neither, so its transport
stayed resident for the life of the process.

Measured against passgen 0.4.0's MCP server:

    60 initialize-and-disconnect cycles  ->  RSS  +9,760 kB
    80 initialize-and-disconnect cycles  ->  RSS  +23,512 kB  (~293 kB/session)

RSS never returned to baseline. ~55,000 requests exhausts 16 GB. For a
loopback-bound server whose caller already has a local shell the severity is
low; for any embedder that binds off-loopback and stays up — which is exactly
what a bearer-token deployment is — it is unauthenticated remote memory
exhaustion. That asymmetry is why this is a library fix and not a note in a
consumer's README.

`onclose` cannot be extended to cover a client that never closes, because there
is no event. The only instrument that reaches an abandoned session is time, so
`SessionRegistry` (`src/common/sessionRegistry.ts`) stamps each session on every
`get()` and evicts on idleness. Defaults: 30 minutes idle, 5 minute sweep. Both
are overridable per embedder via the new `ExpressOptions.session`. The sweep
timer is `unref`'d — a timer that holds the event loop open would turn a library
fix into a new defect for every short-lived CLI.

`has()` deliberately does NOT refresh the idle clock. If it did, a health probe
polling session existence would keep a dead session alive forever.

**2. `stop()` closed sessions but never released the listening socket.**

    stop: async () => { Object.values(transports).forEach(t => t.close()) }

The port stayed bound, so an embedder could not start a replacement server on
the same port without dying on `EADDRINUSE` — the one thing "stop" is supposed
to make possible. This was found by the new suite, not by reading the code: the
first version of the leak test asserted `handle.listening === false` after
`stop()` and went red.

### Added

- `SessionRegistry` with idle eviction, injectable clock, and `sweep()` public so
  tests can drive it deterministically instead of waiting 30 real minutes.
- `sessionCount()` on the server handle. The leak this replaced was invisible —
  nothing errored, nothing logged, RSS simply climbed. A bound that cannot be
  observed cannot be asserted, and it is also the natural backing for a health
  endpoint.
- `ExpressOptions.session` to tune idle timeout and sweep interval per embedder.
- 7 tests in `test/src/simple-server/session-idle-eviction.test.ts`: eviction
  closes (not merely forgets), an active session is not evicted, `has()` does
  not refresh while `get()` does, no double-close after DELETE, `stopAll` closes
  everything, and two end-to-end cases against a live server.

**Falsified:** replacing the sweep's expiry test with `if (false)` turns 3 of the
new tests red by name. Restored.

### Witnessed: the aggregator entry, which had none

`9a3b5da` wired `SessionRegistry` into BOTH HTTP entries and tested only
simple-server. A guard present in one member of a uniform set is invisible when
each member is read alone — the aggregator entry typechecked, its auth suite
stayed green, and nothing exercised `set`/`delete`/`stopAll` through a live
server. `http-auth.test.ts` would pass against a registry wired to nothing,
because a session count of zero is also what a server that never registers a
session reports.

`test/src/aggregator/session-idle-eviction.test.ts` pins both mutation paths on
a live server: `set` via an initialize, `delete` via a client-sent DELETE, plus
`stop()` releasing the listening socket — asserted by rebinding the same port,
which is the claim an embedder cares about.

**Falsified, one mutation per leg:** removing the `onclose` registry delete turns
only the DELETE test red and leaves `stop()` green; making `stop()` skip the
socket release turns only the `stop()` test red and leaves DELETE green. Each
witness holds its own leg and nothing else.

Suite: 147 -> 150 tests, 150 passing, 0 failing. `tsc --noEmit`,
`tsc -p tsconfig.types.json`, `eslint .` and `prettier -c .` clean.

### Corrected before publish: the type surface, and a vacuous e2e

A completion-gate pass compiling against the PACKED TARBALL caught three defects
that every in-repo check was blind to.

- **`sessionCount()` did not exist from TypeScript.** `create` returned a union
  of four entry handles, and TypeScript narrows a union to the members common to
  every arm — so `sessionCount`, `set` and `getApp` were absent from the published
  `.d.ts` while present at runtime. Naming the handle types and giving `create` an
  explicit return type did NOT fix it; the union stayed a union. What fixes it is
  **overload signatures keyed on the config type**, so the caller selects an arm
  from its own argument. **Only a tarball install catches this**, because the
  repo's own tests import `../../../src/...` and never see the declaration emit.
- **`ExpressOptions.session` had no working caller.** `create` accepted
  `{ express }` only, so the natural `{ session: ... }` was silently dropped and
  the server ran on 30-minute defaults. The entry now takes
  `SimpleServerOptions { express?, session? }`.
- **The e2e test was vacuous.** It passed `{ session }` at a level `create` did
  not accept, then asserted against a separate probe registry — proving what a
  differently-configured object does and nothing about the server. It now drives
  the server's own interval timer, and restoring the old call turns exactly that
  test red.

Also: the three README import examples taught `import { create }` from
`/aggregator` and `/simple-server`, which do not export `create` — the real
exports are `createAggregator` and `createSimpleServer`. Fixed, and a session
lifecycle section added: the tuning surface had no documentation anywhere a user
would look.

Two further defects were found by compiling the README against the packed
tarball, and both would have shipped:

- **The handle and config types were not importable.** `create`'s handle types and
  every `SimpleServer*Config` type were exported from `dist/`, but the `exports`
  map in `package.json` exposes only `./simple-server`, so a consumer could not
  name them: `import type { SimpleServerHttpHandle } from '@retiform/mcp-ai/simple-server'`
  failed with TS2305, and a deep import of `…/simple-server/types` failed with
  TS2307. They are now re-exported from `./simple-server`. Without this the
  documented remedy for a widened literal — annotate the variable — is
  unavailable, because there is no type to annotate with.
- **The README's own headline example did not compile**, for three independent
  reasons: the config was stored in a bare `const`, which widens `type: 'http'`
  to `string` so no overload matches; `connection.url` was omitted, which is
  required by `HttpServerConfig` even though the server never dials it; and
  `execute` returned `{ echo: ... }` where `ServerTool.execute` requires a
  `CallToolResult` (`{ content: [...] }`). All three are fixed.

  Honest scope of the compile check, measured rather than assumed: the
  simple-server blocks (the four that form this package's example, composed as
  one program) compile against the packed tarball. The aggregator, integrator and
  namespace-prefixing blocks were also run and DO NOT compile — they fail on the
  same bare-`const` discriminant widening. That is a defect in
  `createAggregator`/`createIntegrator`, which take a single signature rather
  than overloads, and it is outside this change. Recorded here rather than
  quietly left; it is the natural next patch.

### Why this is 1.10.0 and not 2.0.0

`9a3b5da` carries a `!` and a `BREAKING:` trailer, so the obvious reading is a
major bump. It is a minor, and the reasoning is worth stating rather than
leaving to be re-derived:

- `sessionCount()` on the returned handle is NEW API — additive.
- `stop()` now releases the listening socket. Nothing legitimate depended on a
  socket staying bound after `stop()`; the visible effect before the fix was
  `EADDRINUSE` on rebind, i.e. the defect. A caller that calls `stop()` then
  `start()` is FIXED by this, not broken.
- Idle eviction does change observable behaviour for a client that sits idle
  past the timeout, and that is the one clause with a real edge. It is bounded
  by `ExpressOptions.session` (30 min idle by default), and the behaviour it
  replaces was an unbounded leak.

No public signature changed and no caller's correct code breaks. That is a
minor under semver. The `!` is retained in the commit rather than rewritten,
because the history is the record of what I believed at the time.

### Also in this version, from commits since 1.9.2

- **The copyright notice names Retiform Labs LLC as the holder**, with David
  Newman and Guan credited as authors beneath it (`02a7fe3`). The previous
  notice named the individuals only. Retiform-rebranded URLs that still pointed
  at the retired `sagelabs-dev` org were corrected in the same change, since
  they 404.
- **The `bin` path no longer trips npm's publish correction** (`a978bcc`). The
  manifest carried a leading `./` that npm strips at publish time, so every 1.9.x
  release printed `warn publish "bin[mcp-aggregator]" script name was cleaned`
  for a difference that never existed in the tarball. The artifact was always
  correct; the warning is gone.

### Packaging

- `CHANGELOG.md` was not in `files`, so this narrative was invisible to every
  npm reader while `README.md` linked to it.
- `prepublishOnly` runs build + test. `dist/` is gitignored and built locally, so
  a publish from a stale tree would ship old code under a new version number
  with no error at all.

## [1.9.2] - 2026-12-05

### Changed

- `homepage` now points at https://retiform.dev instead of the GitHub repository, so the npm page links to our own site.

## [1.9.1] - 2026-10-27

### Fixed: the frontend note, which was truncated and also wrong

The "A Note For Frontend Use" section ended mid-clause, at "because the
aggregation code is completely". It arrived that way from upstream and was never
whole in this repo. Completing it surfaced the larger problem: the implied
advice was that a tree shaker alone is sufficient, and it is not.

Measured with esbuild targeting the browser, against this package entry: the
aggregator pulls the stdio, websocket and SSE transports, and those statically
require child_process and the node builtins. A browser bundler cannot resolve
them, and because the imports are static rather than lazy, no tree shaker can
drop them. That is also true of a bundle that only needs the formatting helpers.

Exporting the node builtins with `--external:node:*` does not fix it either:
transitive dependencies require `fs` and `path` as bare specifiers.

What does work, tested: alias the node builtins to a stub module. That produces
a bundle for an integrator-only entry point. The note now states this accurately
and names the alternative of keeping the library out of the client bundle.

Docs only. No behaviour change.

## [1.9.0] - 2026-10-27

### Added: per-tool allow and deny lists

An MCP server can expose a hundred tools when you only want three. Each `mcps[]`
entry now accepts `allowTools` and `denyTools`, narrowing what that one server
contributes to the aggregated roster.

```json
{
  "id": "bank",
  "allowTools": ["get_balance", "list_transactions"],
  "connection": { "type": "http", "url": "https://mcp.example.com" }
}
```

Both fields are optional and both are inert when absent, so existing configs
behave exactly as they did before. Deny wins when both name the same tool.
`allowTools: []` denies everything from that server: an empty list is a
deliberate lock-out, not an absence, and treating it as "unset" would turn a
lock-out into a no-op.

Entries are matched against the **upstream** tool name, not the aggregated
prefixed name your client sees, so changing `prefix` or `autoPrefix` cannot
silently widen or narrow what was granted. A configured name that matches no
advertised tool triggers a startup warning naming every unmatched entry, so a
typo surfaces instead of filtering nothing.

A denied tool is not advertised and cannot be called: it never enters the
routing map, so `executeTool` rejects it as unknown. There is no code path that
reaches the upstream server by name. Filtering runs before prefix composition,
so a dropped tool does not consume a collision slot and rename a tool that is
actually served.

This is a visibility control on the aggregator, not a substitute for scopes.
Where a server offers a credential-boundary scope, prefer that; use this when
it does not, or as a second layer.

### Note on version numbering

`1.8.0` (OAuth for http children) was committed but never published to the
registry, so `1.9.0` is the release that carries both changes. The 1.8.0 entry
below is kept as the record of when that work landed.

## [1.8.0] - 2026-10-27

### Added: OAuth 2.1 for http children

An `http` child can now present OAuth 2.1 credentials. Discovery, dynamic
client registration, PKCE S256, code exchange, refresh-on-401 and the circuit
breaker against post-auth recursion all come from the MCP SDK; this adds the
persistent state it delegates to, plus a guarantee the protocol does not give
you.

Declare an `oauth` block on the connection, run
`mcp-aggregator login <config> <mcp-id>` once, and the child authenticates from
then on. Authorization is deliberately NOT part of startup: children connect
through `Promise.allSettled`, so a blocking authorization await would be
swallowed and silently park that child forever. Serving reads tokens it finds
and never waits on a human.

### Added: scope enforcement at the credential boundary

The SDK resolves the requested scope as
`explicit ?? server-advertised ?? client-metadata`, so a resource server that
advertises more than the client wants outranks the client's own metadata. The
requested scope therefore cannot be fully controlled from the client side.

What IS controllable is what gets kept. `saveTokens()` validates the granted
scope against `allowedScopes` and, if the grant exceeds it, throws and persists
NOTHING - naming the offending scope. A token carrying an over-broad grant can
never reach a later request. This also covers a refresh response that omits
`scope` (legal, meaning "unchanged"): the previously accepted grant is
re-validated rather than waved through.

### Added: token file handling that fails closed

Written atomically (temp file plus rename) at mode 600, with the mode set at
`open()` so the file is never briefly readable by others. A token file whose
group or other bits are set is REFUSED on read with an instruction to chmod,
rather than used with a warning; 400 is accepted as a legitimate tightening.
Corrupt JSON is refused rather than treated as "no tokens".

### Added: CSRF validation the SDK leaves to the client

The provider generates and persists an OAuth `state` value per authorization
attempt and `login` compares it against the value that returns. The SDK mints
and sends a state when a provider supplies one but does not compare it on
return, so a forged callback would otherwise be indistinguishable from a real
one.

### Fixed: connection.headers was silently dropped on http children

`createTransport()` constructed `StreamableHTTPClientTransport` with no options
at all, discarding the entire options object - so `connection.headers` never
reached the request. It went unnoticed because the only http child in use
authenticates with a query-string token, which is luck rather than design.
`createTransport()` now calls `toMcpConfig()`, which already built the correct
options and had zero callers.

### Fixed: a login listener that deadlocked on close

`finish()` resolved inside `server.close()`'s callback, which never fires while
an HTTP client holds a keep-alive connection open - so every callback test hung
until timeout. It now closes, drops lingering connections via
`closeAllConnections()`, and settles immediately.

### Changed

- The `login` subcommand is documented in `--help`.
- README gained an "OAuth for HTTP Children" section covering declaration, the
  login flow, the scope guarantee, token-file handling, and the loopback
  redirect constraint.

### Compatibility

An `http` connection without an `oauth` block produces the same transport
behaviour as 1.7.2, now with its `headers` actually honored - which is a
behavioural fix for anyone who configured them and was silently ignored.

## [1.7.2] - 2026-10-25

### Fixed: the CLI documented two ways that did not work

Both were found by installing the published tarball and running it, not by
reading it.

- **`--version` printed usage instead of a version.** The
  `positionals.length === 0` guard ran before the version check, so a bare
  `-v` fell through to help. The version block now runs first.
- **`--version` printed `vundefined` from any other directory.** The version
  was read from `./package.json` resolved against the caller's working
  directory, so a globally installed command read an unrelated file or threw.
  It now resolves against the script's own location, which is correct in both
  layouts (`bin/` in the repo, `dist/bin/` once built).

### Fixed: documentation that disagreed with the code

- **The CLI was documented as `mcp-aggregator.js` and as requiring
  `argparse`.** Neither is true: binaries install as `mcp-aggregator`, and
  argument parsing uses Node's built-in `node:util.parseArgs`, so there is no
  extra dependency.
- **`connection.host` was undocumented**, despite shipping in 1.6.7. Without
  it a server binds all interfaces by default; there is now a Socket Binding
  section covering both fields, their defaults, and how to verify the actual
  bind.
- **`maxParallelCalls` was documented as defaulting to 1 for integrators.**
  It defaults to 10, same as servers.
- **`## Testing` claimed provider environment variables were needed.** The
  suite is offline; it now says so, states the real test count, and describes
  coverage by concern.

## [1.7.1] — 2026-10-25

### Changed: standard semver, and professional package identity

- **Version scheme normalized to plain semver.** Every prior release carried a
  `-guan.0` prerelease suffix, which makes npm treat the version as a
  prerelease — so a bare `npm install @retiform/mcp-ai` did not resolve to it.
  `1.7.1` is the first release that satisfies ordinary semver ranges
  (`^1.7.0`, `~1.7`, `latest`). The previously published `1.7.0-guan.0` and
  `1.7.1-guan.0` remain on the registry, unchanged and still installable by
  exact version.
- **`author` is now `Guan <guan@retiform.dev>`.** Mike Cornwell retains his
  copyright and contributor credit (see `COPYRIGHTS` and the `contributors`
  field); this changes who is named as the maintainer of this fork, not who
  wrote the original library.

### Added: `COPYRIGHTS` ships in the package

The GPL copyright notice now travels with the published tarball instead of
living only in the repository.

### Fixed: README

- The `## Testing` section was a truncated sentence; it now describes what the
  suite covers.
- Version citations that named a scope in which those versions never existed
  (`@retiform/mcp-ai@1.6.1-guan.0`, `1.6.6-guan.0`) now cite plain versions —
  they were published under an earlier package name.

## [1.7.0-guan.0] — 2026-10-22

### Added: optional bearer-token auth for aggregator HTTP/SSE servers

Aggregator HTTP and SSE server connections now accept an `auth`
declaration. When present, every non-OPTIONS request must present the
API key as `Authorization: Bearer <key>` or `x-api-key: <key>`.

- `auth?: BearerAuthConfig` on `HttpServerConfig.connection` and
  `SseServerConfig.connection` (`{ type: 'bearer', env?: string }`).
  Config declares, the environment supplies: the key is read from the
  named environment variable (default `MCP_API_KEY`) and is never a
  config value.
- Constant-time comparison (sha256 both sides +
  `crypto.timingSafeEqual`); `401` + `WWW-Authenticate: Bearer` on
  failure (RFC 6750); `OPTIONS` preflight stays open.
- **Fail-closed:** a declared auth with an unset/empty secret refuses
  to boot (the CLI bin exits nonzero with an actionable error). A
  server configured for auth can never come up unauthenticated.
- Composition seam `buildExpressOptionsFromConfig` in
  `src/common/middleware/auth-from-config.ts`; the CLI bin resolves
  declared auth and threads it through the existing
  `ExpressOptions.preRouteMiddleware` path — applied on the aggregator
  http and sse entries; no behavior change when auth is not declared.
- Library consumers can wire the same middleware directly:
  `createBearerAuthMiddleware(secret)` from
  `src/common/middleware/bearer-auth.ts` is exported and unopinionated.

### Tests

44 new tests (27 middleware unit incl. real-express fetch smoke,
11 construction-seam, 6 aggregator http e2e over real sockets —
401/200/session establishment/backward compat). Suite: 80 passing
(36 baseline + 44 new).

## [1.6.7-guan.0] — 2026-09-13

### Fixed: `connection.host` now reaches the socket (all express entries)

All five express-based server entries (simple-server http/stateless-http/sse,
aggregator http/sse) called `app.listen(port)` bare — Node bound all
interfaces regardless of any host in config. The `host` field did not even
exist on the connection types, so TypeScript silently dropped it.

- `host?: string` added beside `port` on `HttpServerConfig.connection` and
  `SseServerConfig.connection`. When set (e.g. `'127.0.0.1'`), the server
  binds only that interface; when omitted, Node's default (all interfaces)
  applies — behavior-identical for every existing config.
- `start()` now returns the underlying `http.Server` (previously discarded —
  the reason this class of bug was invisible and untestable). Additive;
  existing callers unaffected.

### Fixed: aggregator SSE entry honors `connection.port`

The aggregator SSE entry took port as a `start()` argument (defaulting to 3000) and ignored `config.server.connection.port`, violating the declared
type contract and diverging from the aggregator http sibling. Port now
resolves config-first with `DEFAULT_PORT` fallback, matching the family
idiom (a configured `0` is treated as absent — documented in tests).

### Tests

Socket-level truth, no mocks: configured host binds (`server.address()`),
omitted host pins backward compat (all interfaces), LAN-addressed
connections REFUSED while loopback connects, aggregator SSE binds the exact
configured port. Suite: 36/36.

### Notes

- The gateway (HTTP transport) is unaffected: its config sets no `host`.
- Consumers using loopback-only binds may now drop deployment-level
  workarounds (e.g. systemd `IPAddressDeny`), though keeping them as
  defense-in-depth is reasonable.

> **Note on 1.6.1 through 1.6.6:** these entries were written from the git
> history during the 1.9.0 documentation pass. They record what shipped and
> when the commits landed; they are not contemporaneous release notes.

## [1.6.6-guan.0] — 2026-08-21

### Added: `disabled` flag and runtime resilience

An `mcps[]` entry can be switched off with `disabled: true` without removing
its configuration — no client spawned, no tools collected, no errors raised.

Tool discovery and execution were also made fault-tolerant so one broken server
cannot take down the gateway: a failed connection is isolated by
`Promise.allSettled`, a failed `listTools()` contributes zero tools from that
server only, and a failed `callTool()` returns a structured MCP error response
instead of throwing.

## [1.6.5-guan.0] — 2026-08-21

### Fixed: the published package was not the package

`files` was absent (so the whole working tree shipped), the `exports` map was
missing, and `main` pointed at a path that did not exist in the tarball.
Installing from the registry produced a package that could not be resolved.

## [1.6.2-guan.0] — 2026-05-21

_Version recorded in `package.json` at commit `48e9c3f`; no git tag carries it._

### Added: `toolTimeoutMs`

Aggregator tool calls passed no timeout to the SDK, so the default 60 seconds
applied and any slower backend was cut off with no way to configure it.
`aggregator.toolTimeoutMs` is now honored, and the default was raised to
180000 ms (three minutes).

## [1.6.1-guan.0] — 2026-04-30

### Added: tool namespace prefixing (`autoPrefix`)

Two servers exposing the same tool name previously collided: the second
silently overwrote the first, and one tool simply vanished from the aggregated
roster. `autoPrefix`, per-entry `prefix`, and an aggregator-level `prefix`
compose a unique name, with numeric suffixing as a last resort.

## Before 1.6.1 — upstream fixes carried by this library

Five correctness fixes landed before the first tagged release of this
line, addressing defects present in `@l4t/mcp-ai` at the point of divergence.
They were never recorded in a release changelog, so they are set down here
from the git history (commits are dated):

- **Double-wrapped arguments in `callTool`** (2026-04-19) — invalid `id` and
  `input` properties were sent, and arguments were not unwrapped, corrupting
  array parameters and producing `-32602`.
- **SDK 1.29.0 compatibility** (2026-04-19) — `capabilities.tools` was passed
  to `McpServer` in a form the newer SDK rejects.
- **Stringified JSON arrays in Zod validation** (2026-04-19) — some clients
  stringify arrays and objects inside `params`; they are now parsed
  recursively before validation.
- **`async` on `_routeWrapper`** (2026-04-21) — Express does not await a
  returned promise from a route handler, so an async wrapper produced
  unhandled rejections instead of error responses.
- **Cross-package Zod schema detection** (2026-04-21) — `instanceof ZodSchema`
  fails across package boundaries (dual-package hazard). Raw shapes are now
  detected by duck-typing and passed to the SDK, which handles wrapping.

The fixes and `autoPrefix` were offered back upstream as
[PR #5](https://github.com/Leadership-4-Tech/mcp-ai/pull/5).

## 1.6.0 and earlier

Upstream `@l4t/mcp-ai` history. See the git log.

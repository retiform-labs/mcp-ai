/**
 * Type-level regression witness for `create`'s overload resolution.
 *
 * # WHY THIS IS NOT A MOCHA TEST
 *
 * The defect it pins is a TYPE defect, and this repo has no type-checking test
 * layer. `npm test` runs mocha with `tsx`, which transpiles via esbuild — esbuild
 * STRIPS types and never checks them, so a `.test.ts` asserting type behaviour
 * would execute zero assertions and report green forever. And `tsc --noEmit`
 * against `tsconfig.json` includes only `./src`, so the test tree is not
 * type-checked at all.
 *
 * So the witness is a `.test-d.ts` file compiled by `tsc` through its own
 * project (`tsconfig.types.json`), run by `npm run typecheck:types`. If this file
 * stops compiling, the overloads are gone or mis-ordered.
 *
 * # WHAT IT PINS, AND THE DEFECT EACH LINE PREVENTS
 *
 * 1. A stateful HTTP literal resolves to `SimpleServerHttpHandle`, so
 *    `sessionCount()` exists. Before the overloads, `create` returned the union
 *    of all arms and TypeScript collapsed it to their common members —
 *    `sessionCount`, `set` and `getApp` vanished from the published `.d.ts`
 *    while remaining present at runtime. That shipped in 1.10.0.
 * 2. A `stateless: true` literal resolves to `SimpleServerStatelessHttpHandle`,
 *    which carries `set` but no `sessionCount` — because the stateless entry
 *    keeps no session map, so a count would name a method that does not exist.
 *    This is also why the stateless overload must precede the stateful one: the
 *    stateless shape is the stateful shape plus a flag.
 * 3. An SSE literal resolves to `SimpleServerAppHandle` (no `set`).
 * 4. A CLI literal resolves to `SimpleServerCliHandle` (`start` only — nothing
 *    to stop).
 * 5. A value typed as the full `SimpleServerConfig` union resolves to the union.
 *    That is the honest answer: no type-level fact says which entry will run, so
 *    no arm is promised. Pinned so a future change cannot silently promise one.
 *
 * # THE ASSERTIONS
 *
 * Assignability in BOTH directions where the type should be exact, and a single
 * direction where it should be a supertype. `@ts-expect-error` lines are the
 * adversarial half: they assert that a property which must NOT exist is a
 * compile error, and they themselves fail to compile if the property appears.
 */
import { createSimpleServer } from '../../src/simple-server/index.js'
import type {
  SimpleServerHttpHandle,
  SimpleServerStatelessHttpHandle,
  SimpleServerAppHandle,
  SimpleServerCliHandle,
  SimpleServerHandle,
} from '../../src/simple-server/entries/index.js'
import type { ServerTool } from '../../src/simple-server/types.js'
import type { SimpleServerConfig } from '../../src/simple-server/types.js'

declare const tools: readonly ServerTool[]

/** Exact-type helper: assignable both ways, so a widening is a compile error. */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const expectTrue = <T extends true>(_: T) => {}

// ---- 1. stateful http -------------------------------------------------------
const http = createSimpleServer({
  name: 'x',
  version: '1.0.0',
  tools,
  server: { connection: { type: 'http', url: '', port: 0 } },
})
expectTrue<Exact<typeof http, SimpleServerHttpHandle>>(true)
const httpCount: number = http.sessionCount()

// ---- 2. stateless http ------------------------------------------------------
const stateless = createSimpleServer({
  name: 'x',
  version: '1.0.0',
  tools,
  stateless: true,
  server: { connection: { type: 'http', url: '', port: 0 } },
})
expectTrue<Exact<typeof stateless, SimpleServerStatelessHttpHandle>>(true)
stateless.set('k', 1)
// @ts-expect-error a stateless entry keeps no session map, so there is no count
stateless.sessionCount()

// ---- 3. sse -----------------------------------------------------------------
const sse = createSimpleServer({
  name: 'x',
  version: '1.0.0',
  tools,
  server: { connection: { type: 'sse', url: 'http://127.0.0.1:0' } },
})
expectTrue<Exact<typeof sse, SimpleServerAppHandle>>(true)
// @ts-expect-error the SSE entry has no `set`
sse.set('k', 1)

// ---- 4. cli -----------------------------------------------------------------
const cli = createSimpleServer({
  name: 'x',
  version: '1.0.0',
  tools,
  server: { connection: { type: 'cli' } },
})
expectTrue<Exact<typeof cli, SimpleServerCliHandle>>(true)
// @ts-expect-error the stdio entry has nothing to stop
cli.stop()

// ---- 5. the full union stays a union ---------------------------------------
declare const unionConfig: SimpleServerConfig
const union = createSimpleServer(unionConfig)
expectTrue<Exact<typeof union, SimpleServerHandle>>(true)

// ---- 6. the widened-variable case is a HARD ERROR, not a silent union ----
// Measured, and it corrects an earlier assumption: a bare `const` widens
// `type: 'http'` to `string`, which matches NO overload, so this is a compile
// error rather than a degraded return type. That is the safer outcome — the
// caller is told rather than quietly handed a union. Pinned so a future change
// cannot turn it into a silent degradation.
const widened = {
  name: 'x',
  version: '1.0.0',
  tools,
  server: { connection: { type: 'http', url: '', port: 0 } },
}
// @ts-expect-error `type` widened to `string`; annotate or use `as const`
createSimpleServer(widened)

// ---- 7. `any` selects the FIRST overload -------------------------------
// Measured: an `any` argument resolves against the first matching signature,
// which is the stateless one (ordered first for the reason in the JSDoc). It
// therefore has NO `sessionCount`. Pinned so reordering the overloads is a
// deliberate act with a visible consequence rather than a silent one.
declare const anyConfig: any
// @ts-expect-error `any` binds the first overload (stateless) — no session count
createSimpleServer(anyConfig).sessionCount()

export { httpCount }

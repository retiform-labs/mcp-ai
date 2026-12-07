import { ExpressOptions } from '../../common/types.js'
import type { SessionRegistryOptions } from '../../common/sessionRegistry.js'
import {
  SimpleServerConfig,
  SimpleServerSseConfig,
  SimpleServerHttpConfig,
  SimpleServerCliConfig,
  SimpleServerStatelessHttpConfig,
} from '../types.js'

import { create as createCli } from './cli.js'
import { create as createSse } from './sse.js'
import { create as createHttp } from './http.js'
import { create as createStatelessHttp } from './stateless-http.js'

/**
 * Options accepted by `create`.
 *
 * `session` tunes the idle eviction of the stateful HTTP entry. It is accepted
 * at this level as a convenience and hoisted onto the `ExpressOptions` that
 * `createHttp` reads, because both entries read `session` there and one setting
 * with two read sites is one setting that drifts. The other connection types
 * have no session map to tune and ignore it.
 *
 * `express` is the shared middleware/body-parser configuration.
 */
export interface SimpleServerOptions {
  express?: ExpressOptions
  session?: SessionRegistryOptions
}

/**
 * The handle returned by the STATEFUL HTTP entry (`createHttp`).
 *
 * Declared explicitly rather than inferred, and the reason is not style: a
 * `switch` returning the results of four entry constructors emits a UNION, and
 * TypeScript collapses a union to the members common to every arm. `set`,
 * `getApp` and `sessionCount` then disappear from the published `.d.ts` — they
 * exist at runtime and are invisible to every TypeScript consumer. That
 * happened once already: `sessionCount()` was advertised in the 1.10.0 changelog
 * while a consumer compiling against the packed tarball got
 * `TS2339: Property 'sessionCount' does not exist`. Only a tarball install
 * catches it, because the repo own tests import `../../../src/...`.
 */
export interface SimpleServerHttpHandle {
  getApp: () => Promise<import('express').Express>
  start: () => Promise<any>
  stop: () => Promise<void>
  set: (key: string, value: any) => void
  /** Live session count. See `SessionRegistry` for why this is exposed. */
  sessionCount: () => number
}

/**
 * The handle returned by the STATELESS HTTP entry (`createStatelessHttp`).
 *
 * It carries `set` but NOT `sessionCount`, and the distinction is load-bearing
 * rather than cosmetic: a stateless entry keeps no session map at all, so
 * advertising a count would name a method that does not exist at runtime. This
 * type exists because there is no honest alternative — the stateful handle lies
 * about `sessionCount`, and the SSE handle (`SimpleServerAppHandle`) lies about
 * `set`. Typing this entry as either one would reintroduce the exact defect the
 * overloads below exist to fix, one level down.
 */
export interface SimpleServerStatelessHttpHandle {
  getApp: () => Promise<import('express').Express>
  start: () => Promise<any>
  stop: () => Promise<void>
  set: (key: string, value: any) => void
}

/** The handle returned by the SSE entry (`createSse`). No `set`, no session map. */
export interface SimpleServerAppHandle {
  getApp: () => Promise<import('express').Express>
  start: () => Promise<any>
  stop: () => Promise<void>
}

/** The handle returned by the stdio (CLI) entry — it has nothing to stop. */
export interface SimpleServerCliHandle {
  start: () => Promise<void>
}

/**
 * Every handle `create` can return.
 *
 * Named so the fallback overload and the implementation signature can state the
 * honest answer — a union — without repeating four type names in three places.
 */
export type SimpleServerHandle =
  | SimpleServerHttpHandle
  | SimpleServerStatelessHttpHandle
  | SimpleServerAppHandle
  | SimpleServerCliHandle

/**
 * Create a simple server for the given configuration.
 *
 * # WHY THIS IS OVERLOADED AND NOT A SINGLE SIGNATURE
 *
 * `create` dispatches on `config.server.connection.type` and returns one of four
 * structurally different handles. A single signature returning their union is not
 * enough on its own, because TypeScript collapses a union to the members common
 * to EVERY arm — `set`, `getApp` and `sessionCount` then vanish from the published
 * `.d.ts` while remaining present at runtime. That shipped once: the 1.10.0
 * changelog advertised `sessionCount()` and a consumer compiling against the
 * packed tarball got `TS2339`.
 *
 * Overload signatures let the CALLER select an arm from its own argument type, so
 * the declared return matches the entry that will actually run.
 *
 * A conditional return type keyed on a generic parameter is the other way to
 * express this. Overloads were chosen because the emitted `.d.ts` then carries one
 * call signature per arm — which is what an editor surfaces to a consumer — and
 * because the compiler still checks a real implementation signature, so the
 * declared arms cannot drift away from the body without something going red.
 *
 * # ORDER IS LOAD-BEARING
 *
 * `SimpleServerStatelessHttpConfig` MUST precede `SimpleServerHttpConfig`. The
 * stateless shape is the stateful one plus `stateless: true`, so a stateless value
 * held in a VARIABLE is assignable to the stateful config type. With the stateful
 * overload first it would match, and the caller would be handed a `sessionCount`
 * that does not exist at runtime. A fresh object literal is protected by
 * excess-property checking; a widened variable is not.
 *
 * # WHAT OVERLOADS DO NOT DO
 *
 * A caller that widens the literal before passing it loses the discriminant, and
 * the result is a COMPILE ERROR rather than a silent degradation — measured, and
 * the safer of the two: `type: 'http'` widens to `string` in a bare `const`, no
 * overload matches, and TypeScript reports "no overload matches this call".
 * Annotate the variable (`const c: SimpleServerHttpConfig`) or use `as const`;
 * both config and handle types are importable from `@retiform/mcp-ai/simple-server`.
 *
 * An `any` argument binds the FIRST overload, which is the stateless one — so it
 * yields no `sessionCount`. That is why the ordering comment above matters to
 * more than the stateless/stateful ambiguity.
 *
 * When the argument genuinely IS the full `SimpleServerConfig` union, the last
 * overload applies and the return type is honestly the union: no type-level fact
 * says which entry will run, so no arm is promised.
 *
 * @param config Which server to build — the `connection.type` discriminant selects the entry.
 * @param options Shared middleware config, plus the `session` tuning for the stateful HTTP entry.
 */
function create(
  config: SimpleServerStatelessHttpConfig,
  options?: SimpleServerOptions
): SimpleServerStatelessHttpHandle
function create(
  config: SimpleServerHttpConfig,
  options?: SimpleServerOptions
): SimpleServerHttpHandle
function create(
  config: SimpleServerSseConfig,
  options?: SimpleServerOptions
): SimpleServerAppHandle
function create(
  config: SimpleServerCliConfig,
  options?: SimpleServerOptions
): SimpleServerCliHandle
function create(
  config: SimpleServerConfig,
  options?: SimpleServerOptions
): SimpleServerHandle
function create(
  config: SimpleServerConfig,
  options?: SimpleServerOptions
): SimpleServerHandle {
  switch (config.server.connection.type) {
    case 'cli':
      return createCli(config as SimpleServerCliConfig)
    case 'sse':
      return createSse(config as SimpleServerSseConfig, options?.express)
    case 'http':
      // @ts-ignore — `stateless` is only on the http variant
      if (config.stateless) {
        return createStatelessHttp(
          config as SimpleServerStatelessHttpConfig,
          options?.express
        )
      }
      return createHttp(config as SimpleServerHttpConfig, {
        ...options?.express,
        ...(options?.session ? { session: options.session } : {}),
      })
    default:
      throw new Error(
        `Unsupported server type: ${config.server.connection.type}`
      )
  }
}

export { create }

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
 * The handle returned by the stateful HTTP entry.
 *
 * Declared explicitly rather than inferred, and the reason is not style: a
 * `switch` returning the results of four entry constructors emits a UNION, and
 * TypeScript collapses a union to the members common to every arm. `set`,
 * `getApp` and `sessionCount` then disappear from the published `.d.ts` — they
 * exist at runtime and are invisible to every TypeScript consumer. That
 * happened once already: `sessionCount()` was advertised in the 1.10.0 changelog
 * while a consumer compiling against the packed tarball got
 * `TS2339: Property 'sessionCount' does not exist`. Only a tarball install
 * catches it, because the repo's own tests import `../../../src/...`.
 */
export interface SimpleServerHttpHandle {
  getApp: () => Promise<import('express').Express>
  start: () => Promise<any>
  stop: () => Promise<void>
  set: (key: string, value: any) => void
  /** Live session count. See `SessionRegistry` for why this is exposed. */
  sessionCount: () => number
}

/** The handle returned by the SSE and stateless-HTTP entries. */
export interface SimpleServerAppHandle {
  getApp: () => Promise<import('express').Express>
  start: () => Promise<any>
  stop: () => Promise<void>
}

/** The handle returned by the stdio (CLI) entry — it has nothing to stop. */
export interface SimpleServerCliHandle {
  start: () => Promise<void>
}

const create = (
  config: SimpleServerConfig,
  options?: SimpleServerOptions
): SimpleServerHttpHandle | SimpleServerAppHandle | SimpleServerCliHandle => {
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

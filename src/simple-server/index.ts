import { create } from './entries/index.js'

const createSimpleServer = create

export const name = 'simple-server'

/**
 * The handle types and the configuration types are re-exported here on purpose.
 *
 * They were declared and exported from `./entries/index.js`, and `dist/` carries
 * them — but `package.json`'s `exports` map exposes only `./simple-server`, so a
 * consumer could not NAME any of them. Measured against the packed tarball:
 * `import type { SimpleServerHttpHandle } from '@retiform/mcp-ai/simple-server'`
 * fails with TS2305, and a deep import of `…/simple-server/types` fails with
 * TS2307 because no such subpath is exported.
 *
 * That matters beyond tidiness. The documented remedy for a widened object
 * literal is to annotate the variable, and an annotation is impossible if the
 * config type cannot be imported. Without this export the overloads fix the
 * common literal case and leave the workaround for the uncommon one unavailable.
 */
export type {
  SimpleServerHttpHandle,
  SimpleServerStatelessHttpHandle,
  SimpleServerAppHandle,
  SimpleServerCliHandle,
  SimpleServerHandle,
  SimpleServerOptions,
} from './entries/index.js'

export type {
  SimpleServerConfig,
  SimpleServerHttpConfig,
  SimpleServerWsConfig,
  SimpleServerCliConfig,
  SimpleServerSseConfig,
  SimpleServerStatelessHttpConfig,
  ServerTool,
} from './types.js'

export { createSimpleServer }

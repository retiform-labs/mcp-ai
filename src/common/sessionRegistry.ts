/**
 * Idle-evicting registry for stateful HTTP MCP sessions.
 *
 * # THE DEFECT THIS EXISTS TO CLOSE
 *
 * Both HTTP entries (`simple-server/entries/http.ts` and
 * `aggregator/entries/http.ts`) keep sessions in a plain object:
 *
 *     const transports: { [sessionId: string]: StreamableHTTPServerTransport } = {}
 *     ...
 *     transport.onclose = () => { delete transports[transport.sessionId] }
 *
 * `onclose` is the ONLY eviction path, and it fires from `close()`, which is
 * reached by exactly two routes: a client sending `DELETE`, or `stop()`. A
 * client that sends `initialize` and then simply goes away — a crashed process,
 * a killed CLI, a container that exits, an agent that never implements DELETE —
 * sends neither. Its transport stays in the map for the life of the process.
 *
 * Measured on `@retiform/mcp-ai` 1.9.2 (passgen 0.4.0's MCP server), 2026-12-06:
 *
 *     60 initialize-and-disconnect cycles  ->  RSS  +9,760 kB
 *     80 initialize-and-disconnect cycles  ->  RSS  +23,512 kB  (~293 kB/session)
 *
 * RSS never returned to baseline. ~55,000 requests exhausts 16 GB, so for a
 * loopback-bound server whose caller already has a local shell the severity is
 * low. For ANY embedder that binds off-loopback and stays up — which is
 * precisely what a bearer-token deployment is — it is unauthenticated remote
 * memory exhaustion. That asymmetry is why this is a library fix and not a
 * note in a consumer's README.
 *
 * # WHY A SWEEP RATHER THAN A LONGER onclose
 *
 * `onclose` cannot be extended to cover a client that never closes: there is no
 * event. The only instrument that reaches an abandoned session is TIME, so the
 * registry stamps each session on every touch and evicts on idleness.
 *
 * The sweep is unref'd. A registry that keeps the event loop alive would turn a
 * library fix into a new defect: every short-lived CLI embedding this module
 * would hang at exit waiting for a timer nobody wants.
 */

import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const DEFAULT_IDLE_MINUTES = 30
const DEFAULT_SWEEP_MINUTES = 5
const DEFAULT_IDLE_TIMEOUT_MS =
  DEFAULT_IDLE_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND
const DEFAULT_SWEEP_INTERVAL_MS =
  DEFAULT_SWEEP_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND

export interface SessionRegistryOptions {
  /** Milliseconds of inactivity after which a session is closed and dropped. */
  idleTimeoutMs?: number
  /** How often the sweep runs. Must be less than half `idleTimeoutMs` to be useful. */
  sweepIntervalMs?: number
  /** Injected in tests so the sweep can be driven without real time. */
  now?: () => number
}

interface Entry {
  transport: StreamableHTTPServerTransport
  lastSeenMs: number
}

/**
 * A session map that cannot grow without bound.
 *
 * Backed by a Map internally; the class deliberately exposes the object-style
 * verbs the entries already used (`get`, `set`, `has`, `delete`, `size`) rather
 * than the Map interface. That is what makes this a drop-in replacement instead
 * of a migration, and it is why `stop()` could stop doing `Object.values()`.
 */
export class SessionRegistry {
  private readonly entries = new Map<string, Entry>()
  private readonly idleTimeoutMs: number
  private readonly sweepIntervalMs: number
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | undefined

  constructor(options: SessionRegistryOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS
    this.now = options.now ?? Date.now
    this.startSweep()
  }

  /** Number of live sessions. Present for tests and for a health endpoint. */
  get size(): number {
    return this.entries.size
  }

  get sessionIds(): string[] {
    return [...this.entries.keys()]
  }

  /**
   * Store a transport and start its idle clock.
   *
   * Called from `onsessioninitialized`, where the id is only known once the
   * transport has generated it.
   */
  set(sessionId: string, transport: StreamableHTTPServerTransport): void {
    this.entries.set(sessionId, { transport, lastSeenMs: this.now() })
  }

  /**
   * Fetch a transport and mark it active.
   *
   * This is the hot path of every request; the touch is what makes the idle
   * timeout mean "abandoned" rather than "old".
   */
  get(sessionId: string): StreamableHTTPServerTransport | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry) {
      return undefined
    }
    entry.lastSeenMs = this.now()
    return entry.transport
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId)
  }

  /** Drop a session without closing it. Used by `onclose`, which already ran. */
  delete(sessionId: string): void {
    this.entries.delete(sessionId)
  }

  /**
   * Close and drop every session, then stop the sweep.
   *
   * `close()` fires each transport's `onclose`, which calls back into `delete`.
   * That is harmless — deleting an absent key is a no-op — and the reverse order
   * (drop first, then close) would let a re-entrant `onclose` miss nothing but
   * would also make `size` read 0 while sessions are still open. Clear-after is
   * the honest order.
   */
  async stopAll(): Promise<void> {
    this.stopSweep()
    const transports = [...this.entries.values()].map(e => e.transport)
    this.entries.clear()
    await Promise.all(transports.map(t => t.close().catch(() => undefined)))
  }

  /**
   * One sweep pass. Public so a test can drive it deterministically instead of
   * waiting on a timer.
   *
   * A transport whose `close()` rejects is still evicted: a session we cannot
   * close cleanly is still a session we must stop counting, and leaving it in the
   * map to be retried would reintroduce the leak through the error path.
   */
  async sweep(): Promise<number> {
    const cutoff = this.now() - this.idleTimeoutMs
    const expired: StreamableHTTPServerTransport[] = []
    for (const [sessionId, entry] of this.entries) {
      if (entry.lastSeenMs <= cutoff) {
        expired.push(entry.transport)
        this.entries.delete(sessionId)
      }
    }
    // allSettled rather than a sequential await: closing one transport must not
    // stop the others being released, and one rejecting must not abort the pass.
    await Promise.allSettled(expired.map(t => t.close()))
    return expired.length
  }

  private startSweep(): void {
    if (this.timer !== undefined) {
      return
    }
    this.timer = setInterval(() => {
      // Fire-and-forget by design: this is a timer, and a sweep that throws must
      // not become an unhandled rejection that kills the process. `sweep` already
      // swallows per-transport close errors internally.
      this.sweep().catch(() => undefined)
    }, this.sweepIntervalMs)
    // See the header: an un-unref'd interval would keep a short-lived CLI alive.
    this.timer.unref?.()
  }

  private stopSweep(): void {
    if (this.timer === undefined) {
      return
    }
    clearInterval(this.timer)
    this.timer = undefined
  }
}

export const SESSION_REGISTRY_DEFAULTS = {
  idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
  sweepIntervalMs: DEFAULT_SWEEP_INTERVAL_MS,
} as const

/**
 * Aggregator HTTP entry — session registry wiring.
 *
 * # WHY THIS FILE EXISTS SEPARATELY FROM THE SIMPLE-SERVER SUITE
 *
 * Both HTTP entries share `SessionRegistry`, and only the simple-server entry
 * had a behavioural witness. `src/aggregator/entries/http.ts` wires the same
 * registry through `set`/`get`/`has`/`delete`/`stopAll`, and NOTHING exercised
 * it through a live server. A guard present in one member of a uniform set is
 * invisible when checked one member at a time, because each member reads
 * correctly in isolation — the missing question is "does the SET all have it?".
 *
 * The suite that existed (`http-auth.test.ts`) is about authentication. Its
 * assertions would pass against a registry wired to nothing, because a session
 * count of zero is also what a server that never registers a session reports.
 *
 * # WHAT EACH TEST PINS
 *
 * 1. BOTH MUTATION PATHS ON A LIVE SERVER. `set` (an initialize) increments and
 *    `delete` (a client-sent DELETE) decrements. Asserting only accumulation
 *    would pass if `delete` were never wired; asserting only decrement would
 *    pass against a count that never incremented.
 * 2. `stop()` RELEASES THE SOCKET, not merely the sessions. Before the fix it
 *    closed sessions and left the port bound, so a replacement server died on
 *    EADDRINUSE — the one thing "stop" has to make possible.
 *
 * # THE CLEANUP HAZARD THIS FILE WORKS AROUND
 *
 * `server.close()`'s callback does NOT fire while a keep-alive socket is open,
 * and `fetch` keeps its socket alive. A plain `close(cb)` in `afterEach` hangs
 * to the Mocha timeout, which reads as "slow" rather than "deadlocked". So
 * teardown closes connections first, then closes. `node:http` client requests
 * are used rather than `fetch` for the same reason: their sockets end when the
 * response ends, deterministically.
 */
import { describe, it, afterEach } from 'mocha'
import { expect } from 'chai'
import * as net from 'net'
import * as http from 'node:http'
import { AddressInfo } from 'net'
import { create as createAggregator } from '../../../src/aggregator/entries'
import { McpAggregatorHttpConfig } from '../../../src/common/types'

const httpConfig = (): McpAggregatorHttpConfig =>
  ({
    mcps: [],
    server: {
      path: '/',
      connection: { type: 'http', url: 'http://127.0.0.1:0' },
    },
  }) as unknown as McpAggregatorHttpConfig

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'aggregator-session-probe', version: '0.0.0' },
  },
})

/**
 * One request on a fresh socket.
 *
 * This is the leaking client shape for POST: initialize, disconnect, never send
 * DELETE. The `Accept` pair is a transport requirement — the streamable HTTP
 * transport answers 406 without it — and is orthogonal to what is under test.
 */
const request = (
  port: number,
  method: 'POST' | 'DELETE',
  body: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; sessionId?: string }> =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        method,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      },
      res => {
        const sessionId = res.headers['mcp-session-id'] as string | undefined
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode ?? 0, sessionId }))
      }
    )
    req.on('error', reject)
    req.end(body)
  })

// Typed http.Server, not net.Server: closeAllConnections() exists only on the
// http.Server subclass, and typing the array as the base class makes the
// teardown guard a type error rather than the runtime check it is meant to be.
const servers: http.Server[] = []
const handles: Array<{ stop: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(h => h.stop()))
  await Promise.all(
    servers.splice(0).map(
      s =>
        new Promise<void>(resolve => {
          // Close keep-alive sockets FIRST — the callback never fires while one
          // is open, and the resulting hang reads as a slow test, not a wedge.
          s.closeAllConnections?.()
          if (!s.listening) return resolve()
          s.close(() => resolve())
        })
    )
  )
})

/** Compose and start exactly as `bin` does, returning the live port. */
const start = async (): Promise<{
  aggregator: Awaited<ReturnType<typeof createAggregator>>
  server: http.Server
  port: number
}> => {
  const aggregator = createAggregator(httpConfig())
  const server = (await aggregator.start()) as http.Server
  servers.push(server)
  handles.push(aggregator as unknown as { stop: () => Promise<void> })
  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve())
      server.once('error', reject)
    })
  }
  return { aggregator, server, port: (server.address() as AddressInfo).port }
}

describe('Aggregator HTTP entry — session registry wiring', () => {
  it('registers a session per initialize and forgets it on a client DELETE', async () => {
    const { aggregator, port } = await start()

    // A non-zero start would mean the count is not measuring what this test
    // believes it measures.
    expect(
      aggregator.sessionCount(),
      'no sessions before any request'
    ).to.equal(0)

    const first = await request(port, 'POST', INITIALIZE_BODY)
    expect(first.status, 'initialize must succeed').to.equal(200)
    expect(first.sessionId, 'the transport must assign a session id').to.be.a(
      'string'
    )
    expect(
      aggregator.sessionCount(),
      'one initialize must leave exactly one session — this is the `set` leg'
    ).to.equal(1)

    const second = await request(port, 'POST', INITIALIZE_BODY)
    expect(second.status).to.equal(200)
    expect(
      aggregator.sessionCount(),
      'sessions must accumulate, which is the leak precondition'
    ).to.equal(2)

    // The `delete` leg, through the real HTTP surface the entry registers on
    // `app.delete`. A registry whose `delete` was never wired keeps reporting 2,
    // and every other assertion in this file would still pass.
    await request(port, 'DELETE', '', {
      'mcp-session-id': second.sessionId as string,
    })
    expect(
      aggregator.sessionCount(),
      'a client DELETE must evict that session through the registry'
    ).to.equal(1)
  })

  it('stop() releases the listening socket, not only the sessions', async () => {
    const { aggregator, server, port } = await start()

    await request(port, 'POST', INITIALIZE_BODY)
    expect(aggregator.sessionCount(), 'a session is resident').to.equal(1)

    await aggregator.stop()

    expect(
      aggregator.sessionCount(),
      'stop must not leave sessions resident'
    ).to.equal(0)
    expect(server.listening, 'stop() must release the socket').to.equal(false)

    // The claim that matters to an embedder: the port is bindable again.
    const rebind = net.createServer()
    await new Promise<void>((resolve, reject) => {
      rebind.once('error', reject)
      rebind.listen(port, '127.0.0.1', () => resolve())
    })
    await new Promise<void>(resolve => rebind.close(() => resolve()))
  })
})

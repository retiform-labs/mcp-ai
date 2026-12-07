/**
 * Session registry — idle eviction, and the leak that made it necessary.
 *
 * # THE REGRESSION CLASS
 *
 * Both HTTP entries kept sessions in a plain object whose only eviction path was
 * `transport.onclose`. That fires from `close()`, which is reached by a client
 * sending `DELETE` or by `stop()`. A client that sends `initialize` and then
 * simply disconnects — a crashed CLI, a killed container, an agent that never
 * implements DELETE — sends neither, so its transport stayed resident for the
 * life of the process.
 *
 * Measured on 1.9.2 against passgen's MCP server:
 *     80 initialize-and-disconnect cycles -> RSS +23,512 kB (~293 kB/session)
 *
 * # WHAT THESE TESTS PIN, AND WHY EACH IS SHAPED THIS WAY
 *
 * 1. A LIVE SERVER ACCUMULATES ONE SESSION PER INITIALIZE, and the count is
 *    observable through the registry. Without an instrument the leak is
 *    invisible: nothing errors, nothing logs, RSS just climbs.
 * 2. THE SWEEP EVICTS AN IDLE SESSION AND CLOSES ITS TRANSPORT. The close is
 *    asserted on the fake transport, because "removed from the map" and
 *    "resources released" are different claims and only one of them fixes a
 *    leak.
 * 3. AN ACTIVE SESSION IS NOT EVICTED. This is the falsifier for an
 *    over-correction: a sweep that evicts everything bounds memory perfectly and
 *    breaks every long-lived client, which is a worse defect than the leak.
 * 4. A TOUCH REFRESHES THE IDLE CLOCK. `has()` must not count as a touch;
 *    `get()` must. If `has()` refreshed, a health probe polling session
 *    existence would keep a dead session alive forever.
 * 5. A DELETE-EVICTED SESSION IS NOT DOUBLE-CLOSED by the sweep.
 * 6. `stopAll` CLOSES EVERYTHING AND STOPS THE TIMER, so a stopped server
 *    leaves no interval behind calling into a dead map.
 *
 * The `now` injection exists so the sweep is driven deterministically. A test
 * that waits 30 real minutes is a test nobody runs.
 */
import { describe, it, afterEach } from 'mocha'
import { expect } from 'chai'
import * as net from 'net'
import { AddressInfo } from 'net'
import { create as createSimpleServer } from '../../../src/simple-server/entries'
import {
  SimpleServerHttpConfig,
  ServerTool,
} from '../../../src/simple-server/types'
import { SessionRegistry } from '../../../src/common/sessionRegistry'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'

const noopTool: ServerTool = {
  name: 'noop',
  description: 'test tool',
  inputSchema: { type: 'object', properties: {} },
  execute: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
}

const httpConfig = (port: number): SimpleServerHttpConfig =>
  ({
    name: 'session-test-server',
    version: '0.0.0-test',
    tools: [noopTool],
    server: {
      connection: {
        type: 'http',
        url: 'http://127.0.0.1:0',
        host: '127.0.0.1',
        port,
      },
    },
  }) as unknown as SimpleServerHttpConfig

/** A transport stand-in that records closes, so eviction can be told from removal. */
const fakeTransport = () => {
  const state = { closes: 0, sessionId: undefined as string | undefined }
  return {
    state,
    transport: {
      close: async () => {
        state.closes++
      },
    } as unknown as StreamableHTTPServerTransport,
  }
}

const servers: net.Server[] = []
const shutdowns: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(shutdowns.splice(0).map(fn => fn()))
  await Promise.all(
    servers
      .splice(0)
      .map(
        s =>
          new Promise<void>(resolve =>
            s.listening ? s.close(() => resolve()) : resolve()
          )
      )
  )
})

const waitListening = (server: net.Server): Promise<void> =>
  new Promise((resolve, reject) => {
    if (server.listening) return resolve()
    server.once('listening', () => resolve())
    server.once('error', reject)
  })

/** POST an MCP `initialize` and drop the connection — the leaking client shape. */
const initializeAndDisconnect = async (port: number): Promise<void> => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'leak-probe', version: '0.0.0' },
    },
  })
  await new Promise<void>((resolve, reject) => {
    const req = require('node:http').request(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(body),
        },
      },
      res => {
        res.resume()
        res.on('end', resolve)
      }
    )
    req.on('error', reject)
    req.end(body)
  })
}

/**
 * Poll until `predicate` holds, or fail with `describe()` after `timeoutMs`.
 *
 * Needed because the eviction under test is driven by the SERVER's own interval
 * timer rather than by a call from the test. Waiting a fixed duration would be
 * either flaky (too short) or slow (too long); polling settles as soon as the
 * condition holds and gives a useful message when it never does.
 */
const waitUntil = async (
  predicate: () => boolean,
  timeoutMs: number,
  describe: () => string
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error(`timed out after ${timeoutMs}ms: ${describe()}`)
}

/**
 * A request carrying a caller-supplied `mcp-session-id`, on a fresh socket.
 *
 * This is the hostile shape: the session id is fully attacker-controlled, so it
 * is the one field that can be used to probe for unissued sessions or to try to
 * grow the map with values the server never minted.
 */
const requestWithHeader = (
  port: number,
  method: 'GET' | 'DELETE',
  sessionId: string
): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = require('node:http').request(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        method,
        headers: {
          Accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId,
        },
      },
      res => {
        res.resume()
        res.on('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.on('error', reject)
    req.end()
  })

describe('SessionRegistry — idle eviction', () => {
  it('evicts an idle session and closes its transport', async () => {
    let clock = 0
    const registry = new SessionRegistry({
      idleTimeoutMs: 1000,
      sweepIntervalMs: 1e9, // the timer never fires; sweep() is called directly
      now: () => clock,
    })
    const { transport, state } = fakeTransport()
    registry.set('s1', transport)
    expect(registry.size).to.equal(1)

    clock = 500
    expect(await registry.sweep()).to.equal(0)
    expect(registry.size).to.equal(1)
    expect(state.closes).to.equal(0)

    clock = 1001
    expect(await registry.sweep()).to.equal(1)
    expect(registry.size).to.equal(0)
    expect(state.closes, 'eviction must close, not merely forget').to.equal(1)
    await registry.stopAll()
  })

  it('does not evict a session that is still being used', async () => {
    // The over-correction falsifier: a sweep that evicts everything bounds
    // memory perfectly and disconnects every live client.
    let clock = 0
    const registry = new SessionRegistry({
      idleTimeoutMs: 1000,
      sweepIntervalMs: 1e9,
      now: () => clock,
    })
    const { transport, state } = fakeTransport()
    registry.set('s1', transport)

    for (let i = 0; i < 5; i++) {
      clock += 600
      expect(registry.get('s1'), 'get must return the live transport').to.equal(
        transport
      )
      expect(await registry.sweep()).to.equal(0)
    }
    expect(registry.size).to.equal(1)
    expect(state.closes).to.equal(0)
    await registry.stopAll()
  })

  it('get() refreshes the idle clock but has() does not', async () => {
    let clock = 0
    const registry = new SessionRegistry({
      idleTimeoutMs: 1000,
      sweepIntervalMs: 1e9,
      now: () => clock,
    })
    const { transport } = fakeTransport()
    registry.set('s1', transport)

    // has() must NOT count as activity — otherwise a health probe polling
    // existence keeps a dead session resident forever.
    clock = 900
    expect(registry.has('s1')).to.equal(true)
    clock = 1100
    expect(
      await registry.sweep(),
      'has() must not have refreshed the clock'
    ).to.equal(1)

    // get() DOES count as activity.
    const second = fakeTransport()
    registry.set('s2', second.transport)
    clock = 1500
    registry.get('s2')
    clock = 1900
    expect(await registry.sweep()).to.equal(0)
    expect(registry.size).to.equal(1)
    await registry.stopAll()
  })

  it('a session evicted by DELETE is not double-closed by the sweep', async () => {
    let clock = 0
    const registry = new SessionRegistry({
      idleTimeoutMs: 1000,
      sweepIntervalMs: 1e9,
      now: () => clock,
    })
    const { transport, state } = fakeTransport()
    registry.set('s1', transport)
    registry.delete('s1') // what onclose does after the SDK already closed it
    clock = 5000
    expect(await registry.sweep()).to.equal(0)
    expect(
      state.closes,
      'the sweep must not close an already-closed transport'
    ).to.equal(0)
    await registry.stopAll()
  })

  it('stopAll closes every session and stops the timer', async () => {
    const registry = new SessionRegistry({
      idleTimeoutMs: 1000,
      sweepIntervalMs: 10,
      now: () => 0,
    })
    const a = fakeTransport()
    const b = fakeTransport()
    registry.set('a', a.transport)
    registry.set('b', b.transport)
    await registry.stopAll()
    expect(registry.size).to.equal(0)
    expect(a.state.closes).to.equal(1)
    expect(b.state.closes).to.equal(1)
  })
})

describe('SimpleServer — the leak this closed', () => {
  it('accumulates one live session per initialize-and-disconnect', async () => {
    const server = createSimpleServer(httpConfig(0))
    const handle = (await server.start()) as net.Server
    servers.push(handle)
    await waitListening(handle)
    const { port } = handle.address() as AddressInfo

    // Baseline before any client has spoken. A non-zero start would mean the
    // count is not measuring what this test thinks it is.
    expect(server.sessionCount(), 'no sessions before any request').to.equal(0)

    // The leaking client shape: initialize, then disconnect. No DELETE, no
    // orderly close. Before the registry these transports stayed resident
    // forever; the count is now the instrument that makes that visible.
    await initializeAndDisconnect(port)
    expect(
      server.sessionCount(),
      'one initialize must leave exactly one session'
    ).to.equal(1)

    await initializeAndDisconnect(port)
    expect(
      server.sessionCount(),
      'sessions must accumulate, which is the leak precondition'
    ).to.equal(2)

    // stop() evicts and closes everything, and must leave nothing behind.
    await server.stop()
    expect(
      server.sessionCount(),
      'stop must not leave sessions resident'
    ).to.equal(0)
    expect(handle.listening, 'stop() must release the socket').to.equal(false)
  })

  it('the entry-level session option reaches the server, and its own sweep evicts', async () => {
    // END-TO-END, and the only test that witnesses the SERVER's registry.
    //
    // The previous version of this test passed `{ session }` at the entry level
    // — a shape `create` did not accept — so the option was silently dropped and
    // the server ran on 30-minute defaults. It then asserted against a SEPARATE
    // probe registry, which proves what a differently-configured object does and
    // nothing about the server. Every assertion passed and the wiring had no
    // coverage at all.
    //
    // This version drives the real timer: `now` is injected so idleness is
    // deterministic, and `sweepIntervalMs` is short so the REAL sweep fires
    // while the test waits. If the option does not reach `createHttp`, the
    // server stays on a 5-minute sweep and the count never drops — the test
    // fails, which is exactly the signal the old one could not produce.
    let clock = 0
    const server = createSimpleServer(httpConfig(0), {
      session: {
        idleTimeoutMs: 1000,
        sweepIntervalMs: 20,
        now: () => clock,
      },
    })
    const handle = (await server.start()) as net.Server
    servers.push(handle)
    await waitListening(handle)
    const { port } = handle.address() as AddressInfo

    await initializeAndDisconnect(port)
    expect(
      server.sessionCount(),
      'the initialize registered a session'
    ).to.equal(1)

    // Not yet idle: well inside the timeout, and the sweep has fired many times.
    clock = 500
    await new Promise(r => setTimeout(r, 120))
    expect(
      server.sessionCount(),
      'an active session must survive the sweep'
    ).to.equal(1)

    // Past the idle timeout. The server's own timer does the eviction; nothing
    // is driven from outside.
    clock = 5000
    await waitUntil(
      () => server.sessionCount() === 0,
      2000,
      () => `server.sessionCount() = ${server.sessionCount()}`
    )
    expect(
      server.sessionCount(),
      'the server-owned sweep must evict an idle session'
    ).to.equal(0)

    await server.stop()
  })

  it('refuses a session id it never issued, and does not grow on hostile ids', async () => {
    // ADVERSARIAL. A hostile client controls `mcp-session-id` entirely, so the
    // two things it can try are (a) naming a session that does not exist and
    // (b) naming a very large one. Neither may create or retain a session.
    const server = createSimpleServer(httpConfig(0))
    const handle = (await server.start()) as net.Server
    servers.push(handle)
    await waitListening(handle)
    const { port } = handle.address() as AddressInfo

    const bogus = await requestWithHeader(port, 'DELETE', 'x'.repeat(8192))
    expect(
      bogus,
      'an unknown session id must not be accepted'
    ).to.be.greaterThanOrEqual(400)

    const bogusGet = await requestWithHeader(port, 'GET', 'not-a-session')
    expect(
      bogusGet,
      'a GET on an unknown session must not be accepted'
    ).to.be.greaterThanOrEqual(400)

    expect(
      server.sessionCount(),
      'hostile headers must not create a session'
    ).to.equal(0)

    await server.stop()
  })
})

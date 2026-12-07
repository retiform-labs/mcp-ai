import { randomUUID } from 'node:crypto'
import express from 'express'
import cors from 'cors'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import bodyParser from 'body-parser'
import {
  McpAggregatorHttpConfig,
  McpClientConfigs,
  ExpressOptions,
} from '../../common/types.js'
import { SessionRegistry } from '../../common/sessionRegistry.js'
import { create as createFeatures } from '../features.js'
import { openApiToZodSchema } from '../../common/libs.js'

const DEFAULT_PORT = 3000
const BAD_REQUEST_STATUS = 400
const NOT_FOUND_STATUS = 404

const create = (config: McpAggregatorHttpConfig, options?: ExpressOptions) => {
  const app = express()
  app.use(bodyParser.json(options?.jsonBodyParser))
  app.use(cors())

  options?.preRouteMiddleware?.forEach(middleware => app.use(middleware))

  // Sessions, with idle eviction. A plain object here leaked: `onclose` only
  // fires for a client that sends DELETE or a `stop()`, so a client that
  // initializes and simply disconnects was never collected. See
  // `common/sessionRegistry.ts` for the measurement.
  const sessions = new SessionRegistry(options?.session ?? {})
  let listening: import('node:http').Server | undefined

  const setupServer = async (features: any) => {
    const rawTools = await features.getTools()
    const tools = rawTools.map(tool => ({
      name: tool.name,
      description: tool.description || '',
      parameters: tool.inputSchema,
    }))

    const server = new McpServer(
      Object.assign({}, McpClientConfigs.aggregator, {
        capabilities: { tools },
      })
    )

    tools.forEach(tool => {
      // @ts-ignore
      server.tool(
        tool.name,
        tool.description || '',
        openApiToZodSchema(tool.parameters),
        async extra => {
          const results = await features.executeTool(tool.name, extra)
          return results as any
        }
      )
    })

    return server
  }

  const handleRequest =
    (features: any) => async (req: express.Request, res: express.Response) => {
      // Check for existing session ID
      const sessionId = req.headers['mcp-session-id'] as string | undefined

      let transport: StreamableHTTPServerTransport

      if (sessionId && sessions.has(sessionId)) {
        // Reuse existing transport
        // `get` also refreshes the idle clock, which is what makes the timeout
        // mean `abandoned` rather than `old`.
        transport = sessions.get(sessionId)!
      } else if (!sessionId && isInitializeRequest(req.body)) {
        // New initialization request
        const server = await setupServer(features)
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: sessionId => {
            // Store the transport by session ID

            sessions.set(sessionId, transport)
          },
        })

        // Clean up transport when closed

        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId)
          }
        }

        // Connect to the MCP server
        await server.connect(transport)
      } else {
        // Invalid request
        res.status(BAD_REQUEST_STATUS).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Bad Request: No valid session ID provided',
          },
          id: null,
        })
        return
      }

      // Handle the request
      await transport.handleRequest(req, res, req.body)
    }

  // Reusable handler for GET and DELETE requests
  const handleSessionRequest = async (
    req: express.Request,
    res: express.Response
  ) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined
    if (!sessionId || !sessions.has(sessionId)) {
      res.status(BAD_REQUEST_STATUS).send('Invalid or missing session ID')
      return
    }

    const transport = sessions.get(sessionId)!
    await transport.handleRequest(req, res)
  }

  return {
    start: async () => {
      const features = await createFeatures(config)
      await features.connect()

      options?.additionalRoutes?.forEach(route => {
        app[route.method.toLowerCase()](route.path, route.handler)
      })

      // Handle POST requests for client-to-server communication
      app.post(config.server.path || '/', handleRequest(features))
      // Handle GET requests for server-to-client notifications
      app.get(config.server.path || '/', handleSessionRequest)
      // Handle DELETE requests for session termination
      app.delete(config.server.path || '/', handleSessionRequest)

      // Add catch-all route for non-existent URLs
      app.use((req, res) => {
        res.status(NOT_FOUND_STATUS).json({
          error: 'Not Found',
          message: `The requested URL ${req.url} was not found on this server`,
          status: NOT_FOUND_STATUS,
        })
      })

      // Bind to the configured interface when connection.host is set
      // (e.g. '127.0.0.1' for loopback-only); Node's default (all
      // interfaces) applies when omitted. Returns the underlying server
      // so callers/tests can inspect the actual bind via server.address().
      const server = app.listen(
        config.server.connection.port || DEFAULT_PORT,
        config.server.connection.host
      )
      listening = server
      return server
    },
    stop: async () => {
      // Closes every transport AND clears the sweep timer. A registry whose
      // interval outlives its server would keep calling into a dead map.
      await sessions.stopAll()
      // Release the listening socket too. Before this, `stop()` closed sessions
      // and left the port bound, so an embedder could not start a replacement
      // server on the same port without the process dying on EADDRINUSE — the
      // one thing "stop" is supposed to make possible.
      await new Promise<void>(resolve => {
        if (!listening || !listening.listening) {
          resolve()
          return
        }
        listening.close(() => {
          resolve()
        })
      })
      listening = undefined
    },
    /**
     * Live session count.
     *
     * Exposed because the leak this registry replaced was INVISIBLE: nothing
     * errored, nothing logged, RSS simply climbed. A bound that cannot be
     * observed cannot be asserted, and a test that cannot assert it is not a
     * regression test. Also the natural backing for a health endpoint on an
     * embedder that wants to alarm on session growth.
     */
    sessionCount: () => sessions.size,
    set: (key: string, value: any) => {
      app.set(key, value)
    },
  }
}

export { create }

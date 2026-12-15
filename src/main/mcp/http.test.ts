import { request } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { MAX_ACTIVE_REQUESTS, bearerMatches, fromBrowser, isLoopbackHost, startMcpHttpServer, type McpHttpServer } from './http'
import { newToken } from './token'
import { PRIVATE_VALUES, fakeDesktop, type FakeDesktop } from './test-helpers'
import { TOOL_NAMES } from './tools'

/**
 * The MCP HTTP server (#193) on a real loopback socket (ephemeral port) with the real gateway
 * over fake desktop services: the guards (token, Host, Origin, method, size) on raw requests,
 * and the SDK client speaking Streamable HTTP end to end.
 */

describe('guards', () => {
  it('bearerMatches: exact token only, constant-time over digests', () => {
    const token = newToken()
    expect(bearerMatches(`Bearer ${token}`, token)).toBe(true)
    expect(bearerMatches(`bearer ${token}`, token)).toBe(true)
    expect(bearerMatches(`Bearer ${token}x`, token)).toBe(false)
    expect(bearerMatches(`Bearer ${token.slice(1)}`, token)).toBe(false)
    expect(bearerMatches(token, token)).toBe(false)
    expect(bearerMatches('Bearer ', token)).toBe(false)
    expect(bearerMatches(undefined, token)).toBe(false)
    expect(bearerMatches(`Bearer ${token}`, null)).toBe(false)
    expect(bearerMatches('Bearer ', '')).toBe(false)
  })

  it('isLoopbackHost: this port on 127.0.0.1 or localhost only', () => {
    expect(isLoopbackHost('127.0.0.1:4000', 4000)).toBe(true)
    expect(isLoopbackHost('localhost:4000', 4000)).toBe(true)
    expect(isLoopbackHost('LOCALHOST:4000', 4000)).toBe(true)
    for (const bad of ['127.0.0.1:4001', '127.0.0.1', 'evil.example.com:4000', 'localhost.evil.com:4000', '0.0.0.0:4000', '[::1]:4000', '']) expect(isLoopbackHost(bad, 4000), bad).toBe(false)
    expect(isLoopbackHost(undefined, 4000)).toBe(false)
  })

  it('fromBrowser: any Origin or Sec-Fetch-Site header', () => {
    expect(fromBrowser({})).toBe(false)
    expect(fromBrowser({ origin: 'null' })).toBe(true)
    expect(fromBrowser({ origin: 'http://127.0.0.1:4000' })).toBe(true)
    expect(fromBrowser({ 'sec-fetch-site': 'cross-site' })).toBe(true)
    // Node's fetch (the SDK client, Claude Code) sends Sec-Fetch-Mode: cors; that alone is not a browser.
    expect(fromBrowser({ 'sec-fetch-mode': 'cors' })).toBe(false)
  })
})

let d: FakeDesktop
let server: McpHttpServer
let token: string | null
const logs: string[] = []

beforeEach(async () => {
  d = await fakeDesktop()
  token = newToken()
  logs.length = 0
  server = await startMcpHttpServer({ backend: d.backend, token: () => token, port: 0, version: 'test', maxBodyBytes: 64 * 1024, log: (m) => logs.push(m) })
})
afterEach(async () => {
  await server.close()
  await d.cleanup()
})

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }

/** A raw request with exactly these headers (node:http lets a test set Host). */
function raw(opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const body = opts.body ?? JSON.stringify(INIT)
    const req = request(
      {
        host: '127.0.0.1',
        port: server.port,
        method: opts.method ?? 'POST',
        path: opts.path ?? '/mcp',
        headers: { host: `127.0.0.1:${server.port}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}), ...opts.headers }
      },
      (res) => {
        let text = ''
        res.on('data', (c: Buffer) => (text += c.toString('utf8')))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }))
      }
    )
    req.on('error', reject)
    if (opts.method !== 'GET') req.end(body)
    else req.end()
  })
}

describe('the HTTP server refuses', () => {
  it('a request without a token, or with a wrong one, and never echoes it', async () => {
    const none = await raw({ headers: { authorization: '' } })
    expect(none.status).toBe(401)
    expect(none.headers['www-authenticate']).toBe('Bearer realm="huntgry"')
    const wrong = await raw({ headers: { authorization: 'Bearer not-the-token' } })
    expect(wrong.status).toBe(401)
    expect(wrong.body).not.toContain('not-the-token')
    expect(logs.join('\n')).not.toContain('not-the-token')
    expect(logs.join('\n')).not.toContain(token)
    expect(d.calls).toEqual([])
  })

  it('a non-loopback Host (DNS rebinding) and any browser Origin, even with the right token', async () => {
    expect((await raw({ headers: { host: `evil.example.com:${server.port}` } })).status).toBe(403)
    expect((await raw({ headers: { host: `127.0.0.1:${server.port + 1}` } })).status).toBe(403)
    expect((await raw({ headers: { origin: 'https://evil.example.com' } })).status).toBe(403)
    expect((await raw({ headers: { origin: `http://127.0.0.1:${server.port}` } })).status).toBe(403)
    expect((await raw({ headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(403)
  })

  it('other paths, GET, oversized and non-JSON bodies', async () => {
    expect((await raw({ path: '/' })).status).toBe(404)
    expect((await raw({ path: '/.well-known/oauth-protected-resource', method: 'GET' })).status).toBe(404)
    const get = await raw({ method: 'GET' })
    expect(get.status).toBe(405)
    expect(get.headers.allow).toBe('POST')
    expect((await raw({ body: JSON.stringify({ ...INIT, pad: 'x'.repeat(70 * 1024) }) })).status).toBe(413)
    expect((await raw({ body: '{not json' })).status).toBe(400)
  })

  it('everything once the token is gone (switch off clears it)', async () => {
    const before = token
    token = null
    expect((await raw({ headers: { authorization: `Bearer ${before}` } })).status).toBe(401)
  })

  it('accepts a correct initialize', async () => {
    const ok = await raw({})
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.body)).toMatchObject({ id: 1, result: { serverInfo: { name: 'huntgry' } } })
  })
})

describe('MCP over HTTP with the SDK client', () => {
  const connect = async (bearer: string) => {
    const client = new Client({ name: 'it', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } }))
    return client
  }

  it('lists the tools, calls a read and a write, and the write lands in the audit log as Claude (MCP)', async () => {
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/mcp`)
    const client = await connect(token!)
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort())
      const status = (await client.callTool({ name: 'huntgry_status', arguments: {} })) as CallToolResult
      expect(status.isError).toBeFalsy()
      expect((status.content[0] as { text: string }).text).toContain('workspace "Job hunt"')
      const paused = (await client.callTool({ name: 'huntgry_queue_pause', arguments: {} })) as CallToolResult
      expect(paused.structuredContent).toMatchObject({ paused: true })
      const lines = await d.auditLines()
      expect(lines.map((l) => [l.deviceId, l.name, l.started ? 'started' : l.ok])).toEqual([
        ['claude-mcp', 'queue.setPaused', 'started'],
        ['claude-mcp', 'queue.setPaused', true]
      ])
      // The token never reaches the audit log.
      expect(JSON.stringify(lines)).not.toContain(token!)
    } finally {
      await client.close()
    }
  })

  it('#195: starts Apply and reads its status over HTTP; values stay in the app and the start is audited', async () => {
    const client = await connect(token!)
    try {
      const start = (await client.callTool({ name: 'huntgry_apply_start', arguments: { jobId: 'url:1' } })) as CallToolResult
      expect(start.isError, JSON.stringify(start.content)).toBeFalsy()
      const status = (await client.callTool({ name: 'huntgry_apply_status', arguments: {} })) as CallToolResult
      const all = JSON.stringify(status)
      expect(all).toContain('Are you authorized to work in the US?')
      for (const secret of PRIVATE_VALUES) expect(all, secret).not.toContain(secret)
      const lines = await d.auditLines()
      expect(lines.map((l) => [l.deviceId, l.name, l.started ? 'started' : l.ok])).toEqual([
        ['claude-mcp', 'apply.start', 'started'],
        ['claude-mcp', 'apply.start', true]
      ])
      expect(d.apply.calls.map((c) => c.name)).toEqual(['apply.start'])
    } finally {
      await client.close()
    }
  })

  it('regenerating the token locks the old one out at once', async () => {
    const old = token!
    const client = await connect(old)
    token = newToken()
    await expect(client.listTools()).rejects.toThrow()
    await client.close()
    const fresh = await connect(token)
    expect((await fresh.listTools()).tools.length).toBe(TOOL_NAMES.length)
    await fresh.close()
  })
})

describe('listening', () => {
  it('binds 127.0.0.1 only and reports a port in use in words', async () => {
    const other = await startMcpHttpServer({ backend: d.backend, token: () => token, port: server.port, version: 'test', log: vi.fn() }).catch((e: Error) => e)
    expect(other).toBeInstanceOf(Error)
    expect((other as Error).message).toContain(`Port ${server.port} on 127.0.0.1 is in use`)
  })

  it('closes: nothing listens afterwards', async () => {
    const port = server.port
    await server.close()
    const err = await raw({}).catch((e: NodeJS.ErrnoException) => e)
    expect((err as NodeJS.ErrnoException).code).toBe('ECONNREFUSED')
    // A second close (afterEach) is harmless.
    server = { port, url: '', close: async () => undefined }
  })
})

describe('admission, budget and shutdown', () => {
  /** A request whose body is sent in two parts; `between` runs after the first part arrived. */
  function slowPost(target: McpHttpServer, bearer: string, between: () => Promise<void> | void): Promise<number> {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(INIT)
      const req = request(
        { host: '127.0.0.1', port: target.port, method: 'POST', path: '/mcp', headers: { host: `127.0.0.1:${target.port}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${bearer}`, 'content-length': String(Buffer.byteLength(body)) } },
        (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        }
      )
      req.on('error', reject)
      req.write(body.slice(0, 10))
      setTimeout(() => {
        void Promise.resolve(between()).then(() => req.end(body.slice(10)))
      }, 50)
    })
  }

  it('checks the token again once the body arrived: a rotation during receipt refuses the call', async () => {
    const old = token!
    expect(await slowPost(server, old, () => undefined)).toBe(200)
    expect(await slowPost(server, old, () => void (token = newToken()))).toBe(401)
  })

  it('closes the connection of a refusal, and logs a flood of refusals once', async () => {
    const refused = await raw({ headers: { authorization: 'Bearer wrong' } })
    expect(refused.headers.connection).toBe('close')
    for (let i = 0; i < 5; i++) await raw({ headers: { authorization: 'Bearer wrong' } })
    expect(logs.filter((l) => l.startsWith('refused a request without the right token'))).toHaveLength(1)
  })

  it('handles at most MAX_ACTIVE_REQUESTS at once and answers 503 to the rest', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const slow = await startMcpHttpServer({
      backend: { ...d.backend, command: async (name, args) => (await gate, d.backend.command(name, args)) },
      token: () => token,
      port: 0,
      version: 'test',
      log: () => undefined
    })
    const call = (i: number) =>
      new Promise<number>((resolve, reject) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'huntgry_queue', arguments: {} } })
        const req = request({ host: '127.0.0.1', port: slow.port, method: 'POST', path: '/mcp', agent: false, headers: { host: `127.0.0.1:${slow.port}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-06-18' } }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        })
        req.on('error', reject)
        req.end(body)
      })
    const held = Array.from({ length: MAX_ACTIVE_REQUESTS }, (_, i) => call(i))
    await new Promise((r) => setTimeout(r, 100))
    expect(await call(99)).toBe(503)
    release()
    expect(await Promise.all(held)).toEqual(Array(MAX_ACTIVE_REQUESTS).fill(200))
    await slow.close()
  })

  it('close() waits for an admitted write to settle through its audit outcome, then nothing listens', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let entered!: () => void
    const inGateway = new Promise<void>((r) => (entered = r))
    const setPaused = d.services.queue.setPaused
    // The write is paused at the service boundary: after its write-ahead audit entry, before the service ran.
    d.services.queue.setPaused = async (w, paused) => {
      entered()
      await gate
      return setPaused(w, paused)
    }
    const client = new Client({ name: 'it', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    const pending = client.callTool({ name: 'huntgry_queue_pause', arguments: {} }).catch(() => null)
    await inGateway
    let closed = false
    const closing = server.close().then(() => (closed = true))
    await new Promise((r) => setTimeout(r, 100))
    expect(closed).toBe(false)
    expect((await d.auditLines()).map((l) => (l.started ? 'started' : l.ok))).toEqual(['started'])
    release()
    await closing
    expect(closed).toBe(true)
    expect((await d.auditLines()).map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', true])
    expect(d.queue.paused).toBe(true)
    await pending
    await client.close().catch(() => undefined)
    expect(((await raw({}).catch((e: NodeJS.ErrnoException) => e)) as NodeJS.ErrnoException).code).toBe('ECONNREFUSED')
  })

  it('close() gives up on a call that never settles after drainMs', async () => {
    const stuck = await startMcpHttpServer({ backend: { ...d.backend, command: () => new Promise(() => undefined) }, token: () => token, port: 0, version: 'test', log: () => undefined, drainMs: 100 })
    const client = new Client({ name: 'it', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(stuck.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    void client.callTool({ name: 'huntgry_queue', arguments: {} }).catch(() => null)
    await new Promise((r) => setTimeout(r, 50))
    const t0 = Date.now()
    await stuck.close()
    expect(Date.now() - t0).toBeLessThan(2000)
    await client.close().catch(() => undefined)
  })
})

describe('backend budget (review round 2)', () => {
  it('a caller that hung up keeps its slot until its backend work settles', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const slow = await startMcpHttpServer({
      backend: { ...d.backend, command: async (name, args) => (await gate, d.backend.command(name, args)) },
      token: () => token,
      port: 0,
      version: 'test',
      log: () => undefined
    })
    const post = (i: number, abort = false) =>
      new Promise<number>((resolve) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'huntgry_queue', arguments: {} } })
        const req = request({ host: '127.0.0.1', port: slow.port, method: 'POST', path: '/mcp', agent: false, headers: { host: `127.0.0.1:${slow.port}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}`, 'mcp-protocol-version': '2025-06-18' } }, (res) => {
          res.resume()
          res.on('end', () => resolve(res.statusCode ?? 0))
        })
        req.on('error', () => resolve(-1))
        req.end(body)
        // Hang up once the call has reached the backend.
        if (abort) setTimeout(() => req.destroy(), 80)
      })
    const hungUp = Array.from({ length: MAX_ACTIVE_REQUESTS }, (_, i) => post(i, true))
    expect(await Promise.all(hungUp)).toEqual(Array(MAX_ACTIVE_REQUESTS).fill(-1))
    // Every response is gone, but the backend work is still running: no new call is admitted.
    expect(await post(99)).toBe(503)
    release()
    await new Promise((r) => setTimeout(r, 50))
    expect(await post(100)).toBe(200)
    await slow.close()
  })
})

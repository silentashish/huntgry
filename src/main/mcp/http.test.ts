import { request } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { bearerMatches, fromBrowser, isLoopbackHost, startMcpHttpServer, type McpHttpServer } from './http'
import { newToken } from './token'
import { fakeDesktop, type FakeDesktop } from './test-helpers'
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

import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, test, type Preparer } from '../fixtures/app'
import { fakeAgents, installFakeAgents } from '../fixtures/fake-agent'
import { SettingsPage } from '../pages/settings'
import { Shell } from '../pages/shell'

/**
 * Settings → Claude (MCP) (#193) in the built app, with the scripted `claude` standing in for
 * Claude Code (it records `claude mcp add|remove` and touches no real config). Off by default
 * (nothing listens); the switch starts the server; "Add to Claude Code" runs `claude mcp add`
 * with the URL and the token; the token works, a wrong one, a browser Origin and the old token
 * after "Regenerate" do not; a write lands in the audit log as Claude (MCP); off closes it and
 * revokes the token Claude Code holds.
 */


/** A free loopback port for this test's server (the app's default port may be busy on a dev machine). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number }
      s.close(() => resolve(port))
    })
  })
}

let port = 0

const withMcpPort: Preparer = {
  prepare: async ({ sandbox }) => {
    port = await freePort()
    const file = join(sandbox.userData, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as Record<string, unknown>
    await writeFile(file, JSON.stringify({ ...settings, mcp: { port } }, null, 2))
    return installFakeAgents(sandbox)
  }
}

const url = () => `http://127.0.0.1:${port}/mcp`
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } })

/** A POST initialize with these headers: the HTTP status, or `refused` when nothing listens. */
async function post(headers: Record<string, string>): Promise<number | 'refused'> {
  try {
    const res = await fetch(url(), { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: INIT })
    return res.status
  } catch {
    return 'refused'
  }
}

test.describe('Claude (MCP)', () => {
  test.use({ workspace: 'demo', prepare: withMcpPort })

  test('off by default; on, Add to Claude Code registers it; token, Origin and regenerate guard it; off closes it', async ({ app }) => {
    const fakes = fakeAgents(app)
    await new Shell(app.window).goTo('settings')
    const settings = new SettingsPage(app.window)
    await settings.sectionLink('Claude (MCP)').click()
    await expect(settings.cardHeading('Claude (MCP)')).toBeInViewport()

    // Off: the switch is off and nothing listens.
    await expect(settings.mcpSwitch).not.toBeChecked()
    await expect(settings.mcpButton('Add to Claude Code')).toBeDisabled()
    expect(await post({})).toBe('refused')

    await settings.mcpSwitch.click({ force: true })
    await expect(settings.mcpSwitch).toBeChecked()
    await expect(settings.mcpCard.getByText('Listening', { exact: true })).toBeVisible()
    await expect(settings.mcpCard.getByText(url(), { exact: true })).toBeVisible()
    await expect(settings.mcpCard.getByText(/Bearer ••••••••/)).toBeVisible()

    await settings.mcpButton('Add to Claude Code').click()
    await expect(settings.mcpCard.getByText(/Added "huntgry" to Claude Code/)).toBeVisible()
    // The capability check (`add-json --help`) comes first; the rest are the registration itself.
    const allMcp = (await fakes.invocations()).filter((i) => i.mode === 'mcp')
    expect(allMcp[0].args).toEqual(['mcp', 'add-json', '--help'])
    const mcpCalls = allMcp.filter((c) => !c.args!.includes('--help'))
    // Looked up first (no foreign "huntgry" is touched), tried as huntgry-pending, then registered as huntgry,
    // each through `add-json … -` with the JSON on stdin: the token is never a process argument.
    expect(mcpCalls.map((c) => `${c.args![1]} ${c.args![1] === 'add-json' ? c.args![4] : c.args![c.args!.length - 1]}`)).toEqual(['get huntgry', 'get huntgry-pending', 'add-json huntgry-pending', 'add-json huntgry', 'remove huntgry-pending'])
    expect(await fakes.mcpRegistry()).toEqual({ huntgry: url() })
    const add = mcpCalls.filter((c) => c.args![1] === 'add-json').at(-1)!
    expect(add.args).toEqual(['mcp', 'add-json', '--scope', 'user', 'huntgry', '-'])
    const registered = JSON.parse(add.input!) as { type: string; url: string; headers: { Authorization: string } }
    expect(registered).toMatchObject({ type: 'http', url: url() })
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(registered.headers.Authorization)?.[1]
    expect(token).toBeTruthy()
    expect(mcpCalls.flatMap((c) => c.args!).join(' ')).not.toContain(token!)
    // The page never got the token.
    expect(await app.window.content()).not.toContain(token!)

    // The guards, from outside the app.
    expect(await post({ authorization: `Bearer ${token}` })).toBe(200)
    expect(await post({})).toBe(401)
    expect(await post({ authorization: 'Bearer wrong' })).toBe(401)
    expect(await post({ authorization: `Bearer ${token}`, origin: 'https://evil.example.com' })).toBe(403)

    // Claude's side: the SDK client lists the tools and pauses the queue, which the audit log records as Claude (MCP).
    const client = new Client({ name: 'e2e', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(url()), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('huntgry_tailor_job')
    const paused = await client.callTool({ name: 'huntgry_queue_pause', arguments: {} })
    expect(paused.isError).toBeFalsy()
    await client.close()
    const audit = (await readFile(join(app.workspace!, '.huntgry', 'remote-audit.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(audit.filter((l) => !l.started).map((l) => [l.deviceId, l.name, l.ok])).toEqual([['claude-mcp', 'queue.setPaused', true]])
    expect(JSON.stringify(audit)).not.toContain(token!)

    // Regenerate: asks first, then the old token is refused.
    await settings.mcpButton('Regenerate token').click()
    await settings.mcpButton('Regenerate').click()
    await expect(settings.mcpCard.getByText('New token saved. Add Huntgry to Claude Code again.')).toBeVisible()
    expect(await post({ authorization: `Bearer ${token}` })).toBe(401)

    // Re-added with the new token, it works again.
    const latestToken = async () => (JSON.parse((await fakes.invocations()).filter((i) => i.mode === 'mcp' && i.args![1] === 'add-json').at(-1)!.input!) as { headers: { Authorization: string } }).headers.Authorization.slice('Bearer '.length)
    await settings.mcpButton('Add to Claude Code').click()
    await expect(settings.mcpCard.getByText(/Added "huntgry" to Claude Code/)).toBeVisible()
    const second = await latestToken()
    expect(second).not.toBe(token)
    expect(await post({ authorization: `Bearer ${second}` })).toBe(200)
    expect(await fakes.mcpRegistry()).toEqual({ huntgry: url() })

    // Off: nothing listens, and the token Claude Code holds is revoked.
    await settings.mcpSwitch.click({ force: true })
    await expect(settings.mcpSwitch).not.toBeChecked()
    await expect(settings.mcpCard.getByText('Off', { exact: true })).toBeVisible()
    await expect(settings.mcpCard.getByText(/the token was revoked/)).toBeVisible()
    expect(await post({})).toBe('refused')
    await settings.mcpSwitch.click({ force: true })
    await expect(settings.mcpCard.getByText('Listening', { exact: true })).toBeVisible()
    expect(await post({ authorization: `Bearer ${second}` })).toBe(401)
    await settings.mcpSwitch.click({ force: true })
    await expect(settings.mcpSwitch).not.toBeChecked()
    expect(await post({})).toBe('refused')
  })
})

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_MCP_PORT, mcpSettingsOf, readMcpSettings, setMcpEnabled } from './settings'

/** The MCP switch (#193): off by default, a fixed port, other settings kept. */

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'huntgry-mcp-settings-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('MCP settings', () => {
  it('is off on the default port unless saved otherwise', async () => {
    expect(mcpSettingsOf({})).toEqual({ enabled: false, port: DEFAULT_MCP_PORT })
    expect(mcpSettingsOf({ mcp: { enabled: 'yes' as never, port: 80 } })).toEqual({ enabled: false, port: DEFAULT_MCP_PORT })
    expect(mcpSettingsOf({ mcp: { enabled: true, port: 41000 } })).toEqual({ enabled: true, port: 41000 })
  })

  it('setMcpEnabled keeps every other setting', async () => {
    const file = join(dir, 'settings.json')
    await writeFile(file, JSON.stringify({ defaultAgent: 'codex', mcp: { port: 41000 } }))
    expect(await setMcpEnabled(file, true)).toEqual({ enabled: true, port: 41000 })
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ defaultAgent: 'codex', mcp: { enabled: true, port: 41000 } })
    expect(await readMcpSettings(file)).toEqual({ enabled: true, port: 41000 })
  })
})

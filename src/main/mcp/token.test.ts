import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { brokenCipher, fakeCipher } from '../remote/test-helpers'
import { McpTokenStore } from './token'

/** The MCP bearer token (#193): encrypted at rest, 0600, rotated on demand. */

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'huntgry-mcp-token-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('McpTokenStore', () => {
  it('creates a 256-bit token once, stores it encrypted with mode 0600, and reads it back', async () => {
    const store = new McpTokenStore(join(dir, 'mcp'), fakeCipher())
    expect(await store.read()).toEqual({ status: 'none' })
    const token = await store.ensure()
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await store.ensure()).toBe(token)
    expect(await store.read()).toEqual({ status: 'ok', token })
    const raw = await readFile(store.file, 'utf8')
    expect(raw).not.toContain(token)
    expect((await stat(store.file)).mode & 0o777).toBe(0o600)
  })

  it('rotate replaces the token', async () => {
    const store = new McpTokenStore(dir, fakeCipher())
    const first = await store.ensure()
    const second = await store.rotate()
    expect(second).not.toBe(first)
    expect(await store.read()).toEqual({ status: 'ok', token: second })
  })

  it('an undecryptable or malformed file is unreadable, and ensure replaces it', async () => {
    await new McpTokenStore(dir, fakeCipher()).ensure()
    const broken = new McpTokenStore(dir, brokenCipher())
    expect((await broken.read()).status).toBe('unreadable')
    await writeFile(join(dir, 'token.json'), '{"version":1,"blob":"aGVsbG8="}')
    const store = new McpTokenStore(dir, fakeCipher())
    expect((await store.read()).status).toBe('unreadable')
    expect(await store.ensure()).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('refuses to save without encrypted storage', async () => {
    await expect(new McpTokenStore(dir, fakeCipher(false)).rotate()).rejects.toThrow('Encrypted storage is not available')
  })
})

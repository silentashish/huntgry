import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { RegistrationStore } from './registrations'

/** What Huntgry added to Claude Code, per account (#193): the evidence before any replacement. */

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'huntgry-mcp-reg-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('RegistrationStore', () => {
  it('records, recognises (same name and URL only) and forgets, per account', async () => {
    const file = join(dir, 'mcp', 'registrations.json')
    const personal = new RegistrationStore(file, '/Users/me/.claude-personal')
    const work = new RegistrationStore(file, 'default')
    await personal.record('huntgry', 'http://127.0.0.1:39193/mcp')
    expect(await personal.owns('huntgry', 'http://127.0.0.1:39193/mcp')).toBe(true)
    expect(await personal.owns('huntgry', 'http://127.0.0.1:8080/mcp')).toBe(false)
    expect(await work.owns('huntgry', 'http://127.0.0.1:39193/mcp')).toBe(false)
    await personal.forget('huntgry')
    expect(await personal.owns('huntgry', 'http://127.0.0.1:39193/mcp')).toBe(false)
  })
})

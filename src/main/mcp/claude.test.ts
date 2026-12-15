import { describe, expect, it } from 'vitest'
import { PENDING_NAME, addArgs, addCommand, addJsonArgs, addJsonInput, addToClaudeCode, getArgs, isOurs, maskedAddCommand, parseRegistration, removeArgs, scrub, type Exec } from './claude'

/**
 * "Add to Claude Code" (#193): the exact `claude mcp` arguments, no shell, no token in any
 * message, a foreign "huntgry" never touched, and a failed add never costing a working one.
 */

const TOKEN = 'tok_ABCdef123-_xyzXYZ0123456789abcdefghijklmnop'
const OURS = 'http://127.0.0.1:39193/mcp'

/** A scripted `claude mcp` with a registry, like the real CLI (user scope only here). */
function fakeClaude(initial: Record<string, { scope: string; url: string }> = {}, failAdd: (name: string) => string | null = () => null) {
  const registry = new Map(Object.entries(initial))
  const calls: string[][] = []
  const fail = (stderr: string) => Promise.reject(Object.assign(new Error('Command failed'), { stderr }))
  const inputs: string[] = []
  const exec: Exec = async (_file, args, input) => {
    calls.push([...args])
    if (input !== undefined && input !== '') inputs.push(input)
    const name = args[1] === 'add-json' ? args[4] : args[args.length - 1]
    if (args[1] === 'get') {
      const r = registry.get(name)
      if (!r) return fail(`No MCP server found with name: ${name}`)
      return { stdout: `${name}:\n  Scope: ${r.scope}\n  Status: ✔ Connected\n  Type: http\n  URL: ${r.url}\n  Headers:\n    Authorization: [REDACTED]\n`, stderr: '' }
    }
    if (args[1] === 'remove') {
      if (!registry.delete(name)) return fail(`No MCP server found with name: ${name}`)
      return { stdout: 'Removed', stderr: '' }
    }
    expect(args[1]).toBe('add-json')
    expect(args[5]).toBe('-')
    const added = name
    const why = failAdd(added)
    if (why) return fail(why)
    if (registry.has(added)) return fail(`MCP server ${added} already exists in user config`)
    registry.set(added, { scope: 'User config (available in all your projects)', url: (JSON.parse(input!) as { url: string }).url })
    return { stdout: 'Added', stderr: '' }
  }
  return { exec, registry, calls, inputs }
}

const userScope = 'User config (available in all your projects)'

describe('claude mcp arguments', () => {
  it('builds the documented arguments', () => {
    expect(addArgs(39193, TOKEN)).toEqual(['mcp', 'add', '--transport', 'http', '--scope', 'user', 'huntgry', OURS, '--header', `Authorization: Bearer ${TOKEN}`])
    expect(removeArgs()).toEqual(['mcp', 'remove', '--scope', 'user', 'huntgry'])
    expect(getArgs()).toEqual(['mcp', 'get', 'huntgry'])
    expect(addJsonArgs()).toEqual(['mcp', 'add-json', '--scope', 'user', 'huntgry', '-'])
    expect(JSON.parse(addJsonInput(39193, TOKEN))).toEqual({ type: 'http', url: OURS, headers: { Authorization: `Bearer ${TOKEN}` } })
  })

  it('quotes the header for a shell and masks the token for the card', () => {
    expect(addCommand(39193, TOKEN)).toBe(`claude mcp add --transport http --scope user huntgry ${OURS} --header 'Authorization: Bearer ${TOKEN}'`)
    expect(maskedAddCommand(39193)).toBe(`claude mcp add --transport http --scope user huntgry ${OURS} --header 'Authorization: Bearer ••••••••'`)
    expect(scrub(`x ${TOKEN} y ${TOKEN}`, TOKEN)).toBe('x •••••••• y ••••••••')
  })

  it('recognises its own registration only (user scope, loopback /mcp)', () => {
    expect(parseRegistration(`huntgry:\n  Scope: ${userScope}\n  URL: ${OURS}\n`)).toEqual({ scope: userScope, url: OURS })
    expect(isOurs({ scope: userScope, url: 'http://127.0.0.1:41000/mcp' })).toBe(true)
    expect(isOurs({ scope: userScope, url: 'https://huntgry.example.com/mcp' })).toBe(false)
    expect(isOurs({ scope: 'Project config (shared via .mcp.json)', url: OURS })).toBe(false)
    expect(isOurs({ scope: userScope, url: 'http://127.0.0.1:39193/other' })).toBe(false)
  })
})

describe('addToClaudeCode', () => {
  it('a first registration: added under huntgry, no pending entry left', async () => {
    const c = fakeClaude()
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN)
    expect(outcome.ok).toBe(true)
    expect(outcome.message).toContain('Added "huntgry" to Claude Code')
    expect([...c.registry.keys()]).toEqual(['huntgry'])
    expect(c.calls.map((a) => `${a[1]} ${a[a[1] === 'add-json' ? 4 : a.length - 1]}`)).toEqual(['get huntgry', `get ${PENDING_NAME}`, `add-json ${PENDING_NAME}`, 'add-json huntgry', `remove ${PENDING_NAME}`])
    // The token travels on stdin only, never in an argument.
    expect(c.calls.flat().join(' ')).not.toContain(TOKEN)
    expect(c.inputs.every((i) => i.includes(`Bearer ${TOKEN}`))).toBe(true)
  })

  it('replaces its own earlier registration (a regenerated token)', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: OURS } })
    expect((await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN)).ok).toBe(true)
    expect([...c.registry.keys()]).toEqual(['huntgry'])
    expect(c.calls.some((a) => a[1] === 'remove' && a[4] === 'huntgry')).toBe(true)
  })

  it('never touches a different server named huntgry (name collision)', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: 'https://huntgry.example.com/mcp' } })
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN)
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toBe(`Claude Code already has a different MCP server named "huntgry" (${userScope}, https://huntgry.example.com/mcp). Nothing was changed: remove or rename it (claude mcp remove huntgry), then try again.`)
    expect(c.calls.filter((a) => a[1] !== 'get')).toEqual([])
    expect(c.registry.get('huntgry')!.url).toBe('https://huntgry.example.com/mcp')
  })

  it('never touches a foreign huntgry-pending either', async () => {
    const c = fakeClaude({ [PENDING_NAME]: { scope: userScope, url: 'https://elsewhere.example.com/mcp' } })
    expect((await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN)).ok).toBe(false)
    expect(c.calls.filter((a) => a[1] !== 'get')).toEqual([])
  })

  it('a failed add leaves a working earlier registration in place, and says so without the token', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: OURS } }, () => `Invalid header: Authorization: Bearer ${TOKEN}`)
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN)
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('Claude Code could not add Huntgry: Invalid header')
    expect(outcome.message).toContain('Nothing was changed.')
    expect(outcome.message).not.toContain(TOKEN)
    expect(c.registry.get('huntgry')).toEqual({ scope: userScope, url: OURS })
  })

  it('a failure after the old one was removed keeps the new one working as huntgry-pending', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: OURS } }, (name) => (name === 'huntgry' ? 'config locked' : null))
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN)
    expect(outcome).toEqual({ ok: false, message: `Claude Code could not add Huntgry as "huntgry": config locked. It is registered and working as "${PENDING_NAME}" instead.` })
    expect([...c.registry.keys()]).toEqual([PENDING_NAME])
  })

  it('says to copy the command when Claude Code is not found', async () => {
    const outcome = await addToClaudeCode(fakeClaude().exec, null, 39193, TOKEN)
    expect(outcome).toEqual({ ok: false, message: 'Claude Code was not found on this Mac. Copy the command and run it in a terminal on this Mac instead.' })
  })
})

import { describe, expect, it } from 'vitest'
import { PENDING_NAME, readsStdin, type Registrations, addArgs, addCommand, addJsonArgs, addJsonInput, addToClaudeCode, getArgs, isOurs, maskedAddCommand, parseRegistration, removeArgs, scrub, type Exec } from './claude'

/**
 * "Add to Claude Code" (#193): the exact `claude mcp` arguments, no shell, no token in any
 * message, a foreign "huntgry" never touched, and a failed add never costing a working one.
 */

const TOKEN = 'tok_ABCdef123-_xyzXYZ0123456789abcdefghijklmnop'
const OURS = 'http://127.0.0.1:39193/mcp'

/** A scripted `claude mcp` with a registry, like the real CLI (user scope only here). */
function fakeClaude(initial: Record<string, { scope: string; url: string }> = {}, failAdd: (name: string) => string | null = () => null, help = 'Add an MCP server with a JSON string, or - to read it from stdin') {
  const registry = new Map(Object.entries(initial))
  const calls: string[][] = []
  const fail = (stderr: string) => Promise.reject(Object.assign(new Error('Command failed'), { stderr }))
  const inputs: string[] = []
  const exec: Exec = async (_file, args, input) => {
    calls.push([...args])
    if (args[1] === 'add-json' && args.includes('--help')) return { stdout: `Usage: claude mcp add-json [options] <name> <json>\n\n${help}\n`, stderr: '' }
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

/** What Huntgry recorded as its own registrations (in memory; `RegistrationStore` keeps them on disk). */
function owned(initial: Record<string, string> = {}): Registrations & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial))
  return {
    map,
    owns: async (name, url) => map.get(name) === url,
    record: async (name, url) => void map.set(name, url),
    forget: async (name) => void map.delete(name)
  }
}

/** Calls other than the capability probe. */
const real = (calls: string[][]) => calls.filter((a) => !a.includes('--help'))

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
  it('a first registration: added under huntgry, no pending entry left, recorded as Huntgry’s', async () => {
    const c = fakeClaude()
    const reg = owned()
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, reg)
    expect(outcome.ok).toBe(true)
    expect(outcome.message).toContain('Added "huntgry" to Claude Code')
    expect([...c.registry.keys()]).toEqual(['huntgry'])
    expect(reg.map).toEqual(new Map([['huntgry', OURS]]))
    expect(c.calls[0]).toEqual(['mcp', 'add-json', '--help'])
    expect(real(c.calls).map((a) => `${a[1]} ${a[a[1] === 'add-json' ? 4 : a.length - 1]}`)).toEqual(['get huntgry', `get ${PENDING_NAME}`, `add-json ${PENDING_NAME}`, 'add-json huntgry', `remove ${PENDING_NAME}`])
    // The token travels on stdin only, never in an argument.
    expect(c.calls.flat().join(' ')).not.toContain(TOKEN)
    expect(c.inputs.every((i) => i.includes(`Bearer ${TOKEN}`))).toBe(true)
  })

  it('replaces its own earlier registration (a regenerated token)', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: OURS } })
    const reg = owned({ huntgry: OURS })
    expect((await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, reg)).ok).toBe(true)
    expect([...c.registry.keys()]).toEqual(['huntgry'])
    expect(c.calls.some((a) => a[1] === 'remove' && a[4] === 'huntgry')).toBe(true)
  })

  it('never touches a different server named huntgry (name collision)', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: 'https://huntgry.example.com/mcp' } })
    const reg = owned()
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, reg)
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toBe(`Claude Code already has an MCP server named "huntgry" (${userScope}, https://huntgry.example.com/mcp) that Huntgry did not add. Nothing was changed: if it is an old Huntgry entry, remove it (claude mcp remove huntgry -s user) and try again; otherwise rename it.`)
    expect(real(c.calls).filter((a) => a[1] !== 'get')).toEqual([])
    expect(c.registry.get('huntgry')!.url).toBe('https://huntgry.example.com/mcp')
  })

  it('never touches a foreign huntgry-pending either', async () => {
    const c = fakeClaude({ [PENDING_NAME]: { scope: userScope, url: 'https://elsewhere.example.com/mcp' } })
    const reg = owned()
    expect((await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, reg)).ok).toBe(false)
    expect(real(c.calls).filter((a) => a[1] !== 'get')).toEqual([])
  })

  it('never touches a loopback /mcp entry Huntgry has no record of (another local server, or another account’s)', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: 'http://localhost:8080/mcp' } })
    // A record for another URL does not vouch for this one.
    const reg = owned({ huntgry: OURS })
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, reg)
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('that Huntgry did not add. Nothing was changed')
    expect(real(c.calls).filter((a) => a[1] !== 'get')).toEqual([])
    expect(c.registry.get('huntgry')!.url).toBe('http://localhost:8080/mcp')
  })

  it('an older Claude Code that cannot read stdin: nothing is run, update or copy the command', async () => {
    const c = fakeClaude({}, () => null, 'Add an MCP server with a JSON string')
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, owned())
    expect(outcome).toEqual({ ok: false, message: 'This Claude Code cannot read an MCP registration from stdin, which Add to Claude Code needs to keep the token out of the process list. Update Claude Code (claude update), or copy the command and run it in a terminal on this Mac instead.' })
    expect(real(c.calls)).toEqual([])
    expect(readsStdin('… with a JSON string, or - to read it from stdin')).toBe(true)
  })

  it('a failed add leaves a working earlier registration in place, and says so without the token', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: OURS } }, () => `Invalid header: Authorization: Bearer ${TOKEN}`)
    const reg = owned({ huntgry: OURS })
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, reg)
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('Claude Code could not add Huntgry: Invalid header')
    expect(outcome.message).toContain('Nothing was changed.')
    expect(outcome.message).not.toContain(TOKEN)
    expect(c.registry.get('huntgry')).toEqual({ scope: userScope, url: OURS })
  })

  it('a failure after the old one was removed keeps the new one working as huntgry-pending', async () => {
    const c = fakeClaude({ huntgry: { scope: userScope, url: OURS } }, (name) => (name === 'huntgry' ? 'config locked' : null))
    const reg = owned({ huntgry: OURS })
    const outcome = await addToClaudeCode(c.exec, '/opt/bin/claude', 39193, TOKEN, reg)
    expect(outcome).toEqual({ ok: false, message: `Claude Code could not add Huntgry as "huntgry": config locked. It is registered and working as "${PENDING_NAME}" instead.` })
    expect([...c.registry.keys()]).toEqual([PENDING_NAME])
    // Recorded, so the next Add may replace it.
    expect(reg.map.get(PENDING_NAME)).toBe(OURS)
  })

  it('says to copy the command when Claude Code is not found', async () => {
    const outcome = await addToClaudeCode(fakeClaude().exec, null, 39193, TOKEN, owned())
    expect(outcome).toEqual({ ok: false, message: 'Claude Code was not found on this Mac. Copy the command and run it in a terminal on this Mac instead.' })
  })
})

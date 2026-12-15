import { describe, expect, it } from 'vitest'
import { addArgs, addCommand, addToClaudeCode, maskedAddCommand, removeArgs, scrub, type Exec } from './claude'

/** "Add to Claude Code" (#193): the exact `claude mcp` arguments, no shell, and no token in any message. */

const TOKEN = 'tok_ABCdef123-_xyzXYZ0123456789abcdefghijklmnop'

describe('claude mcp add', () => {
  it('builds the documented arguments', () => {
    expect(addArgs(39193, TOKEN)).toEqual(['mcp', 'add', '--transport', 'http', '--scope', 'user', 'huntgry', 'http://127.0.0.1:39193/mcp', '--header', `Authorization: Bearer ${TOKEN}`])
    expect(removeArgs()).toEqual(['mcp', 'remove', '--scope', 'user', 'huntgry'])
  })

  it('quotes the header for a shell and masks the token for the card', () => {
    expect(addCommand(39193, TOKEN)).toBe(`claude mcp add --transport http --scope user huntgry http://127.0.0.1:39193/mcp --header 'Authorization: Bearer ${TOKEN}'`)
    expect(maskedAddCommand(39193)).toBe(`claude mcp add --transport http --scope user huntgry http://127.0.0.1:39193/mcp --header 'Authorization: Bearer ••••••••'`)
    expect(scrub(`x ${TOKEN} y ${TOKEN}`, TOKEN)).toBe('x •••••••• y ••••••••')
  })

  it('removes an old registration, then adds; a missing one is fine', async () => {
    const calls: string[][] = []
    const exec: Exec = async (file, args) => {
      calls.push([file, ...args])
      if (args[1] === 'remove') throw Object.assign(new Error('Command failed'), { stderr: 'No MCP server found with name: huntgry' })
      return { stdout: 'Added', stderr: '' }
    }
    const outcome = await addToClaudeCode(exec, '/opt/bin/claude', 39193, TOKEN)
    expect(outcome.ok).toBe(true)
    expect(outcome.message).toContain('Added "huntgry" to Claude Code')
    expect(calls).toEqual([
      ['/opt/bin/claude', ...removeArgs()],
      ['/opt/bin/claude', ...addArgs(39193, TOKEN)]
    ])
  })

  it('reports a failure without the token, even when the CLI echoes it', async () => {
    const exec: Exec = async (_file, args) => {
      if (args[1] === 'remove') return { stdout: '', stderr: '' }
      throw Object.assign(new Error(`Command failed: claude ${args.join(' ')}`), { stderr: `Invalid header: Authorization: Bearer ${TOKEN}` })
    }
    const outcome = await addToClaudeCode(exec, '/opt/bin/claude', 39193, TOKEN)
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toContain('Claude Code could not add Huntgry: Invalid header')
    expect(outcome.message).not.toContain(TOKEN)
  })

  it('says to copy the command when Claude Code is not found', async () => {
    const outcome = await addToClaudeCode(async () => ({ stdout: '', stderr: '' }), null, 39193, TOKEN)
    expect(outcome).toEqual({ ok: false, message: 'Claude Code was not found on this Mac. Copy the command and run it in a terminal.' })
  })
})

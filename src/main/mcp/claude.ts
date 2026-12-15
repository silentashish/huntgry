import { mcpUrl } from './http'

/**
 * Registering Huntgry with Claude Code (#193): `claude mcp add --transport http --scope user
 * huntgry <url> --header "Authorization: Bearer <token>"`, run with `execFile` (no shell, so
 * nothing in the arguments is interpreted). A registration that already exists is removed
 * first, so "Add to Claude Code" also works after the token was regenerated. Nothing here puts
 * the token into a message: output and errors are scrubbed before anyone sees them.
 * Electron-free; the runner is injected (the app passes `execFile`, tests a fake).
 */

export const MCP_SERVER_NAME = 'huntgry'

export type Exec = (file: string, args: readonly string[]) => Promise<{ stdout: string; stderr: string }>

export interface AddOutcome {
  ok: boolean
  message: string
}

/** The arguments after `claude` for `mcp add` (token in the header value only). */
export function addArgs(port: number, token: string, name = MCP_SERVER_NAME): string[] {
  return ['mcp', 'add', '--transport', 'http', '--scope', 'user', name, mcpUrl(port), '--header', `Authorization: Bearer ${token}`]
}

export function removeArgs(name = MCP_SERVER_NAME): string[] {
  return ['mcp', 'remove', '--scope', 'user', name]
}

const shellQuote = (s: string): string => (/^[A-Za-z0-9_./:@=-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** The command to paste into a terminal (the fallback when Claude Code is not found here). */
export function addCommand(port: number, token: string): string {
  return ['claude', ...addArgs(port, token)].map(shellQuote).join(' ')
}

/** The same command with the token hidden, for the Settings card. */
export function maskedAddCommand(port: number): string {
  return addCommand(port, 'TOKEN').replace('Bearer TOKEN', 'Bearer ••••••••')
}

/** Removes every occurrence of `secret` from `text` (Claude Code may echo its arguments). */
export function scrub(text: string, secret: string): string {
  return secret ? text.split(secret).join('••••••••') : text
}

/** The useful part of a failed run, scrubbed, one paragraph at most. */
function failure(err: unknown, token: string): string {
  const e = err as { stderr?: unknown; stdout?: unknown; code?: unknown }
  const out = [e.stderr, e.stdout].find((x) => typeof x === 'string' && x.trim()) as string | undefined
  const text = out ? scrub(out.trim(), token).split('\n').slice(0, 4).join(' ').slice(0, 400) : typeof e.code === 'string' ? e.code : 'it exited with an error'
  return text
}

/**
 * Runs `claude mcp remove` (ignored when there is nothing to remove) then `claude mcp add`.
 * `claude` is the path `findClaude` resolved, or `null` when Claude Code was not found.
 */
export async function addToClaudeCode(exec: Exec, claude: string | null, port: number, token: string): Promise<AddOutcome> {
  if (!claude) return { ok: false, message: 'Claude Code was not found on this Mac. Copy the command and run it in a terminal.' }
  try {
    await exec(claude, removeArgs())
  } catch {
    // Not registered yet: nothing to replace.
  }
  try {
    await exec(claude, addArgs(port, token))
  } catch (err) {
    return { ok: false, message: `Claude Code could not add Huntgry: ${failure(err, token)}. Copy the command and run it in a terminal instead.` }
  }
  return { ok: true, message: `Added "${MCP_SERVER_NAME}" to Claude Code for your user. Start a new Claude Code session and run /mcp to see it.` }
}

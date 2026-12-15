import { mcpUrl } from './http'

/**
 * Registering Huntgry with Claude Code (#193): `claude mcp add --transport http --scope user
 * huntgry <url> --header "Authorization: Bearer <token>"`, run with `execFile` (no shell, so
 * nothing in the arguments is interpreted). Huntgry's own earlier registration is replaced (so
 * "Add to Claude Code" also works after the token was regenerated), a foreign one never is (see
 * `addToClaudeCode`). Nothing here puts the token into a message: output and errors are
 * scrubbed before anyone sees them. The button registers through `claude mcp add-json … -` with
 * the JSON on stdin, so the token is not in the child's argument list; only the copyable
 * command (the fallback) carries it as an argument (see the security model).
 * Electron-free; the runner is injected (the app passes `execFile`, tests a fake).
 */

export const MCP_SERVER_NAME = 'huntgry'

/** Runs `file` with `args` (no shell), `input` written to its stdin when given. */
export type Exec = (file: string, args: readonly string[], input?: string) => Promise<{ stdout: string; stderr: string }>

export interface AddOutcome {
  ok: boolean
  message: string
}

/** The arguments after `claude` for `mcp add` (token in the header value): the copyable command only. */
export function addArgs(port: number, token: string, name = MCP_SERVER_NAME): string[] {
  return ['mcp', 'add', '--transport', 'http', '--scope', 'user', name, mcpUrl(port), '--header', `Authorization: Bearer ${token}`]
}

/**
 * What "Add to Claude Code" runs: `claude mcp add-json --scope user <name> -`, the server's JSON
 * (with the token) on stdin, so the token is never in the child's argument list (`ps`). The CLI
 * refuses stdin inside a Claude Code session; the app's child has those variables removed.
 */
export function addJsonArgs(name: string = MCP_SERVER_NAME): string[] {
  return ['mcp', 'add-json', '--scope', 'user', name, '-']
}

export function addJsonInput(port: number, token: string): string {
  return JSON.stringify({ type: 'http', url: mcpUrl(port), headers: { Authorization: `Bearer ${token}` } })
}

export function removeArgs(name: string = MCP_SERVER_NAME): string[] {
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

/** Where a new registration is tried first, so a failed add never costs a working one. */
export const PENDING_NAME = `${MCP_SERVER_NAME}-pending`

export function getArgs(name = MCP_SERVER_NAME): string[] {
  return ['mcp', 'get', name]
}

/** What `claude mcp get <name>` says about an existing registration. */
export interface Registration {
  /** `User config (…)`, `Local config (…)`, `Project config (…)`. */
  scope: string
  url: string
}

/** Parses `claude mcp get` output (`  Scope: …` and `  URL: …` lines). */
export function parseRegistration(text: string): Registration | null {
  const scope = /^\s*Scope:\s*(.+)$/m.exec(text)?.[1]?.trim()
  const url = /^\s*URL:\s*(\S+)\s*$/m.exec(text)?.[1]
  return scope && url ? { scope, url } : null
}

/** A registration Huntgry made: user scope, an HTTP URL on this Mac's loopback at `/mcp` (any port). */
export function isOurs(r: Registration): boolean {
  if (!/^user\b/i.test(r.scope)) return false
  try {
    const u = new URL(r.url)
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.pathname === '/mcp'
  } catch {
    return false
  }
}

const COPY = 'Copy the command and run it in a terminal on this Mac instead.'

/**
 * The registrations Huntgry made itself, per Claude account (the config folder the `claude`
 * child runs with): only an entry recorded here, with the same URL, is ever replaced or
 * removed automatically. Anything else by the reserved names is left for the owner.
 */
export interface Registrations {
  owns(name: string, url: string): Promise<boolean>
  record(name: string, url: string): Promise<void>
  forget(name: string): Promise<void>
}

/** `claude mcp add-json --help`: whether this CLI reads the JSON from stdin (`… or - to read it from stdin`). */
export function readsStdin(help: string): boolean {
  return /\bstdin\b/i.test(help)
}

/**
 * Registers Huntgry with Claude Code without ever leaving it worse off:
 *
 * 0. The CLI must read `mcp add-json` from stdin (older Claude Code cannot; then nothing is run
 *    and the owner is told to update or to copy the command).
 * 1. `claude mcp get huntgry` (and `huntgry-pending`): an entry by that name is replaced only
 *    when `registrations` shows Huntgry made it, for this account, with that URL. Any other entry
 *    (another scope, another URL, or one Huntgry has no record of, even on loopback) is left
 *    alone and reported; nothing is changed.
 * 2. The new registration is added as `huntgry-pending` first. If that fails, nothing else
 *    was touched and a previous `huntgry` keeps working.
 * 3. Only then is Huntgry's own old `huntgry` removed and the new one added under `huntgry`,
 *    and `huntgry-pending` removed. Should that last add fail, `huntgry-pending` stays
 *    registered and working, and the message says so.
 *
 * `claude` is the path `findClaude` resolved, or `null` when Claude Code was not found.
 */
export async function addToClaudeCode(exec: Exec, claude: string | null, port: number, token: string, registrations: Registrations): Promise<AddOutcome> {
  if (!claude) return { ok: false, message: `Claude Code was not found on this Mac. ${COPY}` }
  let help = ''
  try {
    const out = await exec(claude, ['mcp', 'add-json', '--help'])
    help = `${out.stdout}\n${out.stderr}`
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown }
    help = `${String(e.stdout ?? '')}\n${String(e.stderr ?? '')}`
  }
  if (!readsStdin(help)) {
    return { ok: false, message: `This Claude Code cannot read an MCP registration from stdin, which Add to Claude Code needs to keep the token out of the process list. Update Claude Code (claude update), or ${COPY.charAt(0).toLowerCase()}${COPY.slice(1)}` }
  }
  const url = mcpUrl(port)
  /** What Claude Code holds under `name`: nothing, Huntgry's own entry, or a refusal to touch it. */
  const look = async (name: string): Promise<{ ours: true } | null | AddOutcome> => {
    let text: string
    try {
      const { stdout, stderr } = await exec(claude, getArgs(name))
      text = `${stdout}\n${stderr}`
    } catch {
      return null // no registration by that name
    }
    const found = parseRegistration(text)
    if (!found) return { ok: false, message: `Claude Code already has an MCP server named "${name}" that Huntgry cannot read. Nothing was changed. Check it with claude mcp get ${name}.` }
    if (!isOurs(found) || !(await registrations.owns(name, found.url))) {
      return {
        ok: false,
        message: `Claude Code already has an MCP server named "${name}" (${scrub(found.scope, token)}, ${scrub(found.url, token)}) that Huntgry did not add. Nothing was changed: if it is an old Huntgry entry, remove it (claude mcp remove ${name} -s user) and try again; otherwise rename it.`
      }
    }
    return { ours: true }
  }
  const existing = await look(MCP_SERVER_NAME)
  if (existing && 'message' in existing) return existing
  const pending = await look(PENDING_NAME)
  if (pending && 'message' in pending) return pending
  if (pending) {
    try {
      await exec(claude, removeArgs(PENDING_NAME))
      await registrations.forget(PENDING_NAME)
    } catch {
      // Already gone.
    }
  }
  try {
    await exec(claude, addJsonArgs(PENDING_NAME), addJsonInput(port, token))
  } catch (err) {
    return { ok: false, message: `Claude Code could not add Huntgry: ${failure(err, token)}. Nothing was changed. ${COPY}` }
  }
  await registrations.record(PENDING_NAME, url)
  if (existing) {
    try {
      await exec(claude, removeArgs())
      await registrations.forget(MCP_SERVER_NAME)
    } catch {
      // Already gone: the add below decides.
    }
  }
  try {
    await exec(claude, addJsonArgs(), addJsonInput(port, token))
  } catch (err) {
    return { ok: false, message: `Claude Code could not add Huntgry as "${MCP_SERVER_NAME}": ${failure(err, token)}. It is registered and working as "${PENDING_NAME}" instead.` }
  }
  await registrations.record(MCP_SERVER_NAME, url)
  try {
    await exec(claude, removeArgs(PENDING_NAME))
    await registrations.forget(PENDING_NAME)
  } catch {
    // A harmless duplicate; the next Add removes it.
  }
  return { ok: true, message: `Added "${MCP_SERVER_NAME}" to Claude Code for your user. Start a new Claude Code session and run /mcp to see it.` }
}

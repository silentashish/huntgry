import { app, clipboard, ipcMain, safeStorage } from 'electron'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { MCP_CHANNELS, type McpAddResult, type McpApi, type McpState } from '@shared/mcp-types'
import { claudeConfigDirFor, findClaude } from '../cli/env'
import { settingsFile } from '../current-workspace'
import type { Cipher } from '../remote/credentials'
import { MCP_CALLER, type Gateway } from '../remote/gateway'
import { remoteGateway } from '../remote/ipc'
import { requireBoolean } from '../remote/validate'
import { shellWindow } from '../shell-window'
import { openRequests } from './board-service'
import { addCommand, addToClaudeCode, maskedAddCommand, type Exec } from './claude'
import { mcpUrl, startMcpHttpServer, type McpHttpServer } from './http'
import { readMcpSettings, setMcpEnabled } from './settings'
import { RegistrationStore } from './registrations'
import { McpTokenStore } from './token'
import type { McpBackend } from './tools'

/**
 * Wires the local MCP server (#193) into the app: the switch in `settings.json`, the token
 * in `userData/mcp/token.json` (`safeStorage`), the server bound to the remote gateway as the
 * `Claude (MCP)` caller, and the `McpApi` for Settings. Off by default: nothing listens until
 * the switch is turned on, and turning it off closes the listener.
 */

const cipher: Cipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (blob) => safeStorage.decryptString(blob)
}

let tokens: McpTokenStore | null = null
const tokenStore = (): McpTokenStore => (tokens ??= new McpTokenStore(join(app.getPath('userData'), 'mcp'), cipher))

let server: McpHttpServer | null = null
/** The token the running server accepts; replaced in place on regenerate (the server reads it per request). */
let token: string | null = null
let lastError: string | undefined
/** One apply at a time: a switch flipped twice quickly must not start two listeners. */
let applying: Promise<void> = Promise.resolve()

const backendFor = (gateway: Gateway): McpBackend => ({
  command: (name, args) => gateway.local(MCP_CALLER, name, args),
  jobDetail: (id) => gateway.localJobDetail(MCP_CALLER, id),
  board: () => gateway.localBoard(MCP_CALLER),
  move: (target, status) => gateway.localMove(MCP_CALLER, target, status),
  open: (target) => gateway.localOpen(MCP_CALLER, target),
  applyStatus: (question) => gateway.localApplyStatus(MCP_CALLER, question),
  apply: (action, args) => gateway.localApply(MCP_CALLER, action, args)
})

/** The gateway the server calls (the app's one), once it was started. */
let bound: Gateway | null = null

/**
 * Closes the listener in the order that keeps writes whole: local writes stop being admitted
 * at their commit boundary first (`stopLocal`), the server stops admitting requests and drains
 * admitted calls (up to its deadline), and then every write already past its write-ahead entry
 * is waited for until its outcome is recorded, deadline or not, so the queue and the runs stop
 * only after them.
 */
async function stopServer(): Promise<void> {
  const running = server
  server = null
  const committed = bound?.stopLocal() ?? Promise.resolve()
  await running?.close()
  await committed
}

/**
 * Starts or stops the listener to match the saved switch, after `change` (the switch's own
 * write, a token revocation) when given: the change and the reconciliation are one step in one
 * queue, so two flips in a row cannot interleave. Never rejects for a start failure: that is
 * kept for Settings. A failing `change` rejects (nothing else ran).
 */
function apply(change?: () => Promise<void>): Promise<void> {
  const run = async () => {
    await change?.()
    const settings = await readMcpSettings(settingsFile())
    if (!settings.enabled) {
      await stopServer()
      token = null
      lastError = undefined
      return
    }
    if (server && server.port === settings.port) return
    await stopServer()
    try {
      token = await tokenStore().ensure()
      const gateway = await remoteGateway()
      bound = gateway
      gateway.resumeLocal()
      server = await startMcpHttpServer({ backend: backendFor(gateway), token: () => token, port: settings.port, version: app.getVersion() })
      lastError = undefined
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'The MCP server could not start.'
      console.error('[mcp] could not start:', lastError)
    }
  }
  const next = applying.then(run, run)
  applying = next.catch(() => undefined)
  return next
}

/**
 * Turning the server off revokes the token: Claude Code keeps its registration (a fixed
 * loopback URL), and while Huntgry does not hold the port any local program could take it and
 * receive the bearer Claude Code sends. A new token is minted now, so the one Claude Code holds
 * is worthless; turning the server on again means adding it to Claude Code again.
 */
async function revokeToken(): Promise<void> {
  if ((await tokenStore().read()).status === 'none') return
  try {
    await tokenStore().rotate()
  } catch (err) {
    // The listener is closed either way; Settings shows the switch off.
    console.error('[mcp] could not revoke the token:', err instanceof Error ? err.message : err)
  }
}

async function currentState(): Promise<McpState> {
  const settings = await readMcpSettings(settingsFile())
  const state: McpState = {
    enabled: settings.enabled,
    listening: server !== null,
    url: mcpUrl(settings.port),
    maskedCommand: maskedAddCommand(settings.port),
    claudeFound: (await findClaude()) !== null
  }
  if (settings.enabled && lastError) state.error = lastError
  return state
}

/** The token of the running server, or why there is none. */
function requireRunning(): { port: number; token: string } {
  if (!server || !token) throw new Error('Turn on the MCP server first.')
  return { port: server.port, token }
}

/** `claude` without the variables of a parent Claude Code session, on the account chosen in Settings → Agents. */
function claudeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k === 'ELECTRON_RUN_AS_NODE') continue
    env[k] = v
  }
  const configDir = claudeConfigDirFor(process.env)
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  return env
}

const exec: Exec = (file, args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(file, [...args], { env: claudeEnv(), timeout: 30_000, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout: String(stdout), stderr: String(stderr) }))
      else resolve({ stdout: String(stdout), stderr: String(stderr) })
    })
    // The registration's JSON (with the token) goes to stdin, never into the argument list.
    child.stdin?.end(input ?? '')
  })

const api: McpApi = {
  state: currentState,
  setEnabled: async (enabled) => {
    const on = requireBoolean(enabled)
    await apply(async () => {
      await setMcpEnabled(settingsFile(), on)
      // Off: the listener closes in this same step, then the token Claude Code holds is revoked.
      if (!on) {
        await stopServer()
        token = null
        await revokeToken()
      }
    })
    return currentState()
  },
  regenerateToken: async () => {
    const next = await tokenStore().rotate()
    // The running server reads `token` per request: the old one is refused from the next request on.
    if (server) token = next
    return currentState()
  },
  addToClaudeCode: async (): Promise<McpAddResult> => {
    const { port, token: current } = requireRunning()
    // Evidence of what Huntgry added, for the Claude account the child runs with (never another's).
    const registrations = new RegistrationStore(join(app.getPath('userData'), 'mcp', 'registrations.json'), claudeConfigDirFor(process.env) ?? 'default')
    const outcome = await addToClaudeCode(exec, await findClaude(), port, current, registrations)
    return { ...outcome, state: await currentState() }
  },
  ackOpen: (requestId, outcome) => openRequests.ack(requestId, outcome),
  copyCommand: async () => {
    const { port, token: current } = requireRunning()
    clipboard.writeText(addCommand(port, current))
  }
}

/** Starts the server when the switch is on (app start). */
export function startMcp(): Promise<void> {
  return apply()
}

/** Closes the listener (quit), before the queue and runs stop. */
export async function stopMcp(): Promise<void> {
  await applying
  await stopServer()
}

export function registerMcpIpc(): void {
  ipcMain.handle(MCP_CHANNELS.state, () => api.state())
  ipcMain.handle(MCP_CHANNELS.setEnabled, (_e, v: unknown) => api.setEnabled(v as boolean))
  ipcMain.handle(MCP_CHANNELS.regenerateToken, () => api.regenerateToken())
  ipcMain.handle(MCP_CHANNELS.addToClaudeCode, () => api.addToClaudeCode())
  ipcMain.handle(MCP_CHANNELS.copyCommand, () => api.copyCommand())
  // Only the shell window may answer an open request (a helper window's page never can).
  ipcMain.on(MCP_CHANNELS.ackOpen, (e, requestId: unknown, outcome: unknown) => {
    if (e.sender !== shellWindow()?.webContents) return
    openRequests.ack(requestId, outcome)
  })
}

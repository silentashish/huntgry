/**
 * Settings → Claude (MCP) (#193): the local MCP server Claude Code calls. The renderer sends
 * only a boolean; the bearer token never crosses IPC. "Copy command" puts the full command on
 * the clipboard from the main process, and the card shows it with the token masked.
 */

export interface McpState {
  /** The switch: the server listens only while this is on. */
  enabled: boolean
  /** Listening on `url` right now. */
  listening: boolean
  /** `http://127.0.0.1:<port>/mcp`. */
  url: string
  /** `claude mcp add …` with the token replaced by dots. */
  maskedCommand: string
  /** Claude Code was found on this Mac (else only the copied command works). */
  claudeFound: boolean
  /** Why the server is not listening while enabled (port in use, token unreadable). */
  error?: string
}

/** What "Add to Claude Code" did, in words for the card (never the token). */
export interface McpAddResult {
  ok: boolean
  message: string
  state: McpState
}

export interface McpApi {
  state(): Promise<McpState>
  /** Turns the server on (creating the token the first time) or off. */
  setEnabled(enabled: boolean): Promise<McpState>
  /** A new token: every client registered with the old one is refused from now on. */
  regenerateToken(): Promise<McpState>
  /** Runs `claude mcp add --transport http --scope user huntgry <url> --header …` (no shell). */
  addToClaudeCode(): Promise<McpAddResult>
  /** Copies the full `claude mcp add …` command, token included, to the clipboard. */
  copyCommand(): Promise<void>
  /** The window's answer to an `mcp:open-job` request (renderer → main, one-way). */
  ackOpen(requestId: string, outcome: OpenOutcome): void
}

/**
 * What Claude may show in the window: one saved job's drawer on Jobs → Saved, or one application's card on
 * the Board (`huntgry_open_job`), or the Browser page as it is, where the Apply panel follows the session
 * Claude started (`apply`, #195: no address, no tab). Nothing else is reachable through it.
 */
export type OpenTarget = { page: 'jobs'; jobId: string } | { page: 'board'; applicationId: string } | { page: 'apply' }

/**
 * What the window did with an open request: `opened`; `pending` (unsaved work: the owner is asked
 * to confirm leaving, and the job opens only if they do); `busy` (such a prompt is already showing:
 * nothing was replaced); `unconfirmed` (no answer from the window, e.g. no workspace open yet).
 */
export const OPEN_OUTCOMES = ['opened', 'pending', 'busy', 'unconfirmed'] as const
export type OpenOutcome = (typeof OPEN_OUTCOMES)[number]

/** An open request as the window gets it: the target and the id to answer with. */
export type OpenRequest = OpenTarget & { requestId: string }

export interface McpEvents {
  /** Main → renderer (#193): open this job (or #195 the Browser page); the renderer accepts only these three shapes and answers with `ackOpen`. */
  'mcp:open-job': OpenRequest
}

export const MCP_CHANNELS = {
  state: 'mcp:get-state',
  setEnabled: 'mcp:set-enabled',
  regenerateToken: 'mcp:regenerate-token',
  addToClaudeCode: 'mcp:add-to-claude-code',
  copyCommand: 'mcp:copy-command',
  ackOpen: 'mcp:open-job-ack'
} as const

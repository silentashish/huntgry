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
}

/**
 * What Claude (`huntgry_open_job`) may show in the window: one saved job's drawer on Jobs → Saved, or one
 * application's card on the Board. Nothing else is reachable through it.
 */
export type OpenTarget = { page: 'jobs'; jobId: string } | { page: 'board'; applicationId: string }

export interface McpEvents {
  /** Main → renderer (#193): open this job; the renderer accepts only these two shapes. */
  'mcp:open-job': OpenTarget
}

export const MCP_CHANNELS = {
  state: 'mcp:get-state',
  setEnabled: 'mcp:set-enabled',
  regenerateToken: 'mcp:regenerate-token',
  addToClaudeCode: 'mcp:add-to-claude-code',
  copyCommand: 'mcp:copy-command'
} as const

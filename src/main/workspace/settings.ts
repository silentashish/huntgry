import { randomBytes } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import type { PricingOverrides } from '@shared/pricing'

/**
 * App-level settings (which workspace is current), stored in a JSON file
 * outside any workspace — the caller passes `userData/settings.json`.
 * Kept free of Electron imports so it stays unit-testable.
 *
 * Note: under a future macOS App Sandbox / MAS build, persisting access to a
 * user-picked folder would need security-scoped bookmarks
 * (`securityScopedBookmarks` in `dialog.showOpenDialog`). Not needed today.
 */
export interface AppSettings {
  currentWorkspace?: string
  /** Agent new tailoring runs use (`AgentId`); read through `agentOr`, so an unknown value means Claude. */
  defaultAgent?: string
  /** Settings → Agents (#79): the CLI copy to run, by executable name (`claude`, `codex`, `agy`); unset = the first one found. */
  cliPaths?: Record<string, string>
  /** Settings → Agents: the Claude account to run with, as its config folder (`CLAUDE_CONFIG_DIR`); unset = the default. */
  claudeConfigDir?: string
  /**
   * Remote control (ADR-0001): the session is off unless enabled; the two toggles default to details off, transcripts on;
   * the command TTLs (seconds) default to 2 h for costly commands and 24 h for the rest (read through `remote/settings.ts`).
   */
  remote?: { enabled?: boolean; notificationDetails?: boolean; transcripts?: boolean; costlyTtlSeconds?: number; defaultTtlSeconds?: number }
  /** Settings → Claude (MCP) (#193): the local MCP server is off unless enabled; read through `mcp/settings.ts`. */
  mcp?: { enabled?: boolean; port?: number }
  /** Settings → Pricing (#44): prices the user changed or added; the bundled table fills in the rest. */
  pricing?: PricingOverrides
  /** Apply (#71): pick remembered answers in dropdowns and button groups automatically; on unless set to false. */
  pickDropdowns?: boolean
  /** Apply (#136): one model call per page answers unknown questions from the master profile; on unless set to false. */
  aiAnswers?: boolean
  /** Settings → Jobright (#146): whether the hidden job-board browser was signed in to Jobright when last seen, and when. */
  jobright?: { connected?: boolean; checkedAt?: string }
  /** Automation (#154): threshold, caps, run window and sources; read through `automation/settings.ts`. */
  automation?: unknown
}

/** Reads the settings file; a missing or corrupt file yields empty settings. */
export async function loadSettings(file: string): Promise<AppSettings> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? (parsed as AppSettings) : {}
  } catch {
    return {}
  }
}

/** One write at a time per settings file: concurrent read–merge–writes would drop each other's patches. */
const writes = new Map<string, Promise<unknown>>()

/**
 * Runs `update` on the stored settings and writes what it returns, serialized with every other
 * `saveSettings` / `updateSettings` on the same file in this process: the read, the merge and
 * the write are one step, so two Settings changes at once cannot lose either. Written to a
 * temp file (unique per write) and renamed over the original, so a crash mid-write never leaves
 * a truncated file.
 */
export function updateSettings(file: string, update: (current: AppSettings) => AppSettings): Promise<AppSettings> {
  const run = async () => {
    const next = update(await loadSettings(file))
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
    await rename(tmp, file)
    return next
  }
  const previous = writes.get(file) ?? Promise.resolve()
  const next = previous.then(run, run)
  const settled = next.catch(() => undefined)
  writes.set(file, settled)
  void settled.then(() => {
    if (writes.get(file) === settled) writes.delete(file)
  })
  return next
}

/** Merges `patch` into the stored settings (see `updateSettings`). */
export async function saveSettings(file: string, patch: AppSettings): Promise<void> {
  await updateSettings(file, (current) => ({ ...current, ...patch }))
}

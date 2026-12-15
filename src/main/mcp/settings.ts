import { loadSettings, saveSettings, type AppSettings } from '../workspace/settings'

/**
 * The MCP part of `userData/settings.json` (#193): off unless `enabled` is `true`, on
 * `DEFAULT_MCP_PORT` unless a valid port was saved. A fixed port keeps the URL Claude Code
 * registered valid across restarts. Electron-free.
 */

export const DEFAULT_MCP_PORT = 39193

export interface McpSettings {
  enabled: boolean
  port: number
}

const validPort = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1024 && v <= 65535

export function mcpSettingsOf(settings: AppSettings): McpSettings {
  const m = settings.mcp ?? {}
  return { enabled: m.enabled === true, port: validPort(m.port) ? m.port : DEFAULT_MCP_PORT }
}

export async function readMcpSettings(file: string): Promise<McpSettings> {
  return mcpSettingsOf(await loadSettings(file))
}

export async function setMcpEnabled(file: string, enabled: boolean): Promise<McpSettings> {
  const current = (await loadSettings(file)).mcp ?? {}
  const next = { ...current, enabled: enabled === true }
  await saveSettings(file, { mcp: next })
  return mcpSettingsOf({ mcp: next })
}

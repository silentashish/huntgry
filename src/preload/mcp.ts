import { ipcRenderer } from 'electron'
import { MCP_CHANNELS, type McpApi } from '@shared/mcp-types'

export const mcp: McpApi = {
  state: () => ipcRenderer.invoke(MCP_CHANNELS.state),
  setEnabled: (enabled) => ipcRenderer.invoke(MCP_CHANNELS.setEnabled, enabled),
  regenerateToken: () => ipcRenderer.invoke(MCP_CHANNELS.regenerateToken),
  addToClaudeCode: () => ipcRenderer.invoke(MCP_CHANNELS.addToClaudeCode),
  copyCommand: () => ipcRenderer.invoke(MCP_CHANNELS.copyCommand),
  ackOpen: (requestId, outcome) => ipcRenderer.send(MCP_CHANNELS.ackOpen, requestId, outcome)
}

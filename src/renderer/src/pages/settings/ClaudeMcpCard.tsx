import { useEffect, useState } from 'react'
import { Alert, Button, Code, Group, Stack, Switch, Text } from '@mantine/core'
import { IconCopy, IconPlugConnected, IconRefresh } from '@tabler/icons-react'
import type { McpState } from '@shared/mcp-types'
import { api, errorText } from '../../api'
import { MonoLabel, StatusPill } from '../../components/ui'
import { SettingsCard } from './SettingsCard'

/**
 * Settings → Claude (MCP) (#193): the switch for the local MCP server, its URL, "Add to Claude
 * Code" (runs `claude mcp add` in the main process), "Copy command" (the main process writes it
 * to the clipboard) and "Regenerate token". The token itself never reaches this page: the
 * command is shown with it masked.
 */
export function ClaudeMcpCard() {
  const [state, setState] = useState<McpState | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [confirmRegenerate, setConfirmRegenerate] = useState(false)

  useEffect(() => {
    void api.mcp.state().then(setState, (e) => setError(errorText(e)))
  }, [])

  async function run(job: () => Promise<void>) {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await job()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const listening = state?.listening === true
  const status = !state ? null : listening ? { tone: 'success' as const, label: 'Listening' } : state.enabled ? { tone: 'danger' as const, label: 'Not running' } : { tone: 'neutral' as const, label: 'Off' }

  return (
    <SettingsCard
      title="Claude (MCP)"
      description="Let Claude Code call Huntgry: ask what is on your board, add a posting, queue tailoring or answer a run from a Claude session. A local server on this Mac only (127.0.0.1), protected by a token; review decisions and the unattended pipeline stay here and on your phone."
      actions={status && <StatusPill tone={status.tone} dot={listening}>{status.label}</StatusPill>}
    >
      <Stack gap="sm">
        {error && (
          <Alert color="red" variant="light" withCloseButton onClose={() => setError(null)}>
            {error}
          </Alert>
        )}
        {notice && (
          <Alert color="green" variant="light" withCloseButton onClose={() => setNotice(null)}>
            {notice}
          </Alert>
        )}
        {state?.error && (
          <Alert color="orange" variant="light">
            {state.error}
          </Alert>
        )}
        {state && (
          <>
            <Switch
              label="Enable the MCP server"
              checked={state.enabled}
              disabled={busy}
              onChange={(e) => {
                const on = e.currentTarget.checked
                void run(async () => {
                  setState(await api.mcp.setEnabled(on))
                  // Off revokes the token (main): the registration in Claude Code stops working.
                  if (!on) setNotice('Turned off, and the token was revoked. After turning it back on, add Huntgry to Claude Code again.')
                })
              }}
            />
            <Group gap="xs" wrap="nowrap">
              <MonoLabel tone="secondary">URL</MonoLabel>
              <Code>{state.url}</Code>
            </Group>
            <Code block aria-label="Claude Code command" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {state.maskedCommand}
            </Code>
            <Group gap="xs">
              <Button
                size="xs"
                variant="primary"
                leftSection={<IconPlugConnected size={14} />}
                disabled={!listening || !state.claudeFound}
                loading={busy}
                onClick={() =>
                  void run(async () => {
                    const result = await api.mcp.addToClaudeCode()
                    setState(result.state)
                    if (result.ok) setNotice(result.message)
                    else setError(result.message)
                  })
                }
              >
                Add to Claude Code
              </Button>
              <Button
                size="xs"
                variant="default"
                leftSection={<IconCopy size={14} />}
                disabled={!listening || busy}
                onClick={() =>
                  void run(async () => {
                    await api.mcp.copyCommand()
                    setNotice('Copied the command, token included. Paste it into a terminal.')
                  })
                }
              >
                Copy command
              </Button>
              {confirmRegenerate ? (
                <>
                  <Text size="sm">Every Claude Code registered with the old token stops working.</Text>
                  <Button
                    size="xs"
                    variant="light"
                    color="danger"
                    loading={busy}
                    onClick={() =>
                      void run(async () => {
                        setState(await api.mcp.regenerateToken())
                        setConfirmRegenerate(false)
                        setNotice('New token saved. Add Huntgry to Claude Code again.')
                      })
                    }
                  >
                    Regenerate
                  </Button>
                  <Button size="xs" variant="subtle" onClick={() => setConfirmRegenerate(false)}>
                    Cancel
                  </Button>
                </>
              ) : (
                <Button size="xs" variant="subtle" leftSection={<IconRefresh size={14} />} disabled={!state.enabled || busy} onClick={() => setConfirmRegenerate(true)}>
                  Regenerate token
                </Button>
              )}
            </Group>
            {!state.claudeFound && (
              <Text size="xs" c="dimmed">
                Claude Code was not found on this Mac: copy the command and run it in a terminal on this Mac (the URL only reaches Huntgry here).
              </Text>
            )}
            <Text size="xs" c="dimmed">
              Every change Claude makes is written to the audit log under Remote control, as “Claude (MCP)”.
            </Text>
          </>
        )}
      </Stack>
    </SettingsCard>
  )
}

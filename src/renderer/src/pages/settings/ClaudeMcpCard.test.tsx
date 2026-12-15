// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MantineProvider } from '@mantine/core'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpState } from '@shared/mcp-types'

/** Settings → Claude (MCP) (#193): the switch, the masked command, Add to Claude Code, Copy and Regenerate. */

const off: McpState = { enabled: false, listening: false, url: 'http://127.0.0.1:39193/mcp', maskedCommand: "claude mcp add --transport http --scope user huntgry http://127.0.0.1:39193/mcp --header 'Authorization: Bearer ••••••••'", claudeFound: true }
const on: McpState = { ...off, enabled: true, listening: true }
let state: McpState = off
const mcp = {
  state: vi.fn(async () => state),
  setEnabled: vi.fn(async (enabled: boolean) => (state = enabled ? on : off)),
  regenerateToken: vi.fn(async () => state),
  addToClaudeCode: vi.fn(async () => ({ ok: true, message: 'Added "huntgry" to Claude Code for your user.', state })),
  copyCommand: vi.fn(async () => undefined)
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Object.assign(window, { huntgry: { mcp, on: () => () => undefined } })
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  state = off
  vi.clearAllMocks()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

const button = (label: string): HTMLButtonElement => {
  const b = [...container.querySelectorAll<HTMLButtonElement>('button')].find((x) => x.textContent?.trim() === label)
  if (!b) throw new Error(`no button "${label}"`)
  return b
}
const toggle = (): HTMLInputElement => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!

async function renderCard(): Promise<void> {
  const { ClaudeMcpCard } = await import('./ClaudeMcpCard')
  await act(async () =>
    root.render(
      <MantineProvider>
        <ClaudeMcpCard />
      </MantineProvider>
    )
  )
}

describe('ClaudeMcpCard', () => {
  it('is off by default: buttons disabled, the command shown with the token masked', async () => {
    await renderCard()
    expect(toggle().checked).toBe(false)
    expect(container.textContent).toContain('Off')
    expect(container.textContent).toContain('http://127.0.0.1:39193/mcp')
    expect(container.textContent).toContain('Bearer ••••••••')
    expect(button('Add to Claude Code').disabled).toBe(true)
    expect(button('Copy command').disabled).toBe(true)
    expect(button('Regenerate token').disabled).toBe(true)
  })

  it('the switch turns the server on; Add to Claude Code runs in main and reports back', async () => {
    await renderCard()
    await act(async () => toggle().click())
    expect(mcp.setEnabled).toHaveBeenCalledWith(true)
    expect(container.textContent).toContain('Listening')
    expect(button('Add to Claude Code').disabled).toBe(false)
    await act(async () => button('Add to Claude Code').click())
    expect(mcp.addToClaudeCode).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Added "huntgry" to Claude Code for your user.')
    await act(async () => toggle().click())
    expect(mcp.setEnabled).toHaveBeenLastCalledWith(false)
    expect(container.textContent).toContain('Turned off, and the token was revoked. After turning it back on, add Huntgry to Claude Code again.')
  })

  it('shows a failed add as an error and offers Copy command', async () => {
    state = on
    mcp.addToClaudeCode.mockResolvedValueOnce({ ok: false, message: 'Claude Code could not add Huntgry: boom. Copy the command and run it in a terminal instead.', state })
    await renderCard()
    await act(async () => button('Add to Claude Code').click())
    expect(container.textContent).toContain('Claude Code could not add Huntgry: boom.')
    await act(async () => button('Copy command').click())
    expect(mcp.copyCommand).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('Copied the command')
  })

  it('without Claude Code, only Copy command is offered', async () => {
    state = { ...on, claudeFound: false }
    await renderCard()
    expect(button('Add to Claude Code').disabled).toBe(true)
    expect(button('Copy command').disabled).toBe(false)
    expect(container.textContent).toContain('Claude Code was not found on this Mac')
  })

  it('Regenerate token asks first', async () => {
    state = on
    await renderCard()
    await act(async () => button('Regenerate token').click())
    expect(mcp.regenerateToken).not.toHaveBeenCalled()
    expect(container.textContent).toContain('stops working')
    await act(async () => button('Regenerate').click())
    expect(mcp.regenerateToken).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('New token saved. Add Huntgry to Claude Code again.')
  })

  it('shows why the server is not running', async () => {
    state = { ...on, listening: false, error: 'Port 39193 on 127.0.0.1 is in use by another program.' }
    await renderCard()
    expect(container.textContent).toContain('Not running')
    expect(container.textContent).toContain('Port 39193 on 127.0.0.1 is in use')
  })
})

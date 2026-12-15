import { describe, expect, it, vi } from 'vitest'
import type { OpenRequest } from '@shared/mcp-types'
import { OpenRequests, type ShellWindowLike } from './open-window'

/** huntgry_open_job's window side (#193): the shell window only, and an honest answer. */

function fakeWindow(name: string, minimized = false) {
  const sent: { channel: string; payload: OpenRequest }[] = []
  const win: ShellWindowLike & { calls: string[]; sent: typeof sent } = {
    calls: [],
    sent,
    isDestroyed: () => false,
    isMinimized: () => minimized,
    restore: () => void win.calls.push(`${name}.restore`),
    show: () => void win.calls.push(`${name}.show`),
    focus: () => void win.calls.push(`${name}.focus`),
    webContents: { send: (channel, payload) => void sent.push({ channel, payload: payload as OpenRequest }) }
  }
  return win
}

describe('OpenRequests', () => {
  it('restores, shows and focuses the shell window, sends it the request and resolves with its answer', async () => {
    const requests = new OpenRequests(1000)
    const shell = fakeWindow('shell', true)
    // A hidden helper window (the posting loader) exists too: it is never passed in, so never touched.
    const loader = fakeWindow('loader')
    const focusApp = vi.fn()
    const pending = requests.open(shell, { page: 'jobs', jobId: 'url:1' }, focusApp)
    expect(shell.calls).toEqual(['shell.restore', 'shell.show', 'shell.focus'])
    expect(focusApp).toHaveBeenCalledTimes(1)
    expect(loader.calls).toEqual([])
    expect(loader.sent).toEqual([])
    expect(shell.sent).toHaveLength(1)
    const { channel, payload } = shell.sent[0]
    expect(channel).toBe('mcp:open-job')
    expect(payload).toMatchObject({ page: 'jobs', jobId: 'url:1' })
    requests.ack(payload.requestId, 'pending')
    expect(await pending).toBe('pending')
  })

  it('no answer in time is unconfirmed, never a claimed success; stray or bad answers are ignored', async () => {
    const requests = new OpenRequests(30)
    const shell = fakeWindow('shell')
    const pending = requests.open(shell, { page: 'board', applicationId: 'a/b/c' })
    requests.ack('someone-else', 'opened')
    requests.ack(shell.sent[0].payload.requestId, 'navigate-anywhere')
    requests.ack(shell.sent[0].payload.requestId, 'unconfirmed')
    expect(await pending).toBe('unconfirmed')
  })

  it('#195: the Browser page request carries the page and the request id only, whatever else the target holds', async () => {
    const requests = new OpenRequests(1000)
    const shell = fakeWindow('shell')
    const pending = requests.open(shell, { page: 'apply', url: 'https://evil.example.com' } as never)
    const { payload } = shell.sent[0]
    expect(Object.keys(payload).sort()).toEqual(['page', 'requestId'])
    expect(payload.page).toBe('apply')
    requests.ack(payload.requestId, 'opened')
    expect(await pending).toBe('opened')
  })

  it('refuses without a shell window', async () => {
    await expect(new OpenRequests().open(null, { page: 'jobs', jobId: 'url:1' })).rejects.toThrow('Huntgry has no window open.')
  })
})

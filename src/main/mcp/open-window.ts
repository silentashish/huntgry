import { randomUUID } from 'node:crypto'
import { OPEN_OUTCOMES, type OpenOutcome, type OpenRequest, type OpenTarget } from '@shared/mcp-types'

/**
 * Opening a job in the window for Claude (#193), Electron-free. Only the shell window is
 * touched (restored, shown, focused) and only it gets the request, never a hidden helper
 * window. The request carries a fresh id; the window answers it with what it did (`ack`), and
 * no answer within `timeoutMs` (the window has no workspace open yet, or is still loading) is
 * `unconfirmed`, never a claimed success.
 */

/** The slice of a BrowserWindow this needs. */
export interface ShellWindowLike {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
  webContents: { send(channel: string, payload: unknown): void }
}

export const OPEN_ACK_TIMEOUT_MS = 3_000

export class OpenRequests {
  private waiting = new Map<string, (outcome: OpenOutcome) => void>()

  constructor(private timeoutMs = OPEN_ACK_TIMEOUT_MS) {}

  /** Brings `shell` forward and asks it to open `target`; resolves with the window's answer. */
  async open(shell: ShellWindowLike | null, target: OpenTarget, focusApp: () => void = () => undefined): Promise<OpenOutcome> {
    if (!shell || shell.isDestroyed()) throw new Error('Huntgry has no window open.')
    if (shell.isMinimized()) shell.restore()
    shell.show()
    shell.focus()
    focusApp()
    const requestId = randomUUID()
    // Rebuilt field by field: nothing but the target's own fields reaches the window.
    const request: OpenRequest =
      target.page === 'board' ? { page: 'board', applicationId: target.applicationId, requestId } : target.page === 'apply' ? { page: 'apply', requestId } : { page: 'jobs', jobId: target.jobId, requestId }
    return new Promise<OpenOutcome>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(requestId)
        resolve('unconfirmed')
      }, this.timeoutMs)
      this.waiting.set(requestId, (outcome) => {
        clearTimeout(timer)
        this.waiting.delete(requestId)
        resolve(outcome)
      })
      shell.webContents.send('mcp:open-job', request)
    })
  }

  /** The window's answer; anything but a known request id and outcome is ignored. */
  ack(requestId: unknown, outcome: unknown): void {
    if (typeof requestId !== 'string' || !(OPEN_OUTCOMES as readonly unknown[]).includes(outcome) || outcome === 'unconfirmed') return
    this.waiting.get(requestId)?.(outcome as OpenOutcome)
  }
}

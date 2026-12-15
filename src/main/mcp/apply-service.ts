import type { ApplySession } from '@shared/apply-types'
import type { OpenOutcome } from '@shared/mcp-types'
import type { GatewayServices } from '../remote/gateway'
import { WorkspaceChangedError } from '../workspace/changed'

/**
 * Apply autofill for Claude (#195), Electron-free: the app's one `ApplyService` (the Apply
 * button's) bound to the workspace the gateway checked. Nothing here fills, answers or
 * navigates on its own; it only refuses to act on a session from another workspace, or to start
 * one after the open workspace changed, and never passes `remember` (saved answers change only
 * in the app).
 */

/** The slice of `ApplyService` Claude reaches. `setFact`, `forgetAnswer`, the settings and `prepare` are not in it. */
export interface ApplyServiceLike {
  current(): ApplySession | null
  workspaceOf(sessionId?: string): string | null
  start(applicationId: string): Promise<ApplySession>
  fill(sessionId: string): Promise<ApplySession>
  answer(sessionId: string, fieldId: string, value: string, remember: boolean): Promise<ApplySession>
  cancel(sessionId: string): void | Promise<void>
}

const ENDED = 'This apply session has ended. Check huntgry_apply_status, or start Apply again.'

export function pinnedApply(service: ApplyServiceLike, openWorkspace: () => Promise<string>, show: () => Promise<OpenOutcome>): NonNullable<GatewayServices['apply']> {
  const pin = (workspace: string, sessionId: string) => {
    const owner = service.workspaceOf(sessionId)
    if (owner === null) throw new Error(ENDED)
    if (owner !== workspace) throw new WorkspaceChangedError()
  }
  return {
    current: async () => {
      const session = service.current()
      const workspace = service.workspaceOf(session?.id)
      return session && workspace ? { session, workspace } : null
    },
    start: async (workspace, applicationId) => {
      if ((await openWorkspace()) !== workspace) throw new WorkspaceChangedError()
      return service.start(applicationId)
    },
    fill: async (workspace, sessionId) => {
      pin(workspace, sessionId)
      return service.fill(sessionId)
    },
    answer: async (workspace, sessionId, fieldId, value) => {
      pin(workspace, sessionId)
      return service.answer(sessionId, fieldId, value, false)
    },
    cancel: async (workspace, sessionId) => {
      pin(workspace, sessionId)
      await service.cancel(sessionId)
    },
    show
  }
}

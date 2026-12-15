import type { ApplySession } from '@shared/apply-types'
import type { OpenOutcome } from '@shared/mcp-types'
import type { ApplySnapshot, PrivateTerms } from '../remote/apply-view'
import type { GatewayServices } from '../remote/gateway'
import { WorkspaceChangedError } from '../workspace/changed'
import { ApplyRefusal } from '../apply/service'

/**
 * Apply autofill for Claude (#195), Electron-free: the app's one apply service, through its MCP
 * entry points only (`startForMcp`, `fillForMcp`, `answerForMcp`: the workspace the gateway
 * checked, learned answers kept in the session, a fill only on a trusted form, an answer only to
 * an open question), bound to the workspace the gateway checked. Every answer is the session the
 * caller named, in that workspace, with the private terms its page text is redacted against.
 */

/** The slice of the apply service Claude reaches. No `remember`, saved answers, settings or `prepare`. */
export interface ApplyServiceLike {
  current(): ApplySession | null
  workspaceOf(sessionId?: string): string | null
  privateTerms(sessionId: string): PrivateTerms
  start(applicationId: string, workspace: string): Promise<ApplySession>
  fill(sessionId: string): Promise<ApplySession>
  answer(sessionId: string, fieldId: string, value: string): Promise<ApplySession>
  cancel(sessionId: string): void | Promise<void>
}

const ENDED = 'This apply session has ended. Check huntgry_apply_status, or start Apply again.'
const ENDED_MEANWHILE = 'The apply session ended or was replaced while Huntgry worked on it. Check huntgry_apply_status.'

export function pinnedApply(service: ApplyServiceLike, openWorkspace: () => Promise<string>, show: () => Promise<OpenOutcome>): NonNullable<GatewayServices['apply']> {
  const pin = (workspace: string, sessionId: string) => {
    const owner = service.workspaceOf(sessionId)
    if (owner === null) throw new ApplyRefusal(ENDED)
    if (owner !== workspace) throw new WorkspaceChangedError()
  }
  /** The session the call named, still shown and still in `workspace`, with its private terms. */
  const snapshot = (session: ApplySession, sessionId: string, workspace: string): ApplySnapshot => {
    if (session.id !== sessionId || service.current()?.id !== sessionId || service.workspaceOf(sessionId) !== workspace) throw new ApplyRefusal(ENDED_MEANWHILE)
    return { session, workspace, terms: service.privateTerms(sessionId) }
  }
  return {
    current: async () => {
      const session = service.current()
      const workspace = service.workspaceOf(session?.id)
      return session && workspace ? { session, workspace, terms: service.privateTerms(session.id) } : null
    },
    start: async (workspace, applicationId) => {
      if ((await openWorkspace()) !== workspace) throw new WorkspaceChangedError()
      const session = await service.start(applicationId, workspace)
      return snapshot(session, session.id, workspace)
    },
    fill: async (workspace, sessionId) => {
      pin(workspace, sessionId)
      return snapshot(await service.fill(sessionId), sessionId, workspace)
    },
    answer: async (workspace, sessionId, fieldId, value) => {
      pin(workspace, sessionId)
      return snapshot(await service.answer(sessionId, fieldId, value), sessionId, workspace)
    },
    cancel: async (workspace, sessionId) => {
      pin(workspace, sessionId)
      await service.cancel(sessionId)
    },
    show
  }
}

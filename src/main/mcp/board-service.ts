import { app } from 'electron'
import type { OpenTarget } from '@shared/mcp-types'
import { updateApplicationTracking } from '../applications/track'
import { scanApplications } from '../applications/scan'
import { automation, signalsOf } from '../automation/ipc'
import { emit } from '../events'
import { updateSavedJob } from '../jobs/update'
import { listJobs } from '../jobs/service'
import { queueForRemote } from '../queue/ipc'
import type { GatewayServices } from '../remote/gateway'
import { shellWindow } from '../shell-window'
import { OpenRequests } from './open-window'

/** Open requests waiting for the shell window's answer (see `ipc.ts`, `mcp:open-job-ack`). */
export const openRequests = new OpenRequests()

/**
 * The Board for Claude (#193, owner's added scope), over the app's own services: the snapshot
 * is what the Board page loads (saved jobs, applications, the queue, Automation's prepared
 * forms, the profile's signals), and the two writes are the Board's own IPC paths
 * (`updateApplicationTracking`, `updateSavedJob`). After a write, open windows reload the Board
 * (`applications:changed`, which the Board already listens to). `open` brings the shell window
 * (never a hidden helper window) forward, sends it the one-purpose `mcp:open-job` request and
 * returns the window's answer.
 */
export const boardForRemote: NonNullable<GatewayServices['board']> = {
  snapshot: async (workspace) => {
    const [jobs, scan, queue, signals, prepared] = await Promise.all([
      listJobs(workspace),
      scanApplications(workspace),
      queueForRemote.state(workspace),
      signalsOf(workspace).catch(() => null),
      automation.getState().catch(() => null)
    ])
    const readyToSubmit = Object.values(prepared?.candidates ?? {})
      .filter((c) => c.step === 'ready' && !!c.applicationId)
      .map((c) => c.applicationId!)
    return { jobs, applications: scan.applications, queue: queue.items, readyToSubmit, signals }
  },
  setApplicationStatus: async (workspace, applicationId, status) => {
    await updateApplicationTracking(workspace, applicationId, { status })
    emit('applications:changed', null)
  },
  setJobDismissed: async (workspace, jobId, dismissed) => {
    await updateSavedJob(workspace, jobId, { dismissed })
    emit('applications:changed', null)
  },
  open: (target: OpenTarget) => openRequests.open(shellWindow(), target, () => {
    if (process.platform === 'darwin') app.focus({ steal: true })
  })
}

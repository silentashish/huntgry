import { app, BrowserWindow } from 'electron'
import type { OpenTarget } from '@shared/mcp-types'
import { updateApplicationTracking } from '../applications/track'
import { scanApplications } from '../applications/scan'
import { automation, signalsOf } from '../automation/ipc'
import { emit } from '../events'
import { updateSavedJob } from '../jobs/update'
import { listJobs } from '../jobs/service'
import { queueForRemote } from '../queue/ipc'
import type { GatewayServices } from '../remote/gateway'

/**
 * The Board for Claude (#193, owner's added scope), over the app's own services: the snapshot
 * is what the Board page loads (saved jobs, applications, the queue, Automation's prepared
 * forms, the profile's signals), and the two writes are the Board's own IPC paths
 * (`updateApplicationTracking`, `updateSavedJob`). After a write, open windows reload the Board
 * (`applications:changed`, which the Board already listens to). `open` focuses the window and
 * sends the one-purpose `mcp:open-job` event.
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
  open: async (target: OpenTarget) => {
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    if (!win) throw new Error('Huntgry has no window open.')
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    if (process.platform === 'darwin') app.focus({ steal: true })
    emit('mcp:open-job', target.page === 'board' ? { page: 'board', applicationId: target.applicationId } : { page: 'jobs', jobId: target.jobId })
  }
}

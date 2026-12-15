import { ipcMain, shell } from 'electron'
import { readFile } from 'node:fs/promises'
import { APPLICATIONS_CHANNELS } from '@shared/applications-types'
import { requireCurrentWorkspace } from '../current-workspace'
import { emit } from '../events'
import { resolveApplicationFile, resolveApplicationFolder } from './safe-path'
import { readApplication, scanApplications } from './scan'
import { requireId, updateApplicationTracking } from './track'
import { WorkspaceWatcher } from './watch'

const watcher = new WorkspaceWatcher(() => emit('applications:changed', null))

async function currentWorkspace(): Promise<string> {
  return (await requireCurrentWorkspace()).path
}

/** Stops watching the workspace (app quit). */
export function stopApplicationsWatcher(): void {
  watcher.close()
}

/** Generated applications of the current workspace: list, tracking, files. */
export function registerApplicationsIpc(): void {
  ipcMain.handle(APPLICATIONS_CHANNELS.list, async () => {
    const workspace = (await requireCurrentWorkspace()).path
    watcher.watch(workspace)
    return scanApplications(workspace)
  })

  ipcMain.handle(APPLICATIONS_CHANNELS.get, async (_e, id: unknown) => {
    const workspace = await currentWorkspace()
    return readApplication(workspace, await resolveApplicationFolder(workspace, requireId(id)))
  })

  ipcMain.handle(APPLICATIONS_CHANNELS.updateTracking, async (_e, id: unknown, patch: unknown) => updateApplicationTracking(await currentWorkspace(), id, patch))

  ipcMain.handle(APPLICATIONS_CHANNELS.readJobDescription, async (_e, id: unknown) => {
    const path = await resolveApplicationFile(await currentWorkspace(), requireId(id), 'job-description.md').catch(
      () => {
        throw new Error('This application has no job-description.md.')
      }
    )
    return readFile(path, 'utf8')
  })

  ipcMain.handle(APPLICATIONS_CHANNELS.openFile, async (_e, id: unknown, file: unknown) => {
    if (typeof file !== 'string') throw new Error('Unknown file.')
    const error = await shell.openPath(await resolveApplicationFile(await currentWorkspace(), requireId(id), file))
    if (error) throw new Error(error)
  })

  ipcMain.handle(APPLICATIONS_CHANNELS.reveal, async (_e, id: unknown) => {
    const folder = await resolveApplicationFolder(await currentWorkspace(), requireId(id))
    // openPath resolves with an error string instead of rejecting.
    const error = await shell.openPath(folder)
    if (error) shell.showItemInFolder(folder)
  })
}

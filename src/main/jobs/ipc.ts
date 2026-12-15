import { ipcMain } from 'electron'
import { normalizePrefsPatch } from '@shared/jobs-prefs'
import { JOBS_CHANNELS } from '@shared/jobs-types'
import { requireCurrentWorkspace } from '../current-workspace'
import { linkDeps } from '../explore/deps'
import { resolveJobrightCopies } from '../explore/employer-link'
import { loadAndExtract, publicJson } from './loader'
import { readPrefs, updatePrefs } from './prefs'
import { addByUrl, addPasted, fetchDetails, listJobs } from './service'
import { requireJobId, updateSavedJob } from './update'

const workspace = async () => (await requireCurrentWorkspace()).path

/** Saved jobs and their page preferences; jobs are added by URL or pasted text. */
export function registerJobsIpc(): void {
  ipcMain.handle(JOBS_CHANNELS.list, async () => listJobs(await workspace()))
  ipcMain.handle(JOBS_CHANNELS.fetchDetails, async (_e, id: unknown) => {
    const ws = await workspace()
    const jobId = requireJobId(id)
    // A Jobright job's link becomes the employer's posting first while Jobright is connected (#146), so the
    // description comes from there.
    const link = linkDeps()
    if (await link.connected()) await resolveJobrightCopies(ws, jobId, link)
    return fetchDetails(ws, jobId, loadAndExtract, publicJson())
  })
  ipcMain.handle(JOBS_CHANNELS.addByUrl, async (_e, url: unknown) => {
    if (typeof url !== 'string' || url.length > 2000) throw new Error('Enter a job posting URL.')
    return addByUrl(await workspace(), url.trim(), loadAndExtract, publicJson())
  })
  ipcMain.handle(JOBS_CHANNELS.addPasted, async (_e, input: unknown) => addPasted(await workspace(), input))
  ipcMain.handle(JOBS_CHANNELS.update, async (_e, id: unknown, patch: unknown) => updateSavedJob(await workspace(), id, patch))
  ipcMain.handle(JOBS_CHANNELS.prefs, async () => readPrefs(await workspace()))
  ipcMain.handle(JOBS_CHANNELS.setPrefs, async (_e, patch: unknown) =>
    updatePrefs(await workspace(), normalizePrefsPatch(patch))
  )
}

import { JOB_ID_PATTERN, type Job } from '@shared/jobs-types'
import { updateJob } from './service'

export function requireJobId(id: unknown): string {
  if (typeof id !== 'string' || !JOB_ID_PATTERN.test(id)) throw new Error('Invalid job id.')
  return id
}

/**
 * `jobs:update`'s own path (the Board's move of a saved job: dismiss / restore), shared with
 * Claude's `huntgry_set_job_status` (#193): the same id check and the same write. Electron-free.
 */
export function updateSavedJob(workspace: string, id: unknown, patch: unknown): Promise<Job> {
  const p = (typeof patch === 'object' && patch !== null ? patch : {}) as Record<string, unknown>
  return updateJob(workspace, requireJobId(id), {
    dismissed: typeof p.dismissed === 'boolean' ? p.dismissed : undefined,
    tailored: p.tailored === true
  })
}


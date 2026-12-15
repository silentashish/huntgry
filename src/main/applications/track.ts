import type { ApplicationRecord, ApplicationTracking } from '@shared/applications-types'
import { resolveApplicationFolder } from './safe-path'
import { readApplication } from './scan'
import { updateTracking } from './tracking'

export function requireId(id: unknown): string {
  if (typeof id !== 'string' || id.length > 600) throw new Error('Invalid application id.')
  return id
}

export function requirePatch(input: unknown): Partial<ApplicationTracking> {
  if (typeof input !== 'object' || input === null) throw new Error('Invalid tracking update.')
  const allowed = ['status', 'appliedAt', 'notes', 'jobUrl', 'source']
  const patch: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(input)) {
    if (!allowed.includes(k)) continue
    if (typeof v !== 'string') throw new Error(`Invalid ${k}.`)
    patch[k] = v
  }
  return patch as Partial<ApplicationTracking>
}

/**
 * The Board's move of an application (and every other tracking edit from the renderer):
 * `applications:update-tracking`'s own path, shared with Claude's `huntgry_set_job_status`
 * (#193) so both run the same checks and write the same file. Electron-free.
 */
export async function updateApplicationTracking(workspace: string, id: unknown, patch: unknown): Promise<ApplicationRecord> {
  const folder = await resolveApplicationFolder(workspace, requireId(id))
  await updateTracking(folder, requirePatch(patch))
  return readApplication(workspace, folder)
}


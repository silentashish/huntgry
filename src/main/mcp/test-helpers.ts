import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Job } from '@shared/jobs-types'
import { profileSignals } from '@shared/job-relevance'
import { emptyProfile } from '@shared/master-profile'
import type { OpenOutcome, OpenTarget } from '@shared/mcp-types'
import { updateApplicationTracking } from '../applications/track'
import { scanApplications } from '../applications/scan'
import type { QueueState } from '@shared/queue-types'
import type { RunSummary } from '@shared/runner-types'
import { ProtocolError } from '@shared/remote'
import { AuditLog, auditFile } from '../remote/audit'
import type { DeviceStore } from '../remote/devices'
import { Gateway, MCP_CALLER, type GatewayServices } from '../remote/gateway'
import { job, queueState, run } from '../remote/test-helpers'
import type { McpBackend } from './tools'

/**
 * Fake desktop services for the MCP tests (#193): an in-memory queue, runs and jobs behind the
 * real `Gateway`, every service call recorded, and the decisions MCP must never reach (review
 * approve / rerun / discard / reject, pipeline start) recording too so a test can prove they
 * were not called. Tests only.
 */

export interface FakeDesktop {
  workspace: string
  services: GatewayServices
  gateway: Gateway
  backend: McpBackend
  /** Every service method called, as `area.method`. */
  calls: string[]
  jobs: Job[]
  queue: QueueState
  /** What `huntgry_open_job` asked the window to show, in order. */
  opened: OpenTarget[]
  /** Application ids Automation prepared (the Board's Ready to submit). */
  readyToSubmit: string[]
  /** What the fake window answers an open request with (default `opened`). */
  openOutcome: OpenOutcome
  /** Folder of the saved job `url:1`'s application (`backend-engineer/acme/url-1`). */
  acmeFolder: string
  runs: RunSummary[]
  now: { value: number }
  auditLines(): Promise<Record<string, unknown>[]>
  cleanup(): Promise<void>
}

/** A `DeviceStore` with no phones: all the gateway needs from it for local callers. */
const noPhones = { list: () => [], raiseLastSeq: () => undefined } as unknown as DeviceStore

export const RUN_ID = '20261214-101500-a1b2c3'
/** The application of saved job `url:1` (matched by posting URL), status generated: Ready to apply. */
export const ACME_APP = 'backend-engineer/acme/url-1'
/** An application with no saved job, status applied. */
export const OMEGA_APP = 'designer/omega/x9'

/** A real application folder: the markers `scanApplications` looks for, and optional tracking. */
async function application(workspace: string, id: string, title: string, url: string, tracking?: Record<string, unknown>): Promise<string> {
  const folder = join(workspace, ...id.split('/'))
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'job-description.md'), `# ${title}\n\n${url}\n`)
  await writeFile(join(folder, 'resume.pdf'), '%PDF-1.4\n')
  if (tracking) await writeFile(join(folder, 'huntgry.json'), JSON.stringify(tracking))
  return folder
}

export async function fakeDesktop(opts: { openAudit?: (workspace: string) => AuditLog } = {}): Promise<FakeDesktop> {
  const workspace = await mkdtemp(join(tmpdir(), 'huntgry-mcp-ws-'))
  const calls: string[] = []
  const opened: OpenTarget[] = []
  const acmeFolder = await application(workspace, ACME_APP, 'Backend Engineer', 'https://jobs.example.com/1')
  await application(workspace, OMEGA_APP, 'Product Designer', 'https://omega.example.com/9', { status: 'applied', appliedAt: '2026-12-01', notes: '' })
  const now = { value: Date.parse('2026-12-14T10:00:00.000Z') }
  const desk = {
    jobs: [job('url:1', { title: 'Backend Engineer', company: 'Acme', location: 'Berlin', salary: '€80k', tags: ['go'] }), job('indeed:2', { title: 'Data Engineer', company: 'Beta', tailoredAt: '2026-12-01T00:00:00.000Z' }), job('url:3', { title: 'Designer', company: 'Gamma', dismissed: true })],
    queue: queueState({ paused: false }),
    runs: [run({ id: RUN_ID, status: 'waiting' })],
    readyToSubmit: [] as string[],
    openOutcome: 'opened' as OpenOutcome
  }
  const record =
    <A extends unknown[], R>(name: string, body: (...args: A) => R) =>
    (...args: A): R => {
      calls.push(name)
      return body(...args)
    }
  const never = (name: string) =>
    record(name, async (): Promise<never> => {
      throw new Error(`${name} must not be called over MCP`)
    })
  const services: GatewayServices = {
    desktopName: 'Test Mac',
    appVersion: '0.1.0-test',
    workspace: async () => ({ path: workspace, id: 'a'.repeat(32), name: 'Job hunt' }),
    agents: async () => [
      { id: 'claude', ready: true },
      { id: 'codex', ready: false },
      { id: 'antigravity', ready: false }
    ],
    defaultAgent: async () => 'claude',
    queue: {
      state: record('queue.state', async () => desk.queue),
      setPaused: record('queue.setPaused', async (_w: string, paused: boolean) => (desk.queue = { ...desk.queue, paused })),
      cancel: never('queue.cancel'),
      retry: never('queue.retry'),
      enqueue: record('queue.enqueue', async (_w: string, input: { jobIds: string[] }) => {
        const known = input.jobIds.filter((id) => desk.jobs.some((j) => j.id === id))
        return { added: known.length, skipped: input.jobIds.filter((id) => !known.includes(id)).map((jobId) => ({ jobId, reason: 'Not a saved job.' })), state: desk.queue }
      }),
      reply: record('queue.reply', async () => null)
    },
    runs: {
      list: record('runs.list', async () => desk.runs),
      get: record('runs.get', async (_w: string, id: string) => {
        const found = desk.runs.find((r) => r.id === id)
        if (!found) throw new ProtocolError('invalid', 'No run with this id.')
        return { run: found, items: [{ kind: 'assistant', id: 'a1', text: 'Which city should the resume list?' }] as never }
      }),
      reply: record('runs.reply', async (_w: string, id: string): Promise<RunSummary> => ({ ...desk.runs.find((r) => r.id === id)!, status: 'running' })),
      stop: never('runs.stop'),
      finish: never('runs.finish')
    },
    jobs: {
      list: record('jobs.list', async () => desk.jobs),
      addUrl: record('jobs.addUrl', async (_w: string, url: string) => {
        const added = job('url:new', { title: 'Platform Engineer', company: 'Delta', url })
        desk.jobs = [added, ...desk.jobs]
        return added
      })
    },
    files: { resolve: never('files.resolve') },
    pipeline: {
      state: record('pipeline.state', async () => null),
      start: never('pipeline.start'),
      pause: never('pipeline.pause'),
      resume: never('pipeline.resume'),
      stop: never('pipeline.stop')
    },
    review: {
      list: record('review.list', async () => []),
      detail: record('review.detail', async () => {
        throw new ProtocolError('invalid', 'This result is no longer waiting for review.')
      }),
      approve: never('review.approve'),
      rerun: never('review.rerun'),
      discard: never('review.discard'),
      reject: never('review.reject'),
      unreviewed: record('review.unreviewed', async () => 2)
    },
    board: {
      snapshot: record('board.snapshot', async (w: string) => ({
        jobs: desk.jobs,
        applications: (await scanApplications(w)).applications,
        queue: desk.queue.items,
        readyToSubmit: desk.readyToSubmit,
        signals: profileSignals(emptyProfile())
      })),
      // The Board's own write (applications:update-tracking's path), then the refresh the app sends.
      setApplicationStatus: record('board.setApplicationStatus', async (w: string, id: string, status: string) => {
        await updateApplicationTracking(w, id, { status })
        calls.push('board.refresh')
      }),
      setJobDismissed: record('board.setJobDismissed', async (_w: string, id: string, dismissed: boolean) => {
        desk.jobs = desk.jobs.map((j) => (j.id === id ? { ...j, dismissed, ...(dismissed ? { dismissedAt: new Date(now.value).toISOString() } : {}) } : j))
        calls.push('board.refresh')
      }),
      open: record('board.open', async (target: OpenTarget): Promise<OpenOutcome> => {
        opened.push(target)
        return desk.openOutcome
      })
    },
    transcripts: () => true,
    resolveHost: async (host) => (host === 'jobs.example.com' ? ['93.184.216.34'] : ['127.0.0.1']),
    now: () => now.value
  }
  const gateway = new Gateway(services, noPhones, opts.openAudit)
  return {
    workspace,
    services,
    gateway,
    backend: {
      command: (name, args) => gateway.local(MCP_CALLER, name, args),
      jobDetail: (id) => gateway.localJobDetail(MCP_CALLER, id),
      board: () => gateway.localBoard(MCP_CALLER),
      move: (target, status) => gateway.localMove(MCP_CALLER, target, status),
      open: (target) => gateway.localOpen(MCP_CALLER, target)
    },
    opened,
    acmeFolder,
    get readyToSubmit() {
      return desk.readyToSubmit
    },
    set readyToSubmit(ids: string[]) {
      desk.readyToSubmit = ids
    },
    get openOutcome() {
      return desk.openOutcome
    },
    set openOutcome(outcome: OpenOutcome) {
      desk.openOutcome = outcome
    },
    calls,
    get jobs() {
      return desk.jobs
    },
    get queue() {
      return desk.queue
    },
    get runs() {
      return desk.runs
    },
    now,
    auditLines: async () =>
      (await readFile(auditFile(workspace), 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    cleanup: () => rm(workspace, { recursive: true, force: true })
  }
}

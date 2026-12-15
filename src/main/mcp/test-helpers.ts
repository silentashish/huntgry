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
import type { ApplySession, FillReport } from '@shared/apply-types'
import { pinnedApply, type ApplyServiceLike } from './apply-service'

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
  /** The fake apply service behind `pinnedApply` (#195). */
  apply: FakeApply
  now: { value: number }
  auditLines(): Promise<Record<string, unknown>[]>
  cleanup(): Promise<void>
}

/**
 * Values a fill report may carry that must never reach Claude (#195): contact details, address,
 * sponsorship and EEO answers, a draft, a suggestion and a reason line holding the user's text.
 */
export const PRIVATE_VALUES = ['ada@example.com', '+1 555 0100', '42 Fixture Street', 'Female', 'Requires H-1B sponsorship', 'My drafted motivation text', 'Suggested-Secret', 'hunter2', 'Lovelace', 'gh_ada_dom_id', 'Initech Labs'] as const

/** The fake session's private terms, as `ApplyService.privateTerms` names them. */
export const FIXTURE_TERMS = { profile: ['Ada Lovelace', 'ada@example.com', '+1 555 0100', '42 Fixture Street', 'Initech Labs'], answers: ['Female', 'Requires H-1B sponsorship', 'My drafted motivation text', 'Suggested-Secret'] }

/** A fill report as a Greenhouse-like page would produce it, with private values on every kind of line. */
export function fixtureReport(): FillReport {
  return {
    ats: 'greenhouse',
    url: 'https://boards.example.com/acme/jobs/1?token=abc',
    hasSubmitButton: true,
    step: 'form',
    stepTitle: null,
    fields: [
      { key: 'email', label: 'Email', kind: 'text', required: true, outcome: 'filled', value: 'ada@example.com' },
      { key: 'phone', label: 'Phone', kind: 'text', required: false, outcome: 'kept', value: '+1 555 0100', reason: 'You changed it; left as is. +1 555 0100' },
      { key: 'addressLine1', label: 'Address', kind: 'text', required: false, outcome: 'filled', value: '42 Fixture Street' },
      { key: 'resume', label: 'Resume/CV', kind: 'file', required: true, outcome: 'uploaded', value: 'resume.pdf' },
      { key: null, label: 'Gender', kind: 'select', required: false, outcome: 'filled', value: 'Female', fact: 'gender', fieldId: 'f-gender', question: 'gender', suggestedBy: 'saved' },
      { key: null, label: 'Will you now or in the future require sponsorship?', kind: 'textarea', required: true, outcome: 'filled', value: 'Requires H-1B sponsorship', fact: 'needsSponsorship', fieldId: 'f-sponsor', question: 'will you require sponsorship', suggestedBy: 'model' },
      { key: null, label: 'Why do you want to work here?', kind: 'textarea', required: true, outcome: 'filled', value: 'My drafted motivation text', fieldId: 'f-why', question: 'why work here', suggestedBy: 'draft', reason: 'AI draft' },
      { key: null, label: 'Are you authorized to work in the US?', kind: 'select', required: true, outcome: 'unmatched', fieldId: 'f-auth', question: 'authorized to work', fact: 'workAuthorized', options: ['Yes', 'No'], suggestion: 'Suggested-Secret', suggestedBy: 'model' },
      { key: null, label: 'Veteran status', kind: 'radio', required: false, outcome: 'skipped-unsupported', fieldId: 'f-vet', question: 'veteran status', fact: 'veteranStatus', options: ['I am a protected veteran', 'I am not a protected veteran', 'I decline'] },
      { key: null, label: 'Create a password', kind: 'text', required: true, outcome: 'unmatched', fieldId: 'f-pass', question: 'create a password', value: 'hunter2' },
      { key: 'coverLetter', label: 'Cover letter', kind: 'file', required: false, outcome: 'skipped-no-value', reason: 'No cover.pdf' },
      // Page text carrying the applicant's data: a dropdown's label naming its selection, an option quoting the
      // address, a label naming the employer from the profile, a DOM id in the field id.
      { key: null, label: 'Pronouns Female selected', kind: 'combobox', required: false, outcome: 'kept', value: 'Female', fieldId: 'gh_ada_dom_id', question: 'pronouns' },
      { key: null, label: 'Mailing address', kind: 'radio', required: true, outcome: 'unmatched', fieldId: 'gh_ada_dom_id_2', question: 'mailing address', options: ['Use 42 Fixture Street', 'Enter another address'] },
      { key: null, label: 'Do you still work at Initech Labs? Reach Ada Lovelace at lovelace@example.org', kind: 'text', required: false, outcome: 'unmatched', fieldId: 'f-still', question: 'still work at' }
    ]
  }
}

export interface FakeApply {
  service: ApplyServiceLike
  /** `apply.*` service calls, in order, with what was passed. */
  calls: { name: string; args: unknown[] }[]
  session: ApplySession | null
  /** The workspace the fake session belongs to (default: the fake desktop's). */
  sessionWorkspace: string
  /** What the window answers a show request with. */
  showOutcome: OpenOutcome
  shown: number
}

function fakeApply(workspace: string, record: (name: string, args: unknown[]) => void): FakeApply {
  const state: FakeApply = {
    service: null as unknown as ApplyServiceLike,
    calls: [],
    session: null,
    sessionWorkspace: workspace,
    showOutcome: 'opened',
    shown: 0
  }
  let n = 0
  const require = (id: string) => {
    if (!state.session || state.session.id !== id) throw new Error('This apply session has ended. Press Apply again.')
    return state.session
  }
  const log = (name: string, args: unknown[]) => {
    state.calls.push({ name, args })
    record(name, args)
  }
  state.service = {
    current: () => state.session,
    workspaceOf: (id) => (state.session && (id === undefined || id === state.session.id) ? state.sessionWorkspace : null),
    privateTerms: (id) => (state.session?.id === id ? FIXTURE_TERMS : { profile: [], answers: [] }),
    start: async (applicationId, ws) => {
      log('apply.start', [applicationId, ws])
      n += 1
      state.session = { id: `0000000${n}-0000-4000-8000-000000000000`.slice(-36), applicationId, title: 'Backend Engineer · Acme', tabId: 't1', applyUrl: 'https://boards.example.com/acme/jobs/1?token=abc', ats: 'greenhouse', status: 'filled', report: fixtureReport(), hasCover: false, message: 'Filling failed: the page said Lovelace is already registered', step: { kind: 'form', title: 'My Information — Ada Lovelace' } }
      state.sessionWorkspace = workspace
      return state.session
    },
    fill: async (id) => {
      log('apply.fill', [id])
      return require(id)
    },
    answer: async (id, fieldId, value) => {
      log('apply.answer', [id, fieldId, value])
      const s = require(id)
      const field = s.report?.fields.find((f) => f.fieldId === fieldId)
      if (!field?.question) throw new Error('That question is no longer on the page. Press Fill again.')
      if ((field.kind === 'select' || field.kind === 'radio') && !(field.options ?? []).includes(value)) throw new Error('Pick one of the options the page offers.')
      state.session = { ...s, report: { ...s.report!, fields: s.report!.fields.map((f) => (f.fieldId === fieldId ? { ...f, outcome: 'filled', value } : f)) } }
      return state.session
    },
    cancel: (id) => {
      log('apply.cancel', [id])
      if (state.session?.id === id) state.session = null
    }
  }
  return state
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
  const apply = fakeApply(workspace, (name) => calls.push(name))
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
    apply: pinnedApply(
      apply.service,
      async () => workspace,
      async () => {
        apply.shown += 1
        return apply.showOutcome
      }
    ),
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
      open: (target) => gateway.localOpen(MCP_CALLER, target),
      applyStatus: (question) => gateway.localApplyStatus(MCP_CALLER, question),
      apply: (action, args) => gateway.localApply(MCP_CALLER, action, args)
    },
    apply,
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

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Job } from '@shared/jobs-types'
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
  runs: RunSummary[]
  now: { value: number }
  auditLines(): Promise<Record<string, unknown>[]>
  cleanup(): Promise<void>
}

/** A `DeviceStore` with no phones: all the gateway needs from it for local callers. */
const noPhones = { list: () => [], raiseLastSeq: () => undefined } as unknown as DeviceStore

export const RUN_ID = '20261214-101500-a1b2c3'

export async function fakeDesktop(opts: { openAudit?: (workspace: string) => AuditLog } = {}): Promise<FakeDesktop> {
  const workspace = await mkdtemp(join(tmpdir(), 'huntgry-mcp-ws-'))
  const calls: string[] = []
  const now = { value: Date.parse('2026-12-14T10:00:00.000Z') }
  const desk = {
    jobs: [job('url:1', { title: 'Backend Engineer', company: 'Acme', location: 'Berlin', salary: '€80k', tags: ['go'] }), job('indeed:2', { title: 'Data Engineer', company: 'Beta', tailoredAt: '2026-12-01T00:00:00.000Z' }), job('url:3', { title: 'Designer', company: 'Gamma', dismissed: true })],
    queue: queueState({ paused: false }),
    runs: [run({ id: RUN_ID, status: 'waiting' })]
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
    transcripts: () => true,
    resolveHost: async (host) => (host === 'jobs.example.com' ? ['93.184.216.34'] : ['127.0.0.1']),
    now: () => now.value
  }
  const gateway = new Gateway(services, noPhones, opts.openAudit)
  return {
    workspace,
    services,
    gateway,
    backend: { command: (name, args) => gateway.local(MCP_CALLER, name, args), jobs: () => gateway.localJobs(MCP_CALLER), job: (id) => gateway.localJob(MCP_CALLER, id) },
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

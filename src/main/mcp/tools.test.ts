import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { job } from '../remote/test-helpers'
import { fakeDesktop, RUN_ID, type FakeDesktop } from './test-helpers'
import { DESCRIPTION_CHARS, TOOL_NAMES, filterJobs, projectJobDetail, registerTools, type McpBackend } from './tools'

/**
 * The MCP tool layer (#193) against the real gateway and fake desktop services, over the SDK's
 * in-memory transport: names, annotations and input schemas; every tool's text and structured
 * content; errors as tool errors with the app's messages.
 */

let d: FakeDesktop
let client: Client

beforeEach(async () => {
  d = await fakeDesktop()
  const server = new McpServer({ name: 'huntgry', version: 'test' })
  registerTools(server, d.backend)
  const [a, b] = InMemoryTransport.createLinkedPair()
  client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
})
afterEach(async () => {
  await client.close()
  await d.cleanup()
})

const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<CallToolResult>
const text = (r: CallToolResult): string => (r.content[0] as { text: string }).text

describe('tool list', () => {
  it('lists exactly the v1 tools with correct annotations', async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort())
    const reads = ['huntgry_status', 'huntgry_list_jobs', 'huntgry_get_job', 'huntgry_list_runs', 'huntgry_get_run', 'huntgry_queue', 'huntgry_list_reviews', 'huntgry_get_review']
    for (const t of tools) {
      const a = t.annotations!
      expect(a.destructiveHint, t.name).toBe(false)
      if (reads.includes(t.name)) expect(a, t.name).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false })
      else expect(a.readOnlyHint, t.name).toBe(false)
      expect(t.description, t.name).toBeTruthy()
      expect(t.inputSchema.type).toBe('object')
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))
    expect(byName.huntgry_tailor_job.annotations).toMatchObject({ idempotentHint: false, openWorldHint: true })
    expect(byName.huntgry_add_job_by_url.annotations).toMatchObject({ idempotentHint: false, openWorldHint: true })
    expect(byName.huntgry_queue_pause.annotations).toMatchObject({ idempotentHint: true, openWorldHint: false })
    expect(byName.huntgry_tailor_job.inputSchema.required).toEqual(['jobIds'])
    expect(byName.huntgry_reply_to_run.inputSchema.required).toEqual(expect.arrayContaining(['runId', 'text']))
    expect(Object.keys(byName.huntgry_list_jobs.inputSchema.properties ?? {}).sort()).toEqual(['limit', 'query', 'status'])
  })

  it('offers no review decision, pipeline, cancel, stop or delete tool', async () => {
    const { tools } = await client.listTools()
    for (const t of tools) expect(t.name).not.toMatch(/approve|rerun|re_run|discard|reject|pipeline|cancel|stop|delete|remove|finish|apply|submit/)
  })
})

describe('read tools', () => {
  it('huntgry_status', async () => {
    const r = await call('huntgry_status')
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('workspace "Job hunt"')
    expect(text(r)).toContain('Results waiting for review: 2.')
    expect(r.structuredContent).toMatchObject({ review: { unreviewed: 2 }, desktop: { name: 'Test Mac' } })
  })

  it('huntgry_list_jobs filters by status and text and limits', async () => {
    const active = await call('huntgry_list_jobs')
    expect((active.structuredContent as { total: number }).total).toBe(2)
    expect(text(active)).toContain('Backend Engineer · Acme · Berlin [url:1]')
    expect(text(active)).not.toContain('Designer')
    const dismissed = await call('huntgry_list_jobs', { status: 'dismissed' })
    expect((dismissed.structuredContent as { jobs: { id: string }[] }).jobs.map((j) => j.id)).toEqual(['url:3'])
    const query = await call('huntgry_list_jobs', { status: 'all', query: 'beta', limit: 5 })
    expect((query.structuredContent as { jobs: { id: string; tailored?: boolean }[] }).jobs).toEqual([expect.objectContaining({ id: 'indeed:2', tailored: true })])
    const limited = await call('huntgry_list_jobs', { status: 'all', limit: 1 })
    expect(text(limited)).toContain('3 job(s) match, showing 1')
    // The schema refuses a bad status before anything runs.
    const bad = await call('huntgry_list_jobs', { status: 'applied' })
    expect(bad.isError).toBe(true)
  })

  it('huntgry_get_job returns the posting, marks the description as data, and errors for an unknown id', async () => {
    const r = await call('huntgry_get_job', { jobId: 'url:1' })
    expect(r.structuredContent).toMatchObject({ id: 'url:1', url: 'https://jobs.example.com/1', salary: '€80k', tags: ['go'], descriptionComplete: true })
    expect(text(r)).toContain('<job-description>\nMARKER_DESCRIPTION Build APIs.\n</job-description>')
    const missing = await call('huntgry_get_job', { jobId: 'url:nope' })
    expect(missing.isError).toBe(true)
    expect(text(missing)).toBe('No saved job has this id. List the jobs with huntgry_list_jobs.')
  })

  it('huntgry_list_runs and huntgry_get_run (with its transcript, never params or folders)', async () => {
    const runs = await call('huntgry_list_runs')
    expect(text(runs)).toContain(`[${RUN_ID}]`)
    const r = await call('huntgry_get_run', { runId: RUN_ID })
    expect(text(r)).toContain('status waiting')
    expect(text(r)).toContain('[agent] Which city should the resume list?')
    expect(text(r)).toContain('use huntgry_reply_to_run')
    const json = JSON.stringify(r)
    for (const marker of ['MARKER_JOB_DESCRIPTION', 'MARKER_OUTPUT_FOLDER', 'MARKER_SESSION', 'MARKER_NOTES', d.workspace]) expect(json).not.toContain(marker)
  })

  it('huntgry_queue and huntgry_list_reviews', async () => {
    const q = await call('huntgry_queue')
    expect(text(q)).toMatch(/^Queue: running, 1 item\(s\), up to 2 at a time\./)
    expect(JSON.stringify(q)).not.toContain('MARKER_PENDING_REPLY')
    const reviews = await call('huntgry_list_reviews')
    expect(text(reviews)).toBe('No results are waiting for review.')
  })

  it('huntgry_get_review answers the review service’s refusal as a tool error with its message', async () => {
    const r = await call('huntgry_get_review', { applicationId: 'eng/acme/1' })
    expect(r.isError).toBe(true)
    expect(text(r)).toBe('This result is no longer waiting for review.')
    expect(r.structuredContent).toEqual({ error: { code: 'invalid', message: 'This result is no longer waiting for review.' } })
  })
})

describe('write tools', () => {
  it('huntgry_add_job_by_url saves a public posting and refuses a private one', async () => {
    const r = await call('huntgry_add_job_by_url', { url: 'https://jobs.example.com/9' })
    expect(text(r)).toBe('Saved: Platform Engineer · Delta · Remote [url:new]')
    const refused = await call('huntgry_add_job_by_url', { url: 'http://127.0.0.1:8080/admin' })
    expect(refused.isError).toBe(true)
  })

  it('huntgry_tailor_job enqueues with the defaults and reports skipped jobs', async () => {
    const r = await call('huntgry_tailor_job', { jobIds: ['url:1', 'url:unknown'], notes: 'Lead with Go.' })
    expect(r.isError).toBeFalsy()
    expect(text(r)).toContain('Queued 1 job(s) for tailoring.')
    expect(text(r)).toContain('Skipped url:unknown: Not a saved job.')
    const again = await call('huntgry_tailor_job', { jobIds: ['indeed:2'] })
    expect(again.isError).toBe(true)
    expect(text(again)).toMatch(/^Wait \d+ s before starting more jobs\.$/)
  })

  it('huntgry_queue_pause / resume and huntgry_reply_to_run', async () => {
    expect(text(await call('huntgry_queue_pause'))).toMatch(/^Queue: paused/)
    expect(text(await call('huntgry_queue_resume'))).toMatch(/^Queue: running/)
    const reply = await call('huntgry_reply_to_run', { runId: RUN_ID, text: 'Berlin' })
    expect(text(reply)).toMatch(/^Reply sent\./)
    expect(reply.structuredContent).toMatchObject({ run: { id: RUN_ID, status: 'running' }, held: false })
    const lines = await d.auditLines()
    expect(lines.filter((l) => !l.started).map((l) => [l.deviceId, l.name, l.ok])).toEqual([
      ['claude-mcp', 'queue.setPaused', true],
      ['claude-mcp', 'queue.setPaused', true],
      ['claude-mcp', 'run.reply', true]
    ])
  })
})

describe('a held reply', () => {
  it('says the reply is queued when the queue holds it for a free slot', async () => {
    d.services.queue.reply = async () => 'held'
    const reply = await call('huntgry_reply_to_run', { runId: RUN_ID, text: 'Berlin' })
    expect(reply.isError).toBeFalsy()
    expect(text(reply)).toMatch(/^Reply queued: the run continues with it when the queue has a free slot\./)
    expect(reply.structuredContent).toMatchObject({ run: { id: RUN_ID, status: 'waiting' }, held: true })
    expect(d.calls).not.toContain('runs.reply')
  })
})

describe('review ids', () => {
  it('a long application id from huntgry_list_reviews works in huntgry_get_review (up to LIMITS.applicationIdChars)', async () => {
    const long = `engineer/${'acme-'.repeat(60)}/url-1`
    expect(long.length).toBeGreaterThan(128)
    const review = { applicationId: long, runId: RUN_ID, title: 'Engineer · Acme', reviewNotes: null, openGaps: [], proposedReframings: [], verify: { ok: true, report: '' }, artifacts: [], revision: 'r1' }
    const backend: McpBackend = {
      command: async (name, args) => {
        if (name === 'review.list') return { items: [{ applicationId: long, runId: RUN_ID, title: 'Engineer · Acme', openGaps: 0, finishedAt: '2026-12-14T00:00:00.000Z' }] }
        if (name === 'review.get' && (args as { applicationId: string }).applicationId === long) return review
        throw new Error(`unexpected ${name}`)
      },
      jobs: async () => [],
      job: async () => {
        throw new Error('unexpected job')
      }
    }
    const server = new McpServer({ name: 'huntgry', version: 'test' })
    registerTools(server, backend)
    const [a, b] = InMemoryTransport.createLinkedPair()
    const c = new Client({ name: 'test', version: '1' })
    await Promise.all([server.connect(a), c.connect(b)])
    const list = (await c.callTool({ name: 'huntgry_list_reviews', arguments: {} })) as CallToolResult
    const id = (list.structuredContent as { items: { applicationId: string }[] }).items[0].applicationId
    const detail = (await c.callTool({ name: 'huntgry_get_review', arguments: { applicationId: id } })) as CallToolResult
    expect(detail.isError).toBeFalsy()
    expect(detail.structuredContent).toMatchObject({ applicationId: long, revision: 'r1' })
    const tooLong = (await c.callTool({ name: 'huntgry_get_review', arguments: { applicationId: 'x'.repeat(601) } })) as CallToolResult
    expect(tooLong.isError).toBe(true)
    await c.close()
  })
})

describe('helpers', () => {
  it('filterJobs keeps the Jobs page order', () => {
    const jobs = [job('url:a', { title: 'A' }), job('url:b', { title: 'B', dismissed: true }), job('url:c', { title: 'C', tailoredAt: 'x' })]
    expect(filterJobs(jobs, 'active', undefined).map((j) => j.id)).toEqual(['url:a', 'url:c'])
    expect(filterJobs(jobs, 'not-tailored', undefined).map((j) => j.id)).toEqual(['url:a'])
    expect(filterJobs(jobs, 'all', '  b ').map((j) => j.id)).toEqual(['url:b'])
  })

  it('projectJobDetail cuts a long description', () => {
    const d = projectJobDetail(job('url:a', { description: 'x'.repeat(DESCRIPTION_CHARS + 10) }))
    expect(d.description).toHaveLength(DESCRIPTION_CHARS)
    expect(d.descriptionTruncated).toBe(true)
  })
})

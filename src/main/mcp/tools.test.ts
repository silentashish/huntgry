import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { job } from '../remote/test-helpers'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ACME_APP, OMEGA_APP, fakeDesktop, RUN_ID, type FakeDesktop } from './test-helpers'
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
    const reads = ['huntgry_status', 'huntgry_list_jobs', 'huntgry_get_job', 'huntgry_list_runs', 'huntgry_get_run', 'huntgry_queue', 'huntgry_list_reviews', 'huntgry_get_review', 'huntgry_list_applications', 'huntgry_apply_status']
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
    expect(Object.keys(byName.huntgry_list_jobs.inputSchema.properties ?? {}).sort()).toEqual(['boardStatus', 'limit', 'query', 'status'])
    expect(byName.huntgry_list_applications.annotations).toMatchObject({ readOnlyHint: true })
    expect(byName.huntgry_set_job_status.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    expect(byName.huntgry_set_job_status.inputSchema.required).toEqual(['status'])
    expect(byName.huntgry_open_job.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    // Every tool that acts on a picked item tells Claude to confirm the pick from the numbered list first.
    for (const name of ['huntgry_set_job_status', 'huntgry_open_job', 'huntgry_tailor_job', 'huntgry_reply_to_run']) expect(byName[name].description, name).toContain('confirm which item they mean')
  })

  it('offers no review decision, pipeline, cancel, stop or delete tool', async () => {
    const { tools } = await client.listTools()
    // #195's Apply tools end the apply session (the tab stays), never anything else.
    const applyTools = ['huntgry_apply_start', 'huntgry_apply_status', 'huntgry_apply_answer', 'huntgry_apply_refill', 'huntgry_apply_cancel']
    for (const t of tools.filter((t) => !applyTools.includes(t.name))) expect(t.name).not.toMatch(/approve|rerun|re_run|discard|reject|pipeline|cancel|stop|delete|remove|finish|apply|submit/)
    for (const t of tools) expect(t.name).not.toMatch(/submit|sign_?in|login|password|credential|navigate|url_open|fact|forget|setting|remember/)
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
      jobDetail: async () => {
        throw new Error('unexpected job')
      },
      board: async () => {
        throw new Error('unexpected board')
      },
      move: async () => {
        throw new Error('unexpected move')
      },
      open: async () => {
        throw new Error('unexpected open')
      },
      applyStatus: async () => {
        throw new Error('unexpected apply status')
      },
      apply: async () => {
        throw new Error('unexpected apply')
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

describe('Board status (#193 added scope, AC 7)', () => {
  it('huntgry_list_jobs numbers the jobs and shows each one’s Board status, applied date and match score', async () => {
    const r = await call('huntgry_list_jobs', { status: 'all' })
    const jobs = (r.structuredContent as { jobs: { n: number; id: string; board: { boardStatus: string; columnLabel: string; applicationId?: string; matchScore?: number } }[] }).jobs
    expect(jobs.map((j) => [j.n, j.id, j.board.boardStatus, j.board.columnLabel])).toEqual([
      [1, 'url:1', 'generated', 'Ready to apply'],
      [2, 'indeed:2', 'not-started', 'To do'],
      // Dismissed, no application: not started (AC 7), its card in Archived.
      [3, 'url:3', 'not-started', 'Archived']
    ])
    expect(jobs[0].board.applicationId).toBe(ACME_APP)
    expect(typeof jobs[0].board.matchScore).toBe('number')
    expect(text(r)).toMatch(/^1\. Backend Engineer · Acme · Berlin \[url:1\]\n {3}Ready to apply · match ≈?\d+/m)
    expect(text(r)).toMatch(/^2\. Data Engineer/m)
  })

  it('the boardStatus filter', async () => {
    const ids = async (boardStatus: string) => ((await call('huntgry_list_jobs', { boardStatus })).structuredContent as { jobs: { id: string }[] }).jobs.map((j) => j.id)
    expect(await ids('generated')).toEqual(['url:1'])
    expect(await ids('not-started')).toEqual(['indeed:2', 'url:3'])
    expect(await ids('archived')).toEqual([])
    expect(await ids('applied')).toEqual([])
  })

  it('huntgry_get_job carries the Board line', async () => {
    const r = await call('huntgry_get_job', { jobId: 'url:1' })
    expect(text(r)).toContain(`Board: Ready to apply`)
    expect(text(r)).toContain(`[application ${ACME_APP}]`)
    expect(r.structuredContent).toMatchObject({ board: { boardStatus: 'generated', applicationId: ACME_APP } })
  })

  it('huntgry_list_applications is the Board, column by column, numbered, with an application that has no saved job', async () => {
    const r = await call('huntgry_list_applications')
    const columns = (r.structuredContent as { columns: { id: string; cards: { n: number; title: string; appliedAt?: string; applicationId?: string; jobId?: string }[] }[] }).columns
    const where = Object.fromEntries(columns.flatMap((c) => c.cards.map((card) => [card.jobId ?? card.applicationId, [c.id, card.n]])))
    expect(where['url:1']?.[0]).toBe('ready')
    expect(where['indeed:2']?.[0]).toBe('todo')
    expect(where[OMEGA_APP]?.[0]).toBe('applied')
    expect(columns.find((c) => c.id === 'applied')!.cards[0]).toMatchObject({ applicationId: OMEGA_APP, appliedAt: '2026-12-01' })
    expect(text(r)).toMatch(/^Applied \(1\):\n\d+\. Product Designer · Omega \[application designer\/omega\/x9\] · applied 2026-12-01/m)
    // Numbers run 1…n over the cards the job tools can pick; a queue item whose saved job is gone has none.
    const numbers = columns.flatMap((c) => c.cards.map((card) => card.n)).filter((x) => x !== null)
    expect(numbers).toEqual(numbers.map((_, i) => i + 1))
    const orphan = columns.find((c) => c.id === 'tailoring')!.cards[0] as { n: number | null; queueItemId?: string }
    expect(orphan).toMatchObject({ n: null, queueItemId: 'q-20260930-010203-a1b2c3' })
    expect(text(r)).toMatch(/^- Engineer · Acme \[queue item q-20260930-010203-a1b2c3; no saved job\]/m)
    expect(text(r)).not.toContain('undefined')
  })
})

describe('huntgry_set_job_status (AC 8)', () => {
  const tracking = async () => JSON.parse(await readFile(join(d.acmeFolder, 'huntgry.json'), 'utf8')) as Record<string, unknown>

  it('moves an application like the Board: the same huntgry.json fields, applied date set, audited, the Board refreshed', async () => {
    const r = await call('huntgry_set_job_status', { jobId: 'url:1', status: 'applied' })
    expect(r.isError).toBeFalsy()
    const today = new Date().toISOString().slice(0, 10)
    expect(text(r)).toBe(`Moved Backend Engineer · Acme from Ready to apply to Applied. Applied ${today}.`)
    const t = await tracking()
    expect(Object.keys(t).sort()).toEqual(['appliedAt', 'notes', 'status', 'statusChangedAt'])
    expect(t).toMatchObject({ status: 'applied', appliedAt: today, notes: '' })
    expect(d.calls).toContain('board.setApplicationStatus')
    expect(d.calls).toContain('board.refresh')
    const lines = await d.auditLines()
    expect(lines.map((l) => [l.deviceId, l.name, l.started ? 'started' : l.ok])).toEqual([
      ['claude-mcp', 'board.move', 'started'],
      ['claude-mcp', 'board.move', true]
    ])
    expect(lines[0].detail).toEqual({ jobId: 'url:1', applicationId: ACME_APP, from: 'ready', to: 'applied' })

    // Idempotent: again is no write and no audit entry.
    const again = await call('huntgry_set_job_status', { jobId: 'url:1', status: 'applied' })
    expect(again.structuredContent).toMatchObject({ changed: false })
    expect(text(again)).toBe('Backend Engineer · Acme is already in Applied; nothing changed.')
    expect(await d.auditLines()).toHaveLength(2)

    const interviewing = await call('huntgry_set_job_status', { jobId: 'url:1', status: 'interviewing' })
    expect(interviewing.isError).toBeFalsy()
    expect((await tracking()).appliedAt).toBe(today)
  })

  it('refuses a move the Board refuses, with the columns it can go to (audited)', async () => {
    await call('huntgry_set_job_status', { jobId: 'url:1', status: 'applied' })
    const back = await call('huntgry_set_job_status', { jobId: 'url:1', status: 'not-started' })
    expect(back.isError).toBe(true)
    expect(text(back)).toBe('On the Board, "Backend Engineer" cannot move from Applied to To do. It can move to: Ready to apply, Interviewing, Offer, Rejected, Archived.')
    const saved = await call('huntgry_set_job_status', { jobId: 'indeed:2', status: 'applied' })
    expect(text(saved)).toBe('On the Board, "Data Engineer" cannot move from To do to Applied. It can move to: Archived.')
    const lines = await d.auditLines()
    expect(lines.filter((l) => !l.started && l.ok === false).map((l) => l.name)).toEqual(['board.move', 'board.move'])
  })

  it('a card Automation prepared (Ready to submit) can only be archived or rejected, like on the Board', async () => {
    d.readyToSubmit = [ACME_APP]
    const r = await call('huntgry_set_job_status', { jobId: 'url:1', status: 'applied' })
    expect(text(r)).toBe('On the Board, "Backend Engineer" cannot move from Ready to submit to Applied. It can move to: Rejected, Archived.')
  })

  it('archives and restores a saved job with no application (the Board’s dismiss)', async () => {
    expect(text(await call('huntgry_set_job_status', { jobId: 'indeed:2', status: 'archived' }))).toBe('Moved Data Engineer · Beta from To do to Archived.')
    expect(d.jobs.find((j) => j.id === 'indeed:2')!.dismissed).toBe(true)
    expect(text(await call('huntgry_set_job_status', { jobId: 'url:3', status: 'not-started' }))).toBe('Moved Designer · Gamma from Archived to To do.')
    expect(d.jobs.find((j) => j.id === 'url:3')!.dismissed).toBe(false)
  })

  it('moves an application with no saved job by its application id', async () => {
    const r = await call('huntgry_set_job_status', { applicationId: OMEGA_APP, status: 'interviewing' })
    expect(text(r)).toBe('Moved Product Designer · Omega from Applied to Interviewing.')
  })

  it('refuses unknown jobs, applications and statuses with the app’s messages', async () => {
    expect(text(await call('huntgry_set_job_status', { jobId: 'url:nope', status: 'applied' }))).toBe('No saved job has this id. List the jobs with huntgry_list_jobs.')
    expect(text(await call('huntgry_set_job_status', { applicationId: 'a/b/c', status: 'applied' }))).toBe('No application has this id. List them with huntgry_list_applications.')
    expect(text(await call('huntgry_set_job_status', { status: 'applied' }))).toBe('Give a saved job id or an application id (one of them).')
    expect((await call('huntgry_set_job_status', { jobId: 'url:1', status: 'hired' })).isError).toBe(true)
    // Past the schema, the gateway refuses it too.
    await expect(d.gateway.localMove({ id: 'claude-mcp', name: 'Claude (MCP)' }, { jobId: 'url:1' }, 'hired')).rejects.toThrow('Unknown status. Use one of: not-started, generated, applied, interviewing, offer, rejected, archived.')
  })
})

describe('huntgry_open_job (AC 9)', () => {
  it('opens a job with an application on the Board, and a saved job in the Saved drawer', async () => {
    const board = await call('huntgry_open_job', { jobId: 'url:1' })
    expect(text(board)).toBe('Opened Backend Engineer · Acme in Huntgry (its card on the Board).')
    d.now.value += 2_000
    const saved = await call('huntgry_open_job', { jobId: 'indeed:2' })
    expect(text(saved)).toBe('Opened Data Engineer · Beta in Huntgry (its drawer on Jobs → Saved).')
    d.now.value += 2_000
    await call('huntgry_open_job', { applicationId: OMEGA_APP })
    expect(d.opened).toEqual([
      { page: 'board', applicationId: ACME_APP },
      { page: 'jobs', jobId: 'indeed:2' },
      { page: 'board', applicationId: OMEGA_APP }
    ])
    d.now.value += 2_000
    const missing = await call('huntgry_open_job', { jobId: 'url:nope' })
    expect(missing.isError).toBe(true)
    expect(d.opened).toHaveLength(3)
  })
})

describe('review round 2', () => {
  it('an unknown status reaches the handler: the app’s message, recorded as a refused move', async () => {
    const r = await call('huntgry_set_job_status', { jobId: 'url:1', status: 'hired' })
    expect(r.isError).toBe(true)
    expect(text(r)).toBe('Unknown status. Use one of: not-started, generated, applied, interviewing, offer, rejected, archived.')
    expect((await d.auditLines()).map((l) => [l.deviceId, l.name, l.ok])).toEqual([['claude-mcp', 'board.move', false]])
    // The allowed values are still advertised.
    const tool = (await client.listTools()).tools.find((t) => t.name === 'huntgry_set_job_status')!
    expect(JSON.stringify(tool.inputSchema.properties!.status)).toContain('"interviewing"')
  })

  it('huntgry_get_job is one read from one snapshot', async () => {
    const before = d.calls.length
    await call('huntgry_get_job', { jobId: 'url:1' })
    expect(d.calls.slice(before)).toEqual(['board.snapshot'])
    // With one read left in the budget, it still answers.
    for (let i = 0; i < 29; i++) await d.gateway.localJobs({ id: 'claude-mcp', name: 'Claude (MCP)' }).catch(() => null)
    d.now.value += 61_000
    for (let i = 0; i < 29; i++) await call('huntgry_queue')
    const last = await call('huntgry_get_job', { jobId: 'url:1' })
    expect(last.isError).toBeFalsy()
  })

  it('a desktop-valid saved job id longer than 64 characters round-trips through list, get, status and open', async () => {
    const long = `url:${'a'.repeat(150)}`
    d.jobs.push(job(long, { title: 'Long Id Engineer', company: 'Zeta' }))
    const listed = ((await call('huntgry_list_jobs', { query: 'Long Id' })).structuredContent as { jobs: { id: string }[] }).jobs.map((j) => j.id)
    expect(listed).toEqual([long])
    expect((await call('huntgry_get_job', { jobId: long })).isError).toBeFalsy()
    expect(text(await call('huntgry_set_job_status', { jobId: long, status: 'archived' }))).toBe('Moved Long Id Engineer · Zeta from To do to Archived.')
    expect(text(await call('huntgry_open_job', { jobId: long }))).toBe('Opened Long Id Engineer · Zeta in Huntgry (its drawer on Jobs → Saved).')
  })

  it('a dismissed saved job with no application is not-started in Archived, and not-started restores it', async () => {
    const before = ((await call('huntgry_get_job', { jobId: 'url:3' })).structuredContent as { board: { boardStatus: string; column: string } }).board
    expect(before).toMatchObject({ boardStatus: 'not-started', column: 'archived' })
    expect(text(await call('huntgry_set_job_status', { jobId: 'url:3', status: 'not-started' }))).toBe('Moved Designer · Gamma from Archived to To do.')
  })

  it('huntgry_open_job reports what the window did, answers a repeat without repeating it, and has its own cooldown', async () => {
    d.openOutcome = 'pending'
    expect(text(await call('huntgry_open_job', { jobId: 'indeed:2' }))).toBe('Huntgry is asking you to confirm leaving unsaved changes; Data Engineer · Beta opens (its drawer on Jobs → Saved) only if you confirm.')
    const again = await call('huntgry_open_job', { jobId: 'indeed:2' })
    expect(text(again)).toMatch(/\(Already asked a moment ago; not sent again\.\)$/)
    expect(d.opened).toHaveLength(1)
    const other = await call('huntgry_open_job', { jobId: 'url:1' })
    expect(text(other)).toBe('One window change every 2 s. Wait a moment, then open the job again.')
    d.now.value += 2_000
    d.openOutcome = 'busy'
    expect(text(await call('huntgry_open_job', { jobId: 'url:1' }))).toBe('Huntgry is showing a confirmation already, so nothing was opened. Answer it in the app, then ask again.')
    d.now.value += 2_000
    d.openOutcome = 'unconfirmed'
    expect(text(await call('huntgry_open_job', { applicationId: OMEGA_APP }))).toBe('Asked Huntgry to open Product Designer · Omega (its card on the Board), but the window did not confirm it (is a workspace open?).')
    // An unconfirmed request is sent again when repeated (it may not have arrived).
    d.openOutcome = 'opened'
    d.now.value += 2_000
    expect(text(await call('huntgry_open_job', { applicationId: OMEGA_APP }))).toBe('Opened Product Designer · Omega in Huntgry (its card on the Board).')
  })

  it('opening does not spend the read budget', async () => {
    for (let i = 0; i < 30; i++) await call('huntgry_queue')
    expect(text(await call('huntgry_queue'))).toBe('At most 30 reads per minute.')
    expect(text(await call('huntgry_open_job', { jobId: 'indeed:2' }))).toBe('Opened Data Engineer · Beta in Huntgry (its drawer on Jobs → Saved).')
  })

  it('a move whose Board read-back fails is still a done move, audited as ok', async () => {
    const snapshot = d.services.board!.snapshot
    let calls = 0
    d.services.board!.snapshot = async (w) => {
      // planned (1), re-checked after the write-ahead entry (2), read back after the write (3): fails.
      if (++calls === 3) throw new Error('the workspace changed')
      return snapshot(w)
    }
    const r = await call('huntgry_set_job_status', { jobId: 'url:1', status: 'applied' })
    expect(r.isError).toBeFalsy()
    expect(text(r)).toBe('Moved Backend Engineer · Acme from Ready to apply to Applied. (The move is saved; the Board could not be read back to show it.)')
    expect(r.structuredContent).toMatchObject({ changed: true, refreshed: false, after: { boardStatus: 'applied', column: 'applied' } })
    expect((await d.auditLines()).map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', true])
  })
})

describe('numbered lists (AC 9)', () => {
  it('runs, the queue and reviews are numbered', async () => {
    expect(text(await call('huntgry_list_runs'))).toMatch(/^1\. /)
    expect(text(await call('huntgry_queue'))).toMatch(/\n1\. /)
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

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AuditLog, auditFile, type AuditFinish, type AuditStart } from './audit'
import { ProtocolError, REMOTE_COMMAND_NAMES } from '@shared/remote'
import { fakeDesktop, RUN_ID, type FakeDesktop } from '../mcp/test-helpers'
import { LOCAL_COMMANDS, MCP_CALLER } from './gateway'
import { projectAudit } from './state'

/**
 * `Gateway.local` (#193): the local MCP server's way into the gateway. Same validators, rate
 * limits and audit log as a phone, a closed allow-list, and nothing else reachable.
 */

let d: FakeDesktop
beforeEach(async () => {
  d = await fakeDesktop()
})
afterEach(async () => {
  await d.cleanup()
})

const local = (name: string, args?: unknown) => d.gateway.local(MCP_CALLER, name, args)

async function refusal(p: Promise<unknown>): Promise<ProtocolError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e
  )
  expect(err).toBeInstanceOf(ProtocolError)
  return err as ProtocolError
}

describe('Gateway.local: what a local caller may run', () => {
  it('allows reads, add by URL, enqueue, pause and reply only', () => {
    expect([...LOCAL_COMMANDS].sort()).toEqual(['jobs.addUrl', 'jobs.list', 'queue.enqueue', 'queue.get', 'queue.setPaused', 'review.get', 'review.list', 'run.get', 'run.reply', 'runs.list', 'status.get'])
  })

  it('refuses every review decision, the pipeline, cancel / retry / stop / finish, files and notification settings without calling a service', async () => {
    const refused = REMOTE_COMMAND_NAMES.filter((n) => !(LOCAL_COMMANDS as readonly string[]).includes(n))
    expect(refused).toEqual(expect.arrayContaining(['review.approve', 'review.rerun', 'review.discard', 'review.reject', 'review.reframings', 'pipeline.start', 'pipeline.pause', 'pipeline.resume', 'pipeline.stop', 'queue.cancel', 'queue.retry', 'run.stop', 'run.finish', 'file.get', 'device.setNotifications']))
    for (const name of [...refused, 'apply.start', 'shell.exec']) {
      const err = await refusal(local(name, {}))
      expect(err.code, name).toBe('denied')
      expect(err.message).toBe('This command is not available here. Use the Huntgry app or your phone.')
    }
    expect(d.calls.filter((c) => /approve|rerun|discard|reject|pipeline\.(start|pause|resume|stop)|cancel|retry|runs\.(stop|finish)|files/.test(c))).toEqual([])
    // Refusals are audited under the caller, without a seq and without a write-ahead entry.
    const lines = await d.auditLines()
    expect(lines.length).toBe(refused.length + 2)
    expect(lines.every((l) => l.deviceId === MCP_CALLER.id && l.ok === false && l.seq === undefined && !l.started)).toBe(true)
  })
})

describe('Gateway.local: reads', () => {
  it('answers status.get with the phone projection (never the workspace path) and does not audit a successful read', async () => {
    const status = (await local('status.get')) as { desktop: Record<string, unknown>; review: { unreviewed: number } }
    expect(status.desktop).toEqual({ name: 'Test Mac', appVersion: '0.1.0-test', workspaceName: 'Job hunt', workspaceId: 'a'.repeat(32) })
    expect(status.review.unreviewed).toBe(2)
    expect(JSON.stringify(status)).not.toContain(d.workspace)
    expect(await d.auditLines()).toEqual([])
  })

  it('runs the package guard and the desktop validators on arguments', async () => {
    expect((await refusal(local('run.get', {}))).code).toBe('invalid')
    expect((await refusal(local('run.get', { runId: RUN_ID, extra: 1 }))).code).toBe('invalid')
    // requireRunId: a malformed id never reaches the runs service.
    const bad = await refusal(local('run.get', { runId: '../../etc' }))
    expect(bad).toMatchObject({ code: 'failed', message: 'Invalid run id.' })
    // requireEnqueueInput's own message, as the Jobs page shows it.
    expect((await refusal(local('queue.enqueue', { jobIds: ['greenhouse:1'], options: { coverLetter: true, dateStyle: 'right' } }))).message).toBe('Invalid job id.')
    expect(d.calls).not.toContain('runs.get')
  })

  it('rate-limits reads at 30 per minute per caller, like a phone', async () => {
    for (let i = 0; i < 30; i++) await local('queue.get')
    const limited = await refusal(local('queue.get'))
    expect(limited.code).toBe('rate-limited')
    expect(limited.message).toBe('At most 30 reads per minute.')
    // localJobs counts as a read too.
    expect((await refusal(d.gateway.localJobs(MCP_CALLER))).code).toBe('rate-limited')
    d.now.value += 61_000
    expect(await local('queue.get')).toMatchObject({ paused: false })
  })

  it('says so when no workspace is open', async () => {
    d.services.workspace = async () => {
      throw new Error('No workspace is open: /Users/someone/secret')
    }
    const err = await refusal(local('status.get'))
    expect(err.message).toBe('No workspace is open in Huntgry. Open one in the app first.')
    expect((await refusal(d.gateway.localJobs(MCP_CALLER))).message).toBe('No workspace is open in Huntgry. Open one in the app first.')
  })
})

describe('Gateway.local: writes', () => {
  it('writes the write-ahead entry and the outcome under Claude (MCP), shown by name in the audit view', async () => {
    const queue = (await local('queue.setPaused', { paused: true })) as { paused: boolean }
    expect(queue.paused).toBe(true)
    const lines = await d.auditLines()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ deviceId: 'claude-mcp', sid: 'local', name: 'queue.setPaused', started: true })
    expect(lines[1]).toMatchObject({ deviceId: 'claude-mcp', name: 'queue.setPaused', ok: true, id: lines[0].id })
    expect(lines[0].seq).toBeUndefined()
    expect(projectAudit(lines as never, [])).toEqual([expect.objectContaining({ device: 'Claude (MCP)', command: 'queue.setPaused', outcome: 'ok' })])
  })

  it('enqueues through requireEnqueueInput and the default agent, once per 10 s', async () => {
    const result = (await local('queue.enqueue', { jobIds: ['url:1'], options: { coverLetter: true, dateStyle: 'right' } })) as { added: number }
    expect(result.added).toBe(1)
    const limited = await refusal(local('queue.enqueue', { jobIds: ['indeed:2'], options: { coverLetter: true, dateStyle: 'right' } }))
    expect(limited.code).toBe('rate-limited')
    expect(limited.message).toMatch(/^Wait \d+ s before starting more jobs\.$/)
    d.now.value += 10_000
    expect(await local('queue.enqueue', { jobIds: ['indeed:2'], options: { coverLetter: false, dateStyle: 'inline' } })).toMatchObject({ added: 1 })
    const outcomes = (await d.auditLines()).filter((l) => !l.started)
    expect(outcomes.map((l) => [l.name, l.ok, (l.error as { code?: string } | undefined)?.code])).toEqual([
      ['queue.enqueue', true, undefined],
      ['queue.enqueue', false, 'rate-limited'],
      ['queue.enqueue', true, undefined]
    ])
  })

  it('checks a URL with assertPublicUrl before the desktop fetches it', async () => {
    const err = await refusal(local('jobs.addUrl', { url: 'https://intranet.example.com/job' }))
    expect(err.code).toBe('invalid')
    expect(d.calls).not.toContain('jobs.addUrl')
    const job = (await local('jobs.addUrl', { url: 'https://jobs.example.com/9' })) as { id: string; title: string }
    expect(job).toMatchObject({ id: 'url:new', title: 'Platform Engineer' })
    expect(d.calls).toContain('jobs.addUrl')
  })

  it('replies to a waiting run once per 2 s per run, with the desktop reply rules', async () => {
    expect((await refusal(local('run.reply', { runId: RUN_ID, text: '' }))).message).toBe('text must not be empty.')
    expect(await local('run.reply', { runId: RUN_ID, text: 'Berlin' })).toMatchObject({ run: { id: RUN_ID, status: 'running' }, held: false })
    expect((await refusal(local('run.reply', { runId: RUN_ID, text: 'Again' }))).message).toBe('One reply every 2 s per run.')
    expect(d.calls.filter((c) => c === 'runs.reply')).toHaveLength(1)
  })

  it('records a failed write as failed, with the message the app shows', async () => {
    d.services.queue.setPaused = async () => {
      throw new ProtocolError('invalid', 'The workspace open on the Mac changed; this command was not run.')
    }
    const err = await refusal(local('queue.setPaused', { paused: true }))
    expect(err.message).toBe('The workspace open on the Mac changed; this command was not run.')
    const lines = await d.auditLines()
    expect(lines.map((l) => (l.started ? 'started' : l.ok ? 'ok' : 'failed'))).toEqual(['started', 'failed'])
  })
})

describe('Gateway.local: audit failures', () => {
  /** An audit log whose write-ahead (`start`) or outcome (`finish`) append fails. */
  const failing = (which: 'start' | 'finish') => (workspace: string) => {
    const log = new AuditLog(auditFile(workspace))
    if (which === 'start') log.start = async (_e: Omit<AuditStart, 'started' | 'ts'>) => Promise.reject(new Error('disk full'))
    else log.finish = async (_e: Omit<AuditFinish, 'ts'>) => Promise.reject(new Error('disk full'))
    return log
  }

  it('a failed write-ahead entry: the command was not run', async () => {
    await d.cleanup()
    d = await fakeDesktop({ openAudit: failing('start') })
    const err = await refusal(local('queue.setPaused', { paused: true }))
    expect(err.message).toBe('Huntgry could not write its audit log, so the command was not run.')
    expect(d.calls).not.toContain('queue.setPaused')
  })

  it('a failed outcome entry after the command ran: says it may have taken effect, so it is not retried blindly', async () => {
    await d.cleanup()
    d = await fakeDesktop({ openAudit: failing('finish') })
    const err = await refusal(local('queue.setPaused', { paused: true }))
    expect(err.message).toBe('The command ran, but Huntgry could not record its outcome in the audit log. Check the app before you try again.')
    expect(d.calls).toContain('queue.setPaused')
    expect(d.queue.paused).toBe(true)
  })
})

describe('Gateway.local: add by URL budget', () => {
  it('one posting fetch at a time per caller, at most 6 a minute, so a burst cannot stall the desktop loader', async () => {
    let release!: () => void
    const stalled = new Promise<void>((r) => (release = r))
    const addUrl = d.services.jobs.addUrl
    d.services.jobs.addUrl = async (w, url) => {
      await stalled
      return addUrl(w, url)
    }
    const first = local('jobs.addUrl', { url: 'https://jobs.example.com/1' })
    await new Promise((r) => setTimeout(r, 20))
    const overlap = await refusal(local('jobs.addUrl', { url: 'https://jobs.example.com/2' }))
    expect(overlap).toMatchObject({ code: 'rate-limited', message: 'Huntgry is still fetching the last posting. Wait for it, then add the next one.' })
    release()
    await first
    for (let i = 0; i < 5; i++) await local('jobs.addUrl', { url: `https://jobs.example.com/${i + 3}` })
    expect((await refusal(local('jobs.addUrl', { url: 'https://jobs.example.com/9' }))).message).toBe('At most 6 postings a minute.')
    d.now.value += 60_001
    expect(await local('jobs.addUrl', { url: 'https://jobs.example.com/10' })).toMatchObject({ id: 'url:new' })
  })

  it('a refused URL releases the slot', async () => {
    await refusal(local('jobs.addUrl', { url: 'https://intranet.example.com/job' }))
    expect(await local('jobs.addUrl', { url: 'https://jobs.example.com/1' })).toMatchObject({ id: 'url:new' })
  })
})

describe('Gateway.local: job reads', () => {
  it('localJobDetail finds a job by id or alias; an unknown id and a rate-limited read are audited refusals', async () => {
    expect((await d.gateway.localJobDetail(MCP_CALLER, 'url:1')).job.title).toBe('Backend Engineer')
    const missing = await refusal(d.gateway.localJobDetail(MCP_CALLER, 'url:nope'))
    expect(missing).toMatchObject({ code: 'invalid', message: 'No saved job has this id. List the jobs with huntgry_list_jobs.' })
    // Two reads so far: 28 more fill the 30-a-minute budget.
    for (let i = 0; i < 28; i++) await d.gateway.localJobs(MCP_CALLER)
    expect((await refusal(d.gateway.localJobs(MCP_CALLER))).code).toBe('rate-limited')
    const lines = await d.auditLines()
    expect(lines.map((l) => [l.deviceId, l.name, l.ok, (l.error as { code: string }).code])).toEqual([
      ['claude-mcp', 'jobs.get', false, 'invalid'],
      ['claude-mcp', 'jobs.list', false, 'rate-limited']
    ])
  })
})

describe('Gateway.local: the phone redelivery index', () => {
  it('local entries stay out of the bounded index, so they never evict a phone result', async () => {
    const log = new AuditLog(auditFile(d.workspace), 4)
    await log.start({ id: 'cmd-1', deviceId: 'phone-1', seq: 1, name: 'queue.setPaused' })
    await log.finish({ id: 'cmd-1', deviceId: 'phone-1', seq: 1, name: 'queue.setPaused', ok: true, result: { paused: true } })
    for (let i = 0; i < 10; i++) {
      await log.start({ id: `local-${i}`, deviceId: MCP_CALLER.id, sid: 'local', name: 'queue.setPaused' })
      await log.finish({ id: `local-${i}`, deviceId: MCP_CALLER.id, sid: 'local', name: 'queue.setPaused', ok: true })
    }
    expect(log.lookup('phone-1', 'cmd-1')).toMatchObject({ state: 'finished', ok: true, result: { paused: true } })
    expect(log.lookup(MCP_CALLER.id, 'local-0')).toBeNull()
    // And after a reload from disk.
    const reloaded = new AuditLog(auditFile(d.workspace), 4)
    await reloaded.load()
    expect(reloaded.lookup('phone-1', 'cmd-1')).toMatchObject({ state: 'finished', ok: true })
    // The JSONL keeps every local entry.
    expect((await d.auditLines()).filter((l) => l.deviceId === MCP_CALLER.id)).toHaveLength(20)
  })
})

describe('Gateway.local: the Board (#193 added scope)', () => {
  it('at most 20 Board moves a minute per caller; a no-op move does not count', async () => {
    const statuses = ['applied', 'interviewing'] as const
    for (let i = 0; i < 20; i++) expect((await d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, statuses[i % 2])).changed).toBe(true)
    // Already there: no write, so not limited.
    expect((await d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'interviewing')).changed).toBe(false)
    const limited = await refusal(d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'offer'))
    expect(limited).toMatchObject({ code: 'rate-limited', message: 'At most 20 Board moves a minute.' })
    d.now.value += 60_001
    expect((await d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'offer')).changed).toBe(true)
  })

  it('answers unsupported without a board service, and refuses a target that is both or neither', async () => {
    expect((await refusal(d.gateway.localMove(MCP_CALLER, { jobId: 'url:1', applicationId: 'x/y/z' }, 'applied'))).message).toBe('Give a saved job id or an application id (one of them).')
    d.services.board = undefined
    expect((await refusal(d.gateway.localBoard(MCP_CALLER))).code).toBe('unsupported')
    expect((await refusal(d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'applied'))).code).toBe('unsupported')
    expect((await refusal(d.gateway.localOpen(MCP_CALLER, { jobId: 'url:1' }))).code).toBe('unsupported')
  })

  it('opening a job is a read: rate-limited, an unknown job an audited refusal, nothing written', async () => {
    expect(await d.gateway.localOpen(MCP_CALLER, { jobId: 'indeed:2' })).toMatchObject({ page: 'jobs', jobId: 'indeed:2' })
    await refusal(d.gateway.localOpen(MCP_CALLER, { jobId: 'url:nope' }))
    expect((await d.auditLines()).map((l) => [l.name, l.ok])).toEqual([['board.open', false]])
  })
})

describe('Gateway.local: review round 2', () => {
  /** An audit log whose write-ahead append waits for `release` (the fsync window). */
  function slowStart() {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let entered!: () => void
    const waiting = new Promise<void>((r) => (entered = r))
    const open = (workspace: string) => {
      const log = new AuditLog(auditFile(workspace))
      const start = log.start.bind(log)
      log.start = async (e) => {
        entered()
        await gate
        return start(e)
      }
      return log
    }
    return { open, release, waiting }
  }

  it('re-checks the card after the write-ahead entry: a card that changed meanwhile is not moved', async () => {
    const slow = slowStart()
    await d.cleanup()
    d = await fakeDesktop({ openAudit: slow.open })
    const move = d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'applied')
    await slow.waiting
    // Automation prepares the form meanwhile: the card is now in Ready to submit, where Applied is refused.
    d.readyToSubmit = ['backend-engineer/acme/url-1']
    slow.release()
    const err = await refusal(move)
    expect(err.code).toBe('stale')
    expect(err.message).toMatch(/^The card changed on the Board while this move was waiting, so nothing was written\. On the Board, "Backend Engineer" cannot move from Ready to submit to Applied\./)
    expect(d.calls).not.toContain('board.setApplicationStatus')
    expect((await d.auditLines()).map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', false])
  })

  it('moves of the same card run one at a time', async () => {
    const order: string[] = []
    const set = d.services.board!.setApplicationStatus
    d.services.board!.setApplicationStatus = async (w, id, status) => {
      order.push(`start ${status}`)
      await new Promise((r) => setTimeout(r, 20))
      await set(w, id, status)
      order.push(`end ${status}`)
    }
    const [a, b] = await Promise.all([d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'applied'), d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'interviewing')])
    expect(order).toEqual(['start applied', 'end applied', 'start interviewing', 'end interviewing'])
    expect([a.changed, b.changed, b.before.column]).toEqual([true, true, 'applied'])
  })

  it('stopLocal refuses writes not yet at their write-ahead entry and waits for those past it', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let entered!: () => void
    const inService = new Promise<void>((r) => (entered = r))
    const setPaused = d.services.queue.setPaused
    d.services.queue.setPaused = async (w, paused) => {
      entered()
      await gate
      return setPaused(w, paused)
    }
    const committed = local('queue.setPaused', { paused: true })
    await inService
    let stopped = false
    const stopping = d.gateway.stopLocal().then(() => (stopped = true))
    // A new write is refused at its commit boundary; reads still answer.
    expect((await refusal(local('queue.setPaused', { paused: false }))).message).toBe('Huntgry is turning the MCP server off; this command was not run.')
    expect((await refusal(d.gateway.localMove(MCP_CALLER, { jobId: 'url:1' }, 'applied'))).message).toBe('Huntgry is turning the MCP server off; this command was not run.')
    await new Promise((r) => setTimeout(r, 30))
    expect(stopped).toBe(false)
    release()
    await committed
    await stopping
    expect(stopped).toBe(true)
    const outcomes = (await d.auditLines()).filter((l) => !l.started).map((l) => [l.name, l.ok])
    expect(outcomes).toEqual([
      ['queue.setPaused', false],
      ['board.move', false],
      ['queue.setPaused', true]
    ])
    d.gateway.resumeLocal()
    expect(await local('queue.setPaused', { paused: false })).toMatchObject({ paused: false })
  })
})

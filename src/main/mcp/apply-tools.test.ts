import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { REMOTE_COMMAND_NAMES } from '@shared/remote'
import { ApplyRefusal } from '../apply/service'
import { LOCAL_COMMANDS, MCP_CALLER } from '../remote/gateway'
import type { ApplySessionView } from '../remote/apply-view'
import { ACME_APP, OMEGA_APP, PRIVATE_VALUES, fakeDesktop, type FakeDesktop } from './test-helpers'
import { pinnedApply, type ApplyServiceLike } from './apply-service'
import { registerTools } from './tools'

/**
 * Apply autofill over MCP (#195): the five tools against the real gateway, the real pinning
 * adapter and a fake apply service. What they reach (the service's MCP start, fill and answer,
 * cancel), what they never reach, what they return (labels and states, never a value), and the
 * audit, rate limits and workspace pinning every write gets.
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
  vi.restoreAllMocks()
  await client.close()
  await d.cleanup()
})

const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<CallToolResult>
const text = (r: CallToolResult): string => (r.content[0] as { text: string }).text
const serviceCalls = () => d.apply.calls.map((c) => c.name)
/** Moves the fake clock past the start and page gaps. */
const later = (ms = 11_000) => (d.now.value += ms)
const view = (r: CallToolResult) => (r.structuredContent as { session: ApplySessionView }).session

async function started(): Promise<string> {
  const r = await call('huntgry_apply_start', { jobId: 'url:1' })
  expect(r.isError, text(r)).toBeFalsy()
  later()
  return d.apply.session!.id
}

/** The opaque reference status lists for the open question whose label starts with `label`. */
async function questionRef(label: string): Promise<string> {
  const v = view(await call('huntgry_apply_status'))
  const f = v.fields.find((x) => x.label.startsWith(label) && x.state === 'needs-answer')
  expect(f, label).toBeDefined()
  return f!.question!
}

describe('the Apply tools', () => {
  it('exist with their annotations and schemas', async () => {
    const { tools } = await client.listTools()
    const by = Object.fromEntries(tools.map((t) => [t.name, t]))
    expect(by.huntgry_apply_status.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    expect(by.huntgry_apply_start.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true })
    expect(by.huntgry_apply_answer.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
    expect(by.huntgry_apply_refill.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: true })
    expect(by.huntgry_apply_cancel.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false })
    expect(Object.keys(by.huntgry_apply_start.inputSchema.properties ?? {}).sort()).toEqual(['applicationId', 'confirmAlreadyApplied', 'jobId'])
    expect(by.huntgry_apply_answer.inputSchema.required?.sort()).toEqual(['question', 'sessionId', 'value'])
    expect(Object.keys(by.huntgry_apply_status.inputSchema.properties ?? {})).toEqual(['question'])
    // No way to ask for a remembered answer, a URL, a submit, a credential or a page's own field id.
    for (const t of tools.filter((t) => t.name.startsWith('huntgry_apply_'))) {
      expect(Object.keys(t.inputSchema.properties ?? {}).join(','), t.name).not.toMatch(/remember|url|submit|password|credential|fact|setting|fieldId/i)
      expect(t.description, t.name).toBeTruthy()
    }
    expect(by.huntgry_apply_start.description).toContain('confirm which item they mean')
    expect(by.huntgry_apply_start.description).toContain('never submits')
  })

  it('huntgry_apply_start starts the application of a picked job in the checked workspace, shows the Browser page, and is audited as Claude (MCP)', async () => {
    const r = await call('huntgry_apply_start', { jobId: 'url:1' })
    expect(r.isError, text(r)).toBeFalsy()
    expect(d.apply.calls[0]).toEqual({ name: 'apply.start', args: [ACME_APP, d.workspace] })
    expect(d.apply.shown).toBe(1)
    expect(text(r)).toContain('Started Apply for Backend Engineer · Acme. Huntgry’s window shows the Browser page.')
    expect(text(r)).toContain('never submits')
    expect(r.structuredContent).toMatchObject({ shown: 'opened', session: { applicationId: ACME_APP, status: 'filled' } })
    const lines = await d.auditLines()
    expect(lines.map((l) => [l.deviceId, l.name, l.started ? 'started' : l.ok])).toEqual([
      ['claude-mcp', 'apply.start', 'started'],
      ['claude-mcp', 'apply.start', true]
    ])
    expect(lines[0].detail).toEqual({ applicationId: ACME_APP })
    expect(lines[1].result).toEqual({ sessionId: d.apply.session!.id, status: 'filled' })
    for (const secret of PRIVATE_VALUES) expect(JSON.stringify(lines)).not.toContain(secret)
  })

  it('huntgry_apply_start by application id; an application already applied needs the user’s yes, like the Apply button', async () => {
    const refused = await call('huntgry_apply_start', { applicationId: OMEGA_APP })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toMatch(/already marked applied \(2026-12-01\)\. Ask the user/)
    expect(serviceCalls()).toEqual([])
    const ok = await call('huntgry_apply_start', { applicationId: OMEGA_APP, confirmAlreadyApplied: true })
    expect(ok.isError, text(ok)).toBeFalsy()
    expect(d.apply.calls[0]).toEqual({ name: 'apply.start', args: [OMEGA_APP, d.workspace] })
  })

  it('a start while a session is open ends it, as the Apply button does, and names it only when it is this workspace’s', async () => {
    await started()
    const r = await call('huntgry_apply_start', { applicationId: OMEGA_APP, confirmAlreadyApplied: true })
    expect(r.isError, text(r)).toBeFalsy()
    expect(text(r)).toContain('The apply session for Backend Engineer · Acme ended (its tab stays open).')
    // A session the user left open in another workspace: replaced the same way, never named.
    later()
    d.apply.sessionWorkspace = '/another/workspace'
    d.apply.session = { ...d.apply.session!, title: 'Secret Role · Other Person’s Employer' }
    const other = await call('huntgry_apply_start', { jobId: 'url:1' })
    expect(other.isError, text(other)).toBeFalsy()
    expect(text(other) + JSON.stringify(other.structuredContent)).not.toContain('Secret Role')
    expect(text(other)).toContain('The apply session for the application open in another workspace ended')
  })

  it('refuses a job with no application, an unknown id, and two starts within 10 s; every attempt counts toward 30 a minute', async () => {
    const none = await call('huntgry_apply_start', { jobId: 'indeed:2' })
    expect(none.isError).toBe(true)
    expect(text(none)).toMatch(/no tailored application yet/)
    const unknown = await call('huntgry_apply_start', { applicationId: 'nope/x/1' })
    expect(text(unknown)).toMatch(/No application has this id/)
    expect(text(await call('huntgry_apply_start', {}))).toMatch(/one of them/)
    await call('huntgry_apply_start', { jobId: 'url:1' })
    const again = await call('huntgry_apply_start', { jobId: 'url:1' })
    expect(again.isError).toBe(true)
    expect(text(again)).toMatch(/^Wait \d+ s/)
    expect(serviceCalls()).toEqual(['apply.start'])
    // Refusals that reached the gateway are audited too (the empty call is refused by the tool before it).
    expect((await d.auditLines()).filter((l) => l.ok === false).map((l) => l.name)).toEqual(['apply.start', 'apply.start', 'apply.start'])
    // Unknown or unconfirmed starts are attempts too: each loads the Board, so they share the minute's budget.
    const snapshots = () => d.calls.filter((c) => c === 'board.snapshot').length
    for (let k = 0; k < 26; k++) await call('huntgry_apply_start', { applicationId: OMEGA_APP })
    const before = snapshots()
    const limited = await call('huntgry_apply_start', { applicationId: 'nope/x/2' })
    expect(text(limited)).toBe('At most 30 Apply actions a minute.')
    expect(snapshots()).toBe(before)
  })

  it('huntgry_apply_status returns labels, states, references and options, never a value, a DOM id, the step title or the page’s message', async () => {
    const empty = await call('huntgry_apply_status')
    expect(text(empty)).toBe('No apply session is open. Start one with huntgry_apply_start.')
    const id = await started()
    const r = await call('huntgry_apply_status')
    const all = text(r) + JSON.stringify(r.structuredContent)
    for (const secret of PRIVATE_VALUES) expect(all, secret).not.toContain(secret)
    expect(all).not.toMatch(/f-auth|f-vet|f-pass|gh_ada|My Information|already registered/)
    expect(text(r)).toContain(`Apply: Backend Engineer · Acme [session ${id}]`)
    expect(text(r)).toContain('Greenhouse · boards.example.com · status filled')
    expect(text(r)).toMatch(/\d\. Are you authorized to work in the US\? \[question q[0-9a-f]{12}\] \(required\)\n {3}options: Yes \| No/)
    expect(text(r)).toMatch(/Veteran status \[question q[0-9a-f]{12}\] \(sensitive: only the user’s own answer\)/)
    expect(text(r)).toMatch(/Why do you want to work here\? \[question q[0-9a-f]{12}\] \(required, AI draft\)/)
    expect(text(r)).toContain('Create a password (required) — A sign-in, password or id field; only the user types it.')
    expect(text(r)).toContain('never submits')
    // One question with all its options.
    const ref = await questionRef('Veteran status')
    const one = await call('huntgry_apply_status', { question: ref })
    expect(view(one).fields).toEqual([expect.objectContaining({ label: 'Veteran status', options: ['I am a protected veteran', 'I am not a protected veteran', 'I decline'] })])
    expect(text(await call('huntgry_apply_status', { question: 'q000000000000' }))).toMatch(/no longer on this page/)
  })

  it('huntgry_apply_status hands over on a sign-in wall', async () => {
    await started()
    d.apply.session = { ...d.apply.session!, status: 'waiting', report: null, step: { kind: 'account-wall', title: 'Sign in, Ada Lovelace' } }
    const r = await call('huntgry_apply_status')
    expect(text(r)).toMatch(/Hand over: The site asks the user to sign in/)
    expect(text(r)).not.toContain('Lovelace')
  })

  it('huntgry_apply_answer fills an open question by its reference, through the MCP entry point, and never writes the answer or a field id to the audit log', async () => {
    const id = await started()
    const ref = await questionRef('Are you authorized')
    const r = await call('huntgry_apply_answer', { sessionId: id, question: ref, value: 'Yes' })
    expect(r.isError, text(r)).toBeFalsy()
    expect(d.apply.calls.at(-1)).toEqual({ name: 'apply.answer', args: [id, 'f-auth', 'Yes'] })
    expect(text(r)).toMatch(/^Answered: the page shows it\./)
    const answer = (await d.auditLines()).filter((l) => l.name === 'apply.answer')
    expect(answer.map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', true])
    expect(answer[0].detail).toEqual({ sessionId: id, question: ref })
    expect(JSON.stringify(answer)).not.toMatch(/"Yes"|f-auth/)
  })

  it('huntgry_apply_answer: a choice must be one of the options; a password (never listed) or a stale reference is refused before the service; a filled question can be corrected (owner’s decision)', async () => {
    const id = await started()
    const auth = await questionRef('Are you authorized')
    const wrong = await call('huntgry_apply_answer', { sessionId: id, question: auth, value: 'Maybe' })
    expect(wrong.isError).toBe(true)
    expect(text(wrong)).toBe('Pick one of the options the page offers.')
    // Not listed as a question: the password field has no reference, and a page's field id is not one.
    const listed = view(await call('huntgry_apply_status')).fields
    expect(listed.find((f) => f.label === 'Create a password')!.question).toBeUndefined()
    for (const bad of ['q000000000000', 'f-pass', 'f-gender']) {
      const r = await call('huntgry_apply_answer', { sessionId: id, question: bad, value: 'hunter3' })
      expect(r.isError, bad).toBe(true)
      expect(text(r), bad).toMatch(/no longer on this page/)
    }
    // A reference from before the page moved to another step does not resolve on the new step.
    d.apply.session = { ...d.apply.session!, report: { ...d.apply.session!.report!, stepTitle: 'Step 2' } }
    const stale = await call('huntgry_apply_answer', { sessionId: id, question: auth, value: 'Yes' })
    expect(text(stale)).toMatch(/no longer on this page/)
    expect(serviceCalls()).toEqual(['apply.start'])
    // A filled question (an AI answer from the profile) can be corrected by its reference, within its options.
    later()
    const gender = listed.find((f) => f.label === 'Gender')!
    expect(gender).toMatchObject({ state: 'filled', question: expect.stringMatching(/^q[0-9a-f]{12}$/) })
    d.apply.session = { ...d.apply.session!, report: { ...d.apply.session!.report!, stepTitle: null } }
    d.apply.session.report!.fields = d.apply.session.report!.fields.map((f) => (f.fieldId === 'f-gender' ? { ...f, options: ['Male', 'Female', 'Decline'] } : f))
    const fresh = view(await call('huntgry_apply_status')).fields.find((f) => f.label === 'Gender')!
    expect(text(await call('huntgry_apply_answer', { sessionId: id, question: fresh.question!, value: 'Other' }))).toBe('Pick one of the options the page offers.')
    const corrected = await call('huntgry_apply_answer', { sessionId: id, question: fresh.question!, value: 'Decline' })
    expect(corrected.isError, text(corrected)).toBeFalsy()
    expect(d.apply.calls.at(-1)).toEqual({ name: 'apply.answer', args: [id, 'f-gender', 'Decline'] })
  })

  it('huntgry_apply_answer resolves the question again after the write-ahead entry: a step change meanwhile writes nothing', async () => {
    const id = await started()
    const auth = await questionRef('Are you authorized')
    const audit = await d.gateway.auditFor(d.workspace)
    const start = audit.start.bind(audit)
    vi.spyOn(audit, 'start').mockImplementation(async (entry) => {
      // The page moves to its next step while the entry is written.
      d.apply.session = { ...d.apply.session!, report: { ...d.apply.session!.report!, url: 'https://boards.example.com/acme/jobs/1/step-2' } }
      return start(entry)
    })
    const r = await call('huntgry_apply_answer', { sessionId: id, question: auth, value: 'Yes' })
    expect(text(r)).toMatch(/no longer on this page/)
    expect(serviceCalls()).toEqual(['apply.start'])
    expect((await d.auditLines()).filter((l) => l.name === 'apply.answer').map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', false])
  })

  it('an unexpected failure from the page is a fixed message for Claude and the audit; the app’s own refusals keep their words', async () => {
    const id = await started()
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    d.apply.service.fill = async () => {
      throw new Error('page threw: TypeError at input[value="ada@example.com"] SENTINEL-7731')
    }
    const r = await call('huntgry_apply_refill', { sessionId: id })
    expect(r.isError).toBe(true)
    expect(text(r)).toBe('Huntgry could not do this on the page. The user checks the Apply panel in Huntgry.')
    const lines = JSON.stringify(await d.auditLines())
    expect(lines).not.toContain('SENTINEL-7731')
    expect(lines).not.toContain('ada@example.com')
    later()
    d.apply.service.fill = async () => {
      throw new ApplyRefusal('Filling failed. The user checks the page in Huntgry’s browser.')
    }
    const failed = await call('huntgry_apply_refill', { sessionId: id })
    expect(text(failed)).toBe('Filling failed. The user checks the page in Huntgry’s browser.')
    expect((await d.auditLines()).filter((l) => l.name === 'apply.fill').map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', false, 'started', false])
  })

  it('huntgry_apply_refill and huntgry_apply_cancel act on the open session only', async () => {
    const id = await started()
    const fill = await call('huntgry_apply_refill', { sessionId: id })
    expect(fill.isError, text(fill)).toBeFalsy()
    const quick = await call('huntgry_apply_refill', { sessionId: id })
    expect(text(quick)).toMatch(/^Wait \d+ s/)
    const cancel = await call('huntgry_apply_cancel', { sessionId: id })
    expect(text(cancel)).toBe('The apply session ended. The tab stays open in Huntgry’s browser.')
    later()
    const gone = await call('huntgry_apply_refill', { sessionId: id })
    expect(gone.isError).toBe(true)
    expect(text(gone)).toMatch(/has ended/)
    expect(text(await call('huntgry_apply_refill', { sessionId: 'not-a-session' }))).toMatch(/apply session id/)
    expect(serviceCalls()).toEqual(['apply.start', 'apply.fill', 'apply.cancel'])
  })

  it('a session replaced or cancelled while its fill ran is never reported or audited as the one asked for', async () => {
    const id = await started()
    d.apply.service.fill = async () => {
      // The user pressed Apply on another card meanwhile.
      d.apply.session = { ...d.apply.session!, id: '00000009-0000-4000-8000-000000000000', title: 'Other · Job' }
      return d.apply.session
    }
    const r = await call('huntgry_apply_refill', { sessionId: id })
    expect(r.isError).toBe(true)
    expect(text(r)).toMatch(/ended or was replaced/)
    expect(text(r)).not.toContain('Other · Job')
    const fill = (await d.auditLines()).filter((l) => l.name === 'apply.fill')
    expect(fill.map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', false])
    expect(JSON.stringify(fill)).not.toContain('00000009')
  })

  it('is pinned to the workspace: a session from another workspace is neither shown nor touched', async () => {
    const id = await started()
    d.apply.sessionWorkspace = '/somewhere/else'
    expect(text(await call('huntgry_apply_status'))).toMatch(/No apply session is open/)
    for (const [tool, args] of [
      ['huntgry_apply_refill', { sessionId: id }],
      ['huntgry_apply_answer', { sessionId: id, question: 'q000000000000', value: 'Yes' }],
      ['huntgry_apply_cancel', { sessionId: id }]
    ] as const) {
      const r = await call(tool, args)
      expect(r.isError, tool).toBe(true)
      expect(text(r), tool).toMatch(/belongs to another workspace/)
    }
    expect(serviceCalls()).toEqual(['apply.start'])
  })
})

describe('what MCP can never reach', () => {
  it('no phone command or local command name reaches Apply; localApply takes four actions only', async () => {
    for (const name of [...REMOTE_COMMAND_NAMES, ...LOCAL_COMMANDS]) expect(name).not.toMatch(/^apply\./)
    for (const action of ['submit', 'setFact', 'forgetAnswer', 'forgetAllAnswers', 'setPickSetting', 'setAiAnswersSetting', 'navigate', 'prepare', 'answers']) {
      await expect(d.gateway.localApply(MCP_CALLER, action, {})).rejects.toMatchObject({ code: 'denied' })
    }
    for (const name of ['apply.start', 'apply.submit']) await expect(d.gateway.local(MCP_CALLER, name, {})).rejects.toMatchObject({ code: 'denied' })
    expect(serviceCalls()).toEqual([])
  })

  it('pinnedApply passes the checked workspace, answers with the session asked for, and refuses a start once the open workspace changed', async () => {
    const seen: unknown[][] = []
    let shown = { id: 's', ws: '/ws' }
    const session = (id: string) => ({ id }) as never
    const fake: ApplyServiceLike = {
      current: () => session(shown.id),
      workspaceOf: (id) => (id === undefined || id === shown.id ? shown.ws : null),
      privateTerms: () => ({ profile: ['x'], answers: [] }),
      start: async (...args) => {
        seen.push(['start', ...args])
        return session('s')
      },
      fill: async () => {
        shown = { id: 'other', ws: '/ws' }
        return session('other')
      },
      answer: async (...args) => {
        seen.push(['answer', ...args])
        return session('s')
      },
      cancel: () => undefined
    }
    let open = '/ws'
    const apply = pinnedApply(fake, async () => open, async () => 'opened')
    expect(await apply.start('/ws', 'a')).toMatchObject({ workspace: '/ws', terms: { profile: ['x'] } })
    await apply.answer('/ws', 's', 'f', 'v')
    expect(seen).toEqual([['start', 'a', '/ws'], ['answer', 's', 'f', 'v']])
    await expect(apply.fill('/other', 's')).rejects.toThrow(/workspace open on the Mac changed/)
    await expect(apply.fill('/ws', 's')).rejects.toThrow(/ended or was replaced/)
    open = '/other'
    await expect(apply.start('/ws', 'a')).rejects.toThrow(/workspace open on the Mac changed/)
    expect(Object.keys(apply).sort()).toEqual(['answer', 'cancel', 'current', 'fill', 'show', 'start'])
  })
})

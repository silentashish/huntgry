import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { REMOTE_COMMAND_NAMES } from '@shared/remote'
import { LOCAL_COMMANDS, MCP_CALLER } from '../remote/gateway'
import { ACME_APP, OMEGA_APP, PRIVATE_VALUES, fakeDesktop, type FakeDesktop } from './test-helpers'
import { pinnedApply, type ApplyServiceLike } from './apply-service'
import { registerTools } from './tools'

/**
 * Apply autofill over MCP (#195): the five tools against the real gateway, the real pinning
 * adapter and a fake apply service. What they reach (start, fill, answer with remember off,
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
  await client.close()
  await d.cleanup()
})

const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<CallToolResult>
const text = (r: CallToolResult): string => (r.content[0] as { text: string }).text
const serviceCalls = () => d.apply.calls.map((c) => c.name)
/** Moves the fake clock past the start and page gaps. */
const later = (ms = 11_000) => (d.now.value += ms)

async function started(): Promise<string> {
  const r = await call('huntgry_apply_start', { jobId: 'url:1' })
  expect(r.isError, text(r)).toBeFalsy()
  later()
  return d.apply.session!.id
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
    expect(by.huntgry_apply_answer.inputSchema.required?.sort()).toEqual(['fieldId', 'sessionId', 'value'])
    // No way to ask for a remembered answer, a URL, a submit or a credential.
    for (const t of tools.filter((t) => t.name.startsWith('huntgry_apply_'))) {
      expect(Object.keys(t.inputSchema.properties ?? {}).join(','), t.name).not.toMatch(/remember|url|submit|password|credential|fact|setting/i)
      expect(t.description, t.name).toBeTruthy()
    }
    expect(by.huntgry_apply_start.description).toContain('confirm which item they mean')
    expect(by.huntgry_apply_start.description).toContain('never submits')
  })

  it('huntgry_apply_start starts the application of a picked job, shows the Browser page, and is audited as Claude (MCP)', async () => {
    const r = await call('huntgry_apply_start', { jobId: 'url:1' })
    expect(r.isError, text(r)).toBeFalsy()
    expect(d.apply.calls[0]).toEqual({ name: 'apply.start', args: [ACME_APP] })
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
    expect(d.apply.calls[0]).toEqual({ name: 'apply.start', args: [OMEGA_APP] })
  })

  it('a start while a session is open ends it, as the Apply button does, and says so', async () => {
    await started()
    const r = await call('huntgry_apply_start', { applicationId: OMEGA_APP, confirmAlreadyApplied: true })
    expect(r.isError, text(r)).toBeFalsy()
    expect(text(r)).toContain('The apply session for Backend Engineer · Acme ended (its tab stays open).')
  })

  it('refuses a job with no application, an unknown id, and two starts within 10 s', async () => {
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
  })

  it('huntgry_apply_status returns labels, states and the options of open questions, never a value', async () => {
    const empty = await call('huntgry_apply_status')
    expect(text(empty)).toBe('No apply session is open. Start one with huntgry_apply_start.')
    const id = await started()
    const r = await call('huntgry_apply_status')
    const all = text(r) + JSON.stringify(r.structuredContent)
    for (const secret of PRIVATE_VALUES) expect(all, secret).not.toContain(secret)
    expect(text(r)).toContain(`Apply: Backend Engineer · Acme [session ${id}]`)
    expect(text(r)).toContain('Greenhouse · boards.example.com · status filled')
    expect(text(r)).toContain('1. Are you authorized to work in the US? [field f-auth] (required)\n   options: Yes | No')
    expect(text(r)).toContain('2. Veteran status [field f-vet] (sensitive: only the user’s own answer)')
    expect(text(r)).toContain('- Why do you want to work here? (required, AI draft)')
    expect(text(r)).toMatch(/- Create a password \(required\) — A sign-in, password or id field; only the user types it\./)
    expect(text(r)).toContain('never submits')
  })

  it('huntgry_apply_status hands over on a sign-in wall', async () => {
    await started()
    d.apply.session = { ...d.apply.session!, status: 'waiting', report: null, step: { kind: 'account-wall', title: null } }
    const r = await call('huntgry_apply_status')
    expect(text(r)).toMatch(/Hand over: The site asks the user to sign in/)
  })

  it('huntgry_apply_answer fills an open question, never remembers it, and never writes the answer to the audit log', async () => {
    const id = await started()
    const r = await call('huntgry_apply_answer', { sessionId: id, fieldId: 'f-auth', value: 'Yes' })
    expect(r.isError, text(r)).toBeFalsy()
    expect(d.apply.calls.at(-1)).toEqual({ name: 'apply.answer', args: [id, 'f-auth', 'Yes', false] })
    expect(text(r)).toMatch(/^Answered and filled\./)
    const lines = await d.auditLines()
    const answer = lines.filter((l) => l.name === 'apply.answer')
    expect(answer.map((l) => (l.started ? 'started' : l.ok))).toEqual(['started', true])
    expect(answer[0].detail).toEqual({ sessionId: id, fieldId: 'f-auth' })
    expect(JSON.stringify(answer)).not.toContain('"Yes"')
  })

  it('huntgry_apply_answer: a choice must be one of the options (the app’s message); a password is never typed', async () => {
    const id = await started()
    const wrong = await call('huntgry_apply_answer', { sessionId: id, fieldId: 'f-auth', value: 'Maybe' })
    expect(wrong.isError).toBe(true)
    expect(text(wrong)).toBe('Pick one of the options the page offers.')
    later()
    const pass = await call('huntgry_apply_answer', { sessionId: id, fieldId: 'f-pass', value: 'hunter3' })
    expect(pass.isError).toBe(true)
    expect(text(pass)).toMatch(/never types a password/)
    expect(d.apply.calls.filter((c) => c.name === 'apply.answer').map((c) => c.args[1])).toEqual(['f-auth'])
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

  it('is pinned to the workspace: a session from another workspace is neither shown nor touched', async () => {
    const id = await started()
    d.apply.sessionWorkspace = '/somewhere/else'
    expect(text(await call('huntgry_apply_status'))).toMatch(/No apply session is open/)
    for (const [tool, args] of [
      ['huntgry_apply_refill', { sessionId: id }],
      ['huntgry_apply_answer', { sessionId: id, fieldId: 'f-auth', value: 'Yes' }],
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

  it('pinnedApply never passes remember, and refuses a start once the open workspace changed', async () => {
    const seen: unknown[][] = []
    const fake: ApplyServiceLike = {
      current: () => null,
      workspaceOf: () => '/ws',
      start: async () => {
        throw new Error('must not start')
      },
      fill: async () => null as never,
      answer: async (...args) => {
        seen.push(args)
        return null as never
      },
      cancel: () => undefined
    }
    let open = '/ws'
    const apply = pinnedApply(fake, async () => open, async () => 'opened')
    await apply.answer('/ws', 's', 'f', 'v')
    expect(seen).toEqual([['s', 'f', 'v', false]])
    await expect(apply.fill('/other', 's')).rejects.toThrow(/workspace open on the Mac changed/)
    open = '/other'
    await expect(apply.start('/ws', 'a')).rejects.toThrow(/workspace open on the Mac changed/)
    expect(Object.keys(apply).sort()).toEqual(['answer', 'cancel', 'current', 'fill', 'show', 'start'])
  })
})

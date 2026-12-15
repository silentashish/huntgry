import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Preparer } from '../fixtures/app'
import { fakeAgents, installFakeAgents } from '../fixtures/fake-agent'
import { expect, test } from '../fixtures/servers/fixture'
import { evaluateInTab, expectTabLoaded } from '../fixtures/tabs'
import { BrowserPage } from '../pages/browser'
import { SettingsPage } from '../pages/settings'
import { Shell } from '../pages/shell'

/**
 * Apply autofill from Claude (#195), in the built app against the mock ATS on 127.0.0.1: Claude
 * starts Apply for the Lever application over MCP, the window comes forward on the Browser page,
 * the in-app browser fills the form, Claude reads the report (labels and states, never the values
 * typed into the page), answers the open questions, and nothing is ever submitted.
 */

const LEVER = 'software-engineer/lever-mock/lv-1'
const APPLIED = 'software-engineer/applied-mock/ap-1'
/** What the mocks workspace's master profile fills: none of it may reach Claude. */
const PROFILE_VALUES = ['Alex Rivera', 'alex.rivera@example.com', '(555) 010-0199', 'alex-rivera-example', 'Portland']
let port = 0

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const { port: p } = s.address() as { port: number }
      s.close(() => resolve(p))
    })
  })
}

const withMcp: Preparer = {
  prepare: async ({ sandbox }) => {
    port = await freePort()
    const file = join(sandbox.userData, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as Record<string, unknown>
    // No model answers in this spec: the report is what the page and the profile give.
    await writeFile(file, JSON.stringify({ ...settings, mcp: { port }, aiAnswers: false }, null, 2))
    return installFakeAgents(sandbox)
  }
}

type Field = { label: string; state: string; question?: string; options?: string[]; kind: string }
type View = { sessionId: string; status: string; fields: Field[] }

const text = (r: unknown): string => ((r as CallToolResult).content[0] as { text: string }).text
const view = (r: unknown): View => ((r as CallToolResult).structuredContent as { session: View }).session

test.use({ workspace: 'mocks', prepare: withMcp })

test('Claude starts Apply on a mock Lever form: the page is filled, Claude sees labels only, answers, and nothing is submitted', async ({ app, mock }) => {
  const shell = new Shell(app.window)
  await shell.goTo('settings')
  const settings = new SettingsPage(app.window)
  await settings.sectionLink('Claude (MCP)').click()
  await settings.mcpSwitch.click({ force: true })
  await expect(settings.mcpCard.getByText('Listening', { exact: true })).toBeVisible()
  await settings.mcpButton('Add to Claude Code').click()
  await expect(settings.mcpCard.getByText(/Added "huntgry"/)).toBeVisible()
  const add = (await fakeAgents(app).invocations()).filter((i) => i.mode === 'mcp' && i.args![1] === 'add-json' && !!i.input).at(-1)!
  const token = (JSON.parse(add.input!) as { headers: { Authorization: string } }).headers.Authorization.slice('Bearer '.length)
  const client = new Client({ name: 'e2e', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))

  try {
    // An application already marked applied needs the user's yes first, like the Apply button.
    const applied = await client.callTool({ name: 'huntgry_apply_start', arguments: { applicationId: APPLIED } })
    expect(applied.isError).toBe(true)
    expect(text(applied)).toMatch(/already marked applied \(2026-09-20\)\. Ask the user/)

    // Start from Settings: the window comes forward on the Browser page and the tab opens the Lever form.
    const start = await client.callTool({ name: 'huntgry_apply_start', arguments: { applicationId: LEVER } })
    expect(start.isError, text(start)).toBeFalsy()
    expect(text(start)).toContain('Started Apply for Software Engineer · Lever Mock. Huntgry’s window shows the Browser page.')
    await shell.expectActive('browser')
    await expectTabLoaded(app.electronApp, '/lever/', 'Acme - Software Engineer')
    const browser = new BrowserPage(app.window)
    await browser.apply.expectStatus('Filled: review and submit')

    // The in-app browser filled the page from the profile.
    expect(await evaluateInTab<string>(app.electronApp, '/lever/', 'document.querySelector(\'input[name="email"]\').value')).toBe('alex.rivera@example.com')
    expect(await evaluateInTab<number>(app.electronApp, '/lever/', 'document.querySelector(\'input[name="resume"]\').files.length')).toBe(1)

    // Claude's status: labels and states, the options of open questions, never a value typed into the page.
    let status = await client.callTool({ name: 'huntgry_apply_status', arguments: {} })
    expect(status.isError, text(status)).toBeFalsy()
    const shown = JSON.stringify(status)
    for (const value of PROFILE_VALUES) expect(shown, value).not.toContain(value)
    let v = view(status)
    expect(v.status).toBe('filled')
    expect(v.fields.find((f) => f.label === 'Email')).toMatchObject({ state: 'filled' })
    expect(text(status)).toContain('never submits')
    // Open questions carry an opaque reference, never the page's own field name.
    expect(shown).not.toMatch(/cards\[|eeo\[|fieldId/)
    const interest = v.fields.find((f) => f.label === 'What interests you about this role?')!
    expect(interest).toMatchObject({ state: 'needs-answer', kind: 'textarea', question: expect.stringMatching(/^q[0-9a-f]{12}$/) })
    // The sponsorship question is a choice Huntgry leaves open here (no saved answer, AI answers off).
    const sponsorship = v.fields.find((f) => f.label === 'Will you require visa sponsorship?')!
    expect(sponsorship).toMatchObject({ state: 'needs-answer', kind: 'radio', options: ['Yes', 'No'] })
    const SPONSOR = 'input[name="cards[00000000-0000-4000-8000-0000000000c1][field1]"]'
    const checkedSponsor = () => evaluateInTab<string | null>(app.electronApp, '/lever/', `document.querySelector('${SPONSOR}:checked')?.value ?? null`)

    // Claude answers the open question; the page gets the text, the panel follows.
    const answer = await client.callTool({ name: 'huntgry_apply_answer', arguments: { sessionId: v.sessionId, question: interest.question!, value: 'Building reliable developer tools.' } })
    expect(answer.isError, text(answer)).toBeFalsy()
    await expect
      .poll(() => evaluateInTab<string>(app.electronApp, '/lever/', 'document.querySelector(\'textarea[name="cards[00000000-0000-4000-8000-0000000000c1][field0]"]\').value'))
      .toBe('Building reliable developer tools.')

    // A choice must be one of the page's options: refused with the app's message, the page untouched.
    await new Promise((r) => setTimeout(r, 2_100))
    status = await client.callTool({ name: 'huntgry_apply_status', arguments: {} })
    v = view(status)
    const open = v.fields.find((f) => f.label === 'Will you require visa sponsorship?')!
    expect(open).toMatchObject({ state: 'needs-answer', options: ['Yes', 'No'] })
    const wrong = await client.callTool({ name: 'huntgry_apply_answer', arguments: { sessionId: v.sessionId, question: open.question!, value: 'Maybe' } })
    expect(wrong.isError).toBe(true)
    expect(text(wrong)).toBe('Pick one of the options the page offers.')
    expect(await checkedSponsor()).toBeNull()

    // Audited as Claude (MCP); the answer's text is not in the log.
    const audit = (await readFile(join(app.workspace!, '.huntgry', 'remote-audit.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const applyLines = audit.filter((l) => String(l.name).startsWith('apply.'))
    expect(applyLines.map((l) => [l.deviceId, l.name, l.started ? 'started' : l.ok])).toEqual([
      ['claude-mcp', 'apply.start', false],
      ['claude-mcp', 'apply.start', 'started'],
      ['claude-mcp', 'apply.start', true],
      ['claude-mcp', 'apply.answer', 'started'],
      ['claude-mcp', 'apply.answer', true],
      ['claude-mcp', 'apply.answer', false]
    ])
    expect(JSON.stringify(audit)).not.toMatch(/Building reliable developer tools\.|Maybe|cards\[/)

    // End the session: the tab stays, nothing was ever submitted.
    const cancel = await client.callTool({ name: 'huntgry_apply_cancel', arguments: { sessionId: v.sessionId } })
    expect(cancel.isError, text(cancel)).toBeFalsy()
    await expect(browser.apply.endButton).toHaveCount(0)
    expect(text(await client.callTool({ name: 'huntgry_apply_status', arguments: {} }))).toMatch(/No apply session is open/)
    expect(mock.requests.filter((r) => r.includes('submit') || r.includes('thanks'))).toEqual([])
    await expect(readFile(mock.submissionFile, 'utf8')).rejects.toThrow()
  } finally {
    await client.close()
  }
})

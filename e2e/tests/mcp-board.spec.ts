import { readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { expect, test, type Preparer } from '../fixtures/app'
import { fakeAgents, installFakeAgents } from '../fixtures/fake-agent'
import { BoardPage } from '../pages/board'
import { JobsPage } from '../pages/jobs'
import { ProfileEditor } from '../pages/profile-editor'
import { SettingsPage } from '../pages/settings'
import { Shell } from '../pages/shell'

/**
 * Claude and the Board (#193, owner's added scope, AC 7–9), in the built app with the demo workspace:
 * Claude reads each job's Board status, moves an application with huntgry_set_job_status and the open
 * Board shows the move without a reload (the same huntgry.json fields a Board move writes), a refused
 * move says why, and huntgry_open_job brings up a saved job's drawer or an application's Board card.
 */

const ACME = 'software-engineer/acme/acme-4821'
const UMBRELLA = 'data-engineer/umbrella/umb-12'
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
    await writeFile(file, JSON.stringify({ ...settings, mcp: { port } }, null, 2))
    return installFakeAgents(sandbox)
  }
}

const text = (r: unknown): string => ((r as CallToolResult).content[0] as { text: string }).text

test.describe('Claude and the Board', () => {
  test.use({ workspace: 'demo', prepare: withMcp })

  test('reads Board status, moves a card like the Board does (open Board updates), and opens a job in the window', async ({ app }) => {
    const shell = new Shell(app.window)
    const today = new Date().toISOString().slice(0, 10)

    // Turn the server on and register it (the fake claude hands back the token it was given on stdin).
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
      // AC 7: Board status on the jobs and the Board as a numbered list.
      const jobs = await client.callTool({ name: 'huntgry_list_jobs', arguments: { status: 'all' } })
      expect(text(jobs)).toMatch(/^1\. Staff Backend Engineer · Initech · Remote \[hiring\.cafe:demo-1\]\n {3}To do · match ≈?\d+/m)
      expect((await client.callTool({ name: 'huntgry_list_jobs', arguments: { boardStatus: 'not-started' } })).structuredContent).toMatchObject({ total: 1 })
      const board = await client.callTool({ name: 'huntgry_list_applications', arguments: {} })
      expect(text(board)).toMatch(/^Ready to apply \(2\):$/m)
      expect(text(board)).toMatch(/^Interviewing \(1\):\n\d+\. Platform Engineer · Initech \[application platform-engineer\/initech\/init-9\] · applied 2026-09-22$/m)

      // AC 8: the open Board moves the card when Claude moves it, with no reload.
      await shell.goTo('board')
      const boardPage = new BoardPage(app.window)
      await boardPage.expectIn('ready', 'Senior Software Engineer')
      const moved = await client.callTool({ name: 'huntgry_set_job_status', arguments: { applicationId: ACME, status: 'applied' } })
      expect(moved.isError).toBeFalsy()
      expect(text(moved)).toBe(`Moved Senior Software Engineer · Acme from Ready to apply to Applied. Applied ${today}.`)
      await boardPage.expectIn('applied', 'Senior Software Engineer')

      // The same huntgry.json fields a Board move writes: move the other Ready card with the Board's own menu and compare.
      await boardPage.moveTo('Data Engineer, Streaming', 'applied')
      await boardPage.expectIn('applied', 'Data Engineer, Streaming')
      const byClaude = JSON.parse(await readFile(join(app.workspace!, ...ACME.split('/'), 'huntgry.json'), 'utf8')) as Record<string, unknown>
      const byBoard = JSON.parse(await readFile(join(app.workspace!, ...UMBRELLA.split('/'), 'huntgry.json'), 'utf8')) as Record<string, unknown>
      expect(Object.keys(byClaude).sort()).toEqual(Object.keys(byBoard).sort())
      expect(byClaude).toMatchObject({ status: 'applied', appliedAt: today, notes: '' })
      expect(byBoard).toMatchObject({ status: 'applied', appliedAt: today, notes: '' })

      // Refused the way the Board refuses (an applied card cannot go back to To do), and an unknown job.
      const refused = await client.callTool({ name: 'huntgry_set_job_status', arguments: { applicationId: ACME, status: 'not-started' } })
      expect(refused.isError).toBe(true)
      expect(text(refused)).toMatch(/^On the Board, "Senior Software Engineer" cannot move from Applied to To do\. It can move to: /)
      expect(text(await client.callTool({ name: 'huntgry_set_job_status', arguments: { jobId: 'url:nope', status: 'applied' } }))).toBe('No saved job has this id. List the jobs with huntgry_list_jobs.')

      // Audited as Claude (MCP).
      const audit = (await readFile(join(app.workspace!, '.huntgry', 'remote-audit.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      expect(audit.filter((l) => l.name === 'board.move').map((l) => [l.deviceId, l.started ? 'started' : l.ok])).toEqual([
        ['claude-mcp', 'started'],
        ['claude-mcp', true],
        ['claude-mcp', false],
        ['claude-mcp', false]
      ])

      // AC 9: open a saved job (Jobs → Saved drawer) and an application (its Board card drawer), from another page.
      await shell.goTo('settings')
      // The window was minimized: open_job brings it back to the front.
      await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize())
      await expect.poll(() => app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized())).toBe(true)
      const openSaved = await client.callTool({ name: 'huntgry_open_job', arguments: { jobId: 'hiring.cafe:demo-1' } })
      expect(text(openSaved)).toBe('Opened Staff Backend Engineer · Initech in Huntgry (its drawer on Jobs → Saved).')
      await expect.poll(() => app.electronApp.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; return !w.isMinimized() && w.isVisible() })).toBe(true)
      const jobsPage = new JobsPage(app.window)
      await expect(jobsPage.drawer).toBeVisible()
      await expect(jobsPage.drawer).toContainText('Staff Backend Engineer')
      await app.window.keyboard.press('Escape')
      await expect(jobsPage.drawer).toBeHidden()

      // Window actions have their own cooldown (one every 2 s).
      await app.window.waitForTimeout(2_100)
      const openApp = await client.callTool({ name: 'huntgry_open_job', arguments: { applicationId: ACME } })
      expect(text(openApp)).toBe('Opened Senior Software Engineer · Acme in Huntgry (its card on the Board).')
      await expect(boardPage.heading).toBeVisible()
      await expect(boardPage.drawer).toBeVisible()
      await expect(boardPage.drawer.getByRole('heading', { level: 2 })).toContainText('acme', { ignoreCase: true })

      // Unsaved work: the owner is asked first, and cancelling keeps them where they are.
      await boardPage.closeDrawer()
      await shell.goTo('profile')
      const editor = new ProfileEditor(app.window)
      await expect(editor.savedBadge).toBeVisible()
      await editor.field('Full name').fill('Alex Rivera-Unsaved')
      await app.window.waitForTimeout(2_100)
      const asked = await client.callTool({ name: 'huntgry_open_job', arguments: { jobId: 'hiring.cafe:demo-1' } })
      expect(text(asked)).toBe('Huntgry is asking you to confirm leaving unsaved changes; Staff Backend Engineer · Initech opens (its drawer on Jobs → Saved) only if you confirm.')
      await expect(editor.leaveDialog).toBeVisible()
      // While that prompt shows, another request does not replace it.
      await app.window.waitForTimeout(2_100)
      const busy = await client.callTool({ name: 'huntgry_open_job', arguments: { applicationId: ACME } })
      expect(text(busy)).toBe('Huntgry is showing a confirmation already, so nothing was opened. Answer it in the app, then ask again.')
      await expect(editor.leaveDialog).toContainText('Leaving the page throws it away')
      await editor.leaveDialog.getByRole('button', { name: 'Keep editing' }).click()
      await expect(editor.leaveDialog).toBeHidden()
      await shell.expectActive('profile')
      await expect(editor.field('Full name')).toHaveValue('Alex Rivera-Unsaved')
    } finally {
      await client.close()
    }
  })
})

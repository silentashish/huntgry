import { app, ipcMain, type WebContents } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { factsFromProfile, isFactKey, type FactKey } from '@shared/apply-facts'
import { APPLY_CHANNELS } from '@shared/apply-types'
import { fillProfileFrom, fillValuesFrom } from '@shared/apply-values'
import { browserManager, onPopupTab } from '../browser/manager'
import { localUrlsAllowed } from '../cli/dev-urls'
import { requireCurrentWorkspace, settingsFile } from '../current-workspace'
import { loadSettings, saveSettings } from '../workspace/settings'
import { emit } from '../events'
import { readProfile } from '../profile/store'
import { inspectWorkspace } from '../workspace/inspect'
import { resolveApplicationFile, resolveApplicationFolder } from '../applications/safe-path'
import { readApplication } from '../applications/scan'
import {
  clearAnswers,
  forgetFact,
  forgetQuestion,
  pageAnswers,
  readAnswers,
  rememberAnswer,
  rememberMappings,
  savedAnswers,
  setFact,
  MAX_FACT_CHARS,
  type Answers
} from './answers-store'
import { draftAnswers } from './draft-answers'
import { mapQuestions, type MapContext } from './map-questions'
import { availableMapper } from './mapper'
import { ApplyService, type AnswersDeps, type ApplyPage } from './service'

/** The service's view of a tab: its preload's messages, main-frame loads and its end. */
function pageOf(wc: WebContents): ApplyPage {
  return {
    send: (channel, payload) => {
      if (!wc.isDestroyed()) wc.send(channel, payload)
    },
    onMessage: (channel, listener) => {
      // `wc.ipc` only carries messages from this tab, never from the app window or other tabs.
      const handler = (_e: unknown, payload: unknown) => listener(payload)
      wc.ipc.on(channel, handler)
      return () => wc.ipc.removeListener(channel, handler)
    },
    onLoad: (listener) => {
      const full = () => listener(true)
      const inPage = (_e: unknown, _url: string, isMainFrame: boolean) => {
        if (isMainFrame) listener(false)
      }
      wc.on('did-finish-load', full)
      wc.on('did-navigate-in-page', inPage)
      return () => {
        if (wc.isDestroyed()) return
        wc.removeListener('did-finish-load', full)
        wc.removeListener('did-navigate-in-page', inPage)
      }
    },
    onNavigate: (listener) => {
      const navigated = (_e: unknown, url: string) => listener(url)
      wc.on('did-navigate', navigated)
      return () => {
        if (!wc.isDestroyed()) wc.removeListener('did-navigate', navigated)
      }
    },
    onNavigationStart: (listener) => {
      const started = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (details.isMainFrame && !details.isSameDocument) listener()
      }
      wc.on('did-start-navigation', started)
      return () => {
        if (!wc.isDestroyed()) wc.removeListener('did-start-navigation', started)
      }
    },
    onClosed: (listener) => {
      wc.once('destroyed', listener)
      return () => {
        if (!wc.isDestroyed()) wc.removeListener('destroyed', listener)
      }
    }
  }
}

const workspacePath = async () => (await requireCurrentWorkspace()).path

/** Facts the workspace's master profile states (work authorization); none when it cannot be read. */
async function profileSeeds(ws: string): Promise<Partial<Record<FactKey, string>>> {
  try {
    const inspection = await inspectWorkspace(ws)
    if (!inspection.masterProfile) return {}
    const doc = await readProfile(join(inspection.path, inspection.masterProfile))
    return factsFromProfile(doc.profile.contact.workAuthorization)
  } catch {
    return {}
  }
}

/**
 * Remembered answers live under userData (answers-store.ts); the model gets the question text and the application's
 * context (company, role, job description, master profile), never a stored answer. The service passes
 * the workspace its session started in, so a workspace switch mid-session cannot mix two people's answers.
 */
const answers: AnswersDeps = {
  load: async (ws) => {
    // The profile seeds come from that workspace's own master profile, not whichever workspace is open now.
    const [stored, seeds] = await Promise.all([readAnswers(ws), profileSeeds(ws)])
    return pageAnswers(stored, seeds)
  },
  remember: async (ws, answer) => {
    await rememberAnswer(ws, answer)
  },
  rememberMappings: async (ws, mappings) => {
    await rememberMappings(ws, mappings)
  },
  map: async (ws, applicationId, questions) => {
    const cli = await availableMapper(ws)
    if (!cli) throw new Error('No model available to map questions.')
    return mapQuestions(questions, cli, await mapContext(ws, applicationId))
  },
  draft: async (ws, applicationId, questions) => {
    const read = (file: string) =>
      resolveApplicationFile(ws, applicationId, file)
        .then((p) => readFile(p, 'utf8'))
        .catch(() => '')
    const [jobDescription, tailored] = await Promise.all([read('job-description.md'), read('resume_data.json')])
    // Without a tailored resume, the workspace's master profile is the applicant's story.
    const resume = tailored || (await masterProfileText(ws))
    if (!jobDescription.trim() || !resume.trim()) return []
    const cli = await availableMapper(ws)
    if (!cli) throw new Error('No model available to draft answers.')
    return draftAnswers(questions, { jobDescription, resume }, cli)
  }
}

/** What the answering call knows about the application (#136); a part that cannot be read is empty. */
async function mapContext(ws: string, applicationId: string): Promise<MapContext> {
  const record = await resolveApplicationFolder(ws, applicationId)
    .then((folder) => readApplication(ws, folder))
    .catch(() => null)
  const jobDescription = await resolveApplicationFile(ws, applicationId, 'job-description.md')
    .then((p) => readFile(p, 'utf8'))
    .catch(() => '')
  return { company: record?.company ?? '', role: record?.role ?? '', jobDescription, profile: await masterProfileText(ws) }
}

/** The workspace's master profile as written, or '' when it cannot be read. */
async function masterProfileText(ws: string): Promise<string> {
  try {
    const inspection = await inspectWorkspace(ws)
    return inspection.masterProfile ? await readFile(join(inspection.path, inspection.masterProfile), 'utf8') : ''
  } catch {
    return ''
  }
}

/** "Pick dropdown answers automatically" (Settings): on unless the user turned it off. */
const pickSetting = async () => (await loadSettings(settingsFile())).pickDropdowns !== false

/** "Use AI to answer unknown questions" (Settings, #136): on unless the user turned it off. */
const aiAnswersSetting = async () => (await loadSettings(settingsFile())).aiAnswers !== false

/** The master profile of `ws` (the workspace the session starts in, not whichever is open by the time it is read). */
async function profileOf(ws: string) {
  const inspection = await inspectWorkspace(ws)
  if (!inspection.masterProfile) throw new Error('This workspace has no master profile.')
  return (await readProfile(join(inspection.path, inspection.masterProfile))).profile
}

const service = new ApplyService({
  workspace: workspacePath,
  values: async (ws) => fillValuesFrom(await profileOf(ws)),
  profile: async (ws) => fillProfileFrom(await profileOf(ws)),
  answers,
  pickWidgets: pickSetting,
  aiAnswers: aiAnswersSetting,
  openTab: async (url, options) => {
    const tabId = await browserManager().openTab(url, options?.activate ?? true)
    // Automation's hidden tab (#154): a hidden page is throttled, and its fill would stall.
    if (options?.background) browserManager().getWebContents(tabId).setBackgroundThrottling(false)
    return tabId
  },
  closeTab: (tabId) => {
    try {
      browserManager().close(tabId)
    } catch {
      // The window (and its tabs) may be gone already.
    }
  },
  navigate: (tabId, url) => browserManager().navigate(tabId, url),
  page: (tabId) => pageOf(browserManager().getWebContents(tabId)),
  attachDebugger: (tabId) => browserManager().attachDebugger(tabId),
  emit: (session) => emit('apply:session', session),
  onTabOpened: (listener) => onPopupTab(listener),
  allowLocalEmbeds: localUrlsAllowed(app.isPackaged)
})

function requireApplicationId(id: unknown): string {
  if (typeof id !== 'string' || !id || id.length > 600) throw new Error('Invalid application id.')
  return id
}

function requireSessionId(id: unknown): string {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid apply session.')
  return id
}

function requireText(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || !v || v.length > max) throw new Error(`Invalid ${what}.`)
  return v
}

/** `{ fact }` (a known fact key) or `{ question }` (a memory key). */
function requireForgetTarget(v: unknown): { fact: FactKey } | { question: string } {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
  if (isFactKey(o.fact)) return { fact: o.fact }
  return { question: requireText(o.question, 'question', 300) }
}

/**
 * Automation's view of the apply service (#154), main only: whether a session is open, the unattended
 * `prepare`, and the user's open of a prepared fill. Nothing here is exposed over IPC.
 */
export const applyForAutomation = {
  busy: (): boolean => service.busy(),
  prepare: (applicationId: string, options?: { timeoutMs?: number }) => service.prepare(applicationId, options),
  start: (applicationId: string, seed?: Parameters<ApplyService['start']>[1]) => service.start(applicationId, seed),
  current: () => service.current()
}

/**
 * Claude's view of the apply service (#195, main only; see `mcp/apply-service.ts`): the Apply button's start,
 * Fill again, an answer and Cancel, and which workspace the shown session belongs to. Settings, saved answers
 * and Automation's `prepare` are not part of it.
 */
export const applyForMcp = {
  current: () => service.current(),
  workspaceOf: (sessionId?: string) => service.workspaceOf(sessionId),
  privateTerms: (sessionId: string) => service.privateTerms(sessionId),
  start: (applicationId: string, workspace: string) => service.startForMcp(applicationId, workspace),
  fill: (sessionId: string) => service.fillForMcp(sessionId),
  answer: (sessionId: string, fieldId: string, value: string) => service.answerForMcp(sessionId, fieldId, value),
  cancel: (sessionId: string) => service.cancel(sessionId)
}

/** Ends any apply session (app quit). */
export function stopApply(): void {
  service.stop()
}

/**
 * Auto-apply: the renderer sends ids only; paths, profile values and pages
 * stay in main. An answer (#71) is a field id and a value, checked against
 * the field the page reported.
 */
export function registerApplyIpc(): void {
  ipcMain.handle(APPLY_CHANNELS.start, (_e, id: unknown) => service.start(requireApplicationId(id)))
  ipcMain.handle(APPLY_CHANNELS.fill, (_e, id: unknown) => service.fill(requireSessionId(id)))
  ipcMain.handle(APPLY_CHANNELS.cancel, (_e, id: unknown) => service.cancel(requireSessionId(id)))
  ipcMain.handle(APPLY_CHANNELS.current, () => service.current())
  ipcMain.handle(APPLY_CHANNELS.answer, (_e, id: unknown, fieldId: unknown, value: unknown, remember: unknown) =>
    service.answer(requireSessionId(id), requireText(fieldId, 'field', 200), requireText(value, 'answer', 500), remember === true)
  )
  // Every result carries the profile's seeds, so the Profile's Application details can show "From your profile".
  const listed = async (ws: string, answers: Answers) => savedAnswers(answers, await profileSeeds(ws))
  ipcMain.handle(APPLY_CHANNELS.answers, async () => {
    const ws = await workspacePath()
    return listed(ws, await readAnswers(ws))
  })
  ipcMain.handle(APPLY_CHANNELS.setFact, async (_e, fact: unknown, value: unknown) => {
    if (!isFactKey(fact)) throw new Error('Invalid fact.')
    if (typeof value !== 'string' || value.length > MAX_FACT_CHARS) throw new Error('Invalid answer.')
    const ws = await workspacePath()
    return listed(ws, await setFact(ws, fact, value))
  })
  ipcMain.handle(APPLY_CHANNELS.forgetAnswer, async (_e, target: unknown) => {
    const t = requireForgetTarget(target)
    const ws = await workspacePath()
    return listed(ws, 'fact' in t ? await forgetFact(ws, t.fact) : await forgetQuestion(ws, t.question))
  })
  ipcMain.handle(APPLY_CHANNELS.pickSetting, () => pickSetting())
  ipcMain.handle(APPLY_CHANNELS.setPickSetting, async (_e, on: unknown) => {
    if (typeof on !== 'boolean') throw new Error('Invalid setting.')
    await saveSettings(settingsFile(), { pickDropdowns: on })
    return pickSetting()
  })
  ipcMain.handle(APPLY_CHANNELS.aiAnswersSetting, () => aiAnswersSetting())
  ipcMain.handle(APPLY_CHANNELS.setAiAnswersSetting, async (_e, on: unknown) => {
    if (typeof on !== 'boolean') throw new Error('Invalid setting.')
    await saveSettings(settingsFile(), { aiAnswers: on })
    return aiAnswersSetting()
  })
  ipcMain.handle(APPLY_CHANNELS.forgetAllAnswers, async () => {
    const ws = await workspacePath()
    return listed(ws, await clearAnswers(ws))
  })
}

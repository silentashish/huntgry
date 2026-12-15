import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import type { Job } from '@shared/jobs-types'
import type { EnqueueResult, QueueState } from '@shared/queue-types'
import type { AgentStatus, RunSummary, TranscriptItem } from '@shared/runner-types'
import {
  COMMAND_TTL_SECONDS,
  LIMITS,
  ProtocolError,
  errorOf,
  isReadCommand,
  requireCommandEnvelope,
  requireFileChunk,
  requireFresh,
  requireCommand,
  requireNextSeq,
  requireRemoteJob,
  requireWorkspace,
  jsonBytes,
  toBase64,
  ttlFor,
  type Envelope,
  type EnvelopeError,
  type FileChunk,
  type NotificationCategory,
  type RemoteCommand,
  type RemoteCommandName,
  type ReviewDetail,
  type ReviewItem,
  type StatusSummary
} from '@shared/remote'
import type { PipelineState as DesktopPipelineState } from '@shared/pipeline-types'
import type {
  ApproveReviewInput,
  DiscardReviewInput,
  RejectReframingInput,
  RerunReviewInput,
  ReviewDetail as DesktopReviewDetail,
  ReviewItem as DesktopReviewItem,
  ReviewOutcome,
  ReviewVia
} from '@shared/review-types'
import { isSettledReview } from '../review/service'
import { MAX_TEXT } from '../cli/command'
import { assertPublicUrl, type ResolveHost } from '../cli/public-url'
import { requireRunId } from '../cli/runs'
import { requirePipelineStartInput } from '../pipeline/service'
import { requireEnqueueInput, requireItemId } from '../queue/queue'
import { WorkspaceChangedError } from '../workspace/changed'
import type { AgentId } from '@shared/runner-types'
import { AuditLog, type Known } from './audit'
import type { DeviceRecord, DeviceStore } from './devices'
import { projectJob, projectJobsPage, projectPipeline, projectQueue, NO_RUN, projectReviewDetail, projectReviewReframings, projectReviewItem, projectReviewList, projectRun, projectRunPage, projectRunsPage, projectStatus, safeText } from './project'
import type { WorkspaceIdentity } from './workspace'
import { appOf, boardInfo, boardOf, cardFor, planMove, requireBoardStatus, type BoardInfo, type BoardSnapshot, type BoardStatus } from './board-view'
import { BOARD_COLUMN_LABEL } from '@shared/board'
import type { ApplicationStatus } from '@shared/applications-types'
import type { OpenOutcome, OpenTarget } from '@shared/mcp-types'
import { JOB_ID_PATTERN } from '@shared/jobs-types'
import type { ApplySession, FieldReport } from '@shared/apply-types'
import { CREDENTIAL_LABEL, isAnswerable, projectApplySession, type ApplySessionView, type ApplySnapshot } from './apply-view'

/**
 * The remote gateway (ADR-0001, "One command round trip", "Commit order on the desktop"):
 * a second caller of the same services the `ipc.ts` files call, reached only through the
 * allow-listed `RemoteCommand` names, with the same validators (`requireRunId`,
 * `requireItemId`, `requireEnqueueInput`, `assertPublicUrl`, `MAX_TEXT`) and one audit log
 * as the durable commit. Electron-free: the session hands it decrypted envelopes, the app
 * hands it the services.
 */

export interface GatewayServices {
  desktopName: string
  appVersion: string
  /** The open workspace with its remote id; throws when none is open. */
  workspace(): Promise<WorkspaceIdentity>
  agents(): Promise<readonly Pick<AgentStatus, 'id' | 'ready'>[]>
  /** The agent new runs use when the phone names none (Settings). */
  defaultAgent(): Promise<AgentId>
  /**
   * Queue and runs take the workspace path the gateway checked as their first argument and act
   * on that workspace only: they throw `WorkspaceChangedError` rather than resolve the open
   * workspace again, so a switch while the command waited cannot redirect it.
   */
  queue: {
    state(workspace: string): Promise<QueueState>
    setPaused(workspace: string, paused: boolean): Promise<QueueState>
    cancel(workspace: string, itemId: string): Promise<QueueState>
    retry(workspace: string, itemId: string): Promise<QueueState>
    /** Takes what `requireEnqueueInput` returned, exactly like `queue/ipc.ts`. */
    enqueue(workspace: string, input: ReturnType<typeof requireEnqueueInput>): Promise<EnqueueResult>
    /** The queue holds a reply for one of its waiting runs; `null` for any other run. */
    reply(workspace: string, runId: string, text: string): Promise<RunSummary | 'held' | null>
  }
  runs: {
    list(workspace: string): Promise<RunSummary[]>
    get(workspace: string, runId: string): Promise<{ run: RunSummary; items: TranscriptItem[] }>
    /** Sends a reply to a run the queue does not manage (the Tailor page's path). */
    reply(workspace: string, runId: string, text: string): Promise<RunSummary>
    stop(workspace: string, runId: string): Promise<RunSummary>
    finish(workspace: string, runId: string): Promise<RunSummary>
  }
  jobs: {
    list(workspace: string): Promise<Job[]>
    /** Fetches a posting page and saves it (after `assertPublicUrl` passed). */
    addUrl(workspace: string, url: string): Promise<Job>
  }
  files: {
    /** Absolute path of a phone-fetchable file, resolved with the applications' safe-path rules. */
    resolve(workspace: string, applicationId: string, file: string): Promise<string>
  }
  /**
   * #31's pipeline (#41): the app's one `Pipeline`, the same methods as the desktop's
   * "Run unattended", Pause, Resume and Stop, each bound to the workspace the gateway checked.
   * Absent (tests, an older wiring): `pipeline.*` answer `unsupported`.
   */
  pipeline?: {
    state(workspace: string): Promise<DesktopPipelineState | null>
    /** Takes what `requirePipelineStartInput` returned, exactly like `pipeline/ipc.ts`. */
    start(workspace: string, input: ReturnType<typeof requirePipelineStartInput>): Promise<DesktopPipelineState>
    pause(workspace: string): Promise<DesktopPipelineState>
    resume(workspace: string): Promise<DesktopPipelineState>
    stop(workspace: string): Promise<DesktopPipelineState>
  }
  /**
   * #31's review service (#42): the desktop's list, detail and decisions, each bound to the
   * workspace the gateway checked; decisions use the desktop's `ReviewDeps` (the same reply
   * path, `afterReviewDecision`). Absent: `review.*` answer `unsupported`.
   */
  review?: {
    list(workspace: string): Promise<{ item: DesktopReviewItem; openGaps: number }[]>
    detail(workspace: string, applicationId: string): Promise<DesktopReviewDetail>
    approve(workspace: string, input: ApproveReviewInput, via: ReviewVia): Promise<ReviewOutcome>
    rerun(workspace: string, input: RerunReviewInput, via: ReviewVia): Promise<ReviewOutcome>
    discard(workspace: string, input: DiscardReviewInput, via: ReviewVia): Promise<ReviewOutcome>
    /** #159: stores a rejected-wording rule. Absent (an older wiring): `review.reframings` / `review.reject` answer `unsupported`. */
    reject?(workspace: string, input: RejectReframingInput, via: ReviewVia): Promise<ReviewOutcome>
    /** Results waiting for review whose run is done with them (the status count). */
    unreviewed(workspace: string): Promise<number>
  }
  /**
   * The Board for local callers (#193, owner's added scope). `snapshot` loads what the Board page
   * loads; the two writes are the Board's own moves (`moveFor`): an application's status through
   * `updateTracking` (as `applications:update-tracking` does), a saved job's dismissed flag through
   * `updateJob` (as `jobs:update` does). Each write tells open windows to reload the Board.
   * `open` focuses the window and shows one job (Saved drawer) or application (Board card).
   * Absent: the board commands answer `unsupported`.
   */
  board?: {
    snapshot(workspace: string): Promise<BoardSnapshot>
    setApplicationStatus(workspace: string, applicationId: string, status: ApplicationStatus): Promise<void>
    setJobDismissed(workspace: string, jobId: string, dismissed: boolean): Promise<void>
    open(target: OpenTarget): Promise<OpenOutcome>
  }
  /**
   * Apply autofill for local callers (#195): the Apply button's own apply service, through a
   * pinned adapter (`mcp/apply-service.ts`), nothing else. `current` names the workspace the shown session started in. Each
   * call is bound to the workspace the gateway checked and throws rather than act on another
   * (a session that started in another workspace, a switch while the command waited), and
   * answers with the session it named (never another that replaced it). `answer`
   * has no `remember`: saved answers change only in the app. `show` brings the window forward
   * on the Browser page, where the Apply panel follows the session. Absent: `unsupported`.
   */
  apply?: {
    /** The shown session, the workspace it started in and its private terms (`ApplySnapshot`), or null. */
    current(): Promise<ApplySnapshot | null>
    start(workspace: string, applicationId: string): Promise<ApplySnapshot>
    /** Each resolves with the session named, still in `workspace`, or rejects (ended or replaced meanwhile). */
    fill(workspace: string, sessionId: string): Promise<ApplySnapshot>
    answer(workspace: string, sessionId: string, fieldId: string, value: string): Promise<ApplySnapshot>
    cancel(workspace: string, sessionId: string): Promise<void>
    show(): Promise<OpenOutcome>
  }
  /** Transcripts may be sent to phones (Settings, default on). */
  transcripts(): boolean
  /** Settings' command TTLs in seconds (default `COMMAND_TTL_SECONDS`: 2 h costly, 24 h the rest). */
  commandTtl?(): { costly: number; default: number }
  /** DNS for `assertPublicUrl` (tests inject one). */
  resolveHost?: ResolveHost
  now?(): number
  /** Test hook: throw at a step of the commit order to simulate a crash. */
  crashAt?(step: 'before-start' | 'after-start' | 'after-execute' | 'after-finish', name: string): void
}

/** What the session sends back for one delivered frame. */
export interface GatewayReply {
  /** The result envelope to box for the device; `ack` = the command id (or the frame's ref) for the relay. */
  result: Pick<Envelope, 'kind' | 're' | 'ok' | 'error' | 'body' | 'ttl'>
  ack: string
}

/** RUNNER_CHANNELS.reply's message for an unattended run the queue cannot take a reply for right now. */
const UNATTENDED_REPLY = 'This unattended run cannot be continued now. Try again in a moment.'

/** Largest application file a phone may fetch (generated PDFs and notes are far smaller). */
export const MAX_REMOTE_FILE_BYTES = 32 * 1024 * 1024
/** A file chunk waits at the relay at most this long for the phone (#40); the phone asks again. */
export const FILE_CHUNK_TTL_SECONDS = 10 * 60

/** The relay ttl of a result: the command's own, except file chunks (24 KiB each) which are dropped after 10 minutes. */
export function resultTtl(commandTtl: number, name: RemoteCommandName): number {
  return name === 'file.get' ? Math.min(commandTtl, FILE_CHUNK_TTL_SECONDS) : commandTtl
}
const HASH_CACHE_SIZE = 32

/** Plaintext left for a queue projection inside a result envelope (envelope fields take the rest). */
const QUEUE_BUDGET = LIMITS.plaintextBytes - 4 * 1024

const RATE = {
  /** `queue.enqueue` / `pipeline.start`: once per 10 s per device. */
  costlyMs: 10_000,
  /** `run.reply` / `review.rerun`: once per 2 s per run. */
  replyMs: 2_000,
  /** Reads: 30 per minute per device. */
  readsPerMinute: 30
} as const

const REVIEW_COMMANDS: readonly RemoteCommandName[] = ['review.list', 'review.get', 'review.approve', 'review.rerun', 'review.discard', 'review.reframings', 'review.reject']
const PIPELINE_COMMANDS: readonly RemoteCommandName[] = ['pipeline.start', 'pipeline.pause', 'pipeline.resume', 'pipeline.stop']
const UNSUPPORTED = 'Pipelines and reviews are not available on this Mac yet. Update Huntgry.'

/**
 * A caller on this Mac that is not a paired phone (#193: Claude through the local MCP server).
 * It reaches the same dispatch, validators, rate limits and audit log as a phone, keyed by `id`
 * (the audit's `deviceId`), but only for `LOCAL_COMMANDS`.
 */
export interface LocalCaller {
  /** Written to the audit log as `deviceId`; never a phone's id (phones get UUIDs). */
  id: string
  /** What Settings → Remote control's audit log shows for it. */
  name: string
}

/** Claude through the local MCP server (#193). */
export const MCP_CALLER: LocalCaller = { id: 'claude-mcp', name: 'Claude (MCP)' }

/**
 * What a local caller may run: reads, adding a job by URL, enqueueing tailoring runs, pausing
 * the queue and replying to a run. Never a review decision (approve, re-run, discard, reject),
 * the unattended pipeline, cancelling or retrying queue items, stopping runs, files or
 * notification settings: human decisions stay in the app and on the phone.
 */
export const LOCAL_COMMANDS = [
  'status.get',
  'queue.get',
  'queue.setPaused',
  'queue.enqueue',
  'jobs.list',
  'jobs.addUrl',
  'runs.list',
  'run.get',
  'run.reply',
  'review.list',
  'review.get'
] as const satisfies readonly RemoteCommandName[]
export type LocalCommandName = (typeof LOCAL_COMMANDS)[number]

const NO_WORKSPACE = 'No workspace is open in Huntgry. Open one in the app first.'
const NO_SUCH_JOB = 'No saved job has this id. List the jobs with huntgry_list_jobs.'
const NOT_RUN_NO_AUDIT = 'Huntgry could not write its audit log, so the command was not run.'
const OUTCOME_NOT_RECORDED = 'The command ran, but Huntgry could not record its outcome in the audit log. Check the app before you try again.'
const NO_BOARD = 'The Board is not available on this Mac yet. Update Huntgry.'
const SHUTTING_DOWN = 'Huntgry is turning the MCP server off; this command was not run.'
const CARD_CHANGED = 'The card changed on the Board while this move was waiting, so nothing was written'
/** Window actions (`huntgry_open_job`, #193): one every 2 s per caller; the same job again within 10 s is answered, not repeated. */
const OPEN_COOLDOWN_MS = 2_000
const OPEN_COALESCE_MS = 10_000
const NO_SUCH_APPLICATION = 'No application has this id. List them with huntgry_list_applications.'
/** Board moves by a local caller (#193): at most 20 a minute. */
const LOCAL_MOVES_PER_MINUTE = 20
/** `jobs.addUrl` for a local caller (#193): one fetch at a time, at most 6 a minute. */
const LOCAL_FETCH = { concurrent: 1, perMinute: 6 } as const
const NOT_LOCAL = 'This command is not available here. Use the Huntgry app or your phone.'
const NO_APPLY = 'Apply autofill is not available on this Mac yet. Update Huntgry.'
const NO_APPLY_SESSION = 'This apply session has ended. Check huntgry_apply_status, or start Apply again.'
const OTHER_WORKSPACE_SESSION = 'This apply session belongs to another workspace; nothing was done. Finish it in the app.'
const NO_APPLICATION = 'This job has no tailored application yet. Tailor it first (huntgry_tailor_job), approve the result, then start Apply.'
const CREDENTIAL_FIELD = 'Huntgry never types a password, sign-in code or id number for Claude. The user types it in the page.'
const NO_SUCH_QUESTION = 'That question is no longer on this page. Check huntgry_apply_status for the questions it lists now.'
const APPLY_FAILED = 'Huntgry could not do this on the page. The user checks the Apply panel in Huntgry.'
const OTHER_WORKSPACE_TITLE = 'the application open in another workspace'
/** Apply writes by a local caller (#195): one start every 10 s, one fill or answer every 2 s per session, 30 actions a minute. */
const APPLY_RATE = { startMs: 10_000, pageMs: 2_000, perMinute: 30 } as const

/** Revisions remembered per device (a phone looks at a few results, not hundreds). */
const SERVED_PER_DEVICE = 64
const NOT_SERVED = 'This phone was not shown this version of the result. Open it again.'
const UNKNOWN_REFRAMING = 'One of the ticked reframings is not part of this result. Reload it and decide again.'
const NO_REJECT = 'Rejecting reframings is not available on this Mac yet. Update Huntgry.'

/** What one device was shown under one revision (`review.get`, or the detail a decision answered with). */
interface Served {
  applicationId: string
  runId: string
  /** The reframing ids listed in full on the phone: the only ones it may approve. */
  ids: Set<string>
}

/** The revision and ids of a review decision, kept in the write-ahead audit entry. */
function auditDetail(command: RemoteCommand): Record<string, unknown> | undefined {
  switch (command.name) {
    case 'review.approve':
      return { applicationId: command.args.applicationId, revision: command.args.revision, ids: command.args.approvedReframingIds ?? [] }
    case 'review.rerun':
      return { runId: command.args.runId, revision: command.args.revision }
    case 'review.discard':
      return { applicationId: command.args.applicationId, revision: command.args.revision }
    case 'review.reject':
      return { applicationId: command.args.applicationId, revision: command.args.revision, ids: [command.args.reframingId], better: command.args.betterWording !== undefined }
    default:
      return undefined
  }
}

/**
 * The review list for events (`review.needed`): every listed result as the phone sees it, and
 * whether its run is done with it (not still building, not re-running with the owner's answers).
 */
export async function pendingReviews(s: GatewayServices, workspace: WorkspaceIdentity): Promise<{ item: ReviewItem; settled: boolean }[]> {
  if (!s.review) return []
  return (await s.review.list(workspace.path)).map((e) => ({ item: projectReviewItem(e.item, e.openGaps), settled: isSettledReview(e.item) }))
}

/** "Run unattended"'s defaults when the phone sends no options (BulkTailorModal). */
const PIPELINE_OPTIONS = { coverLetter: true, dateStyle: 'right' } as const

/**
 * A desktop service's own refusal ("A pipeline is already running", a pre-flight blocker) is
 * shown on the phone as it is on the Mac, minus any path; anything else is left to `errorOf`.
 */
async function desktopCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    if (err instanceof ProtocolError || err instanceof WorkspaceChangedError || !(err instanceof Error)) throw err
    throw new ProtocolError('failed', safeText(err.message) || 'The command failed on your Mac.')
  }
}

/**
 * An Apply call (#195): the apply service's own refusals (`ApplyRefusal`, fixed wording with no page text, path or
 * value) and a workspace switch keep their message; anything else (a page's exception, a diagnostic that may quote
 * the page or the applicant) is logged here, on this Mac, and Claude and the audit log get a fixed message.
 */
async function applyCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    if (err instanceof ProtocolError) throw err
    if (err instanceof WorkspaceChangedError) throw new ProtocolError('invalid', err.message)
    if (err instanceof Error && err.name === 'ApplyRefusal') throw new ProtocolError('failed', err.message)
    console.error('[remote] apply failed:', err)
    throw new ProtocolError('failed', APPLY_FAILED)
  }
}

/** The status the phone sees (`status.get`, `hello`, heartbeats): queue, pipeline and agents of `workspace`. */
export async function statusOf(s: GatewayServices, workspace: WorkspaceIdentity): Promise<StatusSummary> {
  const [queue, agents, pipeline, unreviewed] = await Promise.all([
    s.queue.state(workspace.path),
    s.agents(),
    s.pipeline ? s.pipeline.state(workspace.path).catch(() => null) : Promise.resolve(null),
    s.review ? s.review.unreviewed(workspace.path).catch(() => 0) : Promise.resolve(0)
  ])
  return projectStatus({ desktopName: s.desktopName, appVersion: s.appVersion, workspace, queue, agents, pipeline, unreviewed })
}

/** Outcome of `Gateway.admit` for a non-command envelope. */
export type Admission = { status: 'new' | 'redelivered'; device: DeviceRecord } | { status: 'rejected'; error: EnvelopeError }

/** An audit or checkpoint write failed: the frame must stay unacked so the relay redelivers it. */
export class DurabilityError extends Error {
  constructor(readonly cause: unknown) {
    super(`remote state could not be saved: ${(cause as Error)?.message ?? String(cause)}`)
    this.name = 'DurabilityError'
  }
}

async function durable<T>(write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (err) {
    throw err instanceof DurabilityError ? err : new DurabilityError(err)
  }
}

/**
 * What identifies one delivered envelope: a SHA-256 over every field the phone sealed. The
 * relay redelivers the same ciphertext, so an exact redelivery has the same digest; a reused
 * id with another seq, device session, workspace, name or body does not.
 */
export function envelopeDigest(e: Envelope): string {
  const fields = [e.v, e.sid, e.from, e.seq, e.ts, e.ttl, e.kind, e.id ?? null, e.re ?? null, e.ws ?? null, e.name ?? null, e.ok ?? null, e.error ?? null, e.body ?? null]
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex')
}

/** Thrown by the `crashAt` test hook: stands for the process dying, so nothing below it runs or is recorded. */
export class SimulatedCrash extends Error {
  constructor(step: string) {
    super(`simulated crash at ${step}`)
    this.name = 'SimulatedCrash'
  }
}

/** Whoever sent a command: a paired phone's record, or a local caller (`sid` = `local`). */
type Caller = Pick<DeviceRecord, 'id' | 'sid'>

/** What a Board move answers; `refreshed: false` when the Board could not be read back (the move itself is done). */
export interface MoveResult {
  before: BoardInfo
  after: BoardInfo
  changed: boolean
  refreshed: boolean
}

/** What opening a job answers: where, what the window did, and the card. `repeated`: answered from the same request seconds ago. */
export type OpenResult = OpenTarget & { outcome: OpenOutcome; info: BoardInfo; repeated?: true }

/** What a local Apply action (#195) answers: the session as Claude may see it, and for a start what the window did. */
export interface ApplyResult {
  /** Null once a cancel ended it. */
  session: ApplySessionView | null
  /** `start`: the window brought forward on the Browser page (or not). */
  shown?: OpenOutcome
  /** `start`: the title of a session this start ended (as the Apply button ends it). */
  replaced?: string
}

/** The Apply actions a local caller may take (#195); submitting, signing in and saved answers are not among them. */
export const APPLY_ACTIONS = ['start', 'fill', 'answer', 'cancel'] as const
export type ApplyAction = (typeof APPLY_ACTIONS)[number]

/** An apply session id as `apply/ipc.ts` checks it. */
function requireApplySessionId(v: unknown): string {
  if (typeof v !== 'string' || !/^[0-9a-f-]{36}$/.test(v)) throw new ProtocolError('invalid', 'Give the apply session id huntgry_apply_status shows.')
  return v
}

function requireBoundedText(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new ProtocolError('invalid', `Give ${what} (at most ${max} characters).`)
  return v
}

/**
 * A saved job id as the desktop accepts it (`JOB_ID_PATTERN`, the same check `jobs:update` makes):
 * the ids the list tools show can always be passed back, whatever their length.
 */
export function requireSavedJobId(v: unknown): string {
  if (typeof v !== 'string' || !JOB_ID_PATTERN.test(v)) throw new ProtocolError('invalid', 'Give a saved job id as huntgry_list_jobs shows it.')
  return v
}

function requireTarget(v: unknown): { jobId?: string; applicationId?: string } {
  const t = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
  const jobId = typeof t.jobId === 'string' && JOB_ID_PATTERN.test(t.jobId) ? t.jobId : undefined
  const applicationId = typeof t.applicationId === 'string' && t.applicationId && t.applicationId.length <= LIMITS.applicationIdChars ? t.applicationId : undefined
  if ((jobId ? 1 : 0) + (applicationId ? 1 : 0) !== 1) throw new ProtocolError('invalid', 'Give a saved job id or an application id (one of them).')
  return jobId ? { jobId } : { applicationId }
}

/**
 * A local caller's error: a `ProtocolError` as it is; a desktop validator's or service's own
 * message ("Invalid job id.", "Select at most 100 jobs at a time.") as the app shows it, minus
 * any path (`safeText`, like `desktopCall`); anything without a message, the generic one.
 */
function localError(err: unknown): EnvelopeError {
  if (err instanceof ProtocolError || !(err instanceof Error)) return errorOf(err)
  return { code: 'failed', message: safeText(err.message) || errorOf(err).message }
}

const rateLimited = (message: string): never => {
  throw new ProtocolError('rate-limited', message)
}

export class Gateway {
  private lastCostly = new Map<string, number>()
  private lastReply = new Map<string, number>()
  private reads = new Map<string, number[]>()

  /** One audit log per workspace, loaded on first use. */
  private logs = new Map<string, Promise<AuditLog>>()
  /** Frames of one device are handled in order, so two frames with the same `seq` cannot both pass the check. */
  private chains = new Map<string, Promise<unknown>>()

  constructor(
    private services: GatewayServices,
    private devices: DeviceStore,
    private openAudit: (workspace: string) => AuditLog = AuditLog.forWorkspace
  ) {}

  private now(): number {
    return this.services.now?.() ?? Date.now()
  }

  /**
   * The workspace's audit log. On its first load the log proves each device's `lastSeq`
   * (the checkpoint in `devices.json` never lowers it), so a counter is derived, not trusted.
   */
  auditFor(workspace: string): Promise<AuditLog> {
    let pending = this.logs.get(workspace)
    if (!pending) {
      pending = (async () => {
        const log = this.openAudit(workspace)
        await log.load()
        // Per pairing: a phone paired again under the same id starts its counter over.
        for (const d of this.devices.list()) this.devices.raiseLastSeq(d.id, log.lastSeqOf(d.id, d))
        return log
      })()
      this.logs.set(workspace, pending)
      pending.catch(() => this.logs.delete(workspace))
    }
    return pending
  }

  /**
   * One decrypted envelope from a paired device, through the commit order:
   * (1) freshness, `seq`, `ws` and the allow-list in memory; (2) write-ahead audit entry
   * (fsync) for mutating commands; (3) execute; (4) outcome entry (fsync); (5) the result
   * with `ack`. Redelivered ids are answered from the log without executing.
   */
  handle(device: DeviceRecord, envelope: Envelope): Promise<GatewayReply> {
    const previous = this.chains.get(device.id) ?? Promise.resolve()
    const next = previous.then(
      () => this.handleNow(device, envelope),
      () => this.handleNow(device, envelope)
    )
    this.chains.set(device.id, next.catch(() => undefined))
    return next
  }

  /**
   * The device as the store has it now. A record removed (revoked, unpaired, rotated) or
   * replaced by a new pairing under the same id while this frame waited is `denied`: the
   * caller's copy is never trusted on its own.
   */
  private current(given: DeviceRecord): DeviceRecord {
    const device = this.devices.get(given.id)
    if (!device || device.sid !== given.sid || device.publicKey !== given.publicKey) throw new ProtocolError('denied', 'This phone is no longer paired with this Mac.')
    return device
  }

  /** The command must still be for the workspace it was checked against (the owner may switch during the audit fsync). */
  private async requireSameWorkspace(workspace: WorkspaceIdentity): Promise<void> {
    const now = await this.services.workspace().catch(() => null)
    if (!now || now.path !== workspace.path || now.id !== workspace.id) {
      throw new ProtocolError('invalid', 'The workspace open on the Mac changed; this command was not run.')
    }
  }

  private async handleNow(given: DeviceRecord, envelope: Envelope): Promise<GatewayReply> {
    const id = envelope.id ?? envelope.re ?? 'unknown'
    const ack = id
    const at = new Date(this.now()).toISOString()
    const digest = envelopeDigest(envelope)
    let seq: number | undefined
    let name = typeof envelope.name === 'string' ? envelope.name.slice(0, 64) : 'unknown'
    let audit: AuditLog | null = null
    try {
      if (envelope.kind !== 'cmd' || envelope.id === undefined) throw new ProtocolError('invalid', 'Not a command.')
      requireFresh(envelope, this.now())
      const workspace = await this.services.workspace()
      // An unreadable log is a storage failure: no answer and no ack, never a guess.
      audit = await durable(this.auditFor(workspace.path))
      // The store's record, read after the log raised `lastSeq`; the caller's copy may predate that or a revoke.
      const device = this.current(given)
      if (device.needsRepair) throw new ProtocolError('denied', 'This phone must be paired again.')
      requireWorkspace(envelope, workspace.id)
      const command = requireCommandEnvelope(envelope)
      name = command.name
      // A redelivery is the same frame again: same device, seq and content (digest). Only that is
      // answered from the log; an id reused with anything else is refused and never executes.
      const known = audit.lookup(device.id, envelope.id)
      if (known && (known.seq !== envelope.seq || known.digest !== digest)) {
        throw new ProtocolError('invalid', 'This command id was already used for another command.')
      }
      // A finished read stores no result: its exact redelivery (the result frame was lost) runs the
      // read again under the seq it already used, so it is not a replay and nothing is checkpointed.
      const rerunRead = known?.state === 'finished' && known.read === true && isReadCommand(command.name)
      if (known && !rerunRead) return this.answerKnown(known, envelope, ack)
      if (!rerunRead) {
        try {
          seq = requireNextSeq(envelope.seq, device.lastSeq)
        } catch (err) {
          if (err instanceof ProtocolError && err.code === 'denied') await durable(this.devices.markNeedsRepair(device.id))
          throw err
        }
      }
      // Not checkpointed yet: the audit entry is the commit. A crash before it persists nothing, so
      // the relay's redelivery runs the command exactly once (ADR "Commit order on the desktop").
      if ((REVIEW_COMMANDS.includes(command.name) && !this.services.review) || (PIPELINE_COMMANDS.includes(command.name) && !this.services.pipeline)) {
        throw new ProtocolError('unsupported', UNSUPPORTED)
      }
      this.checkTtl(envelope, command.name)
      this.checkRate(device.id, command)

      if (rerunRead || seq === undefined) {
        await this.requireSameWorkspace(workspace)
        const body = await this.execute(device, command, workspace)
        return { result: { kind: 'result', re: envelope.id, ok: true, body, ttl: resultTtl(envelope.ttl, command.name) }, ack }
      }
      if (isReadCommand(command.name)) {
        await this.requireSameWorkspace(workspace)
        const body = await this.execute(device, command, workspace)
        await durable(audit.finish({ id: envelope.id, deviceId: device.id, sid: device.sid, seq, name: command.name, ok: true, read: true, digest, ts: at }))
        await durable(this.devices.accept(device.id, seq, at))
        return { result: { kind: 'result', re: envelope.id, ok: true, body, ttl: resultTtl(envelope.ttl, command.name) }, ack }
      }

      this.services.crashAt?.('before-start', command.name)
      const detail = auditDetail(command)
      await durable(audit.start({ id: envelope.id, deviceId: device.id, sid: device.sid, seq, name: command.name, digest, ts: at, ...(detail ? { detail } : {}) }))
      await durable(this.devices.accept(device.id, seq, at))
      this.services.crashAt?.('after-start', command.name)
      let body: unknown
      try {
        // Checked again after the fsyncs: a workspace switch during them must not redirect the command.
        await this.requireSameWorkspace(workspace)
        this.current(given)
        body = await this.execute(device, command, workspace)
      } catch (err) {
        if (err instanceof SimulatedCrash) throw err
        const error = errorOf(err)
        if (!(err instanceof ProtocolError)) console.error(`[remote] ${command.name} from ${device.name} failed:`, err)
        await durable(audit.finish({ id: envelope.id, deviceId: device.id, sid: device.sid, seq, name: command.name, ok: false, error, digest }))
        return { result: { kind: 'result', re: envelope.id, ok: false, error, body: null, ttl: envelope.ttl }, ack }
      }
      this.services.crashAt?.('after-execute', command.name)
      await durable(audit.finish({ id: envelope.id, deviceId: device.id, sid: device.sid, seq, name: command.name, ok: true, result: body, digest }))
      this.services.crashAt?.('after-finish', command.name)
      return { result: { kind: 'result', re: envelope.id, ok: true, body, ttl: envelope.ttl }, ack }
    } catch (err) {
      // A crash or a failed audit / checkpoint write: nothing is answered, so the session sends no
      // ack and the relay redelivers the frame once storage works again.
      if (err instanceof SimulatedCrash || err instanceof DurabilityError) throw err
      const error = errorOf(err)
      if (!(err instanceof ProtocolError)) console.error(`[remote] ${name} from ${given.name} failed:`, err)
      // Rejected frames are audited too (device, name, outcome); without a seq when it was never accepted.
      const entry = { id, deviceId: given.id, sid: given.sid, name, ok: false as const, error, ts: at }
      if (audit) await durable(audit.finish(seq === undefined ? entry : { ...entry, seq, digest }))
      if (seq !== undefined) await durable(this.devices.accept(given.id, seq, at))
      return { result: { kind: 'result', re: id, ok: false, error, body: null, ttl: envelope.ttl }, ack }
    }
  }

  /**
   * A non-command envelope from a phone (`hello`, `ping`, `result`, `event`, `pong`) gets the
   * same admission as a command, on the same per-device chain: a current pairing, not marked
   * for re-pair, fresh, and the next `seq`, checkpointed (with its id and digest) before this
   * resolves. An exact redelivery of an admitted frame is recognised; a rewound counter marks
   * the device. Storage failures reject, so the frame is not acked.
   */
  admit(device: DeviceRecord, envelope: Envelope): Promise<Admission> {
    const previous = this.chains.get(device.id) ?? Promise.resolve()
    const next = previous.then(
      () => this.admitNow(device, envelope),
      () => this.admitNow(device, envelope)
    )
    this.chains.set(device.id, next.catch(() => undefined))
    return next
  }

  private async admitNow(given: DeviceRecord, envelope: Envelope): Promise<Admission> {
    try {
      const device = this.current(given)
      if (device.needsRepair) throw new ProtocolError('denied', 'This phone must be paired again.')
      requireFresh(envelope, this.now())
      const frameId = envelope.id ?? ''
      const digest = envelopeDigest(envelope)
      if (envelope.seq <= device.lastSeq && this.devices.admitted(device.id, frameId, digest)) return { status: 'redelivered', device }
      let seq: number
      try {
        seq = requireNextSeq(envelope.seq, device.lastSeq)
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'denied') await durable(this.devices.markNeedsRepair(device.id))
        throw err
      }
      await durable(this.devices.acceptFrame(device.id, seq, new Date(this.now()).toISOString(), { id: frameId, digest }))
      return { status: 'new', device: this.devices.get(device.id) ?? device }
    } catch (err) {
      if (err instanceof DurabilityError) throw err
      return { status: 'rejected', error: errorOf(err) }
    }
  }

  /**
   * A frame that failed before it was an envelope (bad session, malformed): audited with its
   * ref, never executed. No open workspace means there is no log to write to; a failed write
   * rejects (no ack).
   */
  async recordRejected(device: DeviceRecord, ref: string, error: EnvelopeError): Promise<void> {
    const workspace = await this.services.workspace().catch(() => null)
    if (!workspace) return
    const audit = await durable(this.auditFor(workspace.path))
    await durable(audit.finish({ id: ref, deviceId: device.id, sid: device.sid, name: 'unknown', ok: false, error, ts: new Date(this.now()).toISOString() }))
  }

  /**
   * One command from a caller on this Mac (#193, the local MCP server): the package guard
   * (`requireCommand`) on its name and arguments, `LOCAL_COMMANDS` only, the rate limits a
   * phone gets (keyed by the caller), then the same dispatch (`requireRunId`, `requireItemId`,
   * `requireEnqueueInput`, `assertPublicUrl`, `MAX_TEXT`) on the open workspace. A write gets
   * the write-ahead audit entry before it runs and its outcome after, under the caller's id;
   * a refused or failed command is audited too. Successful reads are not (Claude reads often;
   * the 200-row view in Settings would hide the phone's commands). Resolves to the projected
   * body (`run.reply`: `{ run, held }`, so the caller can tell a held answer from a delivered
   * one); rejects with a `ProtocolError` carrying the message the app shows.
   */
  async local(caller: LocalCaller, name: string, args?: unknown): Promise<unknown> {
    const id = `local-${randomUUID()}`
    const at = new Date(this.now()).toISOString()
    const shown = name.slice(0, 64)
    let audit: AuditLog | null = null
    let started = false
    let executed = false
    let releaseFetch: (() => void) | null = null
    let releaseCommit: (() => void) | null = null
    try {
      const workspace = await this.localWorkspace()
      audit = await durable(this.auditFor(workspace.path))
      if (!(LOCAL_COMMANDS as readonly string[]).includes(name)) throw new ProtocolError('denied', NOT_LOCAL)
      const command = requireCommand(name, args)
      if (REVIEW_COMMANDS.includes(command.name) && !this.services.review) throw new ProtocolError('unsupported', UNSUPPORTED)
      this.checkRate(caller.id, command)
      const who: Caller = { id: caller.id, sid: 'local' }
      if (isReadCommand(command.name)) return await this.execute(who, command, workspace, true)
      // The desktop's posting loader fetches one page at a time: a burst would stall Add by URL in the app.
      if (command.name === 'jobs.addUrl') releaseFetch = this.admitFetch(caller.id)
      // The commit boundary: refused once the server is turning off; past it, shutdown waits for the outcome.
      releaseCommit = this.enterCommit()
      await durable(audit.start({ id, deviceId: caller.id, sid: 'local', name: command.name, ts: at }))
      started = true
      await this.requireSameWorkspace(workspace)
      const body = await this.execute(who, command, workspace, true)
      executed = true
      await durable(audit.finish({ id, deviceId: caller.id, sid: 'local', name: command.name, ok: true, result: body }))
      return body
    } catch (err) {
      if (err instanceof DurabilityError) {
        console.error(`[remote] ${shown} from ${caller.name}: audit write failed:`, err.cause)
        // Only the outcome entry failed: the command did run, and a retry would run it twice.
        throw new ProtocolError('failed', executed ? OUTCOME_NOT_RECORDED : NOT_RUN_NO_AUDIT)
      }
      const error = localError(err)
      if (!(err instanceof ProtocolError)) console.error(`[remote] ${shown} from ${caller.name} failed:`, err)
      if (audit) {
        await audit.finish({ id, deviceId: caller.id, sid: 'local', name: shown, ok: false, error, ...(started ? {} : { ts: at }) }).catch((e: unknown) => console.error('[remote] audit write failed:', e))
      }
      throw new ProtocolError(error.code, error.message)
    } finally {
      releaseFetch?.()
      releaseCommit?.()
    }
  }

  /** Posting fetches a local caller has running (at most `LOCAL_FETCH.concurrent`) and started this minute. */
  private fetching = new Map<string, number>()
  private fetchStamps = new Map<string, number[]>()

  /** Admits one `jobs.addUrl` fetch for a local caller, or refuses it; returns the release. */
  private admitFetch(callerId: string): () => void {
    const now = this.now()
    const running = this.fetching.get(callerId) ?? 0
    if (running >= LOCAL_FETCH.concurrent) rateLimited('Huntgry is still fetching the last posting. Wait for it, then add the next one.')
    const stamps = (this.fetchStamps.get(callerId) ?? []).filter((t) => now - t < 60_000)
    if (stamps.length >= LOCAL_FETCH.perMinute) rateLimited(`At most ${LOCAL_FETCH.perMinute} postings a minute.`)
    stamps.push(now)
    this.fetchStamps.set(callerId, stamps)
    this.fetching.set(callerId, running + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      this.fetching.set(callerId, Math.max(0, (this.fetching.get(callerId) ?? 1) - 1))
    }
  }

  /**
   * A local caller's read that is not a phone command (job lookups, #193), under the same
   * policy as `local`: rate-limited like `jobs.list`, a refusal or failure audited, a
   * successful read not.
   */
  private async localRead<T>(caller: LocalCaller, name: string, read: (workspace: WorkspaceIdentity) => Promise<T>, rate: (callerId: string) => void = (c) => this.checkRate(c, { name: 'jobs.list', args: {} })): Promise<T> {
    let audit: AuditLog | null = null
    const at = new Date(this.now()).toISOString()
    try {
      const workspace = await this.localWorkspace()
      audit = await durable(this.auditFor(workspace.path))
      rate(caller.id)
      return await read(workspace)
    } catch (err) {
      if (err instanceof DurabilityError) throw new ProtocolError('failed', 'Huntgry could not read its audit log. Check the app and try again.')
      const error = localError(err)
      if (!(err instanceof ProtocolError)) console.error(`[remote] ${name} from ${caller.name} failed:`, err)
      if (audit) await audit.finish({ id: `local-${randomUUID()}`, deviceId: caller.id, sid: 'local', name, ok: false, error, ts: at }).catch((e: unknown) => console.error('[remote] audit write failed:', e))
      throw new ProtocolError(error.code, error.message)
    }
  }

  /** The saved jobs of the open workspace, as the Jobs page lists them (#193): a local read. */
  localJobs(caller: LocalCaller): Promise<Job[]> {
    return this.localRead(caller, 'jobs.list', (workspace) => this.services.jobs.list(workspace.path))
  }

  /**
   * One saved job and its place on the Board (#193): one workspace, one snapshot, one read
   * charged, so the job and its Board line always come from the same workspace. An unknown id is
   * an audited refusal.
   */
  localJobDetail(caller: LocalCaller, jobId: unknown): Promise<{ job: Job; board: BoardInfo | null }> {
    return this.localRead(caller, 'jobs.get', async (workspace) => {
      const id = requireSavedJobId(jobId)
      const snapshot = await this.boardService().snapshot(workspace.path)
      const job = snapshot.jobs.find((j) => j.id === id || j.aliases?.includes(id))
      if (!job) throw new ProtocolError('invalid', NO_SUCH_JOB)
      const card = cardFor(boardOf(snapshot, true, new Date(this.now())), { jobId: job.id })
      return { job, board: card ? boardInfo(card, snapshot.signals, new Date(this.now())) : null }
    })
  }

  private boardService(): NonNullable<GatewayServices['board']> {
    if (!this.services.board) throw new ProtocolError('unsupported', NO_BOARD)
    return this.services.board
  }

  /** The card of a target on the Board (archived cards of any age included), or the app's refusal. */
  private async boardCard(workspace: WorkspaceIdentity, target: unknown) {
    const t = requireTarget(target)
    const snapshot = await this.boardService().snapshot(workspace.path)
    const card = cardFor(boardOf(snapshot, true, new Date(this.now())), t)
    if (!card) throw new ProtocolError('invalid', t.jobId ? NO_SUCH_JOB : NO_SUCH_APPLICATION)
    return { snapshot, card }
  }

  /** What the Board page loads (#193): a local read, rate-limited and audited on refusal like the others. */
  localBoard(caller: LocalCaller): Promise<BoardSnapshot> {
    return this.localRead(caller, 'board.get', (workspace) => this.boardService().snapshot(workspace.path))
  }

  /**
   * Moves a saved job or an application on the Board (#193): the Board's own `moveFor` on the
   * card the Board shows, then the Board's own write (`updateTracking` / `updateJob`), with the
   * write-ahead and outcome audit entries under the caller and at most 20 moves a minute. A move
   * to where the card already is writes nothing (idempotent).
   *
   * Moves of one card run one at a time. After the write-ahead entry the card is read again and
   * the move planned again: if the card changed meanwhile (another move, Review, Automation), the
   * move is refused and nothing is written. The outcome is recorded from the committed write;
   * reading the Board back for the answer is optional and cannot turn a done move into a failure.
   */
  localMove(caller: LocalCaller, target: unknown, status: unknown): Promise<MoveResult> {
    let key: string
    try {
      const t = requireTarget(target)
      key = `${caller.id}\u0000${t.jobId ? `job:${t.jobId}` : `app:${t.applicationId}`}`
    } catch {
      key = `${caller.id}\u0000invalid`
    }
    const previous = this.moveChains.get(key) ?? Promise.resolve()
    const next = previous.then(
      () => this.moveNow(caller, target, status),
      () => this.moveNow(caller, target, status)
    )
    const tail = next.catch(() => undefined)
    this.moveChains.set(key, tail)
    void tail.then(() => {
      if (this.moveChains.get(key) === tail) this.moveChains.delete(key)
    })
    return next
  }

  private moveChains = new Map<string, Promise<unknown>>()

  private async moveNow(caller: LocalCaller, target: unknown, status: unknown): Promise<MoveResult> {
    const id = `local-${randomUUID()}`
    const at = new Date(this.now()).toISOString()
    let audit: AuditLog | null = null
    let started = false
    let executed = false
    let releaseCommit: (() => void) | null = null
    try {
      const workspace = await this.localWorkspace()
      audit = await durable(this.auditFor(workspace.path))
      let to: BoardStatus
      try {
        to = requireBoardStatus(status)
      } catch (err) {
        throw new ProtocolError('invalid', (err as Error).message)
      }
      const { snapshot, card } = await this.boardCard(workspace, target)
      const before = boardInfo(card, snapshot.signals, new Date(this.now()))
      const plan = planMove(card, to)
      if (plan.kind === 'refused') throw new ProtocolError('invalid', plan.message)
      if (plan.kind === 'already') return { before, after: before, changed: false, refreshed: true }
      this.checkMoveRate(caller.id)
      const detail = { ...(before.jobId ? { jobId: before.jobId } : {}), ...(before.applicationId ? { applicationId: before.applicationId } : {}), from: before.column, to: plan.to }
      releaseCommit = this.enterCommit()
      await durable(audit.start({ id, deviceId: caller.id, sid: 'local', name: 'board.move', ts: at, detail }))
      started = true
      await this.requireSameWorkspace(workspace)
      // Planned again on the card as it is now: the fsync above gave the Board time to change.
      const now = await this.boardCard(workspace, target)
      const again = planMove(now.card, to)
      if (again.kind !== 'move' || again.move.kind !== plan.move.kind || again.move.id !== plan.move.id || JSON.stringify(again.move.patch) !== JSON.stringify(plan.move.patch)) {
        throw new ProtocolError('stale', again.kind === 'refused' ? `${CARD_CHANGED}. ${again.message}` : `${CARD_CHANGED}. It is now in ${BOARD_COLUMN_LABEL[now.card.column]}.`)
      }
      const board = this.boardService()
      const move = again.move
      if (move.kind === 'application') await desktopCall(() => board.setApplicationStatus(workspace.path, move.id, move.patch.status))
      else await desktopCall(() => board.setJobDismissed(workspace.path, move.id, move.patch.dismissed))
      executed = true
      // The outcome is what was committed; the read-back below only decorates the answer.
      await durable(audit.finish({ id, deviceId: caller.id, sid: 'local', name: 'board.move', ok: true, result: { from: before.column, to: again.to } }))
      try {
        const fresh = await this.boardCard(workspace, before.jobId ? { jobId: before.jobId } : { applicationId: before.applicationId })
        return { before, after: boardInfo(fresh.card, fresh.snapshot.signals, new Date(this.now())), changed: true, refreshed: true }
      } catch (err) {
        console.warn('[remote] board.move: the Board could not be read back after the move:', err instanceof Error ? err.message : err)
        return { before, after: { ...before, boardStatus: to, column: again.to, columnLabel: BOARD_COLUMN_LABEL[again.to] }, changed: true, refreshed: false }
      }
    } catch (err) {
      if (err instanceof DurabilityError) throw new ProtocolError('failed', executed ? OUTCOME_NOT_RECORDED : NOT_RUN_NO_AUDIT)
      const error = localError(err)
      if (!(err instanceof ProtocolError)) console.error(`[remote] board.move from ${caller.name} failed:`, err)
      if (audit) await audit.finish({ id, deviceId: caller.id, sid: 'local', name: 'board.move', ok: false, error, ...(started ? {} : { ts: at }) }).catch((e: unknown) => console.error('[remote] audit write failed:', e))
      throw new ProtocolError(error.code, error.message)
    } finally {
      releaseCommit?.()
    }
  }

  /** Writes past their write-ahead entry and not yet recorded: shutdown waits for these. */
  private committed = new Set<Promise<void>>()
  private localStopped = false

  /** Enters the commit boundary of a local write, or refuses it while the server is turning off. */
  private enterCommit(): () => void {
    if (this.localStopped) throw new ProtocolError('failed', SHUTTING_DOWN)
    let release!: () => void
    const done = new Promise<void>((r) => (release = r))
    this.committed.add(done)
    return () => {
      this.committed.delete(done)
      release()
    }
  }

  /**
   * Stops local writes (#193: quit, or the MCP switch turned off): a write that has not reached
   * its write-ahead entry is refused from now on; one past it is waited for until its outcome
   * is recorded. Phones are not affected.
   */
  async stopLocal(): Promise<void> {
    this.localStopped = true
    await Promise.allSettled([...this.committed])
  }

  /** Lets local writes in again (the MCP server turned back on). */
  resumeLocal(): void {
    this.localStopped = false
  }

  private moveStamps = new Map<string, number[]>()

  private checkMoveRate(callerId: string): void {
    const now = this.now()
    const stamps = (this.moveStamps.get(callerId) ?? []).filter((t) => now - t < 60_000)
    if (stamps.length >= LOCAL_MOVES_PER_MINUTE) rateLimited(`At most ${LOCAL_MOVES_PER_MINUTE} Board moves a minute.`)
    stamps.push(now)
    this.moveStamps.set(callerId, stamps)
  }

  /** The last window action per caller, for the cooldown and for answering a repeat without repeating it. */
  private lastOpen = new Map<string, { at: number; key: string; result: OpenResult }>()

  /**
   * Brings the Huntgry window forward with one job open (#193): its Board card when it has an
   * application, else its drawer on Jobs → Saved. Not charged to the read budget: window actions
   * have their own (one every 2 s; the same job again within 10 s is answered with the first
   * answer, not sent again). The window says what it did (`OpenOutcome`): opened, waiting for the
   * owner to confirm leaving unsaved work, busy with such a prompt (nothing replaced), or no answer.
   */
  localOpen(caller: LocalCaller, target: unknown): Promise<OpenResult> {
    return this.localRead(
      caller,
      'board.open',
      async (workspace) => {
        const { snapshot, card } = await this.boardCard(workspace, target)
        const app = appOf(card)
        const open: OpenTarget = app ? { page: 'board', applicationId: app.id } : { page: 'jobs', jobId: card.job!.id }
        const key = JSON.stringify(open)
        const now = this.now()
        const last = this.lastOpen.get(caller.id)
        if (last && last.key === key && now - last.at < OPEN_COALESCE_MS && last.result.outcome !== 'unconfirmed') return { ...last.result, repeated: true }
        if (last && now - last.at < OPEN_COOLDOWN_MS) rateLimited('One window change every 2 s. Wait a moment, then open the job again.')
        this.lastOpen.set(caller.id, { at: now, key, result: { ...open, outcome: 'unconfirmed', info: boardInfo(card, snapshot.signals, new Date(now)) } })
        const outcome = await desktopCall(() => this.boardService().open(open))
        const result: OpenResult = { ...open, outcome, info: boardInfo(card, snapshot.signals, new Date(now)) }
        this.lastOpen.set(caller.id, { at: now, key, result })
        return result
      },
      () => undefined
    )
  }

  private applyService(): NonNullable<GatewayServices['apply']> {
    if (!this.services.apply) throw new ProtocolError('unsupported', NO_APPLY)
    return this.services.apply
  }

  /** Keys the opaque question references of this run of the app (#195): no DOM name or id ever reaches Claude. */
  private refKey = randomBytes(32)

  /**
   * The opaque reference of an open question: bound to the session, the page (its address and
   * step) and the field, so a reference from another page or step, or an older report, never
   * resolves to a field of this one.
   */
  private questionRef(session: ApplySession, f: FieldReport): string {
    const page = `${session.report?.url ?? ''}\u0000${session.report?.stepTitle ?? ''}`
    return `q${createHmac('sha256', this.refKey).update(`${session.id}\u0000${page}\u0000${f.fieldId ?? ''}\u0000${f.question ?? ''}`).digest('hex').slice(0, 12)}`
  }

  private project(snapshot: ApplySnapshot, only?: string): ApplySessionView {
    return projectApplySession(snapshot.session, { terms: snapshot.terms, ref: (f) => this.questionRef(snapshot.session, f), ...(only !== undefined ? { only } : {}) })
  }

  /**
   * The question `ref` names in the session as it is now (the page and step it was listed on), or the refusal. Any
   * question the report lists, a filled one too (owner's decision: forms are filled completely); never a file or a
   * credential field.
   */
  private openQuestion(session: ApplySession, ref: string, value: string): FieldReport {
    const field = session.report?.fields.find((f) => isAnswerable(f) && this.questionRef(session, f) === ref)
    if (!field) {
      const any = session.report?.fields.find((f) => f.fieldId && this.questionRef(session, f) === ref)
      throw new ProtocolError('invalid', any && CREDENTIAL_LABEL.test(any.label) ? CREDENTIAL_FIELD : NO_SUCH_QUESTION)
    }
    if ((field.kind === 'select' || field.kind === 'radio' || field.kind === 'combobox') && field.options?.length && !field.options.includes(value.trim())) {
      throw new ProtocolError('invalid', 'Pick one of the options the page offers.')
    }
    return field
  }

  /**
   * The shown apply session (#195) as Claude may see it (`projectApplySession`: labels and
   * states, never a value), or null; with `question`, that open question only, with all its
   * options. A session that started in another workspace than the open one is not shown. A
   * local read: rate-limited, refusals audited.
   */
  localApplyStatus(caller: LocalCaller, question?: unknown): Promise<ApplySessionView | null> {
    return this.localRead(caller, 'apply.status', async (workspace) => {
      if (question !== undefined && (typeof question !== 'string' || !/^q[0-9a-f]{12}$/.test(question))) throw new ProtocolError('invalid', NO_SUCH_QUESTION)
      const current = await this.applyService().current()
      if (!current || current.workspace !== workspace.path) return null
      const view = this.project(current, question as string | undefined)
      if (question !== undefined && view.fields.length === 0) throw new ProtocolError('invalid', NO_SUCH_QUESTION)
      return view
    })
  }

  private applyStamps = new Map<string, number[]>()
  private lastApply = new Map<string, number>()

  /** Every Apply attempt (#195), before any read: at most `APPLY_RATE.perMinute` a minute, refusals included. */
  private admitApplyAttempt(callerId: string): void {
    const now = this.now()
    const stamps = (this.applyStamps.get(callerId) ?? []).filter((t) => now - t < 60_000)
    if (stamps.length >= APPLY_RATE.perMinute) rateLimited(`At most ${APPLY_RATE.perMinute} Apply actions a minute.`)
    stamps.push(now)
    this.applyStamps.set(callerId, stamps)
  }

  /** The gap between two accepted actions of one kind (a start; a fill or answer of one session). */
  private checkApplyGap(callerId: string, key: string, gapMs: number): void {
    const now = this.now()
    const last = this.lastApply.get(`${callerId}\u0000${key}`)
    if (last !== undefined && now - last < gapMs) rateLimited(`Wait ${Math.ceil((gapMs - (now - last)) / 1000)} s, then try again.`)
    this.lastApply.set(`${callerId}\u0000${key}`, now)
  }

  /** The shown session, which must be `sessionId` and belong to `workspace`. */
  private async pinnedSession(workspace: WorkspaceIdentity, sessionId: string): Promise<ApplySnapshot> {
    const current = await this.applyService().current()
    if (!current || current.session.id !== sessionId) throw new ProtocolError('invalid', NO_APPLY_SESSION)
    if (current.workspace !== workspace.path) throw new ProtocolError('invalid', OTHER_WORKSPACE_SESSION)
    return current
  }

  /**
   * One Apply action for a local caller (#195): start a tailored application's autofill, fill the
   * page again, answer one open question of the page's report, or end the session. Each goes to
   * the apply service's MCP entry points and nowhere else: submitting, signing in, saved answers
   * and settings, and navigating the browser are not reachable. Like a Board move: the
   * write-ahead and outcome audit entries under the caller (never the answer's text: the session
   * id and the question's opaque reference), the rate limits, and the workspace the call checked
   * (a session from another workspace, or a switch while it waited, is refused). An answer's
   * question is resolved again after the write-ahead entry, on the page as it is then. A start for
   * an application already marked applied needs `confirmAlreadyApplied` (the Apply button asks
   * first), and ends an open session exactly as the button does. Errors are the app's own fixed
   * wording (`applyError`); a page's diagnostics stay in the local log.
   */
  async localApply(caller: LocalCaller, action: unknown, args?: unknown): Promise<ApplyResult> {
    const id = `local-${randomUUID()}`
    const at = new Date(this.now()).toISOString()
    const name = typeof action === 'string' && (APPLY_ACTIONS as readonly string[]).includes(action) ? `apply.${action}` : 'apply.unknown'
    let audit: AuditLog | null = null
    let started = false
    let executed = false
    let releaseCommit: (() => void) | null = null
    try {
      const workspace = await this.localWorkspace()
      audit = await durable(this.auditFor(workspace.path))
      if (name === 'apply.unknown') throw new ProtocolError('denied', NOT_LOCAL)
      const apply = this.applyService()
      this.admitApplyAttempt(caller.id)
      const a = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>
      let detail: Record<string, unknown>
      let run: () => Promise<ApplyResult>
      switch (action as ApplyAction) {
        case 'start': {
          const { card } = await this.boardCard(workspace, { ...(a.jobId !== undefined ? { jobId: a.jobId } : {}), ...(a.applicationId !== undefined ? { applicationId: a.applicationId } : {}) })
          const app = appOf(card)
          if (!app) throw new ProtocolError('invalid', NO_APPLICATION)
          if (app.tracking.status === 'applied' && a.confirmAlreadyApplied !== true) {
            throw new ProtocolError('invalid', `${app.role} at ${app.company} is already marked applied${app.tracking.appliedAt ? ` (${app.tracking.appliedAt.slice(0, 10)})` : ''}. Ask the user whether to open the apply page anyway; if they say yes, call again with confirmAlreadyApplied: true.`)
          }
          this.checkApplyGap(caller.id, 'start', APPLY_RATE.startMs)
          detail = { applicationId: app.id }
          run = async () => {
            const before = await apply.current().catch(() => null)
            const opened = await applyCall(() => apply.start(workspace.path, app.id))
            // A session open in another workspace is not this caller's to name.
            const replaced = before && before.session.id !== opened.session.id ? (before.workspace === workspace.path ? before.session.title : OTHER_WORKSPACE_TITLE) : undefined
            return { session: this.project(opened), ...(replaced ? { replaced } : {}) }
          }
          break
        }
        case 'fill': {
          const sessionId = requireApplySessionId(a.sessionId)
          await this.pinnedSession(workspace, sessionId)
          this.checkApplyGap(caller.id, `page:${sessionId}`, APPLY_RATE.pageMs)
          detail = { sessionId }
          run = async () => ({ session: this.project(await applyCall(() => apply.fill(workspace.path, sessionId))) })
          break
        }
        case 'answer': {
          const sessionId = requireApplySessionId(a.sessionId)
          const ref = requireBoundedText(a.question, 'the question reference huntgry_apply_status lists', 32)
          const value = requireBoundedText(a.value, 'an answer', 500)
          const pinned = await this.pinnedSession(workspace, sessionId)
          this.openQuestion(pinned.session, ref, value)
          this.checkApplyGap(caller.id, `page:${sessionId}`, APPLY_RATE.pageMs)
          // Never the answer, nor the page's field id: the session and the opaque reference.
          detail = { sessionId, question: ref }
          run = async () => {
            // Resolved again on the page as it is now: the write-ahead entry gave it time to change step or fill.
            const now = await this.pinnedSession(workspace, sessionId)
            const field = this.openQuestion(now.session, ref, value)
            return { session: this.project(await applyCall(() => apply.answer(workspace.path, sessionId, field.fieldId!, value))) }
          }
          break
        }
        case 'cancel': {
          const sessionId = requireApplySessionId(a.sessionId)
          await this.pinnedSession(workspace, sessionId)
          detail = { sessionId }
          run = async () => {
            await applyCall(() => apply.cancel(workspace.path, sessionId))
            return { session: null }
          }
          break
        }
      }
      releaseCommit = this.enterCommit()
      await durable(audit.start({ id, deviceId: caller.id, sid: 'local', name, ts: at, detail }))
      started = true
      await this.requireSameWorkspace(workspace)
      const result = await run()
      executed = true
      await durable(audit.finish({ id, deviceId: caller.id, sid: 'local', name, ok: true, result: { sessionId: result.session?.sessionId ?? detail.sessionId ?? null, status: result.session?.status ?? 'ended' } }))
      if (action === 'start') {
        // After the outcome: bringing the window forward cannot turn a started session into a failure.
        result.shown = await apply.show().catch(() => 'unconfirmed' as const)
      }
      return result
    } catch (err) {
      if (err instanceof DurabilityError) throw new ProtocolError('failed', executed ? OUTCOME_NOT_RECORDED : NOT_RUN_NO_AUDIT)
      const error = errorOf(err)
      if (audit) await audit.finish({ id, deviceId: caller.id, sid: 'local', name, ok: false, error, ...(started ? {} : { ts: at }) }).catch((e: unknown) => console.error('[remote] audit write failed:', e))
      throw new ProtocolError(error.code, error.message)
    } finally {
      releaseCommit?.()
    }
  }

  /** The open workspace for a local caller, or the reason there is none in words it can act on. */
  private async localWorkspace(): Promise<WorkspaceIdentity> {
    try {
      return await this.services.workspace()
    } catch (err) {
      if (err instanceof ProtocolError) throw err
      throw new ProtocolError('failed', NO_WORKSPACE)
    }
  }

  /** A redelivered id: finished → the stored result, started → interrupted. */
  private answerKnown(known: Known, envelope: Envelope, ack: string): GatewayReply {
    const re = envelope.id!
    if (known.state === 'started') {
      const error: EnvelopeError = { code: 'failed', message: 'Huntgry was interrupted before this command completed. Check the queue on your Mac and send it again.' }
      return { result: { kind: 'result', re, ok: false, error, body: null, ttl: envelope.ttl }, ack }
    }
    if (known.ok) return { result: { kind: 'result', re, ok: true, body: known.result ?? null, ttl: envelope.ttl }, ack }
    return { result: { kind: 'result', re, ok: false, error: known.error ?? { code: 'failed', message: 'The command failed.' }, body: null, ttl: envelope.ttl }, ack }
  }

  /** The desktop's own copy of the relay's expiry: a costly command older than its class TTL never runs. */
  private checkTtl(envelope: Envelope, name: RemoteCommandName): void {
    const max = ttlFor(name, this.services.commandTtl?.() ?? COMMAND_TTL_SECONDS)
    const age = (this.now() - Date.parse(envelope.ts)) / 1000
    if (age > max) throw new ProtocolError('expired', `${name} was sent ${Math.round(age)} s ago, above its ${max} s limit.`)
  }

  private checkRate(deviceId: string, command: RemoteCommand): void {
    const now = this.now()
    if (isReadCommand(command.name)) {
      const stamps = (this.reads.get(deviceId) ?? []).filter((t) => now - t < 60_000)
      if (stamps.length >= RATE.readsPerMinute) rateLimited(`At most ${RATE.readsPerMinute} reads per minute.`)
      stamps.push(now)
      this.reads.set(deviceId, stamps)
      return
    }
    if (command.name === 'queue.enqueue' || command.name === 'pipeline.start') {
      const last = this.lastCostly.get(deviceId)
      if (last !== undefined && now - last < RATE.costlyMs) rateLimited(`Wait ${Math.ceil((RATE.costlyMs - (now - last)) / 1000)} s before starting more jobs.`)
      this.lastCostly.set(deviceId, now)
      return
    }
    if (command.name === 'run.reply' || command.name === 'review.rerun') {
      const key = `${deviceId}:${command.args.runId}`
      const last = this.lastReply.get(key)
      if (last !== undefined && now - last < RATE.replyMs) rateLimited('One reply every 2 s per run.')
      this.lastReply.set(key, now)
    }
  }

  /** Dispatches an allow-listed, validated command onto the services (the `case` per command the ADR describes). */
  private async execute(device: Caller, command: RemoteCommand, workspace: WorkspaceIdentity, local = false): Promise<unknown> {
    try {
      return await this.dispatch(device, command, workspace, local)
    } catch (err) {
      if (err instanceof WorkspaceChangedError) throw new ProtocolError('invalid', err.message)
      throw err
    }
  }

  /** Every service call gets `workspace.path` (checked against `Envelope.ws`), never the open workspace. */
  private async dispatch(device: Caller, command: RemoteCommand, workspace: WorkspaceIdentity, local = false): Promise<unknown> {
    const s = this.services
    const ws = workspace.path
    switch (command.name) {
      case 'status.get':
        return statusOf(s, workspace)
      case 'queue.get':
        return projectQueue(await s.queue.state(ws))
      case 'queue.setPaused':
        return projectQueue(await s.queue.setPaused(ws, command.args.paused))
      case 'queue.cancel':
        return projectQueue(await s.queue.cancel(ws, requireItemId(command.args.itemId)))
      case 'queue.retry':
        return projectQueue(await s.queue.retry(ws, requireItemId(command.args.itemId)))
      case 'queue.enqueue': {
        // The package guard bounded jobIds, notes (≤ LIMITS.textBytes) and the enums; the queue's own validator runs too.
        if (command.args.options.notes !== undefined && command.args.options.notes.length > MAX_TEXT) throw new ProtocolError('invalid', 'The notes are too long.')
        // One flow (#158): the protocol is unchanged, the items run to the end and land in Review.
        const input = { ...requireEnqueueInput(command.args, await s.defaultAgent()), unattended: true as const }
        const result = await s.queue.enqueue(ws, input)
        // At most half the budget for the skipped list (100 jobs × long reasons would not fit); the queue gets the rest.
        const skipped: { jobId: string; reason: string }[] = []
        let skippedBytes = 0
        for (const x of result.skipped) {
          const entry = { jobId: x.jobId, reason: x.reason.slice(0, LIMITS.titleChars) }
          const size = jsonBytes(entry) + 1
          if (skippedBytes + size > QUEUE_BUDGET / 2) break
          skipped.push(entry)
          skippedBytes += size
        }
        return { added: result.added, skipped, queue: projectQueue(result.state, QUEUE_BUDGET - skippedBytes) }
      }
      case 'jobs.list':
        return projectJobsPage(await s.jobs.list(workspace.path), command.args.cursor, command.args.filter)
      case 'jobs.addUrl': {
        // The shape check happened in the package guard; this is the desktop's DNS-resolving public-host check.
        const target = await assertPublicUrl(command.args.url, s.resolveHost).catch((err: Error) => {
          throw new ProtocolError('invalid', safeText(err.message))
        })
        // The desktop's add-by-URL (its loader checks every hop too); its refusals are shown as on the Mac.
        const job = await desktopCall(() => s.jobs.addUrl(ws, target.url.href))
        // The saved job as the Jobs page lists it: under its canonical id when it merged with a copy from another board.
        const canonical = (await s.jobs.list(ws)).find((j) => j.id === job.id || j.aliases?.includes(job.id)) ?? job
        return requireRemoteJob(projectJob(canonical))
      }
      case 'runs.list':
        return projectRunsPage(await s.runs.list(ws), command.args.cursor)
      case 'run.get': {
        const runId = requireRunId(command.args.runId)
        const { run, items } = await s.runs.get(ws, runId)
        return projectRunPage(run, s.transcripts() ? items : [], command.args.sinceSeq ?? 0)
      }
      case 'run.reply': {
        const runId = requireRunId(command.args.runId)
        const text = command.args.text
        // The same rules as RUNNER_CHANNELS.reply: non-empty, at most MAX_TEXT, the queue first,
        // and an unattended run continues only through the queue (process cap, pipeline policy, verify gate).
        if (!text.trim() || text.length > MAX_TEXT) throw new ProtocolError('invalid', 'Type a reply first.')
        // A local caller (#193) also learns whether the answer was delivered or is held; the phone gets the run only.
        const answer = (run: RunSummary, held: boolean) => (local ? { run: projectRun(run), held } : projectRun(run))
        const viaQueue = await s.queue.reply(ws, runId, text)
        // Held by the queue until a slot is free (like a desktop reply): the run is unchanged for now.
        if (viaQueue === 'held') return answer((await s.runs.get(ws, runId)).run, true)
        if (viaQueue) return answer(viaQueue, false)
        const { run } = await s.runs.get(ws, runId)
        if (run.unattended || run.params.unattended) throw new ProtocolError('failed', UNATTENDED_REPLY)
        return answer(await s.runs.reply(ws, runId, text), false)
      }
      case 'run.stop':
        return projectRun(await s.runs.stop(ws, requireRunId(command.args.runId)))
      case 'run.finish':
        return projectRun(await s.runs.finish(ws, requireRunId(command.args.runId)))
      case 'file.get':
        return this.fileChunk(workspace.path, command.args)
      case 'device.setNotifications':
        await this.devices.update(device.id, { categories: command.args.categories })
        return { categories: command.args.categories }
      case 'pipeline.start': {
        const pipeline = this.pipeline()
        const input = await this.pipelineInput(command.args)
        return projectPipeline(await desktopCall(() => pipeline.start(ws, input)), this.now())
      }
      case 'pipeline.pause':
        return projectPipeline(await desktopCall(() => this.pipeline().pause(ws)), this.now())
      case 'pipeline.resume':
        return projectPipeline(await desktopCall(() => this.pipeline().resume(ws)), this.now())
      case 'pipeline.stop':
        return projectPipeline(await desktopCall(() => this.pipeline().stop(ws)), this.now())
      case 'review.list':
        return projectReviewList(await desktopCall(() => this.review().list(ws)))
      case 'review.get': {
        const detail = projectReviewDetail(await desktopCall(() => this.review().detail(ws, command.args.applicationId)))
        this.serve(device, detail)
        return detail
      }
      case 'review.approve': {
        const a = command.args
        const served = this.servedFor(device, a.revision, (x) => x.applicationId === a.applicationId)
        const ids = [...new Set(a.approvedReframingIds ?? [])]
        // One id the phone was not shown in full fails the whole command, before anything is written.
        if (ids.some((id) => !served.ids.has(id))) throw new ProtocolError('invalid', UNKNOWN_REFRAMING)
        // The review service rebuilds the detail from disk: a different revision is `stale`; it
        // writes only the on-disk source fact → wording pairs of these ids, clears Unreviewed and
        // calls `afterReviewDecision` (via its deps), exactly like the desktop's Approve.
        const outcome = await desktopCall(() => this.review().approve(ws, { applicationId: a.applicationId, revision: a.revision, approvedReframingIds: ids }, `phone:${device.id}`))
        return this.decided(device, outcome)
      }
      case 'review.rerun': {
        const a = command.args
        const served = this.servedFor(device, a.revision, (x) => x.runId === a.runId)
        const answers = a.answers.trim()
        // Empty answers (#159): the re-run redoes the result with the reframing rules.
        if (a.answers.length > MAX_TEXT) throw new ProtocolError('invalid', 'The answers are too long.')
        // The desktop's Re-run: the answers go to the result's own run through the queue (same session, same sandbox).
        const outcome = await desktopCall(() => this.review().rerun(ws, { applicationId: served.applicationId, revision: a.revision, answers, approvedReframingIds: [] }, `phone:${device.id}`))
        return this.decided(device, outcome)
      }
      case 'review.discard': {
        const a = command.args
        this.servedFor(device, a.revision, (x) => x.applicationId === a.applicationId)
        // The desktop's Discard: the result is archived and blocked from Apply; no file is deleted.
        const outcome = await desktopCall(() => this.review().discard(ws, { applicationId: a.applicationId, revision: a.revision }, `phone:${device.id}`))
        return this.decided(device, outcome)
      }
      case 'review.reframings': {
        this.rejecter()
        const desktop = await desktopCall(() => this.review().detail(ws, command.args.applicationId))
        const body = projectReviewReframings(desktop)
        // The listed reframings join what this device was shown under the revision (it may reject them).
        this.serveIds(device, desktop.applicationId, desktop.runId || NO_RUN, body.revision, body.reframings.map((r) => r.id))
        return body
      }
      case 'review.reject': {
        const reject = this.rejecter()
        const a = command.args
        const served = this.servedFor(device, a.revision, (x) => x.applicationId === a.applicationId)
        if (!served.ids.has(a.reframingId)) throw new ProtocolError('invalid', UNKNOWN_REFRAMING)
        // The review service reads the pair from disk under this revision (`stale` otherwise) and stores the rule.
        const input: RejectReframingInput = { applicationId: a.applicationId, revision: a.revision, reframingId: a.reframingId }
        const better = a.betterWording?.replace(/\s+/g, ' ').trim()
        if (better) input.betterWording = better
        const outcome = await desktopCall(() => reject(ws, input, `phone:${device.id}`))
        if (!outcome.ok) throw new ProtocolError(outcome.error, outcome.message)
        const body = projectReviewReframings(outcome.detail)
        this.serveIds(device, outcome.detail.applicationId, outcome.detail.runId || NO_RUN, body.revision, body.reframings.map((r) => r.id))
        return body
      }
    }
  }

  private rejecter(): NonNullable<NonNullable<GatewayServices['review']>['reject']> {
    const reject = this.review().reject
    if (!reject) throw new ProtocolError('unsupported', NO_REJECT)
    return reject
  }

  private review(): NonNullable<GatewayServices['review']> {
    if (!this.services.review) throw new ProtocolError('unsupported', UNSUPPORTED)
    return this.services.review
  }

  /** Revisions served per device and pairing: kept for the gateway's life, so a reconnect does not forget them. */
  private served = new Map<string, Map<string, Served>>()

  private servedKey(device: Caller): string {
    return `${device.id}\u0000${device.sid}`
  }

  private serve(device: Caller, detail: ReviewDetail): void {
    this.serveIds(device, detail.applicationId, detail.runId, detail.revision, detail.proposedReframings.map((p) => p.id))
  }

  /** Records what this device was shown under `revision`; ids listed in full by `review.get` or `review.reframings` add up. */
  private serveIds(device: Caller, applicationId: string, runId: string, revision: string, ids: string[]): void {
    const key = this.servedKey(device)
    const map = this.served.get(key) ?? new Map<string, Served>()
    const before = map.get(revision)
    const known = before && before.applicationId === applicationId ? before.ids : new Set<string>()
    map.delete(revision)
    map.set(revision, { applicationId, runId, ids: new Set([...known, ...ids]) })
    if (map.size > SERVED_PER_DEVICE) map.delete(map.keys().next().value!)
    this.served.set(key, map)
  }

  /** The detail this device was shown under `revision` (for this result), else `denied`. */
  private servedFor(device: Caller, revision: string, same: (served: Served) => boolean): Served {
    const served = this.served.get(this.servedKey(device))?.get(revision)
    if (!served || !same(served)) throw new ProtocolError('denied', NOT_SERVED)
    return served
  }

  /** A decision's outcome: `stale` / `invalid` as the service said, else the new detail (served, so the phone can decide again). */
  private decided(device: Caller, outcome: ReviewOutcome): ReviewDetail {
    if (!outcome.ok) throw new ProtocolError(outcome.error, outcome.message)
    const detail = projectReviewDetail(outcome.detail)
    this.serve(device, detail)
    return detail
  }

  private pipeline(): NonNullable<GatewayServices['pipeline']> {
    if (!this.services.pipeline) throw new ProtocolError('unsupported', UNSUPPORTED)
    return this.services.pipeline
  }

  /**
   * The phone's `PipelineStartInput` (already through the package guard: saved-job id shapes,
   * enum agents, concurrency 1–4, a numeric budget, no other field) onto the desktop's input,
   * then through the desktop's own `requirePipelineStartInput`, exactly as "Run unattended"
   * sends it. Restart, skip and stall options keep the desktop's defaults.
   */
  private async pipelineInput(args: Extract<RemoteCommand, { name: 'pipeline.start' }>['args']): Promise<ReturnType<typeof requirePipelineStartInput>> {
    const budget = args.budget ? { maxCostUsd: args.budget.maxCostUsd, maxJobs: args.budget.maxRuns } : undefined
    try {
      return requirePipelineStartInput(
        {
          jobIds: args.jobIds,
          options: args.options ?? PIPELINE_OPTIONS,
          agent: args.agent,
          concurrency: args.concurrency,
          ...(args.fallback ? { fallbackAgent: args.fallback } : {}),
          ...(budget ? { budget } : {})
        },
        await this.services.defaultAgent()
      )
    } catch (err) {
      throw new ProtocolError('invalid', safeText((err as Error).message))
    }
  }

  /** Whole-file SHA-256 per file identity (path, size, mtime, inode), so chunks 2…n do not hash the file again. */
  private hashes = new Map<string, Promise<string>>()

  /**
   * One `LIMITS.fileChunkBytes` piece of an application file, with the whole file's SHA-256 on
   * every chunk. The size is checked (and the chunk index refused) before anything is read; only
   * the requested range is read; the hash is streamed once per file version.
   */
  private async fileChunk(workspace: string, args: { applicationId: string; file: string; chunk: number }): Promise<FileChunk> {
    let path: string
    let handle: FileHandle
    try {
      // The applications' safe-path rules (#24): an id inside the workspace, a real folder, a known
      // regular file, symlinks refused. The package guard already allowed only the phone's file names.
      path = await this.services.files.resolve(workspace, args.applicationId, args.file)
      // O_NOFOLLOW: a symlink swapped in after the check is refused, never followed.
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    } catch (err) {
      if (err instanceof WorkspaceChangedError || err instanceof ProtocolError) throw err
      throw new ProtocolError('invalid', `${args.file} of this application cannot be sent: it does not exist, or it is not a regular file inside the workspace.`)
    }
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new ProtocolError('invalid', 'This file cannot be sent.')
      if (info.size > MAX_REMOTE_FILE_BYTES) throw new ProtocolError('invalid', `This file is larger than ${MAX_REMOTE_FILE_BYTES / (1024 * 1024)} MB and cannot be sent to the phone.`)
      const size = LIMITS.fileChunkBytes
      const of = Math.max(1, Math.ceil(info.size / size))
      if (args.chunk >= of) throw new ProtocolError('invalid', `This file has ${of} chunks.`)
      const start = args.chunk * size
      const length = Math.min(size, info.size - start)
      const piece = Buffer.alloc(Math.max(0, length))
      let read = 0
      while (read < piece.length) {
        const { bytesRead } = await handle.read(piece, read, piece.length - read, start + read)
        if (bytesRead === 0) break
        read += bytesRead
      }
      const sha256 = await this.fileHash(handle, info.size, `${path}\u0000${info.size}\u0000${info.mtimeMs}\u0000${info.ino}`)
      return requireFileChunk({
        applicationId: args.applicationId,
        file: args.file,
        chunk: args.chunk,
        of,
        bytes: info.size,
        sha256,
        data: toBase64(new Uint8Array(piece.subarray(0, read)))
      })
    } finally {
      await handle.close()
    }
  }

  /** Hashes the file through the handle already opened (the bytes the chunks come from), never by path again. */
  private fileHash(handle: FileHandle, size: number, identity: string): Promise<string> {
    const cached = this.hashes.get(identity)
    if (cached) return cached
    const pending = (async () => {
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(Math.min(Math.max(size, 1), 256 * 1024))
      let position = 0
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
        if (bytesRead === 0) break
        hash.update(buffer.subarray(0, bytesRead))
        position += bytesRead
      }
      return hash.digest('hex')
    })()
    this.hashes.set(identity, pending)
    pending.catch(() => this.hashes.delete(identity))
    if (this.hashes.size > HASH_CACHE_SIZE) this.hashes.delete(this.hashes.keys().next().value!)
    return pending
  }
}

/** Categories an event maps to for push hints (ADR "How a push happens"). */
export function categoryOf(event: { name: string; body: unknown }): NotificationCategory | null {
  switch (event.name) {
    case 'run.changed': {
      const run = event.body as { status?: string; error?: string }
      if (run.status === 'waiting') return 'needs-reply'
      if (run.status === 'failed') return /usage limit|rate.?limit|quota|\b429\b/i.test(run.error ?? '') ? 'usage-limit' : 'failed'
      return null
    }
    case 'pipeline.finished':
      return 'pipeline-finished'
    case 'review.needed':
      return 'needs-review'
    default:
      return null
  }
}

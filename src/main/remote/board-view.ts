import { APPLICATION_STATUSES, type ApplicationRecord, type ApplicationStatus } from '@shared/applications-types'
import { BOARD_COLUMN_LABEL, buildBoard, moveFor, moveTargets, type Board, type BoardCard, type BoardColumnId, type BoardMove } from '@shared/board'
import { jobMatch } from '@shared/explore-score'
import type { ProfileSignals } from '@shared/job-relevance'
import type { Job } from '@shared/jobs-types'
import type { QueueItem } from '@shared/queue-types'

/**
 * The Board as a local caller sees it (#193, owner's added scope): built with the Board's own
 * `buildBoard` from the same inputs the Board page loads, and moved with the Board's own
 * `moveFor`. Nothing here decides a column or a move the Board would not. Electron-free.
 */

/** What the Board page loads: saved jobs, applications, queue items, Automation's prepared forms, the profile's signals. */
export interface BoardSnapshot {
  jobs: Job[]
  applications: ApplicationRecord[]
  queue: QueueItem[]
  /** Application ids Automation prepared up to Submit (#154). */
  readyToSubmit: string[]
  /** `null` when the master profile cannot be read: no match score then, like the Board. */
  signals: ProfileSignals | null
}

/**
 * A job's application status, or `not-started` when it has no application (AC 7). Where the card
 * is (To do, Archived, Tailoring…) is the separate `column`: a dismissed saved job is
 * `not-started` in Archived, and Restore moves it back to To do.
 */
export const BOARD_STATUSES = ['not-started', ...APPLICATION_STATUSES] as const
export type BoardStatus = (typeof BOARD_STATUSES)[number]

/** The column a status moves a card to (the Board's `COLUMN_STATUS`, read the other way). */
const STATUS_COLUMN: Record<BoardStatus, BoardColumnId> = {
  'not-started': 'todo',
  generated: 'ready',
  applied: 'applied',
  interviewing: 'interviewing',
  offer: 'offer',
  rejected: 'rejected',
  archived: 'archived'
}

/** The Board for a snapshot, as the Board page builds it (archived cards older than a week left off unless `keepArchived`). */
export function boardOf(s: BoardSnapshot, keepArchived = false, now = new Date()): Board {
  return buildBoard({ jobs: s.jobs, applications: s.applications, queue: s.queue, readyToSubmit: new Set(s.readyToSubmit), keepArchived, now })
}

const cards = (board: Board): BoardCard[] => board.columns.flatMap((c) => c.cards)

/** The card of a saved job (by id or alias), or of an application (by id). */
export function cardFor(board: Board, target: { jobId?: string; applicationId?: string }): BoardCard | null {
  return (
    cards(board).find((c) => {
      if (target.jobId) return !!c.job && (c.job.id === target.jobId || !!c.job.aliases?.includes(target.jobId))
      if (target.applicationId) return (c.kind === 'application' && c.app.id === target.applicationId) || (c.kind === 'queue' && c.app?.id === target.applicationId)
      return false
    }) ?? null
  )
}

/** The application a card stands for, if any. */
export const appOf = (card: BoardCard): ApplicationRecord | null => (card.kind === 'application' ? card.app : card.kind === 'queue' ? card.app : null)

/** One card as Claude reads it: the Board column, the status, the applied date and the match score (#149). */
export interface BoardInfo {
  boardStatus: BoardStatus
  column: BoardColumnId
  /** "Ready to apply", "Applied", … as the Board names the column. */
  columnLabel: string
  title: string
  company?: string
  jobId?: string
  applicationId?: string
  appliedAt?: string
  /** 0–100, the number the Jobs page and the Board ring show; absent without a saved job or a readable profile. */
  matchScore?: number
  /** The score is the title-only estimate (no description). */
  matchEstimate?: true
  /** After tailoring (#151): how much of what the job asks the resume covers. */
  resumeCoverage?: number
  /** A Tailoring / Needs review card: its queue item and run. */
  queueItemId?: string
  runId?: string
}

/** Whether a card can be picked by the job tools (it has a saved job or an application). */
export const selectable = (b: BoardInfo): boolean => !!b.jobId || !!b.applicationId

export function boardInfo(card: BoardCard, signals: ProfileSignals | null, now = new Date()): BoardInfo {
  const app = appOf(card)
  const boardStatus: BoardStatus = app ? app.tracking.status : 'not-started'
  const info: BoardInfo = { boardStatus, column: card.column, columnLabel: BOARD_COLUMN_LABEL[card.column], title: card.title }
  // A queue item whose saved job is gone keeps the company the Board shows under its title.
  const company = card.job?.company || app?.company || (card.kind === 'queue' ? card.subtitle : '')
  if (company) info.company = company
  if (card.job) info.jobId = card.job.id
  if (app) info.applicationId = app.id
  if (card.kind === 'queue') {
    info.queueItemId = card.item.id
    if (card.item.runId) info.runId = card.item.runId
  }
  if (app?.tracking.appliedAt) info.appliedAt = app.tracking.appliedAt
  if (card.job && signals) {
    const match = jobMatch(card.job, signals, undefined, now)
    info.matchScore = match.score
    if (match.kind === 'estimate') info.matchEstimate = true
  }
  if (app?.tracking.match) info.resumeCoverage = app.tracking.match.resumeCoverage
  return info
}

/** Board info per saved job id (its canonical id), every card kept (archived ones of any age). */
export function boardInfoByJob(s: BoardSnapshot, now = new Date()): Map<string, BoardInfo> {
  const out = new Map<string, BoardInfo>()
  for (const card of cards(boardOf(s, true, now))) if (card.job) out.set(card.job.id, boardInfo(card, s.signals, now))
  return out
}

export const UNKNOWN_STATUS = `Unknown status. Use one of: ${BOARD_STATUSES.join(', ')}.`

export function requireBoardStatus(v: unknown): BoardStatus {
  if (typeof v !== 'string' || !(BOARD_STATUSES as readonly string[]).includes(v)) throw new Error(UNKNOWN_STATUS)
  return v as BoardStatus
}

/** What moving `card` to `status` means: nothing (already there), the Board's own move, or why the Board would not. */
export type MovePlan = { kind: 'already' } | { kind: 'move'; move: BoardMove; to: BoardColumnId } | { kind: 'refused'; message: string }

export function planMove(card: BoardCard, status: BoardStatus): MovePlan {
  const to = STATUS_COLUMN[status]
  if (card.column === to) return { kind: 'already' }
  // A dismissed saved job with no application is `not-started` (in Archived): `not-started` restores it.
  const move = moveFor(card, to)
  if (move) return { kind: 'move', move, to }
  const targets = moveTargets(card).map((c) => BOARD_COLUMN_LABEL[c])
  return {
    kind: 'refused',
    message: `On the Board, "${card.title}" cannot move from ${BOARD_COLUMN_LABEL[card.column]} to ${BOARD_COLUMN_LABEL[to]}. ${targets.length ? `It can move to: ${targets.join(', ')}.` : 'It cannot be moved from there (the queue, Review or Automation decides).'}`
  }
}

export type { ApplicationStatus }

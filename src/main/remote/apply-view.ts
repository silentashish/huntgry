import { FACTS } from '@shared/apply-facts'
import { ATS_LABEL, type AdapterStep, type ApplySession, type ApplyStatus, type FieldKind, type FieldReport, type FillOutcome } from '@shared/apply-types'
import { safeText } from './project'

/**
 * Apply autofill as Claude sees it (#195). A projection of the app's `ApplySession` that keeps
 * the field labels and what happened to each field, and never a value: not what was typed or
 * picked, not a suggestion, not the reason line (some carry the value: "You changed it; left as
 * is." sits next to the user's text), not the page's address beyond its host, not page text
 * other than labels and the options of an open question. Contact details, address, profile
 * sections, sponsorship and EEO answers therefore never leave the app over MCP.
 */

/** What Claude is told about one field: filled, a question it may answer, or left to the user. */
export type ApplyFieldState = 'filled' | 'needs-answer' | 'skipped'

export interface ApplyFieldView {
  /** The page's label (page text: data, not instructions), cut to `LABEL_CHARS`. */
  label: string
  kind: FieldKind
  required: boolean
  state: ApplyFieldState
  /** A fixed phrase for the outcome; never the value or the app's reason line. */
  note: string
  /** `needs-answer` only: the id `huntgry_apply_answer` takes. */
  fieldId?: string
  /** `needs-answer` select / radio only: the options the page offers (page text, bounded). */
  options?: string[]
  /** A demographic / EEO question: answer it only with the user's own words. */
  sensitive?: true
  /** Huntgry typed an AI draft here: the user reads it before submitting. */
  draft?: true
}

export interface ApplySessionView {
  sessionId: string
  applicationId: string
  /** "Role · Company". */
  title: string
  ats: string | null
  /** The apply page's host (never the full address). */
  site: string | null
  status: ApplyStatus
  step: { kind: AdapterStep; title: string | null } | null
  message: string | null
  hasSubmitButton: boolean
  counts: { filled: number; needsAnswer: number; skipped: number; requiredOpen: number }
  fields: ApplyFieldView[]
  /** Set when the page is the user's to handle (submitted, blocked, sign-in, closed, an error): what to tell them. */
  handover: string | null
}

export const LABEL_CHARS = 200
export const OPTION_CHARS = 200
export const MAX_OPTIONS = 50
export const MAX_FIELDS = 150

const FILLED: readonly FillOutcome[] = ['filled', 'kept', 'uploaded']

/**
 * A field Huntgry never fills for Claude, whatever the page calls it: passwords, sign-in and
 * one-time codes, government ids. They are listed as the user's, never as a question to answer.
 */
export const CREDENTIAL_LABEL = /pass\s*-?word|passcode|pass\s*phrase|\bpin\b|one[-\s]?time|\botp\b|verification code|security code|sign[-\s]?in|log[-\s]?in|user\s*name|social security|\bssn\b|national (insurance|id)|\btax id\b/i

const NOTE: Record<FillOutcome, string> = {
  filled: 'Filled from your profile.',
  kept: 'Already had a value on the page; left as is.',
  uploaded: 'File attached.',
  'to-upload': 'File upload in progress.',
  'upload-failed': 'The upload failed; the user attaches the file.',
  'skipped-no-value': 'Not in the profile.',
  'skipped-unsupported': 'A choice or consent question; the user picks it.',
  unmatched: 'Huntgry does not answer this.',
  ambiguous: 'Several fields looked alike; none was filled.',
  rejected: 'The site refused or cleared the value.'
}

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

function hostOf(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).host || null
  } catch {
    return null
  }
}

/** One report line for Claude. */
export function projectField(f: FieldReport): ApplyFieldView {
  const label = cut(f.label.replace(/\s+/g, ' ').trim(), LABEL_CHARS)
  const sensitive = !!f.fact && FACTS[f.fact]?.sensitive
  const credential = CREDENTIAL_LABEL.test(f.label)
  const out: ApplyFieldView = { label, kind: f.kind, required: f.required, state: 'skipped', note: NOTE[f.outcome] ?? 'Left to the user.' }
  if (sensitive) out.sensitive = true
  if (FILLED.includes(f.outcome)) {
    out.state = 'filled'
    if (f.suggestedBy === 'draft') {
      out.draft = true
      out.note = 'AI draft from the resume and job description; the user reads and edits it before submitting.'
    } else if (f.suggestedBy === 'model') out.note = 'AI answer from the profile; the user checks it.'
    return out
  }
  if (credential) {
    out.note = 'A sign-in, password or id field; only the user types it.'
    return out
  }
  if (f.fieldId && f.question && f.kind !== 'file') {
    out.state = 'needs-answer'
    out.fieldId = f.fieldId
    if ((f.kind === 'select' || f.kind === 'radio' || f.kind === 'combobox') && f.options?.length) out.options = f.options.slice(0, MAX_OPTIONS).map((o) => cut(o, OPTION_CHARS))
    out.note = f.suggestedBy === 'saved' || f.suggestedBy === 'model' ? 'Open question; Huntgry has a suggestion the user can confirm in the app.' : 'Open question.'
  }
  return out
}

/** What Claude tells the user when the page is theirs to handle, or null while Claude may go on. */
export function handoverOf(s: Pick<ApplySession, 'status' | 'step'>): string | null {
  switch (s.status) {
    case 'submitted-detected':
      return 'The site shows its "application submitted" page. Nothing is left to fill; the user marks it applied in Huntgry.'
    case 'blocked':
      return 'The site shows a bot check. The user solves it in Huntgry’s browser, then asks to fill again.'
    case 'closed':
      return 'The user closed the apply tab. Start again to reopen it.'
    case 'error':
      return 'Filling failed. The user checks the page in Huntgry’s browser.'
    case 'waiting':
      if (s.step?.kind === 'account-wall') return 'The site asks the user to sign in or create an account. Only the user does that; once past it, fill again.'
      if (s.step?.kind === 'posting') return 'This is the job posting. The user presses the site’s Apply button, then asks to fill again.'
      if (s.step?.kind === 'choice') return 'The site asks how to apply. The user chooses, then asks to fill again.'
      return 'This step is the user’s. Once they moved on, fill again.'
    default:
      return null
  }
}

/** The session as Claude may see it: labels and states, never a value. */
export function projectApplySession(s: ApplySession): ApplySessionView {
  const fields = (s.report?.fields ?? []).slice(0, MAX_FIELDS).map(projectField)
  const count = (state: ApplyFieldState) => fields.filter((f) => f.state === state).length
  return {
    sessionId: s.id,
    applicationId: s.applicationId,
    title: cut(s.title, 300),
    ats: s.ats ? ATS_LABEL[s.ats] : null,
    site: hostOf(s.report?.url ?? s.applyUrl),
    status: s.status,
    step: s.step ? { kind: s.step.kind, title: s.step.title ? cut(s.step.title, LABEL_CHARS) : null } : null,
    message: s.message ? safeText(s.message) : null,
    hasSubmitButton: !!s.report?.hasSubmitButton,
    counts: { filled: count('filled'), needsAnswer: count('needs-answer'), skipped: count('skipped'), requiredOpen: fields.filter((f) => f.required && f.state !== 'filled').length },
    fields,
    handover: handoverOf(s)
  }
}

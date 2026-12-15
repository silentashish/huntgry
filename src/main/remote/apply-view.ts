import { FACTS } from '@shared/apply-facts'
import { ATS_LABEL, FIELD_LABEL, type AdapterStep, type ApplySession, type ApplyStatus, type FieldKind, type FieldReport, type FillOutcome } from '@shared/apply-types'

/**
 * Apply autofill as Claude sees it (#195). A projection of the app's `ApplySession` built from
 * what is allowed, never by stripping: the job's title, the ATS, the apply page's host, the
 * status and the kind of step, and per field a label, its kind, whether it is required and a
 * fixed state (filled / needs-answer / skipped) with a fixed note; open questions add an opaque
 * reference and their options. Never a value, a suggestion, the app's reason line, the page's
 * own message or step title, a field's DOM name or id, or the page's full address.
 *
 * Page text (labels, options) can still carry the applicant's data (a dropdown's label that
 * names its selection, an option that quotes the address), so it is redacted against the
 * session's private terms and against e-mail, phone and URL shapes; a filled field is named by
 * the app's own label for what it holds, not the page's.
 */

/** The session's private strings (`ApplyService.privateTerms`). */
export interface PrivateTerms {
  /** Contact details and profile entries: redacted in labels and options. */
  profile: string[]
  /** Answers typed, picked, remembered or drafted: redacted in labels. */
  answers: string[]
}

/** The session, the workspace it started in, and what must not leave the app in its page text. */
export interface ApplySnapshot {
  session: ApplySession
  workspace: string
  terms: PrivateTerms
}

/** What Claude is told about one field: filled, a question it may answer, or left to the user. */
export type ApplyFieldState = 'filled' | 'needs-answer' | 'skipped'

export interface ApplyFieldView {
  /** The app's label for a filled field; else the page's (page text: data, not instructions), redacted and cut. */
  label: string
  kind: FieldKind
  required: boolean
  state: ApplyFieldState
  /** A fixed phrase for the outcome; never the value or the app's reason line. */
  note: string
  /** A question Claude may answer (open, or filled: a correction): the opaque reference `huntgry_apply_answer` takes, valid for this page and step. */
  question?: string
  /** Choices with a reference only: the options the page offers (page text, redacted, bounded). */
  options?: string[]
  /** Options left out to keep the answer compact: read them with huntgry_apply_status { question }. */
  optionsOmitted?: number
  /** A demographic / EEO question: answer it only with the user's own words. */
  sensitive?: true
  /** Huntgry typed an AI draft here: the user reads it before submitting. */
  draft?: true
}

export interface ApplySessionView {
  sessionId: string
  applicationId: string
  /** "Role · Company", from the application (not the page). */
  title: string
  ats: string | null
  /** The apply page's host (never the full address). */
  site: string | null
  status: ApplyStatus
  /** The kind of step only (never the page's step title). */
  step: AdapterStep | null
  /** Worded by the app from the status and the counts, never the page's text. */
  message: string
  hasSubmitButton: boolean
  counts: { filled: number; needsAnswer: number; skipped: number; requiredOpen: number }
  fields: ApplyFieldView[]
  /** Fields left out to keep the answer compact (counted in `counts`). */
  fieldsOmitted?: number
  /** Set when the page is the user's to handle (submitted, blocked, sign-in, closed, an error): what to tell them. */
  handover: string | null
}

export const LABEL_CHARS = 160
export const OPTION_CHARS = 120
export const MAX_OPTIONS = 50
export const MAX_FIELDS = 120
/** Page text one answer carries at most: labels, and options (the rest is read per question). */
export const LABEL_BUDGET = 8_000
export const OPTION_BUDGET = 4_000

const FILLED: readonly FillOutcome[] = ['filled', 'kept', 'uploaded']
const CHOICE: readonly FieldKind[] = ['select', 'radio', 'combobox']
export const REDACTED = '[private]'

/**
 * A field Huntgry never fills for Claude, whatever the page calls it: passwords, sign-in and
 * one-time codes, government ids. They are listed as the user's, never as a question to answer.
 * (The page engine never reports password, one-time-code or verification-code controls at all.)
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
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Answers that name no choice of the person's ("Yes" appears in every option list). */
const GENERIC = /^(yes|no|true|false|decline|none|n\/a|other)$/i

/** `text` with every term, e-mail address, phone number and URL replaced by `[private]`. */
export function redact(text: string, terms: readonly string[]): string {
  let out = text
  for (const term of [...terms].filter((t) => t.length >= 3 && !GENERIC.test(t)).sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(escape(term), 'gi'), REDACTED)
  }
  return out
    .replace(/[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi, REDACTED)
    .replace(/\bhttps?:\/\/\S+|\bwww\.\S+/gi, REDACTED)
    .replace(/\+?\d[\d\s().-]{6,}\d/g, REDACTED)
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).host || null
  } catch {
    return null
  }
}

const tidy = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * Whether Claude may answer a report line (and see the options of): any question the report lists, a filled one too
 * (owner's decision, #195: forms are filled completely), never a file or a credential field.
 */
export function isAnswerable(f: FieldReport): boolean {
  return !!f.fieldId && !!f.question && f.kind !== 'file' && !CREDENTIAL_LABEL.test(f.label)
}

const optionsOf = (f: FieldReport, terms: PrivateTerms) =>
  CHOICE.includes(f.kind) && f.options?.length ? f.options.slice(0, MAX_OPTIONS).map((o) => cut(tidy(redact(o, terms.profile)), OPTION_CHARS)) : undefined

/** One report line for Claude; `ref` names an open question opaquely. */
export function projectField(f: FieldReport, terms: PrivateTerms, ref: (f: FieldReport) => string): ApplyFieldView {
  const sensitive = !!f.fact && FACTS[f.fact]?.sensitive
  const pageLabel = (all: readonly string[]) => cut(tidy(redact(tidy(f.label), all)), LABEL_CHARS)
  const all = [...terms.profile, ...terms.answers]
  const out: ApplyFieldView = { label: '', kind: f.kind, required: f.required, state: 'skipped', note: NOTE[f.outcome] ?? 'Left to the user.' }
  if (sensitive) out.sensitive = true
  if (FILLED.includes(f.outcome)) {
    out.state = 'filled'
    // A filled control's page label may carry what it now holds: the app's own name for what was filled instead.
    out.label = f.key ? FIELD_LABEL[f.key] : f.fact ? FACTS[f.fact].label : pageLabel(all)
    if (f.suggestedBy === 'draft') {
      out.draft = true
      out.note = 'AI draft from the resume and job description; the user reads and edits it before submitting.'
    } else if (f.suggestedBy === 'model') out.note = 'AI answer from the profile; the user checks it.'
    if (isAnswerable(f)) {
      out.question = ref(f)
      const options = optionsOf(f, terms)
      if (options) out.options = options
    }
    return out
  }
  out.label = pageLabel(all)
  if (CREDENTIAL_LABEL.test(f.label)) {
    out.note = 'A sign-in, password or id field; only the user types it.'
    return out
  }
  if (isAnswerable(f)) {
    out.state = 'needs-answer'
    out.question = ref(f)
    const options = optionsOf(f, terms)
    if (options) out.options = options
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

/** The status in the app's words (the page's own message can quote page text). */
function messageOf(status: ApplyStatus, counts: ApplySessionView['counts']): string {
  switch (status) {
    case 'opened':
      return 'The apply page is loading.'
    case 'ready':
      return 'No form was filled on this page yet: it may not be the application form, or it is on another site. The user opens the form or presses Fill form in the app.'
    case 'filling':
      return 'Huntgry is filling the page.'
    case 'filled':
      return `Filled ${counts.filled} field(s); ${counts.needsAnswer} open question(s)${counts.requiredOpen ? `, ${counts.requiredOpen} required field(s) still open` : ''}.`
    case 'waiting':
      return 'This step of the site is the user’s.'
    case 'submitted-detected':
      return 'The site shows its "application submitted" page.'
    case 'blocked':
      return 'The site asked for a human check.'
    case 'closed':
      return 'The apply tab was closed.'
    case 'error':
      return 'Filling failed.'
  }
}

export interface ProjectOptions {
  terms: PrivateTerms
  /** The opaque reference of an open question (bound to the session, the page and its step). */
  ref: (f: FieldReport) => string
  /** One open question only, with all its options (huntgry_apply_status { question }). */
  only?: string
}

/** The session as Claude may see it: labels and states, never a value. */
export function projectApplySession(s: ApplySession, { terms, ref, only }: ProjectOptions): ApplySessionView {
  const all = (s.report?.fields ?? []).map((f) => projectField(f, terms, ref))
  const count = (state: ApplyFieldState) => all.filter((f) => f.state === state).length
  const counts = { filled: count('filled'), needsAnswer: count('needs-answer'), skipped: count('skipped'), requiredOpen: all.filter((f) => f.required && f.state !== 'filled').length }
  let fields: ApplyFieldView[]
  let fieldsOmitted = 0
  if (only !== undefined) {
    fields = all.filter((f) => f.question === only)
  } else {
    // Open questions first (they are what Claude acts on), then the rest, within the page-text budgets.
    const ordered = [...all.filter((f) => f.state === 'needs-answer'), ...all.filter((f) => f.state !== 'needs-answer')]
    fields = []
    let labels = 0
    let options = 0
    for (const f of ordered) {
      if (fields.length >= MAX_FIELDS || labels + f.label.length > LABEL_BUDGET) {
        fieldsOmitted++
        continue
      }
      labels += f.label.length
      if (f.options) {
        const size = f.options.reduce((n, o) => n + o.length + 3, 0)
        if (options + size > OPTION_BUDGET) {
          const { options: dropped, ...rest } = f
          fields.push({ ...rest, optionsOmitted: dropped.length })
          continue
        }
        options += size
      }
      fields.push(f)
    }
  }
  return {
    sessionId: s.id,
    applicationId: s.applicationId,
    title: cut(s.title, 300),
    ats: s.ats ? ATS_LABEL[s.ats] : null,
    site: hostOf(s.report?.url ?? s.applyUrl),
    status: s.status,
    step: s.step?.kind ?? null,
    message: messageOf(s.status, counts),
    hasSubmitButton: !!s.report?.hasSubmitButton,
    counts,
    fields,
    ...(fieldsOmitted ? { fieldsOmitted } : {}),
    handover: handoverOf(s)
  }
}

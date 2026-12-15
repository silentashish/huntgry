import { describe, expect, it } from 'vitest'
import type { ApplySession, FieldReport } from '@shared/apply-types'
import { FIXTURE_TERMS, PRIVATE_VALUES, fixtureReport } from '../mcp/test-helpers'
import { LABEL_BUDGET, MAX_OPTIONS, OPTION_BUDGET, REDACTED, handoverOf, projectApplySession, projectField, redact, type PrivateTerms } from './apply-view'

/**
 * Apply autofill as Claude sees it (#195): labels and states, never a value. The fixture report
 * carries contact details, an address, an EEO answer, a sponsorship answer, an AI draft, a model
 * suggestion, a reason line holding the user's text, a dropdown label naming its selection, an
 * option quoting the address, a label naming the profile's employer and an e-mail address, and
 * DOM ids; the session's step title and message quote the applicant too. None may come out.
 */

const session = (over: Partial<ApplySession> = {}): ApplySession => ({
  id: '00000001-0000-4000-8000-000000000000',
  applicationId: 'backend-engineer/acme/url-1',
  title: 'Backend Engineer · Acme',
  tabId: 't1',
  applyUrl: 'https://boards.example.com/acme/jobs/1?token=abc',
  ats: 'greenhouse',
  status: 'filled',
  report: fixtureReport(),
  hasCover: false,
  message: 'Filling failed: the page said Lovelace is already registered',
  step: { kind: 'form', title: 'My Information — Ada Lovelace' },
  ...over
})

const ref = (f: FieldReport) => `q${(f.fieldId ?? '').length.toString(16).padStart(12, '0')}`
const NONE: PrivateTerms = { profile: [], answers: [] }
const project = (s: ApplySession, terms: PrivateTerms = FIXTURE_TERMS) => projectApplySession(s, { terms, ref })

describe('projectApplySession', () => {
  it('never returns a value, a suggestion, a reason line, a DOM id, the step title, the page’s message or the full address', () => {
    const view = project(session())
    const json = JSON.stringify(view)
    for (const secret of PRIVATE_VALUES) expect(json, secret).not.toContain(secret)
    expect(json).not.toContain('token=abc')
    expect(json).not.toContain('lovelace@example.org')
    expect(json).not.toMatch(/"value"|"suggestion"|"reason"|"fact"|"fieldId"/)
    expect(view.site).toBe('boards.example.com')
    expect(view.ats).toBe('Greenhouse')
    expect(view.step).toBe('form')
    expect(view.message).toBe('Filled 8 field(s); 4 open question(s), 3 required field(s) still open.')
  })

  it('names filled fields by the app’s own label, and redacts page text that carries private terms', () => {
    const view = project(session())
    const labels = view.fields.map((f) => f.label)
    // A dropdown whose page label named its selection ("Pronouns Female selected") is named by its fact or kept-value-free.
    expect(labels).not.toContain('Pronouns Female selected')
    expect(view.fields.find((f) => f.label.startsWith('Pronouns'))).toMatchObject({ state: 'filled', label: `Pronouns ${REDACTED} selected` })
    // A filled field with a known key or fact gets the app's label.
    expect(view.fields.find((f) => f.label === 'Gender')).toMatchObject({ state: 'filled', sensitive: true })
    expect(view.fields.find((f) => f.label === 'Needs visa sponsorship')).toMatchObject({ state: 'filled' })
    const address = view.fields.find((f) => f.label === 'Mailing address')!
    expect(address).toMatchObject({ state: 'needs-answer', options: [`Use ${REDACTED}`, 'Enter another address'] })
    const still = view.fields.find((f) => f.label.startsWith('Do you still work at'))!
    expect(still.label).toBe(`Do you still work at ${REDACTED}? Reach ${REDACTED} at ${REDACTED}`)
  })

  it('returns every field with filled / needs-answer / skipped, opaque references and the options of open questions', () => {
    const view = project(session())
    const by = Object.fromEntries(view.fields.map((f) => [f.label, f]))
    expect(by['Email']).toMatchObject({ state: 'filled', required: true })
    expect(by['Phone']).toMatchObject({ state: 'filled' })
    expect(by['Address']).toMatchObject({ state: 'filled' })
    expect(by['Resume (resume.pdf)']).toMatchObject({ state: 'filled', note: 'File attached.' })
    expect(by['Why do you want to work here?']).toMatchObject({ state: 'filled', draft: true })
    expect(by['Are you authorized to work in the US?']).toEqual(expect.objectContaining({ state: 'needs-answer', question: ref({ fieldId: 'f-auth' } as FieldReport), options: ['Yes', 'No'], required: true }))
    expect(by['Veteran status']).toMatchObject({ state: 'needs-answer', sensitive: true, options: ['I am a protected veteran', 'I am not a protected veteran', 'I decline'] })
    expect(by['Cover letter']).toMatchObject({ state: 'skipped' })
    // Owner's decision: a filled question can be answered too (a correction), so it carries a reference and its options.
    expect(by['Gender']).toMatchObject({ state: 'filled', question: ref({ fieldId: 'f-gender' } as FieldReport) })
    // A field the app filled from the profile (no question) carries none.
    expect(by['Email'].question).toBeUndefined()
    expect(view.counts).toEqual({ filled: 8, needsAnswer: 4, skipped: 2, requiredOpen: 3 })
    expect(view.hasSubmitButton).toBe(true)
    expect(view.handover).toBeNull()
    // Open questions come first.
    expect(view.fields.slice(0, 4).every((f) => f.state === 'needs-answer')).toBe(true)
  })

  it('lists a password, sign-in code or id field as the user’s, never as a question', () => {
    const view = project(session())
    const pass = view.fields.find((f) => f.label === 'Create a password')!
    expect(pass.state).toBe('skipped')
    expect(pass.question).toBeUndefined()
    for (const label of ['Password', 'Verification code', 'One-time passcode', 'Social Security Number', 'Username', 'Sign in email']) {
      const f: FieldReport = { key: null, label, kind: 'text', required: true, outcome: 'unmatched', fieldId: 'x', question: 'x' }
      expect(projectField(f, NONE, ref).state, label).toBe('skipped')
    }
  })

  it('bounds labels, options and the whole answer; one question can be read with all its options', () => {
    const f: FieldReport = { key: null, label: 'L'.repeat(1000), kind: 'select', required: false, outcome: 'unmatched', fieldId: 'f', question: 'q', options: Array.from({ length: 200 }, (_, k) => `${k}`.padEnd(500, 'o')) }
    const v = projectField(f, NONE, ref)
    expect(v.label.length).toBeLessThanOrEqual(160)
    expect(v.options).toHaveLength(MAX_OPTIONS)
    for (const o of v.options!) expect(o.length).toBeLessThanOrEqual(120)
    // A long, valid form: 300 choice questions with 40 options each.
    const fields: FieldReport[] = Array.from({ length: 300 }, (_, k) => ({ key: null, label: `Question ${k} ${'x'.repeat(100)}`, kind: 'select', required: true, outcome: 'unmatched', fieldId: `f${k}`, question: `q${k}`, options: Array.from({ length: 40 }, (_, j) => `Option ${j} ${'y'.repeat(60)}`) }))
    const big = projectApplySession(session({ report: { ...fixtureReport(), fields } }), { terms: NONE, ref: (x) => `q${x.fieldId}` })
    const json = JSON.stringify(big)
    expect(json.length).toBeLessThan(LABEL_BUDGET + OPTION_BUDGET + 40_000)
    expect(big.fieldsOmitted).toBeGreaterThan(0)
    expect(big.fields.some((x) => x.optionsOmitted === 40)).toBe(true)
    expect(big.counts.needsAnswer).toBe(300)
    const one = projectApplySession(session({ report: { ...fixtureReport(), fields } }), { terms: NONE, ref: (x) => `q${x.fieldId}`, only: 'qf250' })
    expect(one.fields).toHaveLength(1)
    expect(one.fields[0].options).toHaveLength(40)
  })

  it('redacts terms (longest first, any case), e-mail addresses, URLs and phone numbers; generic answers are left alone', () => {
    expect(redact('Ada Lovelace / ada lovelace / Ada', ['Ada Lovelace', 'Ada'])).toBe(`${REDACTED} / ${REDACTED} / ${REDACTED}`)
    expect(redact('Write to x.y@mail.example.com or https://ada.dev/cv or +1 (555) 010-0199', [])).toBe(`Write to ${REDACTED} or ${REDACTED} or ${REDACTED}`)
    expect(redact('Yes or No', ['Yes', 'No', 'Decline'])).toBe('Yes or No')
  })

  it('tells Claude to hand over on a submitted page, a bot wall, a sign-in wall, a closed tab or an error', () => {
    expect(handoverOf({ status: 'submitted-detected', step: null })).toMatch(/submitted/)
    expect(handoverOf({ status: 'blocked', step: null })).toMatch(/bot check/)
    expect(handoverOf({ status: 'waiting', step: { kind: 'account-wall', title: null } })).toMatch(/sign in/)
    expect(handoverOf({ status: 'waiting', step: { kind: 'posting', title: null } })).toMatch(/Apply button/)
    expect(handoverOf({ status: 'closed', step: null })).toMatch(/closed/)
    expect(handoverOf({ status: 'error', step: null })).toMatch(/failed/)
    expect(handoverOf({ status: 'filled', step: null })).toBeNull()
    const view = project(session({ status: 'waiting', report: null, step: { kind: 'account-wall', title: 'Sign in as Ada Lovelace' } }))
    expect(view.fields).toEqual([])
    expect(view.handover).toMatch(/Only the user/)
    expect(JSON.stringify(view)).not.toContain('Lovelace')
  })
})

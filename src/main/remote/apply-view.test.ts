import { describe, expect, it } from 'vitest'
import type { ApplySession, FieldReport } from '@shared/apply-types'
import { PRIVATE_VALUES, fixtureReport } from '../mcp/test-helpers'
import { MAX_OPTIONS, handoverOf, projectApplySession, projectField } from './apply-view'

/**
 * Apply autofill as Claude sees it (#195): labels and states, never a value. The fixture report
 * carries contact details, an address, an EEO answer, a sponsorship answer, an AI draft, a model
 * suggestion and a reason line holding the user's own text; none may come out.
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
  message: 'Filled 6 fields. Review the form, then press the site’s Submit button yourself.',
  step: { kind: 'form', title: null },
  ...over
})

describe('projectApplySession', () => {
  it('never returns a filled value, a suggestion, a reason line or the full page address', () => {
    const view = projectApplySession(session())
    const json = JSON.stringify(view)
    for (const secret of PRIVATE_VALUES) expect(json, secret).not.toContain(secret)
    expect(json).not.toContain('token=abc')
    expect(json).not.toMatch(/"value"|"suggestion"|"reason"|"question"|"fact"/)
    expect(view.site).toBe('boards.example.com')
    expect(view.ats).toBe('Greenhouse')
  })

  it('returns every label with filled / needs-answer / skipped, and the options of open questions', () => {
    const view = projectApplySession(session())
    const by = Object.fromEntries(view.fields.map((f) => [f.label, f]))
    expect(by['Email']).toMatchObject({ state: 'filled', required: true })
    expect(by['Phone']).toMatchObject({ state: 'filled' })
    expect(by['Address']).toMatchObject({ state: 'filled' })
    expect(by['Resume/CV']).toMatchObject({ state: 'filled', note: 'File attached.' })
    expect(by['Gender']).toMatchObject({ state: 'filled', sensitive: true })
    expect(by['Will you now or in the future require sponsorship?']).toMatchObject({ state: 'filled', note: expect.stringContaining('AI answer') })
    expect(by['Why do you want to work here?']).toMatchObject({ state: 'filled', draft: true })
    expect(by['Are you authorized to work in the US?']).toEqual(expect.objectContaining({ state: 'needs-answer', fieldId: 'f-auth', options: ['Yes', 'No'], required: true }))
    expect(by['Veteran status']).toMatchObject({ state: 'needs-answer', fieldId: 'f-vet', sensitive: true, options: ['I am a protected veteran', 'I am not a protected veteran', 'I decline'] })
    expect(by['Cover letter']).toMatchObject({ state: 'skipped' })
    // Filled lines carry no field id: only open questions can be answered.
    expect(by['Gender'].fieldId).toBeUndefined()
    expect(view.counts).toEqual({ filled: 7, needsAnswer: 2, skipped: 2, requiredOpen: 2 })
    expect(view.hasSubmitButton).toBe(true)
    expect(view.handover).toBeNull()
  })

  it('lists a password, sign-in code or id field as the user’s, never as a question', () => {
    const view = projectApplySession(session())
    const pass = view.fields.find((f) => f.label === 'Create a password')!
    expect(pass.state).toBe('skipped')
    expect(pass.fieldId).toBeUndefined()
    for (const label of ['Password', 'Verification code', 'One-time passcode', 'Social Security Number', 'Username', 'Sign in email']) {
      const f: FieldReport = { key: null, label, kind: 'text', required: true, outcome: 'unmatched', fieldId: 'x', question: 'x' }
      expect(projectField(f).state, label).toBe('skipped')
    }
  })

  it('bounds labels and options (page text)', () => {
    const f: FieldReport = { key: null, label: 'L'.repeat(1000), kind: 'select', required: false, outcome: 'unmatched', fieldId: 'f', question: 'q', options: Array.from({ length: 200 }, (_, k) => `${k}`.padEnd(500, 'o')) }
    const v = projectField(f)
    expect(v.label.length).toBeLessThanOrEqual(200)
    expect(v.options).toHaveLength(MAX_OPTIONS)
    for (const o of v.options!) expect(o.length).toBeLessThanOrEqual(200)
  })

  it('tells Claude to hand over on a submitted page, a bot wall, a sign-in wall, a closed tab or an error', () => {
    expect(handoverOf({ status: 'submitted-detected', step: null })).toMatch(/submitted/)
    expect(handoverOf({ status: 'blocked', step: null })).toMatch(/bot check/)
    expect(handoverOf({ status: 'waiting', step: { kind: 'account-wall', title: null } })).toMatch(/sign in/)
    expect(handoverOf({ status: 'waiting', step: { kind: 'posting', title: null } })).toMatch(/Apply button/)
    expect(handoverOf({ status: 'closed', step: null })).toMatch(/closed/)
    expect(handoverOf({ status: 'error', step: null })).toMatch(/failed/)
    expect(handoverOf({ status: 'filled', step: null })).toBeNull()
    const view = projectApplySession(session({ status: 'waiting', report: null, step: { kind: 'account-wall', title: 'Sign In' } }))
    expect(view.fields).toEqual([])
    expect(view.handover).toMatch(/Only the user/)
  })

  it('scrubs paths from a failure message', () => {
    const view = projectApplySession(session({ status: 'error', message: 'Filling failed: ENOENT /Users/someone/secret/resume.pdf' }))
    expect(view.message).not.toContain('/Users/someone')
  })
})

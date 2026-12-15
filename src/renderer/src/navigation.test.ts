import { describe, expect, it } from 'vitest'
import { tailorPrefillFor, type Job } from '@shared/jobs-types'
import { DEFAULT_LOCATION, FULL_BLEED, locationOf, NAV_GROUPS, PAGE_LABEL, PAGES, paramsFor, redirect, WIDE, type Location, openJobLocation, openJobDecision } from './navigation'

describe('navigation', () => {
  it('starts on the dashboard and lists every page once', () => {
    expect(DEFAULT_LOCATION.page).toBe('dashboard')
    expect(new Set(PAGES).size).toBe(PAGES.length)
    expect(PAGES).toContain('profile')
  })

  it('has 9 sidebar entries in hunt order: the Knowledge graph is a view of Profile (#108), Explore a tab of Jobs (#189)', () => {
    expect(PAGES).toEqual(['dashboard', 'board', 'jobs', 'tailor', 'review', 'browser', 'automation', 'profile', 'settings'])
    expect(PAGES as readonly string[]).not.toContain('graph')
    expect(PAGES as readonly string[]).not.toContain('explore')
    expect(Object.keys(PAGE_LABEL)).not.toContain('explore')
  })

  it('groups the sidebar as the hunt goes, and PAGES is the groups in a row (#189)', () => {
    expect(NAV_GROUPS.map((g) => [g.label, [...g.pages]])).toEqual([
      [null, ['dashboard', 'board']],
      ['Hunt', ['jobs', 'tailor', 'review', 'browser', 'automation']],
      ['Setup', ['profile', 'settings']]
    ])
    expect(PAGES).toEqual(NAV_GROUPS.flatMap((g) => g.pages))
  })

  it('opens the old Explore page as the Jobs page on Discover (#189)', () => {
    expect(locationOf('explore')).toEqual({ page: 'jobs', params: { tab: 'discover' } })
    expect(redirect({ page: 'explore', params: undefined })).toEqual({ page: 'jobs', params: { tab: 'discover' } })
    expect(paramsFor(locationOf('explore'), 'explore')).toBeUndefined()
  })

  it('opens the graph page as the Profile graph view, keeping the node (#108)', () => {
    expect(locationOf('graph')).toEqual({ page: 'profile', params: { view: 'graph' } })
    expect(locationOf('graph', { nodeId: 'skill:postgres' })).toEqual({ page: 'profile', params: { view: 'graph', nodeId: 'skill:postgres' } })
    const raw = { page: 'graph', params: { nodeId: 'role:0' } } as Location
    expect(redirect(raw)).toEqual({ page: 'profile', params: { view: 'graph', nodeId: 'role:0' } })
    expect(paramsFor(redirect(raw), 'graph')).toBeUndefined()
  })

  it('leaves every other location as it is', () => {
    const tailor = locationOf('tailor', { runId: 'r-1' })
    expect(redirect(tailor)).toBe(tailor)
    expect(locationOf('profile', { view: 'skills' })).toEqual({ page: 'profile', params: { view: 'skills' } })
    expect(paramsFor(locationOf('settings', { section: 'pricing' }), 'settings')?.section).toBe('pricing')
  })

  it('carries typed params to the target page', () => {
    const loc = locationOf('tailor', { jobUrl: 'https://example.com/job/1', company: 'Acme' })
    expect(paramsFor(loc, 'tailor')?.company).toBe('Acme')
    expect(paramsFor(loc, 'jobs')).toBeUndefined()
  })

  it('carries a job sent from the Jobs page, including its id and summary flag', () => {
    const job = {
      id: 'indeed:2bd2cff5c29c9fca',
      source: 'indeed',
      sourceId: '2bd2cff5c29c9fca',
      title: 'Software Engineer II',
      company: 'Ripple',
      location: '',
      remote: true,
      salary: '',
      postedAt: null,
      url: 'https://www.indeed.com/viewjob?jk=2bd2cff5c29c9fca',
      boardUrl: null,
      description: 'Snippet.',
      descriptionComplete: false,
      tags: [],
      fetchedAt: '2026-09-29T00:00:00Z'
    } satisfies Job
    const params = paramsFor(locationOf('tailor', tailorPrefillFor(job)), 'tailor')
    expect(params).toMatchObject({ jobId: '2bd2cff5c29c9fca', descriptionComplete: false, source: 'indeed' })
    expect(params?.jobDescription).toContain('Snippet.')
  })

  it('lists the Board right after the Dashboard (#85)', () => {
    expect(PAGES.indexOf('board')).toBe(PAGES.indexOf('dashboard') + 1)
    expect(FULL_BLEED.has('board')).toBe(false)
  })

  it('draws only the Board wide, without the max width but with padding (#90)', () => {
    expect([...WIDE]).toEqual(['board'])
    for (const page of WIDE) expect(FULL_BLEED.has(page)).toBe(false)
  })

  it('lists Automation last in Hunt and opens it on a candidate (#154, #189)', () => {
    expect(PAGES.indexOf('profile')).toBe(PAGES.indexOf('automation') + 1)
    expect(paramsFor(locationOf('automation', { key: 'jobright:a3' }), 'automation')?.key).toBe('jobright:a3')
    expect(locationOf('automation')).toEqual({ page: 'automation', params: undefined })
  })

  it('allows omitting params where they are optional', () => {
    expect(locationOf('settings')).toEqual({ page: 'settings', params: undefined })
    expect(paramsFor(locationOf('profile', { section: 'experience' }), 'profile')?.section).toBe('experience')
  })

  it('opens a Profile view and a graph node (#107: Profile + Knowledge graph)', () => {
    expect(paramsFor(locationOf('profile', { view: 'graph', nodeId: 'skill:postgres' }), 'profile')).toEqual({
      view: 'graph',
      nodeId: 'skill:postgres'
    })
    expect(paramsFor(locationOf('profile', { view: 'skills' }), 'profile')?.view).toBe('skills')
  })

  it('opens Jobs on a tab or on a saved job (#142, #189)', () => {
    expect(paramsFor(locationOf('jobs', { reload: 1, openId: 'jobright:abc123' }), 'jobs')?.openId).toBe('jobright:abc123')
    expect(paramsFor(locationOf('jobs', { tab: 'saved' }), 'jobs')?.tab).toBe('saved')
  })

  it('has a full-bleed Browser page between Review and Automation that takes a URL', () => {
    expect(PAGES.indexOf('browser')).toBe(PAGES.indexOf('review') + 1)
    expect(PAGES.indexOf('automation')).toBe(PAGES.indexOf('browser') + 1)
    expect(FULL_BLEED.has('browser')).toBe(true)
    expect(FULL_BLEED.has('dashboard')).toBe(false)
    const loc = locationOf('browser', { url: 'https://jobs.example.com/1' })
    expect(paramsFor(loc, 'browser')?.url).toBe('https://jobs.example.com/1')
    expect(locationOf('browser')).toEqual({ page: 'browser', params: undefined })
  })
})

describe('openJobLocation (#193, huntgry_open_job)', () => {
  it('maps the two allowed shapes to the Saved drawer or the Board card', () => {
    expect(openJobLocation({ page: 'jobs', jobId: 'url:1' })).toEqual(locationOf('jobs', { tab: 'saved', openId: 'url:1' }))
    expect(openJobLocation({ page: 'board', applicationId: 'eng/acme/1' })).toEqual(locationOf('board', { applicationId: 'eng/acme/1' }))
  })

  it('#195: apply shows the Browser page as it is, never an address from the event', () => {
    expect(openJobLocation({ page: 'apply' })).toEqual(locationOf('browser'))
    expect(openJobLocation({ page: 'apply', url: 'https://evil.example.com' })).toEqual(locationOf('browser'))
    expect(openJobDecision({ page: 'apply', requestId: 'r1' }, { prompting: false, guarded: true })?.outcome).toBe('pending')
  })

  it('is not a general navigation channel: anything else is ignored', () => {
    for (const bad of [null, 'jobs', {}, { page: 'settings' }, { page: 'tailor', jobId: 'url:1' }, { page: 'jobs' }, { page: 'jobs', jobId: '' }, { page: 'board', jobId: 'url:1' }, { page: 'browser', url: 'https://evil.example.com' }]) {
      expect(openJobLocation(bad), JSON.stringify(bad)).toBeNull()
    }
  })
})

describe('openJobDecision (#193, what the shell answers)', () => {
  const target = { page: 'jobs', jobId: 'url:1', requestId: 'r1' }
  it('opens at once, asks first when work is unsaved, and never replaces a prompt already showing', () => {
    expect(openJobDecision(target, { prompting: false, guarded: false })?.outcome).toBe('opened')
    expect(openJobDecision(target, { prompting: false, guarded: true })?.outcome).toBe('pending')
    expect(openJobDecision(target, { prompting: true, guarded: true })?.outcome).toBe('busy')
    expect(openJobDecision({ page: 'settings', requestId: 'r1' }, { prompting: false, guarded: false })).toBeNull()
  })
})

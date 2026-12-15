import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCompanySearch } from '../../server/services/company-search.mjs'
import { createDiscovery, planDiscovery } from '../../server/services/discovery.mjs'
import { createMemoryStore, createStore, sqliteAvailable } from '../../server/persistence/store.mjs'
import { createBatchPipeline } from '../../server/services/batch.mjs'
import { createRouter } from '../../server/http/router.mjs'
import { discoveryRoutes } from '../../server/routes/discovery.mjs'

const config = {
  keywords: ['hydraulic fittings'],
  country: 'DE',
  language: 'de',
  role: 'distributor',
  maxRequests: 5,
  excludes: [],
}
const hit = (domain = 'acme.example', path = '/') => ({
  url: `https://${domain}${path}`,
  title: 'Acme Industrial',
  description: 'Industrial fittings distributor',
})
function setup(options = {}) {
  let clock = 1800000000000
  const store = options.store ?? createMemoryStore()
  const calls = []
  const provider = options.provider ?? {
    health: () => ({ configured: true, provider: 'brave' }),
    search: async (input) => {
      calls.push(input)
      return { ok: true, hits: [hit()], hasMore: true }
    },
  }
  const fetchCalls = []
  const fetcher = options.fetcher ?? {
    fetchMany: async (urls) => {
      fetchCalls.push(urls)
      return {
        ok: true,
        fetched: [
          {
            finalUrl: urls[0],
            text: 'We distribute hydraulic fittings across Germany.',
            fetchedAt: '2026-12-14T00:00:00Z',
            hash: 'source-hash',
          },
        ],
      }
    },
  }
  const batch = createBatchPipeline({ store, fetcher })
  const discovery = createDiscovery({
    store,
    provider,
    fetcher,
    batch,
    autoRun: false,
    now: () => clock,
    dailyLimit: options.dailyLimit ?? 100,
  })
  const created = discovery.create({ ...config, ...options.config })
  const id = created.job?.id
  return {
    store,
    batch,
    discovery,
    id,
    calls,
    fetchCalls,
    tick: async () => {
      clock += 1200
      await discovery.step(id)
    },
  }
}

describe('keyword company discovery', () => {
  it('validates budgets and builds deterministic local-language role queries', () => {
    expect(planDiscovery(config).queries).toEqual([
      'hydraulic fittings distributor',
      'hydraulic fittings Vertrieb Händler',
    ])
    for (const change of [
      { maxRequests: NaN },
      { maxRequests: 31 },
      { maxRequests: 0 },
      { keywords: [] },
      { keywords: [''] },
      { language: 'unknown' },
      { country: 'XX' },
      { excludes: [''] },
    ])
      expect(planDiscovery({ ...config, ...change }).ok).toBe(false)
  })
  it('fails closed without credentials, and never returns a fake search result', () => {
    const provider = createCompanySearch({
      env: {},
      fetchImpl: async () => {
        throw new Error('must not call')
      },
    })
    const { discovery } = setup({ provider })
    expect(discovery.list()).toEqual([])
    expect(discovery.create(config)).toMatchObject({ ok: false, code: 'SEARCH_UNCONFIGURED' })
  })
  it('advances provider pages, merges domains and stops at the exact request budget', async () => {
    const { discovery: d, id, tick, calls } = setup({ config: { maxRequests: 2 } })
    d.control(id, 'resume')
    await tick()
    await tick()
    await tick()
    const r = d.snapshot(id)
    expect(calls.map((c) => c.offset)).toEqual([0, 1])
    expect(r.job).toMatchObject({
      status: 'budget_exhausted',
      requestsUsed: 2,
      pagesCompleted: 2,
      candidateCount: 1,
      duplicateCount: 1,
    })
    expect(r.candidates[0].searchEvidence).toHaveLength(2)
    expect(d.control(id, 'resume').ok).toBe(false)
  })
  it('moves to the next query only when pagination ends; empty results stay empty', async () => {
    const seen = []
    const provider = {
      health: () => ({ configured: true }),
      search: async (input) => {
        seen.push(input)
        return { ok: true, hits: [], hasMore: false }
      },
    }
    const { discovery: d, id, tick } = setup({ provider })
    d.control(id, 'resume')
    await tick()
    await tick()
    expect(seen.map((s) => s.query)).toEqual(planDiscovery(config).queries)
    expect(d.snapshot(id).job).toMatchObject({ status: 'completed', candidateCount: 0 })
  })
  it('filters directories, non-web URLs, excluded terms and merges same-site results', async () => {
    const provider = {
      health: () => ({ configured: true }),
      search: async () => ({
        ok: true,
        hasMore: false,
        hits: [
          hit(),
          hit('www.acme.example', '/contact'),
          hit('linkedin.com'),
          hit('other.example', '/jobs'),
          { ...hit('blocked.example'), description: 'training school' },
          { url: 'javascript:alert(1)' },
          { url: 'https://user:pass@bad.example' },
        ],
      }),
    }
    const { discovery: d, id, tick } = setup({ provider, config: { excludes: ['training'] } })
    d.control(id, 'resume')
    await tick()
    expect(d.snapshot(id).job).toMatchObject({ candidateCount: 1, filteredCount: 5, duplicateCount: 1 })
  })
  it('preserves the failed page cursor and charges a new attempt for an explicit retry', async () => {
    let attempts = 0
    const provider = {
      health: () => ({ configured: true }),
      search: async () =>
        ++attempts === 1 ? { ok: false, reason: 'rate limited' } : { ok: true, hits: [hit()], hasMore: true },
    }
    const { discovery: d, id, tick } = setup({ provider })
    d.control(id, 'resume')
    await tick()
    expect(d.snapshot(id).job).toMatchObject({ status: 'failed', offset: 0, requestsUsed: 1 })
    await tick()
    expect(attempts).toBe(1)
    d.control(id, 'resume')
    await tick()
    expect(d.snapshot(id).job).toMatchObject({ status: 'running', offset: 1, requestsUsed: 2 })
  })
  it('pause prevents new calls and in-flight results preserve reviews and pause state', async () => {
    let release
    const provider = {
      health: () => ({ configured: true }),
      search: () =>
        new Promise((resolve) => {
          release = resolve
        }),
    }
    const { discovery: d, id, tick } = setup({ provider })
    d.control(id, 'resume')
    const active = tick()
    d.control(id, 'pause')
    release({ ok: true, hits: [hit()], hasMore: true })
    await active
    expect(d.snapshot(id).job).toMatchObject({ status: 'paused', requestsUsed: 1, candidateCount: 1 })
    await tick()
    expect(d.snapshot(id).job.requestsUsed).toBe(1)
  })
  it('enforces a persisted service-wide daily budget across tasks', async () => {
    const { discovery: d, id, tick } = setup({ dailyLimit: 1 })
    d.control(id, 'resume')
    await tick()
    await tick()
    expect(d.snapshot(id).job.status).toBe('paused')
    expect(d.health().dailyAttempts).toBe(1)
    expect(d.snapshot(id).job.requestsUsed).toBe(1)
  })
  it('requires source verification and human approval, keeps country unknown, preserves provenance', async () => {
    const { discovery: d, id, tick, store } = setup()
    d.control(id, 'resume')
    await tick()
    d.control(id, 'pause')
    const c = d.snapshot(id).candidates[0]
    const input = { action: 'accept', companyName: 'Acme Ltd', note: '官网显示经营液压接头的经销商', confirmed: true }
    expect(d.review(id, c.id, input).ok).toBe(false)
    expect((await d.verify(id, c.id)).ok).toBe(true)
    expect(d.review(id, c.id, { ...input, confirmed: false }).ok).toBe(false)
    expect(d.review(id, c.id, input).ok).toBe(true)
    const rec = store.companyGet(c.domain)
    expect(rec).toMatchObject({ country: '', contactGrade: 'C', missingSource: false, discoveryOrigin: 'web_search' })
    expect(rec.discovery.searchEvidence[0]).toMatchObject({ query: 'hydraulic fittings distributor', url: c.url })
    expect(rec.discovery.countrySource).toBe('unknown')
    expect(d.review(id, c.id, input).alreadyAccepted).toBe(true)
    expect(store.companyList()).toHaveLength(1)
  })
  it('does not import cross-domain redirects or blocked fetches and permits verification retry', async () => {
    let fail = true
    const fetcher = {
      fetchMany: async () =>
        fail
          ? { failed: [{ reason: 'robots disallow' }] }
          : {
              fetched: [
                { finalUrl: 'https://other.example/', text: 'company info', fetchedAt: '2026-12-14', hash: 'hash' },
              ],
            },
    }
    const { discovery: d, id, tick, store } = setup({ fetcher })
    d.control(id, 'resume')
    await tick()
    const c = d.snapshot(id).candidates[0]
    expect((await d.verify(id, c.id)).reason).toBe('robots disallow')
    fail = false
    expect((await d.verify(id, c.id)).ok).toBe(false)
    expect(store.companyList()).toHaveLength(0)
  })
  it('never overwrites an existing imported company', async () => {
    const { discovery: d, id, tick, batch, store } = setup()
    batch.importCompanies({
      rows: [
        { company_name: 'Existing', domain: 'acme.example', contact_email: 'known@acme.example', contact_grade: 'B' },
      ],
    })
    d.control(id, 'resume')
    await tick()
    const c = d.snapshot(id).candidates[0]
    await d.verify(id, c.id)
    expect(d.review(id, c.id, { action: 'accept', confirmed: true, companyName: 'Overwrite', note: 'No' }).ok).toBe(
      false,
    )
    expect(store.companyGet('acme.example').contactEmail).toBe('known@acme.example')
  })
  for (const mode of ['json', ...(sqliteAvailable ? ['sqlite'] : [])]) {
    it(`restores ${mode} progress after restart and does not replay paid calls automatically`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'leadpilot-search-'))
      const dbPath = join(dir, 'store.db')
      try {
        const first = createStore({ mode, dbPath })
        const { discovery: d, id, tick } = setup({ store: first })
        d.control(id, 'resume')
        await tick()
        first.close()
        const second = createStore({ mode, dbPath })
        const restarted = setup({ store: second })
        expect(restarted.discovery.snapshot(id).job).toMatchObject({
          status: 'paused',
          requestsUsed: 1,
          offset: 1,
          candidateCount: 1,
        })
        expect(restarted.calls).toEqual([])
        expect(restarted.discovery.health().dailyAttempts).toBe(1)
        second.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
  it('dispatches scheduled work and serializes provider requests across jobs', async () => {
    const store = createMemoryStore()
    const callbacks = []
    let release
    let calls = 0
    const provider = {
      health: () => ({ configured: true }),
      search: async () => {
        calls++
        return new Promise((resolve) => {
          release = resolve
        })
      },
    }
    const batch = createBatchPipeline({ store })
    const d = createDiscovery({
      store,
      provider,
      batch,
      fetcher: {},
      schedule: (fn) => {
        callbacks.push(fn)
        return {}
      },
    })
    const first = d.create(config).job.id
    const second = d.create(config).job.id
    d.control(first, 'resume')
    d.control(second, 'resume')
    expect(callbacks).toHaveLength(2)
    callbacks.shift()()
    await d.step(second)
    expect(calls).toBe(1)
    expect(d.snapshot(second).job.requestsUsed).toBe(0)
    d.control(first, 'pause')
    release({ ok: true, hits: [hit()], hasMore: true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(d.snapshot(first).job.candidateCount).toBe(1)
    d.close()
    expect(d.snapshot(second).job.status).toBe('paused')
  })
  it('returns candidate pages without losing review status after paging', async () => {
    const provider = {
      health: () => ({ configured: true }),
      search: async () => ({
        ok: true,
        hasMore: true,
        hits: Array.from({ length: 20 }, (_, i) => hit(`company${i}.example`)),
      }),
    }
    const { discovery: d, id, tick } = setup({ provider })
    d.control(id, 'resume')
    await tick()
    const first = d.snapshot(id).candidates[0]
    d.review(id, first.id, { action: 'reject' })
    await tick()
    expect(d.snapshot(id).job).toMatchObject({
      candidateCount: 20,
      rejectedCount: 1,
      reviewedCount: 1,
      duplicateCount: 20,
    })
    expect(d.snapshot(id).candidates[0].status).toBe('rejected')
    expect(d.snapshot(id, 2).candidates).toEqual([])
  })
  it('saves versioned profiles without a search key and rejects stale updates', () => {
    const { discovery: d } = setup({ provider: { health: () => ({ configured: false }) } })
    const first = d.saveProfile({ name: 'German distributors', config })
    expect(first.ok).toBe(true)
    expect(d.profiles().profiles).toHaveLength(1)
    expect(d.saveProfile({ id: first.profile.id, expectedVersion: 0, name: 'stale', config }).ok).toBe(false)
    expect(d.saveProfile({ id: first.profile.id, expectedVersion: 1, name: 'updated', config }).profile.version).toBe(2)
    expect(d.saveProfile({ name: '', config }).ok).toBe(false)
  })
  it('freezes profile search settings, rejects stale references and preserves tasks after archive', () => {
    const { discovery: d } = setup()
    const saved = d.saveProfile({ name: 'Germany', config }).profile
    const task = d.create({ profileId: saved.id, profileVersion: saved.version, ...config, country: 'US' })
    expect(task.job.config.country).toBe('DE')
    expect(task.job.profileSnapshot).toMatchObject({ name: 'Germany', version: 1 })
    d.saveProfile({ id: saved.id, expectedVersion: 1, name: 'Changed', config: { ...config, country: 'US' } })
    expect(d.create({ profileId: saved.id, profileVersion: 1 }).ok).toBe(false)
    expect(d.snapshot(task.job.id).job.config.country).toBe('DE')
    expect(d.archiveProfile(saved.id, 2).ok).toBe(true)
    expect(d.profiles().profiles).toHaveLength(0)
    expect(d.snapshot(task.job.id).ok).toBe(true)
  })
  it('exposes existing customer status across search tasks and retains rejection notes', async () => {
    const { discovery: d, batch, id, tick } = setup()
    batch.importCompanies({ rows: [{ company_name: 'Existing', domain: 'acme.example' }] })
    d.control(id, 'resume')
    await tick()
    const c = d.snapshot(id).candidates[0]
    expect(c.existingCustomer).toMatchObject({ companyName: 'Existing', status: 'new' })
    d.review(id, c.id, { action: 'reject', note: 'Already in CRM' })
    expect(d.snapshot(id).candidates[0].rejectionNote).toBe('Already in CRM')
  })
  it('registers candidate and control routes under the authenticated application router', () => {
    const { discovery } = setup()
    const router = createRouter([discoveryRoutes({ discovery, respond: {} })])
    expect(router.match('POST', '/v1/discovery/jobs/abc/candidates/def/verify').params.slice(1)).toEqual(['abc', 'def'])
    expect(router.match('GET', '/v1/discovery/jobs/abc')).not.toBeNull()
    expect(router.match('POST', '/v1/discovery/jobs/abc/resume')).not.toBeNull()
  })
})

describe('Brave search adapter', () => {
  it('sends the key server-side, uses page offsets and reads has-more semantics', async () => {
    let captured
    const provider = createCompanySearch({
      env: { LEADPILOT_BRAVE_API_KEY: 'test-only-secret' },
      fetchImpl: async (url, opts) => {
        captured = { url: new URL(url), opts }
        return new Response(
          JSON.stringify({ type: 'search', query: { more_results_available: true }, web: { results: [hit()] } }),
        )
      },
    })
    const r = await provider.search({ query: 'hydraulic fittings', country: 'DE', language: 'de', offset: 2 })
    expect(captured.url.origin).toBe('https://api.search.brave.com')
    expect(captured.url.searchParams.get('offset')).toBe('2')
    expect(captured.opts.headers['X-Subscription-Token']).toBe('test-only-secret')
    expect(r).toMatchObject({ ok: true, hasMore: true })
    expect(JSON.stringify(r)).not.toContain('test-only-secret')
    expect(provider.health().lastSuccessAt).toBeTruthy()
  })
  it('does not leak provider error bodies, and treats malformed results as failure', async () => {
    for (const response of [
      new Response('secret provider details', { status: 429 }),
      new Response('{"unexpected":true}'),
    ]) {
      const provider = createCompanySearch({
        env: { LEADPILOT_BRAVE_API_KEY: 'test-secret' },
        fetchImpl: async () => response,
      })
      const r = await provider.search({ query: 'x', country: 'ALL', language: 'en', offset: 0 })
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toMatch(/secret provider details|test-secret/)
    }
  })
})

it('expands system integrators in German and rejects inherited role names', () => {
  expect(planDiscovery({ ...config, keywords: ['Rackserver'], role: 'integrator' }).queries).toEqual([
    'Rackserver system integrator',
    'Rackserver Systemintegrator',
  ])
  expect(planDiscovery({ ...config, role: 'constructor' }).ok).toBe(false)
  expect(planDiscovery({ ...config, language: '__proto__' }).ok).toBe(false)
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createMemoryStore, createStore } from '../../server/persistence/store.mjs'
import { createDiscovery } from '../../server/services/discovery.mjs'
import { createWorkbench } from '../../server/services/workbench.mjs'
import { createBatchPipeline } from '../../server/services/batch.mjs'
import { pageRows } from '../../server/core/pagination.mjs'
import { createTeam } from '../../server/http/team.mjs'
import { createSecurity } from '../../server/http/security.mjs'
const config = { keywords: ['fittings'], country: 'DE', language: 'en', role: 'importer', maxRequests: 2 }
it('bounds and separates pages', () => {
  expect(
    pageRows(
      Array.from({ length: 60 }, (_, i) => i),
      { page: 2 },
    ).items,
  ).toEqual(Array.from({ length: 25 }, (_, i) => i + 25))
  expect(pageRows([1], { page: -100 }).page).toBe(1)
  expect(pageRows([1], { page: Infinity }).items).toEqual([])
})
describe('archived history', () => {
  it('search archive preserves candidates, blocks execution, frees active capacity and can be restored', async () => {
    const store = createMemoryStore()
    const batch = createBatchPipeline({ store })
    const d = createDiscovery({
      store,
      batch,
      autoRun: false,
      provider: {
        health: () => ({ configured: true }),
        search: async () => ({ ok: true, hits: [{ url: 'https://co.example', title: 'Co' }], hasMore: false }),
      },
    })
    const id = d.create(config).job.id
    d.control(id, 'resume')
    expect(d.archiveJob(id, true).ok).toBe(false)
    await d.step(id)
    expect(d.archiveJob(id, true).ok).toBe(true)
    expect(d.list()).toHaveLength(0)
    expect(d.list({ archived: 'true' }).jobs).toHaveLength(1)
    expect(d.snapshot(id).candidates).toHaveLength(1)
    expect(d.control(id, 'resume').ok).toBe(false)
    expect(d.archiveJob(id, false).ok).toBe(true)
    expect(d.list()).toHaveLength(1)
  })
  it('workbench archive retains customer records and pending work and blocks resume until restored', () => {
    const store = createMemoryStore()
    const batch = createBatchPipeline({ store })
    batch.importCompanies({ rows: [{ company_name: 'Co', domain: 'co.example' }] })
    const w = createWorkbench({ store, batch, autoRun: false })
    const job = w.createJob({ type: 'generate', domains: ['co.example'] }).job
    expect(w.archiveJob(job.id, true).ok).toBe(true)
    expect(w.jobs().jobs).toHaveLength(0)
    expect(w.jobs({ archived: 'true' }).jobs[0].items[0].status).toBe('pending')
    expect(w.control(job.id, 'resume').ok).toBe(false)
    expect(w.archiveJob(job.id, false).ok).toBe(true)
    expect(w.control(job.id, 'resume').ok).toBe(true)
    expect(w.archiveJob(job.id, true).ok).toBe(false)
    expect(store.companyGet('co.example')).toBeTruthy()
    w.close()
  })
})
it('filters audit records without exposing ordinary gateway entries', () => {
  const store = createMemoryStore()
  const team = createTeam({ store, env: {}, security: createSecurity({ loopback: true, cors: [] }) })
  store.auditAppend({ kind: 'gateway', prompt: 'must not be returned' })
  team.audit({ id: 'alice', role: 'editor' }, 'POST', '/v1/workbench/jobs', 'authorized', 'request-1')
  team.audit({ id: 'alice', role: 'editor' }, 'POST', '/v1/workbench/jobs', 'completed', 'request-1', 400)
  expect(team.queryAudit({ actor: 'alice', outcome: 'completed' }).items[0].status).toBe(400)
  expect(team.queryAudit({ actor: 'other' }).items).toEqual([])
  expect(JSON.stringify(team.queryAudit())).not.toContain('must not be returned')
})

it('pages and filters draft summaries without sending bodies or all versions', () => {
  const store = createMemoryStore()
  const batch = createBatchPipeline({ store })
  const w = createWorkbench({ store, batch, autoRun: false })
  for (let i = 0; i < 63; i++)
    store.workbenchUpsert(`draft:${String(i).padStart(3, '0')}`, {
      kind: 'draft',
      id: String(i).padStart(3, '0'),
      domain: i < 40 ? 'a.example' : 'b.example',
      to: `buyer${i}@example.com`,
      subject: `Offer ${i}`,
      body: 'private body',
      versions: [{ body: 'old private body' }],
      version: 1,
      updatedAt: '2026-12-15',
      createdAt: '2026-12-15',
    })
  const first = w.draftSummaries({ page: 1 })
  const second = w.draftSummaries({ page: 2 })
  expect(first.total).toBe(63)
  expect(first.drafts).toHaveLength(25)
  expect(new Set([...first.drafts, ...second.drafts].map((d) => d.id)).size).toBe(50)
  expect(JSON.stringify(first)).not.toContain('private body')
  expect(w.draftSummaries({ domain: 'b.example' }).total).toBe(23)
  expect(w.draftSummaries({ query: 'buyer61@' }).drafts[0].id).toBe('061')
  expect(w.draftSummaries({ page: 4 }).drafts).toHaveLength(0)
  expect(w.getDraft('061').draft.body).toBe('private body')
  expect(w.getDraft('missing').ok).toBe(false)
})

it.each(['sqlite', 'memory', 'json'])(
  '%s resumes running jobs and pages archived history without a full workbench read',
  (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'leadpilot-job-history-'))
    const store = createStore({ mode, dbPath: join(dir, 'store') })
    try {
      expect(store.mode).toBe(mode)
      for (let i = 0; i < 28; i++) {
        const id = String(i).padStart(2, '0')
        store.workbenchUpsert('job:' + id, {
          kind: 'job',
          id,
          createdAt: '2026-12-15',
          archived: true,
          status: 'paused',
          items: [{ status: 'succeeded' }],
        })
      }
      store.workbenchUpsert('job:legacy', {
        kind: 'job',
        id: 'legacy',
        status: 'running',
        createdAt: '2025-01-01',
        items: [{ status: 'running' }],
      })
      store.workbenchUpsert('draft:keep', { kind: 'draft', status: 'running', body: 'private' })
      store.workbenchList = () => {
        throw new Error('unexpected full workbench read')
      }
      const w = createWorkbench({ store, autoRun: false })
      expect(w.jobs().jobs[0]).toMatchObject({
        id: 'legacy',
        status: 'paused',
        items: [{ status: 'pending', uncertain: true }],
      })
      expect(w.jobs({ archived: 'true', page: 2 })).toMatchObject({
        total: 28,
        page: 2,
        jobs: ['02', '01', '00'].map((id) => ({ id, summary: { succeeded: 1 } })),
      })
      expect(w.archiveJob('03', false)).toEqual({ ok: true })
      expect(w.jobs({}).total).toBe(2)
      expect(w.jobs({ archived: 'true', page: 3 })).toMatchObject({ total: 27, jobs: [] })
      w.close()
      expect(store.workbenchGet('draft:keep').status).toBe('running')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.each(['sqlite', 'memory', 'json'])('%s pages discovery history and recovers only running searches', (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'leadpilot-search-history-'))
  const dbPath = join(dir, 'store')
  try {
    if (mode === 'sqlite') {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
      const old = new DatabaseSync(dbPath)
      old.exec(
        'CREATE TABLE discoveries(id TEXT PRIMARY KEY,payload TEXT NOT NULL,updated_at INTEGER NOT NULL); PRAGMA user_version=1',
      )
      old
        .prepare('INSERT INTO discoveries VALUES(?,?,0)')
        .run('budget', JSON.stringify({ kind: 'search_budget', attempts: 3 }))
      old
        .prepare('INSERT INTO discoveries VALUES(?,?,0)')
        .run(
          'old',
          JSON.stringify({
            id: 'old',
            kind: 'company_search',
            candidates: [],
            status: 'running',
            attempts: 2,
            createdAt: '2024',
          }),
        )
      old.close()
    }
    const store = createStore({ mode, dbPath })
    try {
      if (mode !== 'sqlite')
        store.discoveryUpsert('old', {
          id: 'old',
          kind: 'company_search',
          candidates: [],
          status: 'running',
          attempts: 2,
          createdAt: '2024',
        })
      for (let i = 0; i < 52; i++) {
        const id = String(i).padStart(2, '0')
        store.discoveryUpsert(id, {
          id,
          kind: 'company_search',
          status: 'paused',
          candidates: [],
          archived: true,
          createdAt: '2026',
        })
      }
      store.discoveryList = () => {
        throw new Error('unexpected full discovery scan')
      }
      const d = createDiscovery({ store, autoRun: false, provider: { health: () => ({ configured: true }) } })
      expect(d.list().map((j) => j.id)).toEqual(['old'])
      expect(store.discoveryGet('old')).toMatchObject({ status: 'paused', attempts: 2 })
      const pages = [1, 2, 3].flatMap((page) => d.list({ page, archived: 'true' }).jobs.map((j) => j.id))
      expect(pages).toEqual(Array.from({ length: 52 }, (_, i) => String(51 - i).padStart(2, '0')))
      expect(d.list({ page: 4, archived: 'true' })).toMatchObject({ total: 52, jobs: [] })
      expect(d.archiveJob('01', false).ok).toBe(true)
      expect(store.discoveryJobs.activeCount()).toBe(2)
      expect(d.create(config).ok).toBe(true)
      d.close()
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

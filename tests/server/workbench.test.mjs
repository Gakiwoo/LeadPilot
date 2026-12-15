import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createMemoryStore, createStore, sqliteAvailable } from '../../server/persistence/store.mjs'
import { createBatchPipeline } from '../../server/services/batch.mjs'
import { createWorkbench } from '../../server/services/workbench.mjs'
import { customerEvidence } from '../../server/core/customer-evidence.mjs'

const BODY =
  'We noticed your company distributes industrial fittings across Benelux. We manufacture hydraulic hose fittings and can share our current catalogue and lead times. Would a short specification sheet be useful for your team this quarter?'
const SENDER = {
  name: 'Kou',
  email: 'kou@example.com',
  company: 'LeadPilot',
  postalAddress: 'Shenzhen, China',
  unsubscribe: 'Reply unsubscribe to opt out',
}
const FOOTER = [SENDER.name, SENDER.company, SENDER.postalAddress, SENDER.unsubscribe].join(' | ')
const row = (i, extra = {}) => ({
  company_name: `Acme ${i}`,
  domain: `c${i}.example`,
  country: 'Germany',
  product_hint: 'hydraulic fittings',
  contact_email: `buyer@c${i}.example`,
  contact_grade: 'B',
  source_url: `https://c${i}.example/about`,
  fetched_at: '2026-12-14',
  raw_text: 'We import hydraulic fittings from Asia. We are an authorized distributor with a team of 23 employees.',
  ...extra,
})
function setup({ store = createMemoryStore(), count = 1, gateway, autoRun = false, schedule } = {}) {
  const calls = []
  const g = gateway ?? {
    writeEmail: async (input) => {
      calls.push(input)
      return { ok: true, subject: 'Hydraulic fittings supply', body: BODY }
    },
    judge: async () => ({ ok: false, degraded: true, errorCodes: ['E6005'] }),
  }
  const batch = createBatchPipeline({ store, gateway: g })
  batch.importCompanies({ rows: Array.from({ length: count }, (_, i) => row(i)) })
  const w = createWorkbench({ store, batch, autoRun, schedule })
  const make = (type = 'generate', domains = store.companyList().map((c) => c.domain)) =>
    w.createJob({ type, domains }).job
  const drain = async (id) => {
    for (let i = 0; i < 1000; i++) {
      const job = w.jobs().jobs.find((j) => j.id === id)
      if (job.status !== 'running') break
      await w.step(id)
    }
  }
  return { store, batch, w, calls, make, drain }
}

describe('real customer workbench', () => {
  it('uses one company record for list, detail, source, CRM and metadata; detects conflicting edits', () => {
    const { w, store } = setup()
    const r = w.updateCompany('c0.example', {
      expectedRevision: 0,
      note: 'Follow up next week',
      nextFollowAt: '2026-12-20',
      companyName: 'Acme Real',
    })
    expect(r.ok).toBe(true)
    expect(w.companies().companies[0]).toMatchObject({
      companyName: 'Acme Real',
      note: 'Follow up next week',
      nextFollowAt: '2026-12-20',
      crmRevision: 1,
    })
    expect(w.company('c0.example').company.sourceUrl).toBe('https://c0.example/about')
    expect(w.updateCompany('c0.example', { expectedRevision: 0, note: 'stale' }).ok).toBe(false)
    expect(store.companyGet('c0.example').note).toBe('Follow up next week')
  })
  it('does not accept unknown fields or bogus contact upgrades and validates dates', () => {
    const { w, store } = setup()
    expect(w.updateCompany('c0.example', { expectedRevision: 0, nextFollowAt: '2026-02-30' }).ok).toBe(false)
    expect(w.updateCompany('c0.example', { expectedRevision: 0, contactEmail: 'bad' }).ok).toBe(false)
    expect(
      w.updateCompany('c0.example', { expectedRevision: 0, contactEmail: 'manual@c0.example', contactGrade: 'A' }).ok,
    ).toBe(true)
    expect(store.companyGet('c0.example')).toMatchObject({ contactGrade: 'C', contactEmail: 'manual@c0.example' })
  })
  it('supports all 30 selected companies rather than repeatedly processing only the first 20', async () => {
    const { w, store, calls, make, drain } = setup({ count: 30 })
    const job = make()
    w.control(job.id, 'resume')
    await drain(job.id)
    expect(calls).toHaveLength(30)
    expect(new Set(calls.map((c) => c.companyId)).size).toBe(30)
    expect(w.jobs().jobs[0]).toMatchObject({ status: 'completed', summary: { succeeded: 30, pending: 0 } })
    expect(w.drafts().drafts).toHaveLength(30)
    expect(w.company('c29.example').company.drafts).toHaveLength(1)
    expect(store.companyGet('c29.example').latestDraftId).toBeTruthy()
  })
  it('advances the compatible legacy batch after failed or successful attempts', async () => {
    const { batch, calls } = setup({ count: 21 })
    const first = await batch.generateDrafts({ batchSize: 20 })
    const second = await batch.generateDrafts({ batchSize: 20 })
    expect(first.summary.total).toBe(20)
    expect(second.items.map((i) => i.domain)).toEqual(['c20.example'])
    expect(calls).toHaveLength(21)
  })
  it('only retries failed or degraded items and keeps successful drafts unchanged', async () => {
    let broken = true
    const calls = []
    const gateway = {
      writeEmail: async (input) => {
        calls.push(input.companyId)
        return broken && input.companyId === 'c1.example'
          ? { ok: false, degraded: true, errorCodes: ['E6005'] }
          : { ok: true, subject: 'Fittings supply', body: BODY }
      },
    }
    const { w, make, drain } = setup({ count: 3, gateway })
    const job = make()
    w.control(job.id, 'resume')
    await drain(job.id)
    expect(w.jobs().jobs[0].summary).toMatchObject({ succeeded: 2, degraded: 1 })
    broken = false
    w.control(job.id, 'retry-failed')
    await drain(job.id)
    expect(calls).toEqual(['c0.example', 'c1.example', 'c2.example', 'c1.example'])
    expect(w.drafts().drafts).toHaveLength(3)
    expect(w.jobs().jobs[0].summary.succeeded).toBe(3)
  })
  it('pauses between companies, persists the current result and resumes without replay', async () => {
    const { w, make, calls, drain } = setup({ count: 3 })
    const job = make()
    w.control(job.id, 'resume')
    await w.step(job.id)
    w.control(job.id, 'pause')
    await w.step(job.id)
    expect(calls).toHaveLength(1)
    w.control(job.id, 'resume')
    await drain(job.id)
    expect(calls).toHaveLength(3)
  })
  it('reuses an already saved generation result for the same request reference', async () => {
    const { store, batch, calls } = setup()
    store.companyList = store.workbenchList = () => {
      throw new Error('unexpected full list read')
    }
    const a = await batch.generateDrafts({ domains: ['c0.example'], batchId: 'stable-request' })
    const b = await batch.generateDrafts({ domains: ['c0.example'], batchId: 'stable-request' })
    expect(a.items[0].draftId).toBe(b.items[0].draftId)
    expect(calls).toHaveLength(1)
    expect(store.draftCount('c0.example')).toBe(1)
  })
  it('recovers a saved draft after a crash before the running item was committed without paying twice', async () => {
    const { store, batch, w, make, calls } = setup()
    const job = make()
    w.control(job.id, 'resume')
    const record = store.workbenchGet(`job:${job.id}`)
    record.items[0] = { ...record.items[0], status: 'running', attempts: 1 }
    store.workbenchUpsert(`job:${job.id}`, record)
    await batch.generateDrafts({ domains: ['c0.example'], batchId: `${job.id}:c0.example:a1` })
    const recovered = createWorkbench({ store, batch, autoRun: false })
    expect(recovered.jobs().jobs[0].status).toBe('paused')
    recovered.control(job.id, 'resume')
    await recovered.step(job.id)
    expect(calls).toHaveLength(1)
    expect(recovered.jobs().jobs[0].summary.succeeded).toBe(1)
    expect(recovered.drafts().drafts).toHaveLength(1)
  })
  it('requires current source provenance before exporting a saved draft', async () => {
    const { batch, store, w } = setup()
    await batch.generateDrafts({ domains: ['c0.example'] })
    const draft = w.drafts().drafts[0]
    expect(draft.sourceSnapshot.url).toBe('https://c0.example/about')
    store.companyUpsert('c0.example', { ...store.companyGet('c0.example'), fetchedAt: '2026-12-15' })
    expect(
      w.exportDrafts({ items: [{ id: draft.id, version: 1, confirmed: true }], sender: SENDER, footer: FOOTER }).ok,
    ).toBe(false)
  })
  it('rejects malformed payloads and unknown customer identifiers without writes', () => {
    const { w, store } = setup()
    expect(w.company('__proto__').ok).toBe(false)
    expect(w.createJob(null).ok).toBe(false)
    expect(w.updateCompany('c0.example', null).ok).toBe(false)
    expect(
      w.recordOutcome('c0.example', { eventId: 'bad-event-id', event: '__proto__', note: '', confirmed: true }).ok,
    ).toBe(false)
    expect(store.companyList()).toHaveLength(1)
  })
  it('retains manual notes written while a provider request is in flight', async () => {
    let finish
    const gateway = {
      writeEmail: async () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    }
    const { batch, store, w } = setup({ gateway })
    const active = batch.generateDrafts({ domains: ['c0.example'] })
    w.updateCompany('c0.example', { expectedRevision: 0, note: 'edited during generation' })
    finish({ ok: true, subject: 'Fittings supply', body: BODY })
    await active
    expect(store.companyGet('c0.example').note).toBe('edited during generation')
  })
  it('saves draft revisions, prevents stale overwrite and blocks invalid text at export', async () => {
    const { batch, w } = setup()
    await batch.generateDrafts({ domains: ['c0.example'] })
    const draft = w.drafts().drafts[0]
    const saved = w.editDraft(draft.id, { expectedVersion: 1, subject: 'Edited fittings supply', body: BODY })
    expect(saved.draft.version).toBe(2)
    expect(saved.draft.versions).toHaveLength(2)
    const retry = w.editDraft(draft.id, { expectedVersion: 1, subject: 'Edited fittings supply', body: BODY })
    expect(retry.ok).toBe(true)
    expect(retry.draft.version).toBe(2)
    expect(retry.draft.versions).toHaveLength(2)
    expect(w.editDraft(draft.id, { expectedVersion: 1, subject: 'Stale', body: BODY }).ok).toBe(false)
    expect(
      w.exportDrafts({ items: [{ id: draft.id, version: 1, confirmed: true }], sender: SENDER, footer: FOOTER }).ok,
    ).toBe(false)
    const invalid = w.editDraft(draft.id, { expectedVersion: 2, subject: '', body: '' })
    expect(invalid.ok).toBe(true)
    expect(invalid.draft.validationErrors.length).toBeGreaterThan(0)
    expect(
      w.exportDrafts({ items: [{ id: draft.id, version: 3, confirmed: true }], sender: SENDER, footer: FOOTER }).ok,
    ).toBe(false)
  })
  it('exports only canonical saved content and requires confirmation for a C contact', async () => {
    const { batch, store, w } = setup()
    store.companyUpsert('c0.example', { ...store.companyGet('c0.example'), contactGrade: 'C' })
    await batch.generateDrafts({ domains: ['c0.example'] })
    const draft = w.drafts().drafts[0]
    const request = { items: [{ id: draft.id, version: 1, confirmed: false }], sender: SENDER, footer: FOOTER }
    expect(w.exportDrafts(request).ok).toBe(false)
    request.items[0].confirmed = true
    expect(w.exportDrafts(request).ok).toBe(true)
    expect(w.drafts().drafts[0].exports).toHaveLength(1)
    expect(w.metrics()).toMatchObject({ hasOutcomes: false, sent: 0 })
  })
  it('rejects substituted recipients, suppressed customers and prevents export moving sent back to drafted', async () => {
    const { batch, w, store } = setup()
    await batch.generateDrafts({ domains: ['c0.example'] })
    const draft = w.drafts().drafts[0]
    const request = { items: [{ id: draft.id, version: 1, confirmed: true }], sender: SENDER, footer: FOOTER }
    expect(w.recordOutcome('c0.example', { eventId: 'sent-first', event: 'sent', note: '', confirmed: true }).ok).toBe(
      true,
    )
    expect(w.exportDrafts(request).ok).toBe(true)
    expect(store.companyGet('c0.example').status).toBe('sent')
    w.updateCompany('c0.example', {
      expectedRevision: store.companyGet('c0.example').crmRevision,
      contactEmail: 'new@c0.example',
    })
    expect(w.exportDrafts(request).ok).toBe(false)
    expect(
      w.recordOutcome('c0.example', {
        eventId: 'stop-final',
        event: 'unsubscribed',
        note: 'requested opt out',
        confirmed: true,
      }).ok,
    ).toBe(true)
    expect(w.exportDrafts(request).ok).toBe(false)
    expect(w.createJob({ type: 'generate', domains: ['c0.example'] }).ok).toBe(false)
    expect(
      w.updateCompany('c0.example', {
        expectedRevision: store.companyGet('c0.example').crmRevision,
        nextFollowAt: '2027-01-01',
      }).ok,
    ).toBe(false)
  })
  it('records results idempotently, requires manual sales-stage confirmation and updates real metrics', () => {
    const { w } = setup()
    const apply = (event, id = event, confirmed = true) =>
      w.recordOutcome('c0.example', { eventId: `event-${id}`, event, note: 'real user outcome', confirmed })
    expect(apply('won').ok).toBe(false)
    expect(apply('sent').ok).toBe(true)
    expect(apply('sent').duplicate).toBe(true)
    expect(apply('replied').ok).toBe(true)
    expect(apply('interested', 'interested', false).ok).toBe(false)
    expect(apply('interested').ok).toBe(true)
    expect(apply('quoted').ok).toBe(true)
    expect(apply('won').ok).toBe(true)
    expect(w.metrics()).toMatchObject({ sent: 1, replied: 1, interested: 1, won: 1, hasOutcomes: true })
    expect(w.company('c0.example').company.statusLog.filter((l) => l.to === 'sent')).toHaveLength(1)
  })
  it('keeps bounced mailboxes blocked and only reopens a customer after a different mailbox is confirmed', () => {
    const { w, store } = setup()
    const record = (event, eventId) =>
      w.recordOutcome('c0.example', { event, eventId, confirmed: true, note: 'human confirmed' })
    expect(record('sent', 'bounce-sent').ok).toBe(true)
    expect(record('bounced', 'bounce-mail').ok).toBe(true)
    const rec = store.companyGet('c0.example')
    expect(rec.contactGrade).toBe('D')
    expect(record('new', 'bounce-reopen-1').ok).toBe(false)
    expect(
      w.updateCompany(rec.domain, { expectedRevision: rec.crmRevision, contactEmail: 'alternative@c0.example' }).ok,
    ).toBe(true)
    expect(record('new', 'bounce-reopen-2').ok).toBe(true)
    const current = store.companyGet(rec.domain)
    expect(
      w.updateCompany(rec.domain, { expectedRevision: current.crmRevision, contactEmail: 'buyer@c0.example' }).ok,
    ).toBe(false)
    expect(record('unsubscribed', 'bounce-stop').ok).toBe(true)
    expect(record('new', 'bounce-reopen-3').ok).toBe(false)
  })
  it('respects D contact blocking before paying for generation', async () => {
    const { batch, store, calls } = setup()
    store.companyUpsert('c0.example', { ...store.companyGet('c0.example'), contactGrade: 'D' })
    expect((await batch.generateDrafts({ domains: ['c0.example'] })).items[0].bucket).toBe('failed')
    expect(calls).toHaveLength(0)
  })
  for (const mode of ['json', ...(sqliteAvailable ? ['sqlite'] : [])]) {
    it(`restores ${mode} drafts, notes, versions and a paused batch after reopening storage`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'leadpilot-workbench-'))
      try {
        const dbPath = join(dir, 'state.db')
        const store = createStore({ mode, dbPath })
        const { w, make } = setup({ store, count: 2 })
        const job = make()
        w.control(job.id, 'resume')
        await w.step(job.id)
        w.updateCompany('c0.example', { expectedRevision: 0, note: 'Persistent real note', nextFollowAt: '2027-01-01' })
        w.close()
        store.close()
        const reopened = createStore({ mode, dbPath })
        const second = setup({ store: reopened, count: 0 })
        expect(second.w.company('c0.example').company).toMatchObject({
          note: 'Persistent real note',
          nextFollowAt: '2027-01-01',
        })
        expect(second.w.drafts().drafts).toHaveLength(1)
        expect(second.w.jobs().jobs[0]).toMatchObject({ status: 'paused', summary: { succeeded: 1, pending: 1 } })
        second.w.control(job.id, 'resume')
        await second.drain(job.id)
        expect(second.calls).toHaveLength(1)
        expect(second.w.drafts().drafts).toHaveLength(2)
        second.w.close()
        reopened.close()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  }
})

describe('partial-data customer evidence', () => {
  it('keeps missing dimensions unknown and never invents a purchase probability or contact verification', () => {
    const score = customerEvidence({
      domain: 'unknown.example',
      missingSource: true,
      contactGrade: 'A',
      contactEmail: 'a@unknown.example',
    })
    expect(score.coveredDimensions).toBe(0)
    expect(score.composite).toBeNull()
    expect(score.dimensions.every((d) => d.score === null)).toBe(true)
  })
  it('links every scored inference to a verbatim quote in the current source and rejects fake model evidence', () => {
    const rec = {
      ...row(0),
      sourceUrl: row(0).source_url,
      rawText: row(0).raw_text,
      fetchedAt: row(0).fetched_at,
      productHint: 'hydraulic fittings',
      judgement: {
        size_estimate: {
          tier: 'XL',
          evidence: [{ quote: 'We have 2000 employees', sourceUrl: row(0).source_url, fetchedAt: '2026-12-14' }],
        },
      },
    }
    const score = customerEvidence(rec)
    const match = score.dimensions.find((d) => d.key === 'match')
    expect(match.score).toBe(100)
    expect(score.dimensions.find((d) => d.key === 'size').score).not.toBe(80)
    for (const d of score.dimensions) for (const evidence of d.evidence) expect(rec.rawText).toContain(evidence.quote)
    expect(score.dimensions.find((d) => d.key === 'propensity').score).toBeNull()
  })
  it('distinguishes known zero keyword matches from missing source data', () => {
    const score = customerEvidence({
      domain: 'x.example',
      sourceUrl: 'https://x.example',
      fetchedAt: '2026-12-14',
      rawText: 'We sell garden tools.',
      productHint: 'hydraulic fittings',
    })
    expect(score.dimensions.find((d) => d.key === 'match').score).toBe(0)
    expect(score.composite).toBeNull()
  })
})

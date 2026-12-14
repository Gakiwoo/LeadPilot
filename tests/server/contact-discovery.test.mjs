import { describe, expect, it } from 'vitest'
import { createFetcher, extractPublicContacts } from '../../server/services/fetch.mjs'
import { createMemoryStore } from '../../server/persistence/store.mjs'
import { createBatchPipeline } from '../../server/services/batch.mjs'

function setup(overrides = {}) {
  const calls = []
  const pages = {
    'https://acme.example/': '<a href="/contact">Contact</a><a href="https://outside.example/contact">Contact</a>',
    'https://acme.example/contact': '<p>sales@acme.example</p><a href="mailto:buyer%40acme.example">Email</a>',
    ...overrides,
  }
  const fetcher = createFetcher({
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    sleep: async () => {},
    fetchImpl: async (url) => {
      calls.push(String(url))
      if (String(url).endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow: /blocked')
      const body = pages[String(url)]
      return body instanceof Response
        ? body
        : new Response(body ?? '', { status: body === undefined ? 404 : 200, headers: { 'content-type': 'text/html' } })
    },
  })
  const store = createMemoryStore()
  const batch = createBatchPipeline({ store, fetcher })
  batch.importCompanies({
    rows: [
      {
        company_name: 'Acme',
        domain: 'acme.example',
        product_hint: 'fittings',
        contact_email: 'existing@acme.example',
        contact_grade: 'B',
      },
    ],
  })
  return { batch, store, calls, fetcher }
}

describe('public website contact discovery', () => {
  it('extracts visible and mailto emails, decodes entities, ignores scripts and attributes', () => {
    const r = extractPublicContacts(
      '<script>bad@acme.example</script><img src="image@2x.png"><p>sales&#64;acme.example</p><a href="mailto:buyer%40acme.example?subject=Hi">Email</a>',
      'https://acme.example/',
    )
    expect(r.emails.map((c) => c.email).sort()).toEqual(['buyer@acme.example', 'sales@acme.example'])
  })
  it('discovers same-site contact pages, saves provenance, preserves imported mailbox until selection', async () => {
    const { batch, store, calls } = setup()
    const r = await batch.discoverContacts({ domain: 'acme.example' })
    expect(r.ok).toBe(true)
    expect(r.candidates).toHaveLength(2)
    expect(calls.some((url) => url.includes('outside.example'))).toBe(false)
    expect(store.companyGet('acme.example').contactEmail).toBe('existing@acme.example')
    expect(r.candidates[0]).toMatchObject({ sourceUrl: 'https://acme.example/contact', verification: 'unverified' })
    expect(
      batch.selectDiscoveredContact({ domain: 'acme.example', email: 'fake@acme.example', confirmed: true }).ok,
    ).toBe(false)
    expect(batch.selectDiscoveredContact({ domain: 'acme.example', email: r.candidates[0].email }).ok).toBe(false)
    expect(
      batch.selectDiscoveredContact({ domain: 'acme.example', email: r.candidates[0].email, confirmed: true }).ok,
    ).toBe(true)
    expect(store.companyGet('acme.example')).toMatchObject({ contactGrade: 'C', contactEmail: r.candidates[0].email })
    expect(store.companyGet('acme.example').rawText).toBeTruthy()
  })
  it('obeys robots and rejects cross-site redirects before fetching target', async () => {
    const { batch, calls } = setup({
      'https://acme.example/': '<a href="/blocked">Contact</a><a href="/redirect">Contact</a>',
      'https://acme.example/redirect': new Response('', {
        status: 302,
        headers: { location: 'https://outside.example/contact' },
      }),
    })
    const r = await batch.discoverContacts({ domain: 'acme.example' })
    expect(r.pages.filter((p) => !p.ok)).toHaveLength(2)
    expect(calls).not.toContain('https://acme.example/blocked')
    expect(calls.some((u) => u.includes('outside.example'))).toBe(false)
  })
  it('limits traversal to three pages and keeps unknown companies out', async () => {
    const { batch, calls } = setup({
      'https://acme.example/': Array.from({ length: 20 }, (_, i) => `<a href="/contact/${i}">Contact</a>`).join(''),
    })
    expect((await batch.discoverContacts({ domain: 'unknown.example' })).ok).toBe(false)
    expect((await batch.discoverContacts({ domain: 'acme.example' })).pages).toHaveLength(3)
    expect(calls.filter((u) => !u.endsWith('/robots.txt'))).toHaveLength(3)
  })
  it('does not leak public contacts into ordinary source fetch responses', async () => {
    const { fetcher } = setup()
    const r = await fetcher.fetchMany(['https://acme.example/contact'])
    expect(r.fetched[0].publicContacts).toBeUndefined()
    expect(r.fetched[0].text).not.toContain('sales@acme.example')
  })
  it('binds export grade and recipient to the stored contact', () => {
    const { batch, store } = setup()
    const rec = store.companyGet('acme.example')
    store.companyUpsert(rec.domain, { ...rec, contactGrade: 'D' })
    const body =
      'We noticed your company distributes industrial fittings across Benelux. We manufacture hydraulic hose fittings and can share our current catalogue and lead times. Would a short specification sheet be useful for your team this quarter?'
    const sender = {
      name: 'Kou',
      email: 'kou@example.com',
      company: 'LeadPilot',
      postalAddress: 'Shenzhen, China',
      unsubscribe: 'Reply unsubscribe to opt out',
    }
    const item = {
      domain: rec.domain,
      to: rec.contactEmail,
      grade: 'A',
      draftSource: 'provider',
      subject: 'Hydraulic fittings supply',
      body,
      sender,
      footer: [sender.name, sender.company, sender.postalAddress, sender.unsubscribe].join(' | '),
    }
    expect(batch.exportDrafts({ items: [item] }).ok).toBe(false)
    store.companyUpsert(rec.domain, { ...rec, contactGrade: 'C' })
    expect(batch.exportDrafts({ items: [item] }).ok).toBe(false)
    expect(batch.exportDrafts({ items: [{ ...item, confirmed: true, to: 'stranger@other.example' }] }).ok).toBe(false)
    expect(batch.exportDrafts({ items: [{ ...item, confirmed: true }] }).ok).toBe(true)
  })
  it('uses an explicitly selected contact in the generation pipeline', async () => {
    const { batch, store } = setup()
    const r = await batch.discoverContacts({ domain: 'acme.example' })
    batch.selectDiscoveredContact({ domain: 'acme.example', email: r.candidates[0].email, confirmed: true })
    const gateway = { writeEmail: async () => ({ ok: true, subject: 'Fittings', body: 'A provider draft' }) }
    const connected = createBatchPipeline({ store, gateway })
    const generated = await connected.generateDrafts({ domains: ['acme.example'] })
    expect(generated.items[0]).toMatchObject({ to: r.candidates[0].email, grade: 'C', bucket: 'succeeded' })
  })
})

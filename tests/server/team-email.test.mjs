import { describe, expect, it } from 'vitest'
import { createEmailVerifier } from '../../server/services/email-verifier.mjs'
import { createTeam } from '../../server/http/team.mjs'
import { createSecurity } from '../../server/http/security.mjs'
import { createMemoryStore } from '../../server/persistence/store.mjs'
import { createBatchPipeline } from '../../server/services/batch.mjs'
import { createWorkbench } from '../../server/services/workbench.mjs'
const error = (code) => Object.assign(new Error(code), { code })
const resolver = (extra) => ({
  resolveMx: async () => [{ exchange: 'mx.example.com', priority: 10 }],
  resolve4: async () => [],
  resolve6: async () => [],
  cancel() {},
  ...extra,
})
describe('mail domain verification', () => {
  it('does not equate an MX record with mailbox deliverability', async () => {
    const v = createEmailVerifier({ resolverFactory: () => resolver() })
    expect(await v.verify('buyer@company.com')).toMatchObject({
      status: 'mx_found',
      deliverable: null,
      smtpVerified: false,
    })
    expect((await v.verify('bad')).status).toBe('invalid')
  })
  it('distinguishes Null MX, absent domain, implicit route and transient failure', async () => {
    for (const [override, status] of [
      [{ resolveMx: async () => [{ exchange: '.', priority: 0 }] }, 'invalid'],
      [
        {
          resolveMx: async () => {
            throw error('ENOTFOUND')
          },
        },
        'invalid',
      ],
      [
        {
          resolveMx: async () => {
            throw error('ETIMEOUT')
          },
        },
        'unknown',
      ],
      [{ resolveMx: async () => [], resolve4: async () => ['93.184.216.34'] }, 'implicit_mx'],
      [{ resolveMx: async () => [], resolve4: async () => ['127.0.0.1'] }, 'invalid'],
    ])
      expect(
        (await createEmailVerifier({ resolverFactory: () => resolver(override) }).verify('buyer@company.com')).status,
      ).toBe(status)
  })
  it('preserves the contact grade on unknown, lowers invalid emails and refuses stale results', async () => {
    const store = createMemoryStore()
    const batch = createBatchPipeline({ store })
    batch.importCompanies({
      rows: [{ company_name: 'Co', domain: 'co.example', contact_email: 'a@co.example', contact_grade: 'B' }],
    })
    let status = 'unknown'
    const w = createWorkbench({ store, batch, emailVerifier: { verify: async (email) => ({ email, status }) } })
    await w.verifyEmail('co.example')
    expect(store.companyGet('co.example').contactGrade).toBe('B')
    status = 'invalid'
    await w.verifyEmail('co.example')
    expect(store.companyGet('co.example').contactGrade).toBe('D')
  })
})
describe('persisted mailbox safeguards and assignment', () => {
  function setup(verifier) {
    const store = createMemoryStore()
    const batch = createBatchPipeline({ store })
    batch.importCompanies({
      rows: [{ company_name: 'Co', domain: 'co.example', contact_email: 'a@co.example', contact_grade: 'B' }],
    })
    return { store, batch, w: createWorkbench({ store, batch, emailVerifier: verifier }) }
  }
  it('blocks a known-invalid mailbox after switching away and rejects stale verification results', async () => {
    let release
    const { store, batch, w } = setup({ verify: async (email) => ({ email, status: 'invalid' }) })
    await w.verifyEmail('co.example')
    let rec = store.companyGet('co.example')
    expect(w.updateCompany(rec.domain, { expectedRevision: rec.crmRevision, contactEmail: 'b@co.example' }).ok).toBe(
      true,
    )
    rec = store.companyGet('co.example')
    expect(w.updateCompany(rec.domain, { expectedRevision: rec.crmRevision, contactEmail: 'a@co.example' }).ok).toBe(
      false,
    )
    store.companyUpsert(rec.domain, { ...rec, discoveredContacts: [{ email: 'a@co.example' }] })
    expect(batch.selectDiscoveredContact({ domain: rec.domain, email: 'a@co.example', confirmed: true }).ok).toBe(false)
    const other = createWorkbench({
      store,
      batch,
      emailVerifier: {
        verify: (email) =>
          new Promise((resolve) => {
            release = () => resolve({ email, status: 'invalid' })
          }),
      },
    })
    const pending = other.verifyEmail(rec.domain)
    w.updateCompany(rec.domain, { expectedRevision: rec.crmRevision, contactEmail: 'c@co.example' })
    release()
    expect((await pending).ok).toBe(false)
    expect(store.companyGet(rec.domain).contactEmail).toBe('c@co.example')
  })
  it('does not let an unknown recheck lift a known invalid result', async () => {
    let status = 'invalid'
    const { w, store } = setup({ verify: async (email) => ({ email, status }) })
    await w.verifyEmail('co.example')
    status = 'unknown'
    await w.verifyEmail('co.example')
    const rec = store.companyGet('co.example')
    expect(w.updateCompany(rec.domain, { expectedRevision: rec.crmRevision, contactEmail: 'b@co.example' }).ok).toBe(
      true,
    )
    expect(
      w.updateCompany(rec.domain, { expectedRevision: rec.crmRevision + 1, contactEmail: 'a@co.example' }).ok,
    ).toBe(false)
  })
  it('enforces self-claim, administrator transfer, membership and revision checks', () => {
    const { w, store } = setup()
    const users = [
      { id: 'a', name: 'Alice', role: 'editor' },
      { id: 'b', name: 'Bob', role: 'editor' },
    ]
    expect(w.assignOwner('co.example', { ownerId: 'a', expectedRevision: 0 }, users[0], users).ok).toBe(true)
    expect(w.assignOwner('co.example', { ownerId: 'b', expectedRevision: 1 }, users[1], users).ok).toBe(false)
    const admin = { id: 'admin', role: 'admin' }
    expect(w.assignOwner('co.example', { ownerId: 'b', expectedRevision: 0 }, admin, users).ok).toBe(false)
    expect(w.assignOwner('co.example', { ownerId: 'missing', expectedRevision: 1 }, admin, users).ok).toBe(false)
    expect(w.assignOwner('co.example', { ownerId: 'b', expectedRevision: 1 }, admin, users).ok).toBe(true)
    expect(store.companyGet('co.example')).toMatchObject({ ownerId: 'b', owner: 'Bob' })
    expect(store.companyGet('co.example').assignmentLog[1].actor).toBe('admin')
    expect(
      w.assignOwner('co.example', { ownerId: '', expectedRevision: 2 }, { id: 'view', role: 'viewer' }, users).ok,
    ).toBe(false)
  })
})
describe('shared team roles', () => {
  const members = [
    { id: 'reader', name: 'Read', role: 'viewer', token: 'reader-test-token-1234567890' },
    { id: 'seller', name: 'Sell', role: 'editor', token: 'seller-test-token-1234567890' },
  ]
  const setup = () =>
    createTeam({
      env: { LEADPILOT_TEAM_MEMBERS: JSON.stringify(members) },
      security: createSecurity({ loopback: true, cors: [] }),
      store: createMemoryStore(),
    })
  it('does not let local-open authentication bypass team membership', () => {
    const team = setup()
    expect(team.identify({ headers: { host: 'localhost' }, socket: { remoteAddress: '127.0.0.1' } })).toBeNull()
    const reader = team.identify({ headers: { authorization: `Bearer ${members[0].token}` } })
    expect(reader.role).toBe('viewer')
    expect(team.allows(reader, 'GET', '/v1/workbench/companies')).toBe(true)
    expect(team.allows(reader, 'POST', '/v1/workbench/drafts/export')).toBe(false)
  })
  it('blocks privileged legacy paths and never exposes member tokens', () => {
    const team = setup()
    const user = team.identify({ headers: { authorization: `Bearer ${members[1].token}` } })
    expect(team.allows(user, 'POST', '/v1/workbench/jobs')).toBe(true)
    expect(team.allows(user, 'POST', '/v1/tasks')).toBe(false)
    expect(team.allows(user, 'GET', '/v1/gateway/diagnostics')).toBe(false)
    expect(JSON.stringify(team.info(user))).not.toContain(members[0].token)
    expect(team.identify({ headers: { authorization: 'Bearer wrong' } })).toBeNull()
  })
  it('rejects duplicate identities and weak credentials instead of silently disabling protection', () => {
    expect(() => createTeam({ env: { LEADPILOT_TEAM_MEMBERS: '[{}]' } })).toThrow()
    expect(() => createTeam({ env: { LEADPILOT_TEAM_MEMBERS: JSON.stringify([members[0], members[0]]) } })).toThrow()
  })
})

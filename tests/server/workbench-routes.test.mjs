import { describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { createApp } from '../../server/app.mjs'
import { createMemoryStore } from '../../server/persistence/store.mjs'

/** Exercise the actual request middleware/router without opening a network socket. */
function request(
  app,
  path,
  { body, authorized = true, token = 'test-only-token', method = body === undefined ? 'GET' : 'POST' } = {},
) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? '' : JSON.stringify(body)
    const req = Readable.from(data ? [Buffer.from(data)] : [])
    Object.assign(req, {
      method,
      url: path,
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        host: '127.0.0.1:5181',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(data),
        ...(authorized ? { authorization: `Bearer ${token}` } : {}),
      },
    })
    const headers = {}
    const res = Object.assign(new EventEmitter(), {
      status: 200,
      setHeader(key, value) {
        headers[key] = value
      },
      writeHead(status, extra = {}) {
        this.status = status
        this.statusCode = status
        Object.assign(headers, extra)
      },
      end(content) {
        try {
          this.emit('finish')
          resolve({ status: this.status, body: JSON.parse(content), headers })
        } catch (e) {
          reject(e)
        }
      },
    })
    app.server.emit('request', req, res)
  })
}

describe('real customer authenticated request flow', () => {
  it('imports a customer, opens the same CRM detail, saves a note, generates a stored draft and records a real send', async () => {
    const store = createMemoryStore()
    const app = createApp({
      store,
      security: { loopback: true, token: 'test-only-token' },
      gateway: {
        writeEmail: async () => ({
          ok: true,
          subject: 'Hydraulic fittings supply',
          body: 'We noticed your company distributes industrial fittings across Benelux. We manufacture hydraulic hose fittings and can share our current catalogue and lead times. Would a short specification sheet be useful for your team this quarter?',
        }),
      },
    })
    try {
      expect((await request(app, '/v1/workbench/companies', { authorized: false })).status).toBe(401)
      const imported = await request(app, '/v1/import/companies', {
        body: {
          rows: [
            {
              company_name: 'Real Co',
              domain: 'real.example',
              source_url: 'https://real.example/about',
              fetched_at: '2026-12-14',
              raw_text: 'We import hydraulic fittings from Asia.',
              product_hint: 'hydraulic fittings',
              contact_email: 'buyer@real.example',
              contact_grade: 'B',
            },
          ],
        },
      })
      expect(imported.status).toBe(200)
      expect((await request(app, '/v1/workbench/companies')).body.companies[0].domain).toBe('real.example')
      const updated = await request(app, '/v1/workbench/companies/real.example', {
        body: { expectedRevision: 0, note: 'Next step: send specification', nextFollowAt: '2027-01-01' },
      })
      expect(updated.body.company.note).toBe('Next step: send specification')
      const created = await request(app, '/v1/workbench/jobs', {
        body: { type: 'generate', domains: ['real.example'] },
      })
      const id = created.body.job.id
      expect((await request(app, `/v1/workbench/jobs/${id}/resume`, { body: {} })).status).toBe(200)
      await app.workbench.step(id)
      const drafts = await request(app, '/v1/workbench/drafts')
      expect(drafts.body.drafts).toHaveLength(1)
      expect(drafts.body.drafts[0].body).toBeUndefined()
      const detail = await request(app, '/v1/workbench/companies/real.example')
      expect(detail.body.company.drafts).toEqual([])
      expect(detail.body.company.draftCount).toBe(1)
      const opened = await request(app, `/v1/workbench/drafts/${drafts.body.drafts[0].id}`)
      expect(opened.body.draft.body).toContain('hydraulic hose fittings')
      const saved = await request(app, `/v1/workbench/drafts/${drafts.body.drafts[0].id}`, {
        body: { expectedVersion: 1, subject: 'Updated fittings supply', body: opened.body.draft.body },
      })
      expect(saved.body.draft.version).toBe(2)
      const result = await request(app, '/v1/workbench/companies/real.example/outcomes', {
        body: { eventId: 'route-real-sent', event: 'sent', confirmed: true, note: 'Sent manually in mail client' },
      })
      expect(result.body.ok).toBe(true)
      expect((await request(app, '/v1/workbench/metrics')).body.sent).toBe(1)
      expect((await request(app, '/v1/workbench/companies/real.example')).body.company.status).toBe('sent')
    } finally {
      app.workbench.close()
      app.discovery.close()
      app.orchestrator.dispose()
      store.close()
    }
  })
  it('enforces viewer/editor permissions in the actual request middleware', async () => {
    const members = [
      { id: 'view', name: 'Viewer', role: 'viewer', token: 'viewer-route-test-1234567890' },
      { id: 'edit', name: 'Editor', role: 'editor', token: 'editor-route-test-1234567890' },
    ]
    const store = createMemoryStore()
    const app = createApp({
      store,
      security: { loopback: true, token: 'test-only-token' },
      teamEnv: { LEADPILOT_TEAM_MEMBERS: JSON.stringify(members) },
    })
    try {
      app.batch.importCompanies({ rows: [{ company_name: 'Shared', domain: 'shared.example' }] })
      expect((await request(app, '/v1/team', { token: members[0].token })).body.user.role).toBe('viewer')
      expect(
        (
          await request(app, '/v1/workbench/companies/shared.example', {
            token: members[0].token,
            body: { expectedRevision: 0, note: 'forbidden' },
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await request(app, '/v1/workbench/companies/shared.example', {
            token: members[1].token,
            body: { expectedRevision: 0, note: 'editor note' },
          })
        ).status,
      ).toBe(200)
      expect((await request(app, '/v1/tasks', { token: members[1].token, body: {} })).status).toBe(403)
      expect(store.auditList().some((e) => e.actor === 'edit' && e.outcome === 'completed' && e.status === 200)).toBe(
        true,
      )
      expect((await request(app, '/v1/team/audit', { token: members[1].token })).status).toBe(403)
      expect((await request(app, '/v1/team/audit')).body.items.length).toBeGreaterThan(0)
    } finally {
      app.workbench.close()
      app.discovery.close()
      app.orchestrator.dispose()
      store.close()
    }
  })
})

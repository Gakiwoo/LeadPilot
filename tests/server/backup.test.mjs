import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createStore } from '../../server/persistence/store.mjs'
import { createBackup, restoreBackup } from '../../server/persistence/backup.mjs'
for (const mode of ['json', 'sqlite'])
  describe(`${mode} backup and migration`, () => {
    it('preserves companies, suppressions, ledger, jobs and audits through a verified restore', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lp-backup-'))
      try {
        const dbPath = join(dir, 'source.db')
        const store = createStore({ mode, dbPath })
        store.companyUpsert('real.example', { domain: 'real.example', note: 'keep' })
        store.suppressionUpsert('real.example', { reason: 'unsubscribed' })
        store.workbenchUpsert('draft:x', { kind: 'draft', body: 'saved draft' })
        store.discoveryUpsert('job:x', { status: 'paused' })
        store.ledgerAccountPut('default', { granted: 100, held: 10, spent: 5, updated_at: 1 })
        store.auditAppend({ actor: 'member' })
        await createBackup({ source: dbPath, destination: join(dir, 'backup'), format: mode })
        store.close()
        const target = join(dir, 'restored.db')
        restoreBackup({ source: join(dir, 'backup'), destination: target })
        const restored = createStore({ mode, dbPath: target })
        expect(restored.companyGet('real.example').note).toBe('keep')
        expect(restored.suppressionGet('real.example').reason).toBe('unsubscribed')
        expect(restored.workbenchGet('draft:x').body).toBe('saved draft')
        expect(restored.discoveryGet('job:x').status).toBe('paused')
        expect(restored.ledgerAccount('default').held).toBe(10)
        expect(restored.auditList()[0].actor).toBe('member')
        restored.close()
        expect(() => restoreBackup({ source: join(dir, 'backup'), destination: target })).toThrow()
        writeFileSync(join(dir, 'backup', mode === 'sqlite' ? 'snapshot.db' : 'snapshot.json'), 'corrupted')
        expect(() => restoreBackup({ source: join(dir, 'backup'), destination: join(dir, 'bad.db') })).toThrow(/摘要/)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })
it('upgrades legacy JSON additively and never overwrites corrupt or future-version data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lp-migrate-'))
  const path = join(dir, 'old.json')
  try {
    writeFileSync(
      path,
      JSON.stringify({
        companies: { 'old.example': { domain: 'old.example' } },
        tasks: {},
        suppressions: { 'old.example': { reason: 'unsubscribed' } },
      }),
    )
    const store = createStore({ mode: 'json', dbPath: path })
    expect(store.companyGet('old.example').domain).toBe('old.example')
    store.close()
    expect(JSON.parse(readFileSync(path, 'utf8')).schemaVersion).toBe(1)
    for (const contents of ['{bad', JSON.stringify({ schemaVersion: 99 }), JSON.stringify({ companies: [] })]) {
      writeFileSync(path, contents)
      expect(() => createStore({ mode: 'json', dbPath: path })).toThrow()
      expect(readFileSync(path, 'utf8')).toBe(contents)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

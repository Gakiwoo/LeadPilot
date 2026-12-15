import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createStore } from '../../server/persistence/store.mjs'

const draft = (i) => ({
  kind: 'draft',
  id: String(i).padStart(3, '0'),
  domain: i % 2 ? 'one.example' : 'two.example',
  to: 'sales@example.com',
  subject: 'ÜBER 50%_off',
  body: 'private',
  version: 1,
  updatedAt: '2026-12-15',
})

it.each(['memory', 'json', 'sqlite'])('%s pages tied timestamps and searches literal Unicode text', (mode) => {
  const dir = mkdtempSync(join(tmpdir(), 'draft-page-'))
  const store = createStore({ mode, dbPath: join(dir, 'store') })
  try {
    expect(store.mode).toBe(mode)
    const ref = 'req:b.example:email'
    store.workbenchUpsert('job:retry', { kind: 'job', generationRef: ref })
    expect(store.draftByGenerationRef(ref)).toBeNull()
    store.workbenchUpsert('draft:065', { ...draft(65), domain: 'extra.example', generationRef: ref })
    const recovered = store.draftByGenerationRef(ref)
    expect(recovered.body).toBe('private')
    recovered.subject = 'edited outside store'
    expect(store.draftByGenerationRef(ref).subject).toBe(draft(65).subject)
    for (let i = 0; i < 63; i++) store.workbenchUpsert('draft:' + draft(i).id, draft(i))
    store.workbenchUpsert('job:1', { kind: 'job', domain: 'one.example' })
    const args = { domain: 'one.example', query: 'über 50%_', page: 2 }
    const result = store.draftPage(args)
    expect(result.total).toBe(31)
    expect(result.drafts.map((row) => row.id)).toEqual(['011', '009', '007', '005', '003', '001'])
    expect(result.drafts[0]).not.toHaveProperty('body')
    store.workbenchUpsert('draft:001', { ...draft(1), domain: 'two.example', subject: 'changed' })
    expect(store.draftCount(args.domain)).toBe(30)
    expect(store.draftPage({ ...args, page: 3 })).toMatchObject({ total: 30, drafts: [] })
    expect(store.draftPage({ query: '%NO_MATCH_' }).total).toBe(0)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('indexes drafts already present in a version 1 SQLite database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-drafts-'))
  const dbPath = join(dir, 'old.db')
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const old = new DatabaseSync(dbPath)
    old.exec(
      'CREATE TABLE workbench(id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL); PRAGMA user_version=1',
    )
    old.prepare('INSERT INTO workbench VALUES(?,?,?)').run('draft:007', JSON.stringify(draft(7)), 1)
    old.close()
    const store = createStore({ mode: 'sqlite', dbPath })
    try {
      expect(store.draftPage({ query: 'über' }).drafts[0].id).toBe('007')
      expect(store.workbenchGet('draft:007')).toEqual(draft(7))
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

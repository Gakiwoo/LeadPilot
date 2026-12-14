import { describe, expect, it } from 'vitest'
import { createDraftSync, type DraftText, type SyncReply } from '../../src/domain/draft-sync'
const base = { subject: 'Original', body: 'Original body', version: 1 }
describe('serialized background draft synchronization', () => {
  it('serializes edits made during a save and advances the expected version', async () => {
    let finish!: (reply: SyncReply) => void
    const sent: DraftText[] = []
    const sync = createDraftSync(base, (payload) => {
      sent.push(payload)
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    sync.edit('A', 'Body A')
    const pending = sync.flush()
    sync.edit('B', 'Body B')
    await sync.flush()
    expect(sent).toHaveLength(1)
    finish({ ok: true, draft: { ...sent[0]!, version: 2 } })
    await pending
    expect(sync.snapshot()).toMatchObject({ subject: 'B', body: 'Body B', version: 2, status: 'dirty' })
    const second = sync.flush()
    expect(sent[1]).toMatchObject({ subject: 'B', version: 2 })
    finish({ ok: true, draft: { ...sent[1]!, version: 3 } })
    await second
    expect(sync.snapshot()).toMatchObject({ version: 3, status: 'saved' })
  })
  it('retains unsaved text on error and accepts explicit retry without automatic loops', async () => {
    let calls = 0
    const sync = createDraftSync(base, async (value) =>
      ++calls === 1 ? { ok: false, reason: 'offline' } : { ok: true, draft: { ...value, version: 2 } },
    )
    sync.edit('Edited', 'Keep text')
    await sync.flush()
    expect(sync.snapshot()).toMatchObject({ status: 'error', body: 'Keep text' })
    sync.edit('Edited again', 'Keep text again')
    expect(sync.snapshot().status).toBe('error')
    await sync.flush()
    expect(sync.snapshot()).toMatchObject({ status: 'saved', body: 'Keep text again' })
  })
  it('stops on version conflict, keeps local text and only discards it on an explicit reset', async () => {
    let calls = 0
    const sync = createDraftSync(base, async () => {
      calls++
      return { ok: false, code: 'DRAFT_CONFLICT' }
    })
    sync.edit('Mine', 'My body')
    await sync.flush()
    sync.receive({ subject: 'Other', body: 'Other body', version: 2 })
    await sync.flush()
    expect(calls).toBe(1)
    expect(sync.snapshot()).toMatchObject({ status: 'conflict', body: 'My body' })
    sync.reset({ subject: 'Other', body: 'Other body', version: 2 })
    expect(sync.snapshot()).toMatchObject({ status: 'saved', version: 2 })
  })
  it('adopts remote updates only when clean and restores stale local edits without overwriting', () => {
    const sync = createDraftSync(base, async () => ({ ok: false }))
    sync.receive({ ...base, version: 2 })
    expect(sync.snapshot().version).toBe(2)
    const recovered = createDraftSync({ ...base, version: 2 }, async () => ({ ok: false }), {
      subject: 'Recovered',
      body: 'Keep me',
      version: 1,
    })
    expect(recovered.snapshot()).toMatchObject({ status: 'conflict', body: 'Keep me', version: 1 })
  })
})

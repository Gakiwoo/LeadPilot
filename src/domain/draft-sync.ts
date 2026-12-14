export interface DraftText {
  subject: string
  body: string
  version: number
}
export interface SyncSnapshot extends DraftText {
  status: 'saved' | 'dirty' | 'saving' | 'error' | 'conflict'
  message: string
}
export interface SyncReply {
  ok: boolean
  code?: string
  reason?: string
  draft?: DraftText & { validationErrors?: string[] }
}
export function createDraftSync(
  server: DraftText,
  send: (draft: DraftText) => Promise<SyncReply>,
  recovered?: DraftText | null,
) {
  let saved = { ...server }
  const differs = (a: DraftText, b: DraftText) => a.subject !== b.subject || a.body !== b.body
  let state: SyncSnapshot = {
    ...(recovered ?? server),
    status:
      recovered && differs(recovered, server) ? (recovered.version !== server.version ? 'conflict' : 'dirty') : 'saved',
    message: '',
  }
  if (state.status === 'saved') state.version = server.version
  let active = false
  let disposed = false
  const listeners = new Set<(s: SyncSnapshot) => void>()
  const emit = () => {
    if (!disposed) for (const fn of listeners) fn({ ...state })
  }
  return {
    snapshot: () => ({ ...state }),
    subscribe(fn: (s: SyncSnapshot) => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    edit(subject: string, body: string) {
      state = {
        ...state,
        subject,
        body,
        status: active
          ? 'saving'
          : ['error', 'conflict'].includes(state.status)
            ? state.status
            : differs({ ...state, subject, body }, saved)
              ? 'dirty'
              : 'saved',
      }
      emit()
    },
    receive(next: DraftText) {
      if (!active && state.status === 'saved' && next.version >= state.version) {
        saved = { ...next }
        state = { ...next, status: 'saved', message: '' }
        emit()
      }
    },
    reset(next: DraftText) {
      if (active) return
      saved = { ...next }
      state = { ...next, status: 'saved', message: '已载入服务端版本' }
      emit()
    },
    async flush() {
      if (disposed || active || state.status === 'conflict') return
      if (!differs(state, saved)) {
        state = { ...state, status: 'saved' }
        emit()
        return
      }
      active = true
      const payload: DraftText = { subject: state.subject, body: state.body, version: state.version }
      state = { ...state, status: 'saving', message: '正在保存…' }
      emit()
      let result: SyncReply
      try {
        result = await send(payload)
      } catch {
        result = { ok: false, reason: '连接失败，文字已保留，可手动重试' }
      }
      active = false
      if (result.ok && result.draft) {
        saved = { ...result.draft }
        state = {
          ...state,
          version: saved.version,
          status: differs(state, saved) ? 'dirty' : 'saved',
          message: result.draft.validationErrors?.length ? '已保存；存在导出校验问题' : '已保存到服务端',
        }
      } else
        state = {
          ...state,
          status: result.code === 'DRAFT_CONFLICT' ? 'conflict' : 'error',
          message: result.reason ?? '保存失败，文字已保留，可手动重试',
        }
      emit()
    },
    dispose() {
      disposed = true
      listeners.clear()
    },
  }
}

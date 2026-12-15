import { useEffect, useState } from 'react'
import { Button } from '@/components/ui'
import {
  getSavedDraft,
  listSavedDrafts,
  type SavedDraft,
  type SavedDraftSummary,
  type RealCustomerDetail,
} from '@/services/adapters'
import DraftEditor from './DraftEditor'
export default function CustomerDrafts({
  company,
  revision,
  readOnly,
  onChange,
  focusedDraft = '',
}: {
  company: RealCustomerDetail
  revision: number
  readOnly: boolean
  focusedDraft?: string
  onChange: () => void
}) {
  const [page, setPage] = useState(1)
  const [query, setQuery] = useState('')
  const [total, setTotal] = useState(0)
  const [rows, setRows] = useState<SavedDraftSummary[]>([])
  const [selected, setSelected] = useState(focusedDraft)
  useEffect(() => {
    if (focusedDraft) setSelected(focusedDraft)
  }, [focusedDraft])
  const [draft, setDraft] = useState<SavedDraft | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void listSavedDrafts(page, company.domain, query).then((r) => {
      if (!live) return
      if (!r.ok) {
        setError(r.reason ?? '读取草稿失败')
        return
      }
      setRows(r.drafts ?? [])
      setTotal(r.total ?? 0)
    })
    return () => {
      live = false
    }
  }, [company.domain, page, query, revision])
  useEffect(() => {
    if (!selected) return
    let live = true
    void getSavedDraft(selected).then((r) => {
      if (live) {
        if (r.ok && r.draft) {
          setDraft(r.draft)
          setError('')
        } else setError(r.reason ?? '读取正文失败')
      }
    })
    return () => {
      live = false
    }
  }, [selected, revision])
  return (
    <div className="space-y-2 text-xs">
      <input
        className="lp-input w-full"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value)
          setPage(1)
        }}
        placeholder="搜索主题或收件人；点击草稿加载正文与版本"
        aria-label="搜索客户草稿"
      />
      <div className="flex gap-2">
        <Button size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
          上一页
        </Button>
        <span>
          {page}/{Math.max(1, Math.ceil(total / 25))} · {total} 份
        </span>
        <Button size="sm" disabled={page * 25 >= total} onClick={() => setPage((p) => p + 1)}>
          下一页
        </Button>
      </div>
      {rows.map((r) => (
        <div key={r.id} className="flex flex-wrap items-center gap-2 border-t border-line py-2">
          <span>
            {r.subject} · {r.to} · v{r.version}
          </span>
          <Button size="sm" onClick={() => setSelected(r.id)}>
            打开草稿
          </Button>
        </div>
      ))}
      {!rows.length && <p>暂无匹配草稿；生成成功后将保存在这里。</p>}
      {error && (
        <p role="status" className="text-amber-700">
          {error}
        </p>
      )}
      {draft?.id === selected && (
        <DraftEditor key={draft.id} draft={draft} company={company} readOnly={readOnly} onChange={onChange} />
      )}
    </div>
  )
}

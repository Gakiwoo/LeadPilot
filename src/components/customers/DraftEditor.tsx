import { createDraftSync } from '@/domain/draft-sync'
import { useEffect, useState } from 'react'
import { Badge, Button, Card } from '@/components/ui'
import { useAppStore } from '@/store/useAppStore'
import {
  saveRealDraft,
  exportSavedDrafts,
  buildComplianceFooter,
  downloadMbox,
  type SavedDraft,
  type RealCustomerDetail,
  type DraftSender,
} from '@/services/adapters'
import { dateText, stopped, errorText } from './presentation'

export default function DraftEditor({
  draft,
  company,
  onChange,
  readOnly = false,
}: {
  draft: SavedDraft
  company: RealCustomerDetail
  readOnly?: boolean
  onChange: () => void
}) {
  const settings = useAppStore((s) => s.settings)
  const cacheKey = `leadpilot-draft-edit:${draft.id}`
  const [cached] = useState(() => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(cacheKey) ?? 'null')
      if (
        value &&
        typeof value === 'object' &&
        'subject' in value &&
        'body' in value &&
        'version' in value &&
        typeof value.subject === 'string' &&
        typeof value.body === 'string' &&
        typeof value.version === 'number'
      )
        return { subject: value.subject, body: value.body, version: value.version }
    } catch {
      /* recovery is best effort; server versions remain available */
    }
    return null
  })
  const [sync] = useState(() =>
    createDraftSync(
      draft,
      (value) => saveRealDraft(draft.id, { subject: value.subject, body: value.body, expectedVersion: value.version }),
      cached,
    ),
  )
  const [snapshot, setSnapshot] = useState(sync.snapshot)
  const { subject, body, version: baseVersion } = snapshot
  useEffect(() => sync.subscribe(setSnapshot), [sync])
  useEffect(() => {
    sync.receive(draft)
  }, [sync, draft])
  useEffect(() => {
    if (readOnly || snapshot.status !== 'dirty') return
    const timer = setTimeout(() => void sync.flush(), 1200)
    return () => clearTimeout(timer)
  }, [sync, readOnly, snapshot])
  useEffect(() => {
    setConfirmed(false)
    if (snapshot.status === 'saved') onChange()
  }, [snapshot.version]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (snapshot.status === 'conflict') onChange()
  }, [snapshot.status]) // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [sender, setSender] = useState<DraftSender>({
    name: settings.profile.senderName ?? '',
    company: settings.profile.companyNameEn ?? '',
    email: '',
    postalAddress: settings.profile.address ?? '',
    unsubscribe: 'Reply unsubscribe to opt out / 回复退订',
  })
  const dirty = snapshot.status !== 'saved'
  const saving = snapshot.status === 'saving'
  useEffect(() => {
    try {
      if (dirty) localStorage.setItem(cacheKey, JSON.stringify({ subject, body, version: baseVersion }))
      else localStorage.removeItem(cacheKey)
    } catch {
      if (dirty) setMessage('本机临时保存不可用，请及时保存到服务端')
    }
  }, [cacheKey, dirty, subject, body, baseVersion])
  async function save() {
    await sync.flush()
  }
  async function exportDraft() {
    setBusy(true)
    const r = await exportSavedDrafts({
      items: [{ id: draft.id, version: baseVersion, confirmed }],
      sender,
      footer: buildComplianceFooter(sender),
    })
    setBusy(false)
    if (r.ok && r.content && r.filename) {
      downloadMbox(r.filename, r.content)
      setMessage('已导出草稿，请在邮箱客户端人工发送；尚未记录为已发送')
      onChange()
    } else setMessage(r.blocked?.flatMap((b) => b.reasons).join('；') || errorText(r))
  }
  return (
    <Card className="space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <strong>{draft.to}</strong>
        <Badge>第 {baseVersion} 版</Badge>
        <span>
          {dateText(draft.updatedAt)} · 导出 {draft.exports.length} 次
        </span>
      </div>
      {draft.sourceSnapshot && (
        <p className="text-xs text-muted">
          生成依据：
          <a className="text-brand-700 underline" href={draft.sourceSnapshot.url} target="_blank" rel="noreferrer">
            官网原文
          </a>{' '}
          · {dateText(draft.sourceSnapshot.fetchedAt)}
        </p>
      )}
      {draft.to !== company.contactEmail && (
        <p className="text-xs text-amber-700">联系人已变化，此草稿不能导出；请针对当前联系人重新生成。</p>
      )}
      <label className="block text-xs">
        主题
        <input
          className="lp-input mt-1 w-full"
          value={subject}
          disabled={readOnly}
          maxLength={500}
          onChange={(e) => {
            sync.edit(e.target.value, body)
            setConfirmed(false)
          }}
        />
      </label>
      <label className="block text-xs">
        正文
        <textarea
          className="lp-input mt-1 min-h-48 w-full"
          value={body}
          disabled={readOnly}
          maxLength={30000}
          onChange={(e) => {
            sync.edit(subject, e.target.value)
            setConfirmed(false)
          }}
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={readOnly || busy || saving || !dirty} onClick={() => void save()}>
          保存 / 重试
        </Button>
        <Button
          size="sm"
          disabled={readOnly || busy || saving}
          onClick={() => {
            sync.reset(draft)
            setConfirmed(false)
            setMessage('已载入服务端版本')
          }}
        >
          放弃修改并载入服务端版本
        </Button>
        <span className="text-xs text-muted">
          {snapshot.status === 'dirty'
            ? '等待自动保存…'
            : snapshot.message || (dirty ? '修改尚未同步；本机文字保留' : '已保存到服务端')}
        </span>
      </div>
      {draft.validationErrors.length > 0 && (
        <p className="text-xs text-amber-700">导出校验：{draft.validationErrors.join('；')}</p>
      )}
      <details className="text-xs">
        <summary className="cursor-pointer">版本历史与导出记录</summary>
        {draft.versions
          .slice()
          .reverse()
          .map((v) => (
            <details key={v.version} className="mt-1">
              <summary>
                第 {v.version} 版 · {dateText(v.at)} · {v.reason}
              </summary>
              <p>{v.subject}</p>
              <p className="whitespace-pre-wrap">{v.body}</p>
            </details>
          ))}
        {draft.exports.map((e, i) => (
          <p key={i}>
            第 {e.version} 版于 {dateText(e.at)} 导出
          </p>
        ))}
      </details>
      <details className="space-y-2 text-xs">
        <summary className="cursor-pointer">审核并导出此草稿</summary>
        <p className="mt-2">发件人身份和合规尾巴仅用于本次导出，不在服务端保存。</p>
        <div className="grid gap-2 sm:grid-cols-2">
          {(
            [
              ['name', '发件人姓名'],
              ['email', '发件人邮箱'],
              ['company', '公司名称'],
              ['postalAddress', '邮寄地址'],
              ['unsubscribe', '退订说明'],
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              {label}
              <input
                className="lp-input mt-1 w-full"
                value={sender[key]}
                onChange={(e) => setSender((s) => ({ ...s, [key]: e.target.value }))}
              />
            </label>
          ))}
        </div>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
          已逐条核对收件人和正文，确认此 C 级 / 未验证邮箱可用于本次草稿
        </label>
        <Button
          size="sm"
          disabled={readOnly || busy || saving || dirty || !confirmed || stopped(company.status)}
          onClick={() => void exportDraft()}
        >
          导出 mbox 草稿
        </Button>
      </details>
      {message && (
        <p role="status" className="text-xs text-amber-700">
          {message}
        </p>
      )}
    </Card>
  )
}

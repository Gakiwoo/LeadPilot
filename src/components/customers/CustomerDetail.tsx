import { useEffect, useState } from 'react'
import { Button, Card, SectionTitle } from '@/components/ui'
import {
  getTeamInfo,
  assignCustomerOwner,
  type TeamInfo,
  verifyCustomerEmail,
  getRealCustomer,
  updateRealCustomer,
  recordRealOutcome,
  selectCompanyContact,
  type RealCustomerDetail,
  type RealJobType,
} from '@/services/adapters'
import workflow from '../../../shared/customer-workflow.json'
import protocol from '../../../shared/model-protocol.json'
import DraftEditor from './DraftEditor'
import { LABEL, TYPES, dateText, stopped, errorText } from './presentation'

export default function CustomerDetail({
  domain,
  revision,
  onClose,
  onChange,
  startJob,
}: {
  domain: string
  revision: number
  onClose: () => void
  onChange: () => void
  startJob: (type: RealJobType, domains: string[]) => Promise<void>
}) {
  const [team, setTeam] = useState<TeamInfo | null>(null)
  const [ownerId, setOwnerId] = useState<string | null>(null)
  const readOnly = !team?.ok || team.user?.role === 'viewer'
  useEffect(() => {
    let live = true
    void getTeamInfo().then((t) => {
      if (live) setTeam(t)
    })
    return () => {
      live = false
    }
  }, [])
  const [rec, setRec] = useState<RealCustomerDetail | null>(null)
  const [form, setForm] = useState<Pick<
    RealCustomerDetail,
    'owner' | 'companyName' | 'country' | 'productHint' | 'contactEmail' | 'note' | 'nextFollowAt' | 'crmRevision'
  > | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [event, setEvent] = useState('sent')
  const [eventNote, setEventNote] = useState('')
  const [eventConfirmed, setEventConfirmed] = useState(false)
  const [eventId, setEventId] = useState(() => crypto.randomUUID())
  useEffect(() => {
    let active = true
    void getRealCustomer(domain).then((r) => {
      if (!active) return
      if (!r.ok || !r.company) {
        setError(errorText(r))
        return
      }
      setRec(r.company)
      const c = r.company
      setOwnerId((old) => old ?? c.ownerId ?? '')
      setForm(
        (old) =>
          old ?? {
            owner: c.owner ?? '',
            companyName: c.companyName,
            country: c.country,
            productHint: c.productHint,
            contactEmail: c.contactEmail ?? '',
            note: c.note ?? '',
            nextFollowAt: c.nextFollowAt ?? '',
            crmRevision: c.crmRevision,
          },
      )
    })
    return () => {
      active = false
    }
  }, [domain, revision])
  async function save() {
    if (!form) return
    setBusy(true)
    const r = await updateRealCustomer(domain, { ...form, expectedRevision: form.crmRevision })
    setBusy(false)
    if (r.ok && r.company) {
      setForm({ ...form, crmRevision: r.company.crmRevision })
      setError('已保存')
      onChange()
    } else setError(errorText(r))
  }
  async function choose(email: string) {
    setBusy(true)
    const r = await selectCompanyContact(domain, email)
    setBusy(false)
    if (!r.ok) setError(errorText(r))
    else {
      setForm(null)
      setError('已选用邮箱，按 C 级处理')
      onChange()
    }
  }
  const auto = Object.fromEntries(
    Object.entries(protocol.batchPipeline.outcomes.allowedFrom).filter((entry): entry is [string, string[]] =>
      Array.isArray(entry[1]),
    ),
  )
  const manual = workflow.manualTransitions as Record<string, string[]>
  const events =
    rec && !stopped(rec.status)
      ? [
          ...Object.keys(auto).filter(
            (k) => !k.startsWith('$') && (auto[k]?.includes('*') || auto[k]?.includes(rec.status)),
          ),
          ...Object.keys(manual).filter((k) => manual[k]?.includes(rec.status)),
        ]
      : []
  const chosenEvent = events.includes(event) ? event : (events[0] ?? '')
  const formDirty = Boolean(
    rec &&
    form &&
    (['companyName', 'country', 'productHint', 'contactEmail', 'note', 'nextFollowAt'] as const).some(
      (key) => String(form[key] ?? '') !== String(rec[key] ?? ''),
    ),
  )
  async function record() {
    setBusy(true)
    const r = await recordRealOutcome(domain, {
      eventId,
      event: chosenEvent,
      note: eventNote,
      confirmed: eventConfirmed,
    })
    setBusy(false)
    if (r.ok) {
      setEventId(crypto.randomUUID())
      setEventNote('')
      setEventConfirmed(false)
      setForm(null)
      setError('已记录真实结果')
      onChange()
    } else setError(errorText(r))
  }
  if (!rec || !form)
    return (
      <Card className="p-4">
        <p className="text-xs">{error || '正在读取客户档案…'}</p>
        <Button size="sm" onClick={onClose}>
          关闭
        </Button>
      </Card>
    )
  return (
    <Card className="space-y-4 p-4">
      <div className="flex items-center justify-between">
        <SectionTitle
          title={rec.companyName}
          desc={`${rec.domain} · ${LABEL[rec.status] ?? rec.status} · 下一步：${rec.nextAction}`}
        />
        <Button
          size="sm"
          onClick={() => {
            if (!formDirty || window.confirm('客户资料有未保存修改，确认关闭？')) onClose()
          }}
        >
          关闭详情
        </Button>
      </div>
      {readOnly && (
        <p className="text-xs text-muted">当前为只读身份，可以查看档案；修改、任务与导出需编辑者或管理员权限。</p>
      )}
      <div className="space-y-2 rounded-lg border border-line p-3 text-xs">
        <p>负责人：{rec.owner || '未分配'}。同一团队共享可见；编辑者只能领取未分配客户，转交与释放由管理员执行。</p>
        <select
          aria-label="分配负责人"
          className="lp-input"
          disabled={readOnly}
          value={ownerId ?? ''}
          onChange={(e) => setOwnerId(e.target.value)}
        >
          <option value="">未分配</option>
          {team?.members
            ?.filter((m) => m.role !== 'viewer' && (team.user?.role === 'admin' || m.id === team.user?.id))
            .map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
        </select>
        <Button
          size="sm"
          disabled={readOnly || busy || formDirty || ownerId === null}
          onClick={async () => {
            setBusy(true)
            const r = await assignCustomerOwner(domain, ownerId ?? '', rec.crmRevision)
            setBusy(false)
            setError(r.ok ? '负责人已更新' : errorText(r))
            if (r.ok) {
              setForm(null)
              onChange()
            }
          }}
        >
          确认分配 / 领取
        </Button>
        <details>
          <summary className="cursor-pointer">负责人变更记录</summary>
          {rec.assignmentLog
            ?.slice()
            .reverse()
            .map((l, i) => (
              <p key={i}>
                {dateText(l.at)} · {l.from || '未分配'} → {l.to || '未分配'} · 操作人 {l.actor}
              </p>
            ))}
        </details>
      </div>
      <div className="flex flex-wrap gap-2">
        {Object.entries(TYPES).map(([type, label]) => (
          <Button
            key={type}
            size="sm"
            disabled={readOnly || busy || stopped(rec.status)}
            onClick={() => void startJob(type as RealJobType, [domain])}
          >
            {label}
          </Button>
        ))}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {(
          [
            ['companyName', '公司名称'],
            ['country', '公司所在国家'],
            ['productHint', '目标产品词'],
            ['contactEmail', '选用的联系人邮箱'],
            ['nextFollowAt', '下次跟进日期'],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="text-xs">
            {label}
            <input
              className="lp-input mt-1 w-full"
              type={key === 'nextFollowAt' ? 'date' : 'text'}
              value={form[key] ?? ''}
              onChange={(e) => setForm({ ...form, [key]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <label className="block text-xs">
        客户备注
        <textarea
          className="lp-input mt-1 w-full"
          value={form.note}
          maxLength={5000}
          onChange={(e) => setForm({ ...form, note: e.target.value })}
        />
      </label>
      <div className="flex items-center gap-2">
        <Button size="sm" disabled={readOnly || busy} onClick={() => void save()}>
          保存客户资料
        </Button>
        <Button
          size="sm"
          disabled={readOnly || busy}
          onClick={() => {
            setForm(null)
            onChange()
          }}
        >
          放弃修改并重新载入
        </Button>
        <p className="text-xs text-muted">手动更换邮箱后按未验证 C 级处理。上次联系：{dateText(rec.lastContactAt)}</p>
      </div>
      <details open className="space-y-2">
        <summary className="cursor-pointer text-sm font-semibold">五维资料与原文证据</summary>
        <p className="text-xs">
          {rec.scoreCard.compositeLabel}：{rec.scoreCard.composite ?? '—'} · 可计分 {rec.scoreCard.coveredDimensions}/5
          项 ·{' '}
          {rec.scoreCard.modelAvailable
            ? '存在模型历史结果；引用须与当前原文一致'
            : '暂无模型结论，以下为可核验规则结果'}
        </p>
        <p className="text-xs text-muted">
          {rec.scoreCard.explanation} · {rec.scoreCard.version}
        </p>
        <div className="grid gap-2 sm:grid-cols-2">
          {rec.scoreCard.dimensions.map((d) => (
            <div key={d.key} className="rounded-lg border border-line p-3 text-xs">
              <strong>
                {d.label}：{d.score ?? '—'}
              </strong>
              <p className="mt-1 text-muted">{d.explanation}</p>
              {d.evidence.map((e, i) => (
                <blockquote key={i} className="mt-2 border-l-2 border-brand-200 pl-2">
                  <p>“{e.quote}”</p>
                  <a href={e.sourceUrl} target="_blank" rel="noreferrer" className="text-brand-700 underline">
                    来源 · {dateText(e.fetchedAt)}
                  </a>
                </blockquote>
              ))}
            </div>
          ))}
        </div>
        <p className="text-xs">
          客户类型：{rec.scoreCard.customerType.value || '未知'} ·{' '}
          {rec.scoreCard.customerType.source === 'model_verified' ? '模型引用已逐字核验' : '规则提取'}
        </p>
        {rec.scoreCard.customerType.evidence.map((e, i) => (
          <blockquote key={i} className="text-xs">
            “{e.quote}”
          </blockquote>
        ))}
        <details className="text-xs">
          <summary className="cursor-pointer">官网原文与发现来源</summary>
          {rec.sourceUrl && (
            <a href={rec.sourceUrl} target="_blank" rel="noreferrer" className="text-brand-700 underline">
              {rec.sourceUrl}
            </a>
          )}
          <p className="max-h-64 overflow-auto whitespace-pre-wrap">{rec.rawText || '缺少官网原文，请补资料'}</p>
          {rec.discovery?.searchEvidence.map((e, i) => (
            <p key={i}>
              搜索：{e.query} · {e.url}
            </p>
          ))}
          {rec.discovery?.reviewNote && <p>人工审核依据：{rec.discovery.reviewNote}</p>}
        </details>
      </details>
      <details open>
        <summary className="cursor-pointer text-sm font-semibold">公开邮箱与联系人</summary>
        <p className="my-2 text-xs text-muted">
          <Button
            size="sm"
            disabled={readOnly || busy || !rec.contactEmail || formDirty}
            onClick={async () => {
              setBusy(true)
              const r = await verifyCustomerEmail(domain)
              setBusy(false)
              setError(r.ok ? 'DNS 验证已保存；不代表邮箱可投递' : (r.reason ?? '验证失败'))
              setForm(null)
              onChange()
            }}
          >
            验证邮箱域名
          </Button>
          {rec.emailVerification && (
            <span>
              {' '}
              {rec.emailVerification.email} · {rec.emailVerification.reason} · {rec.emailVerification.checkedAt}
            </span>
          )}
          已选邮箱：{rec.contactEmail || '—'} · {rec.contactGrade ?? 'C'} 级。公开来源不代表邮箱可投递。
        </p>
        {rec.discoveredContacts?.map((c) => (
          <div key={c.email} className="my-1 flex flex-wrap items-center gap-2 text-xs">
            <span>{c.email} · 未验证</span>
            <a className="text-brand-700 underline" href={c.sourceUrl} target="_blank" rel="noreferrer">
              查看来源
            </a>
            <Button
              size="sm"
              disabled={readOnly || busy || formDirty || stopped(rec.status)}
              onClick={() => void choose(c.email)}
            >
              确认并选用
            </Button>
          </div>
        ))}
        {!rec.discoveredContacts?.length && (
          <p className="text-xs text-muted">尚无发现的公开邮箱，可启动「发现邮箱」任务。</p>
        )}
      </details>
      <details open>
        <summary className="cursor-pointer text-sm font-semibold">发送结果与销售阶段</summary>
        <p className="my-2 text-xs text-muted">
          仅记录已经发生的事实。退订 / 无效不可逆，并停止后续导出。若正在编辑客户资料，请先保存。
        </p>
        <div className="flex flex-wrap gap-2">
          <select
            className="lp-input"
            value={chosenEvent}
            onChange={(e) => {
              setEvent(e.target.value)
              setEventConfirmed(false)
            }}
          >
            {events.map((e) => (
              <option key={e} value={e}>
                {e === 'new' ? '更换邮箱后重新开发' : (LABEL[e] ?? e)}
              </option>
            ))}
          </select>
          <input
            className="lp-input min-w-48 flex-1"
            value={eventNote}
            maxLength={2000}
            placeholder="结果备注，例如回复内容摘要"
            onChange={(e) => setEventNote(e.target.value)}
          />
        </div>
        <label className="my-2 flex gap-2 text-xs">
          <input type="checkbox" checked={eventConfirmed} onChange={(e) => setEventConfirmed(e.target.checked)} />
          确认结果真实；退订 / 无效操作将永久停止联系
        </label>
        <Button
          size="sm"
          disabled={readOnly || busy || formDirty || !chosenEvent || !eventConfirmed}
          onClick={() => void record()}
        >
          记录结果
        </Button>
        <div className="mt-2 max-h-48 overflow-auto text-xs">
          {rec.statusLog
            ?.slice()
            .reverse()
            .map((l, i) => (
              <p key={i}>
                {dateText(l.at)} · {LABEL[l.from] ?? l.from} → {LABEL[l.to] ?? l.to} · {l.note}
              </p>
            ))}
        </div>
      </details>
      <details open>
        <summary className="cursor-pointer text-sm font-semibold">草稿与版本（{rec.drafts.length}）</summary>
        <div className="mt-2 space-y-2">
          {rec.drafts.map((d) => (
            <DraftEditor readOnly={readOnly} key={d.id} draft={d} company={rec} onChange={onChange} />
          ))}
          {!rec.drafts.length && (
            <p className="text-xs text-muted">尚无草稿。补齐官网资料、目标产品和邮箱后，可启动「生成草稿」。</p>
          )}
        </div>
      </details>
      {error && (
        <p role="status" className="text-xs text-amber-700">
          {error}
        </p>
      )}
    </Card>
  )
}

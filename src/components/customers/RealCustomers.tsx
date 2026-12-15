import SetupChecklist from '@/components/customers/SetupChecklist'
import { useEffect, useState } from 'react'
import { Button, Card, SectionTitle } from '@/components/ui'
import { toCsv, downloadCsv } from '@/domain/compliance'
import {
  archiveRealJob,
  getTeamInfo,
  listRealCustomers,
  listRealJobs,
  createRealJob,
  controlRealJob,
  listSavedDrafts,
  getRealMetrics,
  importCompanies,
  type RealCustomer,
  type RealJob,
  type RealJobType,
  type RealMetrics,
  type SavedDraftSummary,
} from '@/services/adapters'
import CustomerDetail from './CustomerDetail'
import { LABEL, TYPES, JOB_STATUS, dateText, stopped, errorText } from './presentation'

export default function RealCustomers({ mode = 'customers' }: { mode?: 'customers' | 'crm' | 'outreach' }) {
  const [readOnly, setReadOnly] = useState(true)
  useEffect(() => {
    let live = true
    void getTeamInfo().then((t) => {
      if (live) setReadOnly(!t.ok || t.user?.role === 'viewer')
    })
    return () => {
      live = false
    }
  }, [])
  const [rows, setRows] = useState<RealCustomer[]>([])
  const [total, setTotal] = useState(0)
  const [metrics, setMetrics] = useState<RealMetrics | null>(null)
  const [jobPage, setJobPage] = useState(1)
  const [jobTotal, setJobTotal] = useState(0)
  const [archived, setArchived] = useState(false)
  const [jobs, setJobs] = useState<RealJob[]>([])
  const [draftPage, setDraftPage] = useState(1)
  const [draftTotal, setDraftTotal] = useState(0)
  const [draftQuery, setDraftQuery] = useState('')
  const [drafts, setDrafts] = useState<SavedDraftSummary[]>([])
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('')
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<string[]>([])
  const [focusedDraft, setFocusedDraft] = useState('')
  const [domain, setDomain] = useState('')
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [csv, setCsv] = useState('')
  const [taskType, setTaskType] = useState<RealJobType>('generate')
  const refresh = () => setRevision((n) => n + 1)
  useEffect(() => {
    let live = true
    void Promise.all([
      listRealCustomers(query, status, page),
      getRealMetrics(),
      listRealJobs(jobPage, archived),
      listSavedDrafts(draftPage, '', draftQuery),
    ]).then(([r, m, j, d]) => {
      if (!live) return
      if (!r.ok) {
        setError(errorText(r))
        return
      }
      setRows(r.companies ?? [])
      setTotal(r.total ?? 0)
      setMetrics(m)
      setJobs(j.jobs ?? [])
      setJobTotal(j.total ?? 0)
      setDrafts(d.drafts ?? [])
      setDraftTotal(d.total ?? 0)
    })
    return () => {
      live = false
    }
  }, [query, status, page, revision, jobPage, archived, draftPage, draftQuery])
  const running = jobs.some((j) => j.status === 'running')
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setRevision((n) => n + 1), 3000)
    return () => clearInterval(timer)
  }, [running])
  async function startJob(type: RealJobType, domains: string[]) {
    if (!domains.length) {
      setError('请先勾选需要处理的客户')
      return
    }
    setBusy(true)
    const r = await createRealJob(type, domains)
    if (r.ok && r.job) {
      const started = await controlRealJob(r.job.id, 'resume')
      if (!started.ok) setError(errorText(started))
      else setError(`已启动 ${TYPES[type]}，可在下方查看持久化进度`)
    } else setError(errorText(r))
    setBusy(false)
    refresh()
  }
  async function control(job: RealJob, action: 'pause' | 'resume' | 'retry-failed') {
    setBusy(true)
    const r = await controlRealJob(job.id, action)
    setBusy(false)
    setError(r.ok ? '批次状态已更新' : errorText(r))
    refresh()
  }
  async function doImport() {
    setBusy(true)
    const r = await importCompanies({ csv })
    setBusy(false)
    setError(
      r.ok
        ? `导入 ${r.summary?.accepted ?? 0} 家；重复 ${r.summary?.duplicates ?? 0}；拒绝 ${r.summary?.rejected ?? 0}。${
            r.rejected
              ?.slice(0, 3)
              .map((i) => `行 ${i.rowIndex}：${i.reason}`)
              .join('；') ?? ''
          }`
        : (r.errors?.join('；') ?? '导入失败'),
    )
    refresh()
  }
  const exportVisible = () =>
    downloadCsv(
      'LeadPilot-customers-page.csv',
      toCsv(
        ['公司名称', '域名', '国家', '邮箱', '状态', '下次跟进', '下一步', '备注'],
        rows.map((c) => [
          c.companyName,
          c.domain,
          c.country,
          c.contactEmail,
          LABEL[c.status] ?? c.status,
          c.nextFollowAt,
          c.nextAction,
          c.note,
        ]),
      ),
    )
  const dueRows = rows.filter((c) => c.nextAction === '今天跟进')
  return (
    <div className="space-y-3">
      <SetupChecklist />
      <Card className="space-y-3 p-4">
        <SectionTitle
          title={mode === 'crm' ? '真实客户 CRM' : mode === 'outreach' ? '真实客户与开发信草稿' : '真实客户工作台'}
          desc="公司档案、证据、联系人、草稿和跟进共用同一份服务端客户记录"
        />
        {metrics && (
          <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4 lg:grid-cols-7">
            {[
              ['客户', metrics.total],
              ['待跟进', metrics.due],
              ['已发送', metrics.hasOutcomes ? metrics.sent : '—'],
              ['已回复', metrics.hasOutcomes ? metrics.replied : '—'],
              ['退信', metrics.hasOutcomes ? metrics.bounced : '—'],
              ['有意向', metrics.hasOutcomes ? metrics.interested : '—'],
              ['成交', metrics.hasOutcomes ? metrics.won : '—'],
            ].map(([label, value]) => (
              <div key={String(label)} className="rounded-lg border border-line p-2">
                <p className="text-muted">{label}</p>
                <strong className="text-lg">{value}</strong>
              </div>
            ))}
          </div>
        )}
        {mode === 'crm' && (
          <p className="text-xs text-muted">
            {metrics?.note} 今日待跟进 {metrics?.due ?? '—'} 家；当前页 {dueRows.length}{' '}
            家。可按公司或状态筛选并查看下一步行动。
          </p>
        )}
        <details>
          <summary className="cursor-pointer text-xs">导入 CSV 名单</summary>
          <textarea
            className="lp-input my-2 h-28 w-full font-mono text-xs"
            value={csv}
            onChange={(e) => setCsv(e.target.value)}
            placeholder={
              'company_name,domain,country,product_hint,contact_email\nAcme,acme.example,Germany,hydraulic fittings,buyer@acme.example'
            }
          />
          <Button size="sm" disabled={readOnly || busy || !csv.trim()} onClick={() => void doImport()}>
            导入真实客户
          </Button>
        </details>
        <div className="flex flex-wrap gap-2">
          <input
            aria-label="搜索真实客户"
            className="lp-input min-w-48 flex-1"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setPage(1)
            }}
            placeholder="搜索公司、域名、国家或邮箱"
          />
          <select
            className="lp-input"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value)
              setPage(1)
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(LABEL).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <Button size="sm" onClick={refresh}>
            刷新
          </Button>
          <Button size="sm" onClick={exportVisible}>
            导出当前页 CSV
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>已选 {selected.length} 家</span>
          <select className="lp-input" value={taskType} onChange={(e) => setTaskType(e.target.value as RealJobType)}>
            {Object.entries(TYPES).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="primary"
            disabled={readOnly || busy || !selected.length}
            onClick={() => void startJob(taskType, selected)}
          >
            处理所选客户
          </Button>
          <Button size="sm" disabled={!selected.length} onClick={() => setSelected([])}>
            清空选择
          </Button>
        </div>
      </Card>
      {error && (
        <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800">
          {error}
        </p>
      )}
      <Card className="overflow-x-auto">
        <table className="w-full min-w-[860px] text-left text-xs">
          <thead className="bg-canvas">
            <tr>
              <th className="p-3">
                <input
                  aria-label="选择本页客户"
                  type="checkbox"
                  checked={rows.length > 0 && rows.every((c) => selected.includes(c.domain))}
                  onChange={(e) =>
                    setSelected((old) =>
                      e.target.checked
                        ? [...new Set([...old, ...rows.filter((c) => !stopped(c.status)).map((c) => c.domain)])]
                        : old.filter((d) => !rows.some((c) => c.domain === d)),
                    )
                  }
                />
              </th>
              {['公司 / 域名', '国家', '联系人', '证据维度', '状态', '下次跟进', '下一步'].map((h) => (
                <th key={h} className="p-3">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.domain} className="border-t border-line">
                <td className="p-3">
                  <input
                    aria-label={`选择 ${c.companyName}`}
                    type="checkbox"
                    disabled={stopped(c.status)}
                    checked={selected.includes(c.domain)}
                    onChange={(e) =>
                      setSelected((old) =>
                        e.target.checked ? [...new Set([...old, c.domain])] : old.filter((d) => d !== c.domain),
                      )
                    }
                  />
                </td>
                <td className="p-3">
                  <button
                    className="text-left font-medium text-brand-700 underline"
                    onClick={() => {
                      setFocusedDraft('')
                      setDomain(c.domain)
                    }}
                  >
                    {c.companyName}
                  </button>
                  <p className="text-muted">
                    {c.domain} · 负责人：{c.owner || '未分配'}
                  </p>
                </td>
                <td className="p-3">{c.country || '未知'}</td>
                <td className="p-3">
                  {c.contactEmail || '未选邮箱'}
                  <p className="text-muted">{c.contactGrade} 级</p>
                </td>
                <td className="p-3">
                  {c.coveredDimensions}/5 · 参考分 {c.score ?? '—'}
                </td>
                <td className="p-3">{LABEL[c.status] ?? c.status}</td>
                <td className="p-3">{c.nextFollowAt || '—'}</td>
                <td className="p-3">
                  <Button
                    size="sm"
                    onClick={() => {
                      setFocusedDraft('')
                      setDomain(c.domain)
                    }}
                  >
                    {c.nextAction}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && (
          <p className="p-5 text-xs text-muted">
            暂无符合条件的真实客户。可导入名单，或在「关键词找公司」审核候选入库。
          </p>
        )}
      </Card>
      <div className="flex items-center gap-2 text-xs">
        <Button size="sm" disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>
          上一页
        </Button>
        <span>
          第 {page}/{Math.max(1, Math.ceil(total / 25))} 页 · 共 {total} 家
        </span>
        <Button size="sm" disabled={page * 25 >= total} onClick={() => setPage((n) => n + 1)}>
          下一页
        </Button>
      </div>
      {domain && (
        <CustomerDetail
          key={domain}
          focusedDraft={focusedDraft}
          domain={domain}
          revision={revision}
          onClose={() => setDomain('')}
          onChange={refresh}
          startJob={startJob}
        />
      )}
      <Card className="space-y-2 p-4">
        <SectionTitle title="批次进度与历史" desc="逐家公司保存结果；暂停后当前请求会完成，刷新不会重新创建任务" />
        <div className="flex flex-wrap gap-2 text-xs">
          <Button
            size="sm"
            onClick={() => {
              setArchived((v) => !v)
              setJobPage(1)
            }}
          >
            {archived ? '查看有效批次' : '查看归档批次'}
          </Button>
          <Button size="sm" disabled={jobPage <= 1} onClick={() => setJobPage((p) => p - 1)}>
            上一页
          </Button>
          <span>
            {jobPage}/{Math.max(1, Math.ceil(jobTotal / 25))} · {jobTotal} 个批次
          </span>
          <Button size="sm" disabled={jobPage * 25 >= jobTotal} onClick={() => setJobPage((p) => p + 1)}>
            下一页
          </Button>
        </div>
        {jobs.length === 0 && (
          <p className="text-xs text-muted">尚无批次。勾选客户后启动补资料、发现邮箱、研判或生成草稿。</p>
        )}
        {jobs.map((j) => (
          <details key={j.id} className="rounded-lg border border-line p-2 text-xs">
            <summary className="cursor-pointer">
              {TYPES[j.type]} · {JOB_STATUS[j.status]} · 成功 {j.summary.succeeded} / 降级 {j.summary.degraded} / 失败{' '}
              {j.summary.failed} / 待处理 {j.summary.pending} · {dateText(j.createdAt)}
            </summary>
            <p>{j.note}</p>
            <Button
              size="sm"
              disabled={readOnly || busy || j.status === 'running'}
              onClick={async () => {
                const r = await archiveRealJob(j.id, !j.archived)
                setError(r.ok ? '归档状态已更新，客户和草稿不会删除' : errorText(r))
                refresh()
              }}
            >
              {j.archived ? '恢复归档批次' : '归档批次'}
            </Button>
            <div className="my-2 flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={readOnly || busy || j.status !== 'running'}
                onClick={() => void control(j, 'pause')}
              >
                暂停
              </Button>
              <Button
                size="sm"
                disabled={readOnly || busy || Boolean(j.archived) || j.status === 'running' || !j.summary.pending}
                onClick={() => void control(j, 'resume')}
              >
                继续
              </Button>
              <Button
                size="sm"
                disabled={
                  readOnly ||
                  busy ||
                  Boolean(j.archived) ||
                  j.status === 'running' ||
                  !(j.summary.failed + j.summary.degraded)
                }
                onClick={() => void control(j, 'retry-failed')}
              >
                仅重试失败 / 降级项
              </Button>
            </div>
            <div className="max-h-52 overflow-auto">
              {j.items.map((i) => (
                <p key={i.domain}>
                  {i.domain} · {JOB_STATUS[i.status]} · 尝试 {i.attempts} 次 · {i.reason}
                </p>
              ))}
            </div>
          </details>
        ))}
      </Card>
      {mode === 'outreach' && (
        <Card className="space-y-2 p-4">
          <SectionTitle
            title="服务端草稿库"
            desc="草稿与版本保存在服务端，可跨页面和刷新继续查看；点击客户打开编辑与导出"
          />
          <input
            className="lp-input w-full"
            value={draftQuery}
            onChange={(e) => {
              setDraftQuery(e.target.value)
              setDraftPage(1)
            }}
            placeholder="搜索草稿主题、域名或收件人"
            aria-label="搜索草稿库"
          />
          <div className="flex gap-2 text-xs">
            <Button size="sm" disabled={draftPage <= 1} onClick={() => setDraftPage((p) => p - 1)}>
              上一页
            </Button>
            <span>
              {draftPage}/{Math.max(1, Math.ceil(draftTotal / 25))} · {draftTotal} 份草稿
            </span>
            <Button size="sm" disabled={draftPage * 25 >= draftTotal} onClick={() => setDraftPage((p) => p + 1)}>
              下一页
            </Button>
          </div>
          {drafts.length ? (
            drafts.map((d) => (
              <div key={d.id} className="flex flex-wrap items-center gap-2 border-t border-line py-2 text-xs">
                <span>
                  {d.domain} · {d.to} · {d.subject} · 第 {d.version} 版
                </span>
                <Button
                  size="sm"
                  onClick={() => {
                    setFocusedDraft(d.id)
                    setDomain(d.domain)
                  }}
                >
                  查看 / 编辑 / 导出
                </Button>
              </div>
            ))
          ) : (
            <p className="text-xs text-muted">暂无持久化草稿。选中客户并启动生成任务。</p>
          )}
        </Card>
      )}
    </div>
  )
}

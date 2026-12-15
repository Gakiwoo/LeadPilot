import SetupChecklist from '@/components/customers/SetupChecklist'
import { useEffect, useState } from 'react'
import { Badge, Button, Card, SectionTitle } from '@/components/ui'
import {
  archiveSearchJob,
  getTargetProfiles,
  saveTargetProfile,
  archiveTargetProfile,
  type TargetProfile,
  getSearchHealth,
  listSearchJobs,
  createSearchJob,
  getSearchJob,
  controlSearchJob,
  verifySearchCandidate,
  reviewSearchCandidate,
  type SearchCandidate,
  type SearchJob,
  type SearchHealth,
  type SearchResult,
} from '@/services/adapters'
import { useAppStore } from '@/store/useAppStore'

const STATUS = {
  paused: '已暂停',
  running: '搜索中',
  failed: '搜索失败，可重试',
  completed: '搜索完成',
  budget_exhausted: '本任务预算已用尽',
}
const rate = (count: number, total: number) =>
  total ? `${Math.round((count / total) * 100)}%（${count}/${total}）` : '—'
const germanTemplates = [
  { name: '德国 · GPU 与显卡分销商', keywords: 'Grafikkarten, GPU-Beschleuniger', role: 'distributor' },
  { name: '德国 · 服务器集成商', keywords: 'Rackserver, GPU-Server', role: 'integrator' },
  {
    name: '德国 · 智能门锁集成商',
    keywords: 'Smart Lock, elektronische Schließzylinder, digitale Schließanlagen',
    role: 'integrator',
  },
]

const COUNTRIES = {
  ALL: '不限',
  US: '美国',
  GB: '英国',
  DE: '德国',
  FR: '法国',
  ES: '西班牙',
  IT: '意大利',
  NL: '荷兰',
  BE: '比利时',
  PL: '波兰',
  CA: '加拿大',
  AU: '澳大利亚',
  BR: '巴西',
  MX: '墨西哥',
  IN: '印度',
  JP: '日本',
  KR: '韩国',
  SG: '新加坡',
  ZA: '南非',
}

function CandidateCard({
  candidate,
  jobId,
  onChange,
}: {
  candidate: SearchCandidate
  jobId: string
  onChange: () => void
}) {
  const c = candidate
  const [name, setName] = useState(c.suggestedName)
  const [country, setCountry] = useState('')
  const [note, setNote] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const showToast = useAppStore((s) => s.showToast)
  const loadCompanies = useAppStore((s) => s.loadServerCompanies)
  const setView = useAppStore((s) => s.setActiveView)
  async function run(action: 'verify' | 'accept' | 'reject') {
    setBusy(true)
    setError('')
    try {
      const r =
        action === 'verify'
          ? await verifySearchCandidate(jobId, c.id)
          : await reviewSearchCandidate(jobId, c.id, { action, companyName: name, country, note, confirmed })
      if (!r.ok) setError(r.reason ?? '操作失败，请重试')
      else if (action === 'accept') {
        void loadCompanies()
        showToast('已进入真实客户库，可前往发信中心发现邮箱', 'ok')
      }
      onChange()
    } finally {
      setBusy(false)
    }
  }
  return (
    <Card className="space-y-2 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-sm">{c.domain}</strong>
        <Badge tone={c.status === 'accepted' ? 'emerald' : 'slate'}>
          {c.status === 'accepted' ? '已入库' : c.status === 'rejected' ? '已排除' : '待人工审核'}
        </Badge>
        <a href={c.url} target="_blank" rel="noreferrer" className="text-xs text-brand-700 underline">
          打开候选网页
        </a>
      </div>
      <p className="text-xs text-muted">{c.searchEvidence[0]?.title}</p>
      <p className="text-xs leading-5">{c.searchEvidence[0]?.snippet}</p>
      <details className="text-xs text-muted">
        <summary className="cursor-pointer">搜索来源（{c.searchEvidence.length} 条）</summary>
        {c.searchEvidence.map((e, i) => (
          <p key={i}>
            {e.query} · {new Date(e.discoveredAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · {e.url}
          </p>
        ))}
      </details>
      {c.existingCustomer && (
        <p className="text-xs text-amber-700">
          客户库已有：{c.existingCustomer.companyName} · 状态 {c.existingCustomer.status}；请复用原档案，避免重复开发。
        </p>
      )}
      {c.rejectionNote && <p className="text-xs text-muted">排除原因：{c.rejectionNote}</p>}
      {c.status !== 'accepted' && (
        <Button size="sm" disabled={busy} onClick={() => void run('verify')}>
          {busy ? '处理中…' : c.verification ? '重新核验官网' : '抓取官网核验'}
        </Button>
      )}
      {c.verification &&
        (c.verification.ok ? (
          <div className="space-y-2 rounded-lg border border-line bg-canvas p-3 text-xs">
            <p>
              官网原文已获取；这不代表客户匹配已确认。关键词命中：
              {c.verification.matchedKeywords?.join('、') || '未命中，需人工阅读'}
            </p>
            <a href={c.verification.url} target="_blank" rel="noreferrer" className="text-brand-700 underline">
              核验页面 · {c.verification.fetchedAt}
            </a>
            <details>
              <summary className="cursor-pointer">查看官网原文</summary>
              <p className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap leading-5">{c.verification.text}</p>
            </details>
          </div>
        ) : (
          <p className="text-xs text-amber-700">官网未核验：{c.verification.reason}</p>
        ))}
      {c.status !== 'accepted' && (
        <div className="space-y-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="text-xs">
              确认公司名称
              <input
                className="lp-input mt-1 w-full"
                value={name}
                maxLength={200}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="text-xs">
              公司所在国家（未知可留空）
              <input
                className="lp-input mt-1 w-full"
                value={country}
                maxLength={80}
                onChange={(e) => setCountry(e.target.value)}
                placeholder="搜索地域不能作为公司所在地证据"
              />
            </label>
          </div>
          <label className="block text-xs">
            客户匹配 / 排除依据
            <textarea
              className="lp-input mt-1 w-full"
              value={note}
              maxLength={1000}
              onChange={(e) => setNote(e.target.value)}
              placeholder="根据官网说明其经营产品、经销或进口角色；资料不足可排除"
            />
          </label>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            我已核对官网归属、公司名称与客户匹配 / 排除依据
          </label>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={busy || !c.verification?.ok || !confirmed || !name.trim() || !note.trim()}
              onClick={() => void run('accept')}
            >
              确认入库
            </Button>
            <Button size="sm" disabled={busy || c.status === 'rejected'} onClick={() => void run('reject')}>
              排除候选
            </Button>
          </div>
        </div>
      )}
      {c.status === 'accepted' && (
        <Button size="sm" onClick={() => setView('outreach')}>
          去发信中心发现邮箱 / 写信
        </Button>
      )}
      {error && (
        <p role="alert" className="text-xs text-rose-700">
          {error}
        </p>
      )}
    </Card>
  )
}

export default function CompanySearch() {
  const [profiles, setProfiles] = useState<TargetProfile[]>([])
  const [profile, setProfile] = useState<TargetProfile | null>(null)
  const [profileName, setProfileName] = useState('')
  const [health, setHealth] = useState<SearchHealth | null>(null)
  const [historyPage, setHistoryPage] = useState(1)
  const [historyTotal, setHistoryTotal] = useState(0)
  const [archived, setArchived] = useState(false)
  const [jobs, setJobs] = useState<SearchJob[]>([])
  const [selected, setSelected] = useState('')
  const [result, setResult] = useState<SearchResult | null>(null)
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [keywords, setKeywords] = useState('')
  const [excludes, setExcludes] = useState('')
  const [country, setCountry] = useState('DE')
  const [language, setLanguage] = useState('en')
  const [role, setRole] = useState('distributor')
  const [budget, setBudget] = useState(5)
  const config = {
    keywords: keywords
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean),
    excludes: excludes
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean),
    country,
    language,
    role,
    maxRequests: budget,
  }
  const profileUnchanged =
    profile &&
    Object.entries(config).every(
      ([key, value]) => JSON.stringify(value) === JSON.stringify(profile.config[key as keyof SearchJob['config']]),
    )
  async function saveProfile(copy = false) {
    setBusy(true)
    const r = await saveTargetProfile({
      ...(profile && !copy ? { id: profile.id, expectedVersion: profile.version } : {}),
      name: profileName,
      config,
    })
    setBusy(false)
    if (r.ok && r.profile) {
      setProfile(r.profile)
      refresh()
      setError('画像已保存；已有搜索任务不会被修改')
    } else setError(r.reason ?? '保存失败')
  }
  function applyProfile(p: TargetProfile | null) {
    setProfile(p)
    setProfileName(p?.name ?? '')
    if (!p) return
    setKeywords(p.config.keywords.join(', '))
    setExcludes(p.config.excludes.join(', '))
    setCountry(p.config.country)
    setLanguage(p.config.language)
    setRole(p.config.role)
    setBudget(p.config.maxRequests)
  }
  async function archiveProfile() {
    if (!profile) return
    const r = await archiveTargetProfile(profile)
    if (r.ok) {
      applyProfile(null)
      refresh()
    } else setError(r.reason ?? '归档失败')
  }
  const job = result?.job
  useEffect(() => {
    let live = true
    void Promise.all([getSearchHealth(), listSearchJobs(historyPage, archived), getTargetProfiles()]).then(
      ([h, r, p]) => {
        if (!live) return
        setProfiles(p.profiles ?? [])
        setHealth(h)
        setJobs(r.jobs ?? [])
        setHistoryTotal(r.total ?? 0)
        if (!r.ok) setError(r.reason ?? '任务列表读取失败')
        setSelected((old) => old || r.jobs?.[0]?.id || '')
      },
    )
    return () => {
      live = false
    }
  }, [revision, historyPage, archived])
  useEffect(() => {
    if (!selected) return
    let live = true
    const update = async () => {
      const r = await getSearchJob(selected, page)
      if (!live) return
      if (r.ok) setResult(r)
      else setError(r.reason ?? '任务读取失败')
    }
    void update()
    const timer = setInterval(() => void update(), 3000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [selected, page, revision])
  const refresh = () => setRevision((n) => n + 1)
  async function create() {
    setBusy(true)
    setError('')
    const r = await createSearchJob({
      keywords: keywords
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
      excludes: excludes
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean),
      country,
      language,
      role,
      maxRequests: budget,
      ...(profileUnchanged ? { profileId: profile.id, profileVersion: profile.version } : {}),
    })
    setBusy(false)
    if (!r.ok || !r.job) {
      setError(r.reason ?? '创建失败')
      return
    }
    setSelected(r.job.id)
    setResult(r)
    setPage(1)
    refresh()
  }
  async function control(action: 'pause' | 'resume') {
    if (!job) return
    setBusy(true)
    setError('')
    const r = await controlSearchJob(job.id, action)
    setBusy(false)
    if (!r.ok) setError(r.reason ?? '操作失败')
    refresh()
  }
  return (
    <div className="space-y-3">
      <SetupChecklist />
      <Card className="space-y-3 p-4">
        <SectionTitle title="行业关键词找公司" desc="搜索官网候选，阅读原文后人工确认，再进入邮箱发现与写信流程" />
        <p className="text-xs text-muted">
          {health
            ? health.configured
              ? `Brave 已配置 · 今日已尝试 ${health.dailyAttempts}/${health.dailyLimit} 次（北京时间）`
              : '搜索未配置：请在服务端设置 LEADPILOT_BRAVE_API_KEY 后重启'
            : '搜索服务不可达，请启动后端并刷新'}
        </p>
        <div className="space-y-2 rounded-lg border border-line p-3 text-xs">
          <strong>目标客户画像</strong>
          <p>保存产品词、地域、语言、客户类型、排除词与预算。修改条件后请保存画像；已有任务保留创建时快照。</p>
          <select
            className="lp-input"
            value={profile?.id ?? ''}
            onChange={(e) => applyProfile(profiles.find((p) => p.id === e.target.value) ?? null)}
          >
            <option value="">新画像 / 临时条件</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} · v{p.version}
              </option>
            ))}
          </select>
          <input
            aria-label="画像名称"
            className="lp-input ml-2"
            maxLength={80}
            value={profileName}
            onChange={(e) => setProfileName(e.target.value)}
            placeholder="例如：德国液压件经销商"
          />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={busy || !profileName.trim()} onClick={() => void saveProfile()}>
              保存画像
            </Button>
            <Button size="sm" disabled={busy || !profile || !profileName.trim()} onClick={() => void saveProfile(true)}>
              另存为新画像
            </Button>
            <Button size="sm" disabled={busy || !profile} onClick={() => void archiveProfile()}>
              归档画像
            </Button>
          </div>
        </div>
        <label className="text-xs">
          德国市场搜索模板
          <select
            className="lp-input mt-1 w-full"
            value=""
            onChange={(event) => {
              const template = germanTemplates.find((item) => item.name === event.target.value)
              if (!template) return
              setProfile(null)
              setProfileName(template.name)
              setCountry('DE')
              setLanguage('de')
              setKeywords(template.keywords)
              setRole(template.role)
              setExcludes('')
              setError('')
            }}
          >
            <option value="">选择模板填入搜索条件</option>
            {germanTemplates.map((item) => (
              <option key={item.name}>{item.name}</option>
            ))}
          </select>
        </label>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-xs">
            产品关键词 / 多语言变体（最多 3 个）
            <input
              className="lp-input mt-1 w-full"
              value={keywords}
              onChange={(e) => setKeywords(e.target.value)}
              placeholder="hydraulic fittings, Hydraulikverschraubungen"
            />
          </label>
          <label className="text-xs">
            搜索地域
            <select className="lp-input mt-1 w-full" value={country} onChange={(e) => setCountry(e.target.value)}>
              {Object.entries(COUNTRIES).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs">
            网页语言
            <select className="lp-input mt-1 w-full" value={language} onChange={(e) => setLanguage(e.target.value)}>
              <option value="en">英语</option>
              <option value="de">德语</option>
              <option value="fr">法语</option>
              <option value="es">西班牙语</option>
            </select>
          </label>
          <label className="text-xs">
            客户类型
            <select className="lp-input mt-1 w-full" value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="distributor">经销商</option>
              <option value="importer">进口商</option>
              <option value="wholesaler">批发商</option>
              <option value="integrator">系统集成商</option>
            </select>
          </label>
          <label className="text-xs">
            排除词（最多 5 个，逗号分隔）
            <input
              className="lp-input mt-1 w-full"
              value={excludes}
              onChange={(e) => setExcludes(e.target.value)}
              placeholder="recruitment, training"
            />
          </label>
          <label className="text-xs">
            本任务请求预算（含失败和重试）
            <input
              type="number"
              min={1}
              max={30}
              className="lp-input mt-1 w-full"
              value={budget}
              onChange={(e) => setBudget(Number(e.target.value))}
            />
          </label>
        </div>
        <p className="text-xs text-muted">
          系统组合关键词与英 / 当地语言客户类型词。地域只是搜索条件；命中网页不等于发现采购需求。每页最多 20
          条，任务最多保留 300 个候选。请求预算不是费用报价。
        </p>
        <div className="flex gap-2">
          <Button
            variant="primary"
            size="sm"
            disabled={busy || !health?.configured || !keywords.trim()}
            onClick={() => void create()}
          >
            创建搜索任务
          </Button>
          <Button size="sm" onClick={refresh}>
            刷新状态
          </Button>
        </div>
      </Card>
      {error && (
        <p role="alert" className="rounded-lg bg-rose-50 p-3 text-xs text-rose-700">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2 text-xs">
        <Button
          size="sm"
          onClick={() => {
            setArchived((v) => !v)
            setHistoryPage(1)
          }}
        >
          {archived ? '查看有效搜索' : '查看归档搜索'}
        </Button>
        <Button size="sm" disabled={historyPage <= 1} onClick={() => setHistoryPage((p) => p - 1)}>
          上一页
        </Button>
        <span>
          {historyPage}/{Math.max(1, Math.ceil(historyTotal / 25))} · {historyTotal} 个任务
        </span>
        <Button size="sm" disabled={historyPage * 25 >= historyTotal} onClick={() => setHistoryPage((p) => p + 1)}>
          下一页
        </Button>
      </div>
      {jobs.length > 0 && (
        <label className="block text-xs">
          已保存的搜索任务
          <select
            className="lp-input ml-2"
            value={selected}
            onChange={(e) => {
              setSelected(e.target.value)
              setResult(null)
              setPage(1)
            }}
          >
            {jobs.map((j) => (
              <option key={j.id} value={j.id}>
                {j.config.keywords.join(' / ')} · {STATUS[j.status]} ·{' '}
                {new Date(j.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}
              </option>
            ))}
          </select>
        </label>
      )}
      {job && (
        <Card className="space-y-2 p-4 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={job.status === 'running' ? 'blue' : 'slate'}>{STATUS[job.status]}</Badge>
            <span>
              请求 {job.requestsUsed}/{job.config.maxRequests} · 完成 {job.pagesCompleted} 页 · 候选{' '}
              {job.candidateCount} · 官网已核验 {job.verifiedCount} · 已入库 {job.acceptedCount} · 已排除{' '}
              {job.rejectedCount}
            </span>
          </div>
          <p className="text-muted">
            已过滤 {job.filteredCount} 条 · 合并重复 {job.duplicateCount} 条。请求游标与审核结果已保存，刷新后可继续。
          </p>
          <p>
            官网获取成功率 {rate(job.verifiedCount, job.verificationAttempted)} · 人工审核入库率{' '}
            {rate(job.acceptedCount, job.reviewedCount)} · 公开邮箱发现率{' '}
            {rate(job.contactFound, job.contactDiscoveryAttempted)}
          </p>
          <p className="text-muted">
            平均每家入库使用搜索请求 {job.acceptedCount ? (job.requestsUsed / job.acceptedCount).toFixed(1) : '—'}{' '}
            次；未配置单价，不展示金额。以上不代表客户准确率或实际采购意向。
          </p>
          <details>
            <summary className="cursor-pointer">实际搜索词</summary>
            {job.queries.map((q) => (
              <p key={q}>{q}</p>
            ))}
          </details>
          <Button
            size="sm"
            disabled={busy || job.status === 'running'}
            onClick={async () => {
              const r = await archiveSearchJob(job.id, !job.archived)
              setError(r.ok ? '归档状态已更新；候选及客户仍保留' : (r.reason ?? '归档失败'))
              refresh()
            }}
          >
            {job.archived ? '恢复归档任务' : '归档任务'}
          </Button>
          {job.error && <p className="text-amber-700">{job.error}</p>}
          <div className="flex gap-2">
            <Button size="sm" disabled={busy || job.status !== 'running'} onClick={() => void control('pause')}>
              暂停（当前请求仍会保存）
            </Button>
            <Button
              size="sm"
              disabled={
                busy ||
                Boolean(job.archived) ||
                job.status === 'running' ||
                job.status === 'completed' ||
                job.requestsUsed >= job.config.maxRequests
              }
              onClick={() => void control('resume')}
            >
              {job.status === 'failed' ? '重试失败页（占用新预算）' : '开始 / 继续搜索'}
            </Button>
          </div>
          {job.status === 'budget_exhausted' && <p>本任务预算已用尽，可继续审核已有候选，或调整条件新建任务。</p>}
        </Card>
      )}
      {job && (
        <div className="flex items-center gap-2 text-xs">
          <Button size="sm" disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>
            上一页
          </Button>
          <span>
            候选第 {page} / {Math.max(1, Math.ceil(job.candidateCount / 20))} 页
          </span>
          <Button size="sm" disabled={page * 20 >= job.candidateCount} onClick={() => setPage((n) => n + 1)}>
            下一页
          </Button>
        </div>
      )}
      {job &&
        (result?.candidates ?? []).map((c) => (
          <CandidateCard key={`${job.id}:${c.id}`} candidate={c} jobId={job.id} onChange={refresh} />
        ))}
      {job && !job.candidateCount && (
        <p className="p-4 text-xs text-muted">尚无候选。可启动搜索；若已完成，请调整关键词或排除条件。</p>
      )}
    </div>
  )
}

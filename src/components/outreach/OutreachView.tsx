import RealCustomers from '@/components/customers/RealCustomers'
import { useState } from 'react'
import { AlertTriangle, FileText, Gauge, LayoutTemplate, Mail, ShieldAlert, ShieldCheck } from 'lucide-react'
import { assertNoBatchSend, checkSendGates, type SendGateResult } from '@/domain/compliance'
import { computeRateStats, isSentStatus, kpiDisplay, localCounterKpi, toTileProps } from '@/domain/metrics'
import { useAppStore } from '@/store/useAppStore'
import { Badge, Button, Card, DemoBanner, EmptyState, SectionTitle, StatTile, StatusBadge } from '@/components/ui'
import BatchPipelinePanel from './BatchPipelinePanel'
import TemplateLibrary from './TemplateLibrary'

function DemoOutreachView() {
  const companies = useAppStore((s) => s.companies)
  const outreach = useAppStore((s) => s.outreach)
  const settings = useAppStore((s) => s.settings)
  const templates = useAppStore((s) => s.templates)
  const showToast = useAppStore((s) => s.showToast)
  const openComposer = useAppStore((s) => s.openComposer)
  const [gateCompanyId, setGateCompanyId] = useState('')
  const [gateResult, setGateResult] = useState<SendGateResult | null>(null)
  const [tplOpen, setTplOpen] = useState(false)

  const gateCompany = companies.find((c) => c.id === gateCompanyId) ?? companies[0]
  // B9 / P2-7：与 CRM 页共用同一份状态白名单与分母，杜绝两页回复率互相矛盾
  const rates = computeRateStats(companies)
  const sentCompanies = companies.filter((c) => isSentStatus(c.status))
  // 前端当前不读取服务端 outcome 回写，结果型 KPI 一律按 DEMO 展示（不把演示数字当业务结果）
  const realOutcomes = null

  const runGate = () => {
    if (!gateCompany) return
    const r = checkSendGates({
      contact: gateCompany.contacts[0], blacklist: settings.blacklist,
      sentToday: settings.gmail.sentToday, dailyLimit: settings.gmail.dailyLimit,
      bounceRate: rates.bounceRate, consecutiveHardBounces: 0, singleConfirmed: false,
    })
    setGateResult(r)
    showToast(r.allowed ? '四道闸门全部通过' : `${r.failed.length} 道闸门未通过，已阻止发送`, r.allowed ? 'ok' : 'warn')
  }

  return (
    <div className="space-y-3">
      <DemoBanner text="草稿仅存本地，未调用 Gmail API；直接发送需 CASA Tier 2，属 V1。内测期用下方管道导出 mbox，导出 ≠ 发送。" />

      <BatchPipelinePanel />

      <div className="grid grid-cols-4 gap-3">
        <StatTile {...toTileProps(localCounterKpi({ label: '今日已发 / 额度', value: `${settings.gmail.sentToday} / ${settings.gmail.dailyLimit}`, sub: 'Gmail 上限 500，默认 100' }))} />
        <StatTile {...toTileProps(kpiDisplay({ label: '硬退信率', value: `${(rates.bounceRate * 100).toFixed(1)}%`, sub: rates.bounceRate > 0.03 ? '已触发熔断' : '≥ 3% 熔断', tone: rates.bounceRate > 0.03 ? 'rose' : 'emerald' }, realOutcomes))} />
        <StatTile {...toTileProps(kpiDisplay({ label: '回复率', value: `${(rates.replyRate * 100).toFixed(1)}%`, sub: '唯一可靠强信号', tone: 'emerald' }, realOutcomes))} />
        <StatTile {...toTileProps(localCounterKpi({ label: '草稿队列', value: outreach.length, sub: 'Gmail 未接入，仅存本地' }))} />
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Card className="p-4">
          <SectionTitle title="Gmail 接入" desc="MVP 只申请 gmail.compose（sensitive scope），仅建草稿" extra={<Badge tone={settings.gmail.connected ? 'emerald' : 'amber'}>{settings.gmail.connected ? '已授权' : '未授权'}</Badge>} />
          <div className="space-y-2 text-[11px] leading-5 text-slate-700">
            <p><strong>为什么需要授权：</strong>仅用于创建草稿与发信，<strong>不读历史邮件</strong>；凭据本地加密（DPAPI 待接入）。</p>
            <p><strong>为什么 MVP 不直接发送：</strong>gmail.send 属 restricted scope，需 CASA Tier 2 年度评估（4–8 周、数千美元）；新账号直发会打穿域名信誉。MVP 只做到「一键建草稿」。</p>
          </div>
          <div className="mt-3 flex items-center gap-1.5">
            <Button size="sm" onClick={() => showToast('内测期请用上方「批量 SDR 管道」导出 mbox；OAuth + CASA 尚未接入', 'warn')}>内测导出通道说明</Button>
            <Button size="sm" variant="soft" onClick={() => openComposer(companies[0]?.id ?? null)}>先看草稿，暂不授权</Button>
            <span className="ml-auto text-[11px] text-muted">F5 · P0</span>
          </div>
        </Card>

        <Card className="p-4">
          <SectionTitle title="发送闸门检查器" desc="F7-2 四道闸门 · G1 等级 / G2 黑名单 / G3 额度 / G4 熔断" extra={<Gauge size={15} className="text-brand-500" />} />
          <div className="flex items-center gap-2">
            <select value={gateCompanyId} onChange={(e) => { setGateCompanyId(e.target.value); setGateResult(null) }} className="lp-input h-8 text-[11px]">
              <option value="">选择客户（默认第一家）</option>
              {companies.slice(0, 30).map((c) => <option key={c.id} value={c.id}>{c.name} · {c.contacts[0]?.grade} 级</option>)}
            </select>
            <Button size="sm" variant="primary" onClick={runGate}>检查闸门</Button>
          </div>
          {gateCompany && (
            <p className="mt-2 text-[11px] text-muted">当前：{gateCompany.name} · {gateCompany.contacts[0]?.grade} 级 · {gateCompany.contacts[0]?.value}</p>
          )}
          {gateResult && (
            <div className="lp-fade mt-2 space-y-1">
              {(['G1', 'G2', 'G3', 'G4'] as const).map((g) => {
                const f = gateResult.failed.find((x) => x.gate === g)
                return (
                  <div key={g} className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] ${f ? 'border-rose-200 bg-rose-50 text-rose-700' : 'border-emerald-200 bg-emerald-50 text-emerald-700'}`}>
                    {f ? <ShieldAlert size={12} /> : <ShieldCheck size={12} />}
                    <strong>{g}</strong><span className="truncate">{f ? `${f.code} ${f.message}` : '通过'}</span>
                  </div>
                )
              })}
              <p className="pt-1 text-[11px] text-muted">{gateResult.queueInstead ? '超额部分进入明日队列，不丢弃。' : ''}</p>
            </div>
          )}
        </Card>
      </div>

      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <SectionTitle title="草稿队列" desc="建草稿成功 → 客户状态自动置为「已生成草稿」" />
          <Badge tone="brand">{outreach.length} 封</Badge>
        </div>
        {outreach.length === 0 ? (
          <div className="p-5"><EmptyState title="草稿队列为空" desc="在客户详情生成开发信，或在客户名单批量建草稿；生成时自动校验字数、禁词、退订尾巴与占位符。" action={<Button size="sm" variant="soft" onClick={() => openComposer(companies.find((c) => c.scoreCard.canSend)?.id ?? null)}>写第一封开发信</Button>} /></div>
        ) : (
          <table className="w-full text-[11px]">
            <thead className="bg-canvas text-[11px] text-muted"><tr>{['公司', '收件人', '主题', '个性化依据', '校验', '创建时间', '状态'].map((h) => <th key={h} className="px-3 py-2 text-left font-medium">{h}</th>)}</tr></thead>
            <tbody>{outreach.slice(0, 20).map((o) => {
              const c = companies.find((x) => x.id === o.companyId)
              return (
                <tr key={o.id} className="border-t border-line">
                  <td className="px-3 py-2 font-medium text-ink">{c?.name ?? o.companyId}</td>
                  <td className="px-3 py-2 font-mono text-muted">{c?.contacts[0]?.value}</td>
                  <td className="px-3 py-2">{o.subject}</td>
                  <td className="px-3 py-2 text-muted">{o.personalizationTags[0] ?? '—'}</td>
                  <td className="px-3 py-2">{o.validation.passed ? <Badge tone="emerald">通过</Badge> : <Badge tone="rose">{o.validation.issues.length} 项问题</Badge>}</td>
                  <td className="px-3 py-2 tabular-nums text-muted">{new Date(o.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</td>
                  <td className="px-3 py-2"><Badge tone="indigo">本地草稿 · 未同步 Gmail</Badge></td>
                </tr>
              )
            })}</tbody>
          </table>
        )}
      </Card>

      <div className="grid grid-cols-2 gap-3">
        <Card className="p-4">
          <SectionTitle title="已发送记录（演示）" desc="送达 / 打开 / 回复 / 退信 · 回复是唯一可靠强信号" />
          <div className="max-h-[190px] space-y-1 overflow-y-auto">
            {sentCompanies.slice(0, 10).map((c) => (
              <div key={c.id} className="flex items-center gap-2 rounded-lg border border-line px-2.5 py-1.5 text-[11px]">
                <Mail size={12} className="text-muted" /><span className="truncate font-medium text-ink">{c.name}</span>
                <span className="ml-auto"><StatusBadge status={c.status} /></span>
                <span className="w-20 text-right tabular-nums text-muted">{c.lastContactAt?.slice(0, 10) ?? '—'}</span>
              </div>
            ))}
          </div>
        </Card>
        <Card className="p-4">
          <SectionTitle
            title="发信红线"
            desc="模板与跟进序列均已落地；序列只排期，不自动发送 / 建草稿 / 改状态"
            extra={<Button size="sm" onClick={() => setTplOpen(true)}><LayoutTemplate size={13} /> 模板库（{templates.length}）</Button>}
          />
          <div className="space-y-1.5">
            {[
              { icon: FileText, text: '模板可在写信页套用；跟进序列在「模板库 → 跟进序列」配置，客户详情可见只读进度；自动节奏不做', tone: 'brand' },
              { icon: AlertTriangle, text: assertNoBatchSend(2).allowed ? '' : '不提供「批量直接发送」：批量与真发之间必须保留一次人工确认', tone: 'rose' },
              { icon: ShieldCheck, text: '每封信必须带真实身份与退订说明，由系统注入、不可删除', tone: 'emerald' },
              { icon: ShieldCheck, text: '退订即刻生效且不可绕过，黑名单无忽略开关', tone: 'emerald' },
              { icon: Gauge, text: '发送闸门：每日上限、C 级逐条确认、退信率熔断由代码强制；小时级节流尚未实现', tone: 'slate' },
            ].filter((x) => x.text).map((x, i) => (
              <div key={i} className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-[11px] leading-4 ${x.tone === 'rose' ? 'border-rose-200 bg-rose-50 text-rose-700' : x.tone === 'emerald' ? 'border-emerald-100 bg-emerald-50/50 text-emerald-800' : 'border-line text-slate-700'}`}>
                <x.icon size={12} className="mt-0.5 shrink-0" />{x.text}
              </div>
            ))}
          </div>
        </Card>
      </div>

      <TemplateLibrary open={tplOpen} onClose={() => setTplOpen(false)} />
    </div>
  )
}

export default function OutreachView() {
  const [demo, setDemo] = useState(false)
  return <div className="space-y-3">
    <div className="flex gap-2"><Button size="sm" onClick={() => setDemo(false)} disabled={!demo}>真实客户</Button><Button size="sm" onClick={() => setDemo(true)} disabled={demo}>查看演示功能</Button></div>
    {demo ? <DemoOutreachView /> : <RealCustomers mode="outreach" />}
  </div>
}

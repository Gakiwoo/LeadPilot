/**
 * P0-1 · 服务端「已导入客户」只读区
 *
 * 定位：把 CSV 导入后进入服务端 `companies` 表的客户**如实**展示出来，让用户在主界面
 * 就能看到自己导入了什么，而不是只能去批量面板数个数。
 *
 * 纪律：
 *  - 只展示服务端真实返回的字段（域名 / 公司 / 国家 / 邮箱等级 / 有无原文 / 是否已研判）；
 *  - 邮箱原文与评分在服务端，这里既不展示、也不本地补算——「缺数据不补零」；
 *  - 明写「导入 ≠ 采集」，并给出去研判 / 批量出信的入口；
 *  - 离线时如实标「云端不可达」，不把空列表说成「没有导入」。
 */
import { useEffect } from 'react'
import { ArrowRight, RefreshCw, Server } from 'lucide-react'
import { useAppStore } from '@/store/useAppStore'
import { Badge, Button, Card, SectionTitle } from '@/components/ui'

export default function ImportedCompanies() {
  const companies = useAppStore((s) => s.serverCompanies)
  const status = useAppStore((s) => s.serverCompaniesStatus)
  const load = useAppStore((s) => s.loadServerCompanies)
  const setActiveView = useAppStore((s) => s.setActiveView)

  useEffect(() => { void load() }, [load])

  const offline = status === 'offline'
  const loading = status === 'loading'

  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center gap-2">
        <SectionTitle
          title="导入客户（服务端）"
          desc="CSV 导入后进入服务端客户库；本区只展示服务端真实字段，导入 ≠ 采集"
          extra={(
            <div className="flex items-center gap-1.5">
              <Badge tone={offline ? 'amber' : 'slate'}>{offline ? '云端不可达' : loading ? '读取中…' : `${companies.length} 家`}</Badge>
              <Button size="sm" onClick={() => void load()} disabled={loading}><RefreshCw size={12} /> 刷新</Button>
              <Button size="sm" variant="primary" onClick={() => setActiveView('outreach')}><ArrowRight size={12} /> 去批量研判 / 出信</Button>
            </div>
          )}
        />
      </div>

      {offline && (
        <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-4 text-amber-800">
          云端批量管道不可达：请先启动 <code>npm run cloud</code> 再刷新。已导入客户仍在服务端，不会因读取失败消失。
        </p>
      )}

      {!offline && !loading && companies.length === 0 && (
        <p className="mt-3 rounded-lg border border-line bg-canvas px-3 py-2 text-[11px] leading-4 text-muted">
          尚未导入客户。去「发信中心 → 批量 SDR 面板」粘贴 CSV，导入后回到这里刷新。
        </p>
      )}

      {companies.length > 0 && (
        <div className="mt-3 overflow-x-auto rounded-lg border border-line">
          <table className="w-full border-collapse text-[11px]">
            <thead className="bg-canvas text-left text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">公司</th>
                <th className="px-3 py-2 font-medium">域名</th>
                <th className="px-3 py-2 font-medium">国家</th>
                <th className="px-3 py-2 font-medium">邮箱等级</th>
                <th className="px-3 py-2 font-medium">原文</th>
                <th className="px-3 py-2 font-medium">研判</th>
                <th className="px-3 py-2 font-medium">来源</th>
              </tr>
            </thead>
            <tbody>
              {companies.map((c) => (
                <tr key={c.domain} className="border-t border-line">
                  <td className="px-3 py-2 font-medium text-ink">{c.companyName || c.domain}</td>
                  <td className="px-3 py-2 font-mono text-[10px] text-slate-600">{c.domain}</td>
                  <td className="px-3 py-2 text-slate-600">{c.country || '—'}</td>
                  <td className="px-3 py-2">
                    <Badge tone={c.contactGrade === 'A' || c.contactGrade === 'B' ? 'emerald' : c.contactGrade === 'D' ? 'rose' : 'amber'}>
                      {c.contactGrade ?? 'C'}{c.gradeSource === 'default_conservative' ? '（保守默认）' : ''}
                    </Badge>
                  </td>
                  <td className="px-3 py-2 text-slate-600">{c.hasSource ? '有' : '缺'}</td>
                  <td className="px-3 py-2 text-slate-600">{c.hasJudgement ? '已研判' : '未研判'}</td>
                  <td className="px-3 py-2 text-slate-600">{c.sourceOrigin === 'user_directed_fetch' ? '用户指定抓取' : '用户导入'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-2 flex items-center gap-1 text-[10px] leading-4 text-slate-400">
        <Server size={10} /> 只读摘要：邮箱原文、规模与五维评分不在此展示，不用本地占位值冒充服务端事实。
      </p>
    </Card>
  )
}

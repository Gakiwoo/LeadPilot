import { toCsv, downloadCsv } from '@/domain/compliance'
import { useState } from 'react'
import { Button } from '@/components/ui'
import { getTeamAudit, type AuditPage } from '@/services/adapters'
export default function AuditHistory() {
  const [result, setResult] = useState<AuditPage | null>(null)
  const [actor, setActor] = useState('')
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  async function load(page: number) {
    setBusy(true)
    setResult(await getTeamAudit(page, actor, path))
    setBusy(false)
  }
  return (
    <details className="mt-2 text-xs">
      <summary className="cursor-pointer">管理员审计查询</summary>
      <p>最近 2000 条记录；授权与完成通过请求 ID 关联，HTTP 成功不代表业务成功。</p>
      <input className="lp-input" value={actor} onChange={(e) => setActor(e.target.value)} placeholder="成员 ID" />
      <input className="lp-input" value={path} onChange={(e) => setPath(e.target.value)} placeholder="接口路径包含" />
      <Button size="sm" disabled={busy} onClick={() => void load(1)}>
        查询
      </Button>
      {result?.ok && (
        <Button
          size="sm"
          onClick={() =>
            downloadCsv(
              'LeadPilot-audit-page.csv',
              toCsv(
                ['时间', '成员', '阶段', 'HTTP 状态', '路径', '请求 ID'],
                (result.items ?? []).map((r) => [
                  new Date(r.at).toISOString(),
                  r.actor,
                  r.outcome ?? '',
                  r.status ?? '',
                  r.path,
                  r.requestId ?? '',
                ]),
              ),
            )
          }
        >
          导出当前页 CSV
        </Button>
      )}
      {result?.ok ? (
        <>
          <div className="my-2 flex gap-2">
            <Button
              size="sm"
              disabled={busy || (result.page ?? 1) <= 1}
              onClick={() => void load((result.page ?? 1) - 1)}
            >
              上一页
            </Button>
            <span>{result.total} 条</span>
            <Button
              size="sm"
              disabled={busy || (result.page ?? 1) * 25 >= (result.total ?? 0)}
              onClick={() => void load((result.page ?? 1) + 1)}
            >
              下一页
            </Button>
          </div>
          <div className="max-h-60 overflow-auto">
            {result.items?.map((r, i) => (
              <p key={i}>
                {new Date(r.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · {r.actor} · {r.outcome} ·{' '}
                {r.status ?? '—'} · {r.path} · {r.requestId}
              </p>
            ))}
          </div>
        </>
      ) : (
        result && <p>{result.reason ?? '无权限或查询失败'}</p>
      )}
    </details>
  )
}

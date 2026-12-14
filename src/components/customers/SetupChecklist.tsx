import AuditHistory from './AuditHistory'
import { useEffect, useState } from 'react'
import { Button, Card } from '@/components/ui'
import { getSearchHealth, probeGateway, getTeamInfo, type TeamInfo } from '@/services/adapters'
import { useAppStore } from '@/store/useAppStore'

export default function SetupChecklist() {
  const profile = useAppStore((s) => s.settings.profile)
  const setView = useAppStore((s) => s.setActiveView)
  const [team, setTeam] = useState<TeamInfo | null>(null)
  const [token, setToken] = useState('')
  const [checks, setChecks] = useState<{
    search: boolean
    model: boolean
    online: boolean
    searchVerified: boolean
  } | null>(null)
  const [busy, setBusy] = useState(false)
  async function check() {
    setBusy(true)
    try {
      const [search, gateway, identity] = await Promise.all([getSearchHealth(), probeGateway(), getTeamInfo()])
      setTeam(identity)
      setChecks({
        search: Boolean(search?.configured),
        searchVerified: Boolean(search?.lastSuccessAt),
        model: gateway.readyCount > 0,
        online: gateway.online,
      })
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    void check()
  }, [])
  const identity = Boolean(profile.senderName && profile.companyNameEn && profile.address)
  return (
    <Card className="space-y-2 p-3 text-xs">
      {team?.user?.role === 'admin' && <AuditHistory />}
      <details className="mb-2">
        <summary className="cursor-pointer">
          团队身份：{team?.user ? `${team.user.name} · ${team.user.role}` : '未登录 / 连接不可用'}
        </summary>
        <p>管理员为成员配置独立令牌；令牌仅保存在当前标签页会话。负责人只是共享客户的归属标记，不是数据隔离。</p>
        <input
          type="password"
          autoComplete="off"
          className="lp-input"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="输入成员令牌"
        />
        <Button
          size="sm"
          disabled={!token}
          onClick={() => {
            sessionStorage.setItem('leadpilot-team-token', token)
            setToken('')
            window.location.reload()
          }}
        >
          使用成员身份
        </Button>
        <Button
          size="sm"
          onClick={() => {
            sessionStorage.removeItem('leadpilot-team-token')
            window.location.reload()
          }}
        >
          退出成员身份
        </Button>
      </details>
      <details open={!checks?.online || !identity || !checks?.model}>
        <summary className="cursor-pointer font-semibold">首次使用与配置检查</summary>
        <p className="my-2">先确认配置，再导入一小批名单或运行搜索。此检查只读取状态，不调用付费模型或消耗搜索额度。</p>
        <ul className="list-inside list-disc space-y-1">
          <li>后端连接：{checks ? (checks.online ? '可达' : '不可达或鉴权失败，请检查服务与令牌') : '待检查'}</li>
          <li>发件人资料：{identity ? '姓名、公司及地址已填写' : '未完整，请在设置填写姓名、英文公司名和地址'}</li>
          <li>
            关键词搜索：
            {checks?.search
              ? checks.searchVerified
                ? '已配置，当前服务进程有成功记录'
                : '已配置，尚无真实成功记录'
              : '未配置；可先导入 CSV 继续体验'}
          </li>
          <li>
            模型：
            {checks?.model
              ? '已有可路由且锁定版本的配置；真实调用效果仍需验证'
              : '无可用配置，请在服务端配置模型 Key 与具体版本后重启'}
          </li>
        </ul>
        <p className="mt-2 text-muted">
          第一次任务建议先审核少量客户，核对官网、邮箱和草稿，再手动发送并回写结果。邮箱域名验证不代表实际投递成功。团队模式按角色控制读写，同一团队共享客户。
        </p>
        <div className="mt-2 flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => void check()}>
            {busy ? '检查中…' : '重新检查'}
          </Button>
          <Button size="sm" onClick={() => setView('settings')}>
            完善公司资料 / 查看模型配置
          </Button>
        </div>
      </details>
    </Card>
  )
}

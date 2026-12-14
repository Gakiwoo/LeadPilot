import type { RealJobType } from '@/services/adapters'

export const LABEL: Record<string, string> = {
  new: '新客户',
  drafted: '已建草稿',
  sent: '已发送',
  delivered: '已送达',
  opened: '已打开',
  replied: '已回复',
  interested: '有意向',
  quoted: '已报价',
  won: '已成交',
  not_interested: '无意向',
  bounced: '退信',
  unsubscribed: '退订',
  invalid: '无效',
}
export const TYPES: Record<RealJobType, string> = {
  fetch: '补官网资料',
  contacts: '发现邮箱',
  judge: '研判资料',
  generate: '生成草稿',
}
export const JOB_STATUS: Record<string, string> = {
  running: '执行中',
  paused: '已暂停',
  completed: '本轮完成',
  pending: '待处理',
  succeeded: '成功',
  failed: '失败',
  degraded: '降级',
}
export const dateText = (s?: string | null) =>
  s ? new Date(s).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '—'
export const stopped = (status: string) => ['unsubscribed', 'invalid', 'won', 'not_interested'].includes(status)
export const errorText = (r: { reason?: string }) => r.reason ?? '操作未完成，请刷新核对'

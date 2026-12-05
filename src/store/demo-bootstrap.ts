/**
 * P3-6 · 演示数据与初始 state 的引导逻辑
 *
 * 纪律（原样保留）：演示数据集只在非生产构建、或显式 `VITE_LEADPILOT_DEMO=1` 时加载。
 * 生产构建默认零演示客户 —— 演示数据一旦被当成真实线索，就是最严重的产品事故。
 */
import type { Company, DevTask } from '@/types'
import { buildDemoCompanies, DEMO_TASK_ID } from '@/data/demo-data'
import { localRepository } from '@/data/repository'
import { DEFAULT_TEMPLATES, type EmailTemplate } from '@/domain/email-template'
import { DEFAULT_SEQUENCES, type FollowUpSequence } from '@/domain/follow-up'
import { DEFAULT_SETTINGS } from './defaults'

export function demoTask(companies: Company[]): DevTask {
  return {
    id: DEMO_TASK_ID,
    name: '液压接头 · 德国+荷兰 · 进口商 · L2',
    status: 'done',
    config: {
      keywords: ['hydraulic fittings', 'brass fittings'], excludeKeywords: ['repair'],
      markets: ['德国', '荷兰'], customerTypes: ['importer', 'distributor'],
      depth: 2, targetCount: 48, sizeTiers: ['S', 'M', 'L', 'XL'],
      foundedYearsMin: 3, onlyVerifiedEmails: false, hsCode: '7307.19', name: '',
    },
    pointsEstimated: 96, pointsUsed: 96,
    createdAt: '2026-11-06T02:12:00.000Z',
    finishedAt: '2026-11-06T02:21:00.000Z',
    progress: {
      stage: '完成', stageIndex: 5, candidates: 386, stored: 48, qualified: 48, etaRange: [0, 0],
      sources: [
        { name: '搜索引擎（SerpAPI 兼容）', hits: 214, failures: 0, status: 'ok' },
        { name: '公开企业注册库', hits: 98, failures: 0, status: 'ok' },
        { name: '官网抓取器', hits: 61, failures: 0, status: 'ok' },
        { name: '邮箱发现', hits: 52, failures: 0, status: 'ok' },
        { name: '海关数据（授权）', hits: 11, failures: 0, status: 'warn', reason: '配额用尽 · 完整性约 78%' },
      ],
      log: [{ at: '10:21:00', level: 'warn', text: '演示模式：本任务使用本地预置数据，未发起任何真实采集或模型调用' }],
    },
    companyIds: companies.map((c) => c.id),
  }
}

/**
 * P0-5：演示开关是**构建期常量**（见 config/vite.config.ts 的 define），不是运行时判断。
 * 生产构建下它被替换成字面量 false，Rollup 据此删掉 `buildDemoCompanies(...)` 的死分支
 * 与 demo-data 的整条 import 边——演示种子数据因此不进入生产包。
 */
export const DEMO_ENABLED = __DEMO_ENABLED__

export const persisted = localRepository.load()

/**
 * P0-4：读不到本地数据时必须说清楚原因。
 * 「静默回落演示数据」会让用户以为数据丢了，而这其实可能是版本更新的保护性拒绝。
 */
export const initialStorageNotice: string | null = (() => {
  const issue = localRepository.lastLoadIssue()
  if (!issue) return null
  if (issue.kind === 'newer-version') {
    return `本地数据来自更新版本的 LeadPilot（v${issue.fromVersion ?? '?'}）。当前构建不会读取它，也不会覆盖它；请升级后再打开。`
  }
  if (issue.kind === 'unreadable') return '浏览器禁止读取本地存储，本次以空白状态启动，已有数据未受影响。'
  if (issue.kind === 'no-migration-path') return '本地数据版本需要迁移，但当前构建缺少迁移步骤，本次未加载。'
  return '本地数据无法解析（可能被截断或损坏），为避免覆盖，本次未加载。'
})()

export const initialCompanies: Company[] = persisted?.companies?.length
  ? persisted.companies
  : (DEMO_ENABLED ? buildDemoCompanies(48) : [])

export const initialTasks: DevTask[] = persisted?.tasks?.length
  ? persisted.tasks
  : (DEMO_ENABLED ? [demoTask(initialCompanies)] : [])

export const initialOutreach = persisted?.outreach ?? []

export const initialSettings = persisted?.settings ?? DEFAULT_SETTINGS

/**
 * F11 模板库：内置模板**永远在**。
 *
 * 不能写成「持久化里有模板就只用持久化的」——那样一旦用户删光自建模板、
 * 或旧版本数据没有 templates 字段，内置基线会连带消失。内置必须是基线，自建叠加其上。
 */
export const initialTemplates: EmailTemplate[] = (() => {
  const builtins = DEFAULT_TEMPLATES.map((t) => ({ ...t }))
  const customs = (persisted?.templates ?? []).filter((t) => !t.builtin && !String(t.id ?? '').startsWith('tpl_builtin_'))
  return [...builtins, ...customs]
})()

/**
 * F11 多步序列：与模板库同一条规则 —— **内置序列永远在**，自建叠加其上。
 * 换成「有持久化就只用持久化的」会让老快照丢掉出厂节奏。
 */
export const initialSequences: FollowUpSequence[] = (() => {
  const builtins = DEFAULT_SEQUENCES.map((s) => ({ ...s, steps: s.steps.map((x) => ({ ...x })) }))
  const customs = (persisted?.sequences ?? []).filter((s) => !s.builtin && !String(s.id ?? '').startsWith('seq_builtin_'))
  return [...builtins, ...customs]
})()

/** CRM 视图：老快照没有 crmView 字段时回退表格视图，不升 version */
export const initialCrmView: 'table' | 'board' = persisted?.crmView === 'board' ? 'board' : 'table'

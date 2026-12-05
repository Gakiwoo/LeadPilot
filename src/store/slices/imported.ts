/**
 * slice · 服务端「已导入客户」只读视图（P0-1）
 *
 * 为什么不并进 `companies`：服务端 GET /v1/import/companies 出于 PII 最小化，
 * 只返回 domain / companyName / country / contactGrade / hasSource / hasJudgement 这类摘要，
 * 不返回邮箱原文、不返回 RuleFeatures、不返回评分。而 `Company` 类型要求
 * sizeTier / features / scoreCard / contacts 全部齐全，直接映射就必须编造
 * 「中型 · 30-100 人」「无海关数据」这类事实，违反产品「缺数据不补零、不伪造」的硬约束。
 *
 * 因此这里只保存服务端真实返回的摘要，界面也只展示这些字段；要评分请走服务端批量研判。
 */
import type { StateCreator } from 'zustand'
import { listImportedCompanies } from '@/services/adapters'
import type { AppState } from '../types'

export type ImportedSlice = Pick<
  AppState, 'serverCompanies' | 'serverCompaniesStatus' | 'loadServerCompanies'
>

export const createImportedSlice: StateCreator<AppState, [], [], ImportedSlice> = (set, get) => ({
  serverCompanies: [],
  serverCompaniesStatus: 'idle',

  loadServerCompanies: async () => {
    if (get().serverCompaniesStatus === 'loading') return
    set({ serverCompaniesStatus: 'loading' })
    const result = await listImportedCompanies()
    if (!result.ok) {
      // 离线时保留上一次列表：短暂不可达不该让用户以为导入的客户消失了
      set({ serverCompaniesStatus: 'offline' })
      return
    }
    set({ serverCompanies: result.companies ?? [], serverCompaniesStatus: 'ok' })
  },
})
